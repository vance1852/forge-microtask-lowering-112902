import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.mjs';
import { loadHosts, DEFAULT_REGISTRY } from '../src/hosts.mjs';
import { reconcile, reconcileRecords } from '../src/reconcile.mjs';
import { enumerateScenarios } from '../src/equivalence.mjs';

async function fixtureProgram() {
  return parse(await readFile('fixtures/program.txt', 'utf8'));
}

const runScenarios = {
  r1: { outcomes: { score: 'ok' }, cancel: [{ target: 'draft', afterTurn: 0 }] },
  r2: { outcomes: { score: 'ok' }, cancel: [{ target: 'draft', afterTurn: 0 }] },
};

test('fixtures 的全部回执都能归因到合法执行，且定位到源步骤', async () => {
  const program = await fixtureProgram();
  const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
  const hosts = loadHosts();
  const scenarios = enumerateScenarios(program, { includeCancel: true });
  const report = reconcileRecords(program, records, {
    hosts,
    scenarios,
    registry: DEFAULT_REGISTRY,
    runScenarios,
  });
  assert.equal(report.counts.orphan, 0);
  assert.equal(report.counts.attributed, 4);
  // 撤销归因到 on-cancel 步骤（id 3），未确认的 show 归因到微任务。
  const undoAttribution = report.attributed.find(a => a.event.action === 'undo');
  assert.equal(undoAttribution.attributedTo.sourceExecution.stepId, 3);
  const showAttribution = report.attributed.find(a => a.event.action === 'show');
  assert.equal(showAttribution.attributedTo.state, 'not_observed');
});

test('前台声称脚本不会做的动作 -> orphan', async () => {
  const program = await fixtureProgram();
  const report = reconcile(
    program,
    { sent: [{ host: 'native', run: 'rX', action: 'delete-account' }] },
    { hosts: loadHosts(), scenarios: [{}], registry: DEFAULT_REGISTRY },
  );
  assert.equal(report.counts.orphan, 1);
  assert.equal(report.ok, false);
});

test('r1 预览被观察但前台未确认 show -> missing', async () => {
  const program = await fixtureProgram();
  // 只回报 undo，不回报 show 的已观察确认。
  const report = reconcile(
    program,
    { sent: [{ host: 'native', run: 'r1', action: 'undo' }] },
    {
      hosts: loadHosts(),
      scenarios: [runScenarios.r1],
      registry: DEFAULT_REGISTRY,
      runScenarios,
    },
  );
  assert.ok(report.missing.some(m => m.host === 'native' && m.actionType === 'show'));
});

test('完整且正确的前台记录对账通过', async () => {
  const program = await fixtureProgram();
  const report = reconcile(
    program,
    {
      sent: [
        { host: 'native', run: 'r1', action: 'show' },
        { host: 'native', run: 'r1', action: 'undo' },
      ],
      revoked: [],
      unconfirmed: [],
    },
    {
      hosts: loadHosts(),
      scenarios: [runScenarios.r1],
      registry: DEFAULT_REGISTRY,
      runScenarios,
    },
  );
  assert.equal(report.counts.orphan, 0);
  assert.equal(report.missing.length, 0);
  assert.equal(report.ok, true);
});
