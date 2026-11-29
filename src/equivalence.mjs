// 观察等价核查。
//
// 两个执行“最终值一致但前台看到了不同预览”时，不能判为等价：
// 本模块同时比较返回值（result）与前台观察序列（observed: 痕迹 + 回执），
// 并在不等价时给出可复跑的 witness（宿主、场景、双方轨迹、分歧点）。

function observedEvents(run) {
  return run.trace.filter(evt => evt.startsWith('observed:'));
}

function foregroundSeq(run) {
  // 只取真正影响前台的痕迹：sent/observed/canceled/error。
  return run.trace.filter(evt =>
    evt.startsWith('sent:') ||
    evt.startsWith('observed:') ||
    evt.startsWith('canceled:') ||
    evt.startsWith('error:'),
  );
}

function sameResult(a, b) {
  return a.result.returned === b.result.returned
    && a.result.canceled === b.result.canceled
    && a.result.failed === b.result.failed;
}

// 比较同一宿主/场景下的两次执行（典型：源逐轮形式 vs 合并降低形式）。
export function compareRuns(sourceRun, loweredRun) {
  const resultEqual = sameResult(sourceRun, loweredRun);
  const observedEqual = JSON.stringify(observedEvents(sourceRun)) === JSON.stringify(observedEvents(loweredRun));
  const foregroundEqual = JSON.stringify(foregroundSeq(sourceRun)) === JSON.stringify(foregroundSeq(loweredRun));
  const receiptsEqual = JSON.stringify(sourceRun.receipts) === JSON.stringify(loweredRun.receipts);

  const divergences = [];
  if (!resultEqual) {
    divergences.push({
      kind: 'result',
      source: sourceRun.result,
      lowered: loweredRun.result,
    });
  }
  if (!foregroundEqual) {
    divergences.push({
      kind: 'foreground-sequence',
      source: foregroundSeq(sourceRun),
      lowered: foregroundSeq(loweredRun),
    });
  }
  if (!observedEqual) {
    divergences.push({
      kind: 'observed-preview',
      source: observedEvents(sourceRun),
      lowered: observedEvents(loweredRun),
    });
  }
  if (!receiptsEqual) {
    divergences.push({
      kind: 'receipts',
      source: sourceRun.receipts,
      lowered: loweredRun.receipts,
    });
  }

  const equivalent = resultEqual && observedEqual && foregroundEqual && receiptsEqual;
  return {
    equivalent,
    resultEqual,
    observedEqual,
    foregroundEqual,
    receiptsEqual,
    divergences,
    witness: equivalent ? null : {
      host: sourceRun.host,
      scenario: sourceRun.scenario,
      sourceTrace: sourceRun.trace,
      loweredTrace: loweredRun.trace,
      sourceResult: sourceRun.result,
      loweredResult: loweredRun.result,
      rerun: {
        host: sourceRun.host,
        scenario: sourceRun.scenario,
        note: '以相同 host 与 scenario 分别执行源形式与降低形式即可复跑该区别',
      },
    },
  };
}

// 在一组场景上比较源宿主（保守形式）与目标宿主（合并形式）。
export function verifyAcrossScenarios(sourceRunner, loweredRunner, scenarios) {
  const findings = [];
  let allEquivalent = true;
  for (const scenario of scenarios) {
    const sourceRun = sourceRunner(scenario);
    const loweredRun = loweredRunner(scenario);
    const verdict = compareRuns(sourceRun, loweredRun);
    if (!verdict.equivalent) {
      allEquivalent = false;
      findings.push({ scenario, ...verdict });
    }
  }
  return { equivalent: allEquivalent, findings, scenarioCount: scenarios.length };
}

// 枚举合法场景：对每个 await 作业给 ok/error，对取消给相对轮次位置。
export function enumerateScenarios(program, options = {}) {
  const awaits = program.steps.filter(s => s.kind === 'await');
  const cancelTargets = options.cancelTargets ?? program.steps
    .filter(s => s.kind === 'on-cancel')
    .flatMap(s => s.actions.filter(a => a.kind === 'undo').map(a => a.target));

  const scenarios = [];
  const outcomeChoices = awaits.flatMap(s => [
    { [s.name]: 'ok' },
    { [s.name]: 'error' },
  ]);

  // 笛卡尔积：作业结算组合。
  const outcomeSets = cartesian(awaits.map(s => ['ok', 'error'].map(v => ({ [s.name]: v }))))
    .map(parts => Object.assign({}, ...parts));

  for (const outcomes of outcomeSets) {
    scenarios.push({ outcomes, cancel: [] });
    if (cancelTargets.length > 0 && options.includeCancel) {
      for (const target of cancelTargets) {
        for (const afterTurn of awaits.map((_, idx) => idx)) {
          scenarios.push({
            outcomes,
            cancel: [{ target, afterTurn }],
          });
        }
      }
    }
  }
  return scenarios;
}

function cartesian(arrays) {
  if (arrays.length === 0) return [[]];
  const [head, ...rest] = arrays;
  const tail = cartesian(rest);
  return head.flatMap(h => tail.map(t => [h, ...t]));
}
