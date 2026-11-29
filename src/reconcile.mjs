// 前台事件对账。
//
// 后端返回相同值不代表同一条前台动作实际发生。本模块接收前台三类事件
// （已送 sent / 已撤销 revoked / 未确认 unconfirmed），与源脚本在给定宿主下
// 的合法执行逐一核对：
//   attributed —— 该前台记录能归因到某次合法执行（给出 host/run/action/源步骤）；
//   orphan     —— 前台声称发生，但任何合法执行都不会产生；
//   missing    —— 合法执行必然产生，但前台没有对应确认。
//
// 前台回执里的 action 是“动作类型”（undo/show/emit...），模拟事实里同时带
// actionType（产生它的 DSL 动作）与 target（前台对象），匹配按类型进行。

import { simulate } from './simulator.mjs';
import { loadHosts } from './hosts.mjs';

function normalizeFrontDesk(frontDesk) {
  const events = [];
  for (const evt of frontDesk.sent ?? []) events.push({ kind: 'sent', ...evt });
  for (const evt of frontDesk.revoked ?? []) events.push({ kind: 'revoked', ...evt });
  for (const evt of frontDesk.unconfirmed ?? []) events.push({ kind: 'unconfirmed', ...evt });
  return events;
}

// 模拟回执状态 -> 前台事件类别。
function receiptToFrontKind(state) {
  switch (state) {
    case 'observed':
    case 'sent':
      return 'sent';
    case 'canceled_before_delivery':
    case 'pending':
      return 'revoked';
    case 'not_observed':
      return 'unconfirmed';
    default:
      return null;
  }
}

function actionTypeOf(name) {
  // show-draft -> show；undo -> undo；emit-retry -> emit。
  const head = name.split('-')[0];
  if (head === 'show') return 'show';
  if (head === 'emit') return 'emit';
  return head;
}

// 用给定场景集合跑出该宿主所有合法执行，展开为可对账的前台事实。
function legalFacts(program, host, scenarios, registry) {
  const facts = [];
  for (const scenario of scenarios) {
    const run = simulate(program, host, scenario, registry);
    for (const receipt of run.receipts) {
      const kind = receiptToFrontKind(receipt.state);
      if (!kind) continue;
      facts.push({
        kind,
        host: receipt.host,
        actionType: receipt.actionType ?? actionTypeOf(receipt.action),
        target: receipt.action,
        state: receipt.state,
        scenario,
        trace: run.trace,
      });
    }
  }
  return facts;
}

export function reconcile(program, frontDesk, options = {}) {
  const registry = options.registry;
  const hostMap = options.hosts ?? loadHosts();
  const scenarios = options.scenarios ?? [{}];
  // runId -> 场景 的显式映射；未提供时按 host 归并到任意合法执行。
  const runScenarios = options.runScenarios ?? {};
  const events = normalizeFrontDesk(frontDesk);

  const factsByHost = {};
  for (const [name, host] of Object.entries(hostMap)) {
    factsByHost[name] = legalFacts(program, host, scenarios, registry).filter(Boolean);
  }

  const attributed = [];
  const orphan = [];

  for (const evt of events) {
    const candidateHosts = evt.host ? [evt.host] : Object.keys(factsByHost);
    const scenarioForRun = evt.run ? runScenarios[evt.run] : undefined;

    const match = candidateHosts.flatMap(h => factsByHost[h] ?? []).find(fact => {
      if (fact.kind !== evt.kind) return false;
      if (evt.host && fact.host !== evt.host) return false;
      // 动作类型匹配（undo/show/emit...）；若前台给了 target 也一并核对。
      if (evt.action && fact.actionType !== actionTypeOf(evt.action)) return false;
      if (evt.target && fact.target !== evt.target) return false;
      if (scenarioForRun && JSON.stringify(fact.scenario) !== JSON.stringify(scenarioForRun)) return false;
      return true;
    });

    if (match) {
      attributed.push({
        event: evt,
        attributedTo: {
          host: match.host,
          run: evt.run ?? null,
          actionType: match.actionType,
          target: match.target,
          state: match.state,
          scenario: match.scenario,
          sourceExecution: describeSourceExecution(program, match),
        },
      });
    } else {
      orphan.push({
        event: evt,
        reason: `没有任何合法宿主执行会产生 ${evt.kind} 的前台动作 ${evt.action ?? evt.target}`,
      });
    }
  }

  // 缺失：只在前台对该 host 确实留有 run 记录、且该 run 对应场景被纳入核对时才算。
  // 没提供 runScenarios 时，无法把“枚举到的其它场景”的观察算成这个 run 的义务，
  // 因此 missing 仅在显式 run->场景 映射下报告。
  const confirmedKeys = new Set(
    events.map(e => `${e.host ?? '*'}:${actionTypeOf(e.action ?? e.target)}:${e.kind}`),
  );
  const scopedFactsByHost = {};
  for (const [hostName, facts] of Object.entries(factsByHost)) {
    if (Object.keys(runScenarios).length === 0) {
      scopedFactsByHost[hostName] = [];
      continue;
    }
    const scopedScenarios = new Set(
      events.filter(e => e.host === hostName && e.run).map(e => JSON.stringify(runScenarios[e.run])),
    );
    scopedFactsByHost[hostName] = facts.filter(f => scopedScenarios.has(JSON.stringify(f.scenario)));
  }
  const missing = [];
  for (const [hostName, facts] of Object.entries(scopedFactsByHost)) {
    for (const fact of facts) {
      if (fact.state !== 'observed') continue;
      const key = `${hostName}:${fact.actionType}:sent`;
      if (!confirmedKeys.has(key) && !confirmedKeys.has(`*:${fact.actionType}:sent`)) {
        missing.push({
          host: hostName,
          actionType: fact.actionType,
          target: fact.target,
          expectedState: 'observed',
          scenario: fact.scenario,
          trace: fact.trace,
        });
      }
    }
  }

  const ok = orphan.length === 0 && missing.length === 0;
  return {
    ok,
    counts: {
      received: events.length,
      attributed: attributed.length,
      orphan: orphan.length,
      missing: missing.length,
    },
    attributed,
    orphan,
    missing,
  };
}

function describeSourceExecution(program, fact) {
  // 撤销事实归因到 on-cancel 分支；预览事实归因到对应的微任务/定时器步骤。
  if (fact.actionType === 'undo') {
    const branch = program.steps.find(s => s.kind === 'on-cancel');
    if (branch) {
      const undo = branch.actions.find(a => a.kind === 'undo');
      return { stepId: branch.id, kind: branch.kind, loc: undo?.loc ?? branch.loc };
    }
  }
  const step = program.steps.find(s => {
    if (!s.name) return false;
    return fact.target && (s.name === fact.target || s.name.endsWith(fact.target));
  });
  return step
    ? { stepId: step.id, kind: step.kind, loc: step.loc }
    : { stepId: null, kind: 'branch-or-settlement', loc: null };
}

// 直接消费 records.json：把其中的 receipts 翻译成前台事件并对账。
export function reconcileRecords(program, records, options = {}) {
  const frontDesk = { sent: [], revoked: [], unconfirmed: [] };
  for (const r of records.receipts ?? []) {
    const base = { host: r.host, run: r.run, action: r.action };
    if (r.state === 'observed' || r.state === 'sent') frontDesk.sent.push(base);
    else if (r.state === 'canceled_before_delivery' || r.state === 'pending') frontDesk.revoked.push(base);
    else if (r.state === 'not_observed') frontDesk.unconfirmed.push(base);
  }
  return reconcile(program, frontDesk, options);
}
