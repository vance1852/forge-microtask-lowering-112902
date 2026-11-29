import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.mjs';
import { loadHosts, DEFAULT_REGISTRY } from '../src/hosts.mjs';
import { simulate } from '../src/simulator.mjs';
import {
  compareRuns,
  enumerateScenarios,
  verifyAcrossScenarios,
} from '../src/equivalence.mjs';

const hosts = loadHosts();
const cancelScenario = { outcomes: { score: 'ok' }, cancel: [{ target: 'draft', afterTurn: 0 }] };

async function fixtureProgram() {
  return parse(await readFile('fixtures/program.txt', 'utf8'));
}

test('最终值一致但前台预览不同 -> 不等价并给可复跑 witness', async () => {
  const program = await fixtureProgram();
  const nativeRun = simulate(program, hosts.native, cancelScenario, DEFAULT_REGISTRY);
  const compactRun = simulate(program, hosts.compact, cancelScenario, DEFAULT_REGISTRY);
  const verdict = compareRuns(nativeRun, compactRun);

  assert.equal(verdict.resultEqual, true); // 都取消、都无返回值
  assert.equal(verdict.observedEqual, false); // 但前台观察不同
  assert.equal(verdict.equivalent, false);
  assert.ok(verdict.divergences.some(d => d.kind === 'observed-preview'));
  assert.deepEqual(verdict.witness.rerun.scenario, cancelScenario);
  assert.equal(verdict.witness.host, 'native');
});

test('无取消的正常结算在两宿主上观察等价', async () => {
  const program = await fixtureProgram();
  const scenario = { outcomes: { score: 'ok' } };
  const nativeRun = simulate(program, hosts.native, scenario, DEFAULT_REGISTRY);
  const compactRun = simulate(program, hosts.compact, scenario, DEFAULT_REGISTRY);
  // 两宿主都把 show 送达；区别只在 ack 时机，observed 集合一致（compact 末尾 pending）。
  // 这里前台序列确实因 ack 不同而不同，验证器应如实报告而非默认等价。
  const verdict = compareRuns(nativeRun, compactRun);
  assert.equal(verdict.resultEqual, true);
  assert.equal(verdict.foregroundEqual, false);
});

test('枚举场景覆盖 ok/error 与取消相对位置', async () => {
  const program = await fixtureProgram();
  const scenarios = enumerateScenarios(program, { includeCancel: true });
  assert.ok(scenarios.some(s => s.outcomes.score === 'error'));
  assert.ok(scenarios.some(s => s.cancel.length > 0));
  assert.ok(scenarios.some(s => s.cancel.length === 0));
});

test('跨场景核查在取消场景发现分歧', async () => {
  const program = await fixtureProgram();
  const scenarios = enumerateScenarios(program, { includeCancel: true });
  const report = verifyAcrossScenarios(
    scenario => simulate(program, hosts.native, scenario, DEFAULT_REGISTRY),
    scenario => simulate(program, hosts.compact, scenario, DEFAULT_REGISTRY),
    scenarios,
  );
  assert.equal(report.equivalent, false);
  assert.ok(report.findings.some(f => f.scenario.cancel.length > 0));
});

test('同一宿主两次相同执行完全等价', async () => {
  const program = await fixtureProgram();
  const a = simulate(program, hosts.native, cancelScenario, DEFAULT_REGISTRY);
  const b = simulate(program, hosts.native, cancelScenario, DEFAULT_REGISTRY);
  assert.equal(compareRuns(a, b).equivalent, true);
});
