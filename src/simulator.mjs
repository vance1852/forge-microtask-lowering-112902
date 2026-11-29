// 本地模拟器：把降低后的 turn 计划按宿主事件循环语义执行，
// 产出可复跑的轨迹（seq）、前台回执（receipts）与诊断（含越界清理）。
//
// 语义与 fixtures 的交换约定一致：
//   tick 只表示模拟轮次；microtask FIFO；
//   取消能否被感知以排队相对位置为准；
//   sent 不等于 observed；ack=inline 时同轮 observed，ack=deferred 时拆到后续轮次。

import { DEFAULT_REGISTRY } from './hosts.mjs';

function shortName(name) {
  return name.startsWith('show-') ? name.slice('show-'.length) : name;
}

export function simulate(program, host, scenario = {}, registry = DEFAULT_REGISTRY) {
  const microtaskQueue = [];
  const timerQueue = [];
  const trace = [];
  const receipts = [];
  const diagnostics = [];
  const state = { canceled: false, failed: null, returned: null };

  const cancels = scenario.cancel
    ? scenario.cancel.map(c => (typeof c === 'string' ? { target: c } : { ...c }))
    : [];
  const outcomes = scenario.outcomes ?? {};
  const cancelPolicy = scenario.cancelQueuePosition ?? host.cancelQueuePosition;
  let cancelArmed = cancels.length > 0;

  function actionType(name) {
    const head = name.split('-')[0];
    if (head === 'show') return 'show';
    if (head === 'emit') return 'emit';
    return head; // undo / cleanup / ...
  }

  function receipt(action, status, extra = {}) {
    receipts.push({
      host: host.name,
      action: shortName(action),
      actionType: extra.actionType ?? actionType(action),
      state: status,
      ...extra,
    });
  }

  // 处理一个前台动作：入队/发送与观察分开记账。
  function deliverForeground(action) {
    const label = shortName(action);
    trace.push(`sent:${label}`);
    receipt(action, 'sent');
    if (host.ack === 'inline') {
      trace.push(`observed:${label}`);
      receipt(action, 'observed');
    }
    return { action: label, observedInline: host.ack === 'inline' };
  }

  function runQueuedForeground(item) {
    // item 是脚本通过 microtask/timer 排队的前台动作。
    if (state.canceled && item.cancelable) {
      trace.push(`canceled:${shortName(item.action)}`);
      receipt(item.action, 'canceled_before_delivery');
      // 该前台动作从未被观察：对 show 类预览另记一条 not_observed，
      // 对应前台“未确认”事件（后端同值不代表这条动作实际送达）。
      if (actionType(item.action) === 'show') {
        receipt(item.action, 'not_observed');
      }
      return;
    }
    deliverForeground(item.action);
  }

  function runCancelEvent(ev) {
    state.canceled = true;
    trace.push('cancel');
    const branch = program.steps.find(s => s.kind === 'on-cancel');
    if (branch) runCancelBranch(branch, ev);
  }

  function runCancelBranch(branch, ev) {
    let cleanupStepsUsed = 0;
    const bound = branch.actions.filter(a => a.kind === 'cleanup').length > 0
      ? effectiveBound(branch, host)
      : host.cleanupBound;
    for (const action of branch.actions) {
      if (action.kind === 'undo') {
        const label = shortName(action.target);
        const wasObserved = receipts.some(r => r.action === label && r.state === 'observed');
        if (wasObserved) {
          // 预览已被前台观察：撤销本身成为一条可观察动作。
          trace.push(`sent:${label}`);
          receipt(action.target, 'sent', { actionType: 'undo' });
          if (host.ack === 'inline') {
            trace.push(`observed:${label}`);
            receipt(action.target, 'observed', { actionType: 'undo' });
          }
          // deferred 下末尾统一把 sent 落成 pending。
        } else {
          // 预览尚未送达/观察：撤销在送出前被取消，只留痕迹，不产生 observed。
          trace.push(`sent:${label}`);
          receipt(action.target, 'sent', { actionType: 'undo' });
          receipt(action.target, 'canceled_before_delivery', { actionType: 'undo' });
        }
      } else if (action.kind === 'cleanup') {
        cleanupStepsUsed += 1;
        trace.push('cleanup');
      } else if (action.kind === 'emit') {
        deliverForeground(action.target);
      } else {
        trace.push(`local:${action.name ?? action.target}`);
      }
    }
    if (cleanupStepsUsed > bound) {
      diagnostics.push({
        code: 'CLEANUP_UNBOUNDED',
        detail: `on cancel 清理用了 ${cleanupStepsUsed} 步，超过宿主有界完成界 ${bound}`,
        loc: branch.loc,
        event: ev,
      });
    }
  }

  function effectiveBound(branch, h) {
    // 界值可声明在分支内任意一个 cleanup 上，取第一个显式声明者。
    const bounded = branch.actions.find(a => a.kind === 'cleanup' && a.bound !== null && a.bound !== undefined);
    if (bounded) return bounded.bound;
    return h.cleanupBound;
  }

  function runErrorBranch(jobName) {
    state.failed = jobName;
    trace.push(`error:${shortName(jobName)}`);
    const branch = program.steps.find(s => s.kind === 'on-error');
    if (!branch) {
      diagnostics.push({ code: 'UNHANDLED_ERROR', detail: `作业 ${jobName} 失败且没有 on error 分支`, job: jobName });
      return;
    }
    for (const action of branch.actions) {
      if (action.kind === 'emit') deliverForeground(action.target);
      else trace.push(`local:${action.name ?? action.target}`);
    }
  }

  // 排空一个队列；入队痕迹 queued:/timer: 在出队时只记一次。
  // 取消一旦被感知即停止本轮后续排队动作（它们不会再送向前台）。
  function drainQueue(queue, isTimer = false) {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item.kind === 'external-cancel') {
        // 取消先于剩余微任务被感知：仍排队的可取消动作先留下入队痕迹，
        // 再随取消一并丢弃，不会送向前台。
        for (const pending of queue) {
          if (pending.kind === 'external-cancel') continue;
          trace.push(isTimer ? `timer:${shortName(pending.action)}` : `queued:${shortName(pending.action)}`);
          if (pending.foreground) {
            receipt(pending.action, 'canceled_before_delivery');
            // 被取消、从未送达的 show 预览对应前台“未确认”事件。
            if (actionType(pending.action) === 'show') {
              receipt(pending.action, 'not_observed');
            }
          }
        }
        runCancelEvent(item);
        queue.length = 0;
        return false;
      }
      if (isTimer && !host.yields.includes('timer')) {
        // compact 不排空 timer：定时器动作保留到运行末仍未确认。
        timerQueue.push(item);
        return false;
      }
      trace.push(isTimer ? `timer:${shortName(item.action)}` : `queued:${shortName(item.action)}`);
      if (item.foreground) runQueuedForeground(item);
      else trace.push(`local:${shortName(item.action)}`);
    }
    return true;
  }

  function armCancelForTurn(turnIndex) {
    if (!cancelArmed) return;
    const due = cancels.filter(c => (c.afterTurn ?? 0) === turnIndex);
    if (due.length === 0) return;
    cancelArmed = false;
    for (const ev of due) {
      const queued = { kind: 'external-cancel', target: ev.target, turn: turnIndex };
      if (cancelPolicy === 'head') microtaskQueue.unshift(queued);
      else microtaskQueue.push(queued);
    }
  }

  function drainTurn(turnIndex) {
    armCancelForTurn(turnIndex);
    if (host.yields.includes('microtask')) drainQueue(microtaskQueue);
    if (host.yields.includes('timer')) drainQueue(timerQueue, true);
  }

  // 主执行：按源步骤顺序驱动，await 与 return 触发轮次排空。
  let turn = 0;
  for (const step of program.steps) {
    if (state.canceled || state.failed) break;

    if (step.kind === 'prepare') {
      // 纯数据准备不产生前台痕迹；verbose 场景下才记录 local: 事件。
      if (scenario.verbose) trace.push(`local:${shortName(step.name)}`);
    } else if (step.kind === 'microtask' || step.kind === 'timer') {
      const item = {
        kind: step.kind,
        action: step.name,
        cancelable: true,
        stepId: step.id,
        // 定时器回调本身即可观察；微任务按注册表判断是否送向前台。
        foreground: step.kind === 'timer' || registry.isForeground(step.name),
      };
      // 入队本身不产生前台痕迹；queued:/timer: 在出队排空时记录。
      if (step.kind === 'microtask') microtaskQueue.push(item);
      else timerQueue.push(item);
    } else if (step.kind === 'await') {
      const outcome = outcomes[step.name] ?? 'ok';
      drainTurn(turn);
      turn += 1;
      if (state.canceled) break;
      if (outcome === 'error') {
        runErrorBranch(step.name);
        break;
      }
      trace.push(`settle:${shortName(step.name)}`);
    } else if (step.kind === 'return') {
      drainTurn(turn);
      turn += 1;
      state.returned = step.name;
      trace.push(`return:${shortName(step.name)}`);
    }
    // on-cancel / on-error 只在事件触发时执行，顺序扫描时跳过。
  }

  // 运行末：deferred 宿主把仍停留在 sent、且后续没有取消标记的前台动作落成 pending（未确认）。
  if (host.ack === 'deferred') {
    for (let i = 0; i < receipts.length; i += 1) {
      const r = receipts[i];
      if (r.state !== 'sent') continue;
      const laterCanceled = receipts
        .slice(i + 1)
        .some(later => later.action === r.action && later.state === 'canceled_before_delivery');
      if (!laterCanceled) r.state = 'pending';
    }
    // compact 不排空的 timer 动作登记为未确认。
    for (const item of timerQueue) {
      if (!receipts.some(r => r.action === shortName(item.action))) {
        receipt(item.action, 'not_observed');
      }
    }
  }

  return {
    host: host.name,
    scenario,
    trace,
    receipts,
    diagnostics,
    result: {
      returned: state.returned,
      canceled: state.canceled,
      failed: state.failed,
      turns: turn,
    },
  };
}
