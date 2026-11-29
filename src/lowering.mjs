// IR 降低与融合分析。
//
// 设计要点：
// 1. 只合并“互不影响的数据准备”——相邻且中间没有任何观察屏障的 prepare 步骤。
// 2. 任何会改变错误或取消可见先后的合并都被拒绝，并回指两个源位置与原因。
// 3. 每个宿主得到一份按 turn 排列的降低计划，并带 observationWindows：
//    描述该宿主在每个动作“产生前/产生后”能观察到什么。

import { DEFAULT_REGISTRY } from './hosts.mjs';

function actionNameOf(step) {
  if (step.name) return step.name;
  if (step.actions && step.actions.length === 1) return step.actions[0].target ?? step.actions[0].name;
  return null;
}

// show-draft 与 undo draft 指同一个前台对象：统一去掉 show- 前缀后比较。
function targetKey(name) {
  return name.startsWith('show-') ? name.slice('show-'.length) : name;
}

function isBarrier(step, registry) {
  switch (step.kind) {
    case 'await':
    case 'return':
    case 'on-cancel':
    case 'on-error':
      return true;
    case 'microtask':
    case 'timer':
      // 前台队列动作本身是观察点，天然阻断本地准备的跨点合并。
      return registry.isForeground(step.name);
    default:
      return false;
  }
}

// 把顶层步骤切成融合组：屏障各自成组，连续 prepare 聚成一组。
export function fusionGroups(program, registry = DEFAULT_REGISTRY) {
  const groups = [];
  let current = null;
  for (const step of program.steps) {
    if (step.kind === 'prepare' && !isBarrier(step, registry)) {
      if (!current || current.kind !== 'prepare-run') {
        current = { kind: 'prepare-run', members: [], loc: step.loc };
        groups.push(current);
      }
      current.members.push(step);
    } else {
      current = { kind: 'barrier', step, loc: step.loc };
      groups.push(current);
    }
  }
  return groups;
}

// 判断两个步骤为何不能互换（不能则返回冲突描述，能互换返回 null）。
export function cannotInterchange(a, b, registry = DEFAULT_REGISTRY) {
  const aName = actionNameOf(a);
  const bName = actionNameOf(b);

  // 规则 1：两个前台动作之间有确定的可见先后，交换会改变前台记录。
  if (aName && bName && registry.isForeground(aName) && registry.isForeground(bName)) {
    return {
      reason: 'foreground-order',
      detail: `前台动作 ${aName} 与 ${bName} 的可见先后被源程序固定`,
      first: a.loc,
      second: b.loc,
      firstStep: a.id,
      secondStep: b.id,
    };
  }

  // 规则 2：await 划分轮次并决定外部结算（错误/取消）何时被感知。
  if (a.kind === 'await' || b.kind === 'await') {
    const awaitStep = a.kind === 'await' ? a : b;
    return {
      reason: 'turn-boundary',
      detail: `await ${awaitStep.name}（${awaitStep.loc.line}:${awaitStep.loc.col}）是轮次边界，交换会改变错误/取消被感知的轮次`,
      first: a.loc,
      second: b.loc,
      firstStep: a.id,
      secondStep: b.id,
    };
  }

  // 规则 3：微任务与其 undo 目标之间按排队相对位置决定取消是否可被感知。
  const micro = a.kind === 'microtask' || a.kind === 'timer'
    ? a
    : b.kind === 'microtask' || b.kind === 'timer'
      ? b
      : null;
  const undo = findUndo(a) ?? findUndo(b);
  if (micro && undo && targetKey(micro.name) === targetKey(undo.target)) {
    return {
      reason: 'cancel-visibility',
      detail: `微任务 ${micro.name}（${micro.loc.line}:${micro.loc.col}）与撤销 ${undo.target}（${undo.loc.line}:${undo.loc.col}）的相对排队位置决定取消能否被前台感知`,
      first: a.loc,
      second: b.loc,
      firstStep: a.id,
      secondStep: b.id,
    };
  }

  // 规则 4：on-error / on-cancel 分支固定了异常与清理的可见顺序。
  if (a.kind === 'on-error' || b.kind === 'on-error' || a.kind === 'on-cancel' || b.kind === 'on-cancel') {
    const branch = [a, b].find(s => s.kind === 'on-error' || s.kind === 'on-cancel');
    return {
      reason: branch.kind === 'on-error' ? 'error-order' : 'cancel-order',
      detail: `${branch.kind} 分支（${branch.loc.line}:${branch.loc.col}）固定了异常/取消与清理的可见顺序`,
      first: a.loc,
      second: b.loc,
      firstStep: a.id,
      secondStep: b.id,
    };
  }

  return null;
}

function findUndo(step) {
  if (!step.actions) return null;
  return step.actions.find(act => act.kind === 'undo') ?? null;
}

// 生成所有“不能互换”的源位置对，供报告与核查使用。
export function conflictEdges(program, registry = DEFAULT_REGISTRY) {
  const edges = [];
  const steps = program.steps;
  for (let i = 0; i < steps.length; i += 1) {
    for (let j = i + 1; j < steps.length; j += 1) {
      const conflict = cannotInterchange(steps[i], steps[j], registry);
      if (conflict) edges.push(conflict);
    }
  }
  return edges;
}

function observationFor(step, host, registry) {
  const name = actionNameOf(step);
  if (!name || !registry.isForeground(name)) {
    return { before: [], after: [] };
  }
  const before = [];
  const after = host.ack === 'inline'
    ? [`sent:${shortName(name)}`, `observed:${shortName(name)}`]
    : [`sent:${shortName(name)}`];
  if (host.ack === 'deferred') {
    before.push(`(observed:${shortName(name)} 推迟到后续轮次)`);
  }
  return { before, after };
}

function shortName(name) {
  return name.startsWith('show-') ? name.slice('show-'.length) : name;
}

// 按宿主策略把程序降低为 turn 计划。
export function lower(program, host, registry = DEFAULT_REGISTRY) {
  const groups = fusionGroups(program, registry);
  const edges = conflictEdges(program, registry);
  const turns = [];
  const fusionReport = { fused: [], refused: [], host: host.name };

  const pushTurn = entries => {
    const turnNo = turns.length;
    const observationWindows = [];
    for (const entry of entries) {
      const window = {
        step: entry.stepId,
        kind: entry.kind,
        action: entry.action ?? null,
        ...observationFor(entry.ast, host, registry),
      };
      observationWindows.push(window);
    }
    turns.push({ turn: turnNo, entries, observationWindows });
  };

  for (const group of groups) {
    if (group.kind === 'prepare-run') {
      if (host.combine && group.members.length > 1) {
        // 合并前再逐条验证：合并不得改变错误/取消的可见先后。
        const anchor = group.members[0];
        let blockedBy = null;
        for (const later of group.members.slice(1)) {
          const conflict = cannotInterchange(anchor, later, registry);
          if (conflict) {
            blockedBy = conflict;
            break;
          }
        }
        if (blockedBy) {
          fusionReport.refused.push({
            members: group.members.map(s => ({ step: s.id, name: s.name, loc: s.loc })),
            reason: blockedBy.reason,
            detail: blockedBy.detail,
            conservativeForm: 'native（关闭 combine，逐 await 保留轮次）',
          });
          for (const step of group.members) {
            pushTurn([{ kind: 'prepare', stepId: step.id, action: step.name, ast: step }]);
          }
        } else {
          fusionReport.fused.push({
            members: group.members.map(s => ({ step: s.id, name: s.name, loc: s.loc })),
            reason: 'independent-data-prep',
          });
          pushTurn(group.members.map(step => ({
            kind: 'prepare',
            stepId: step.id,
            action: step.name,
            ast: step,
            fused: true,
          })));
        }
      } else {
        for (const step of group.members) {
          pushTurn([{ kind: 'prepare', stepId: step.id, action: step.name, ast: step }]);
        }
      }
      continue;
    }

    const step = group.step;
    if (step.kind === 'microtask' || step.kind === 'timer') {
      pushTurn([{ kind: step.kind, stepId: step.id, action: step.name, ast: step }]);
    } else if (step.kind === 'await') {
      pushTurn([{ kind: 'await', stepId: step.id, action: step.name, ast: step }]);
    } else if (step.kind === 'return') {
      pushTurn([{ kind: 'return', stepId: step.id, action: step.name, ast: step }]);
    } else if (step.kind === 'on-cancel') {
      pushTurn([{
        kind: 'on-cancel',
        stepId: step.id,
        action: null,
        ast: step,
        cleanupBound: effectiveBound(step, host),
      }]);
    } else if (step.kind === 'on-error') {
      pushTurn([{ kind: 'on-error', stepId: step.id, action: null, ast: step }]);
    }
  }

  return {
    host: host.name,
    turns,
    fusionReport,
    conflictEdges: edges,
    ack: host.ack,
    combine: host.combine,
  };
}

function effectiveBound(onCancelStep, host) {
  const bounded = onCancelStep.actions.find(
    a => a.kind === 'cleanup' && a.bound !== null && a.bound !== undefined,
  );
  if (bounded) return bounded.bound;
  return host.cleanupBound;
}
