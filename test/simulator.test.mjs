import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.mjs';
import { loadHosts, DEFAULT_REGISTRY } from '../src/hosts.mjs';
import { simulate } from '../src/simulator.mjs';

const hosts = loadHosts();
const cancelScenario = { outcomes: { score: 'ok' }, cancel: [{ target: 'draft', afterTurn: 0 }] };

async function fixtureProgram() {
  return parse(await readFile('fixtures/program.txt', 'utf8'));
}

test('native 宿主精确复现参考轨迹 r1', async () => {
  const program = await fixtureProgram();
  const run = simulate(program, hosts.native, cancelScenario, DEFAULT_REGISTRY);
  assert.deepEqual(run.trace, [
    'queued:draft',
    'sent:draft',
    'observed:draft',
    'cancel',
    'sent:draft',
    'observed:draft',
    'cleanup',
  ]);
  assert.ok(run.receipts.some(r => r.actionType === 'undo' && r.state === 'observed'));
  assert.equal(run.result.canceled, true);
});

test('compact 宿主精确复现参考轨迹 r2（预览未送达）', async () => {
  const program = await fixtureProgram();
  const run = simulate(program, hosts.compact, cancelScenario, DEFAULT_REGISTRY);
  assert.deepEqual(run.trace, ['queued:draft', 'cancel', 'sent:draft', 'cleanup']);
  // 预览从未 observed，撤销在送出前被取消。
  assert.ok(!run.trace.includes('observed:draft'));
  assert.ok(run.receipts.some(r => r.actionType === 'show' && r.state === 'not_observed'));
  assert.ok(run.receipts.some(r => r.actionType === 'undo' && r.state === 'canceled_before_delivery'));
});

test('无取消时 native 观察到预览并正常结算', async () => {
  const program = await fixtureProgram();
  const run = simulate(program, hosts.native, { outcomes: { score: 'ok' } }, DEFAULT_REGISTRY);
  assert.deepEqual(run.trace, ['queued:draft', 'sent:draft', 'observed:draft', 'settle:score']);
  assert.equal(run.result.canceled, false);
});

test('错误分支在作业失败时 emit retry', async () => {
  const program = await fixtureProgram();
  const run = simulate(program, hosts.native, { outcomes: { score: 'error' } }, DEFAULT_REGISTRY);
  assert.ok(run.trace.includes('error:score'));
  assert.ok(run.trace.includes('sent:retry'));
  assert.ok(run.trace.includes('observed:retry'));
  assert.equal(run.result.failed, 'score');
});

test('compact 不排空 timer，定时器动作留为未确认', () => {
  const program = parse('workflow w { timer ping \n await score }');
  const run = simulate(program, hosts.compact, { outcomes: { score: 'ok' } }, DEFAULT_REGISTRY);
  assert.ok(run.receipts.some(r => r.action === 'ping' && r.state === 'not_observed'));
});

test('native 排空 timer 并产生观察', () => {
  const program = parse('workflow w { timer ping \n await score }');
  const run = simulate(program, hosts.native, { outcomes: { score: 'ok' } }, DEFAULT_REGISTRY);
  assert.ok(run.trace.includes('timer:ping'));
  assert.ok(run.receipts.some(r => r.action === 'ping' && r.state === 'observed'));
});

test('清理超过有界完成界时给出诊断', () => {
  const program = parse(`workflow w {
  microtask show draft
  await score
  on cancel undo draft; cleanup; cleanup; cleanup bounded within 1
}`);
  const run = simulate(program, hosts.native, cancelScenario, DEFAULT_REGISTRY);
  assert.ok(run.diagnostics.some(d => d.code === 'CLEANUP_UNBOUNDED'));
});

test('deferred 宿主把停留 sent 的动作在运行末落成 pending', () => {
  const program = parse('workflow w { microtask show draft \n await score }');
  const run = simulate(program, hosts.compact, { outcomes: { score: 'ok' } }, DEFAULT_REGISTRY);
  assert.ok(run.receipts.some(r => r.action === 'draft' && r.state === 'pending'));
});

test('verbose 场景才记录本地 prepare 痕迹', async () => {
  const program = await fixtureProgram();
  const quiet = simulate(program, hosts.native, { outcomes: { score: 'ok' } }, DEFAULT_REGISTRY);
  const verbose = simulate(
    program,
    hosts.native,
    { outcomes: { score: 'ok' }, verbose: true },
    DEFAULT_REGISTRY,
  );
  assert.ok(!quiet.trace.some(t => t.startsWith('local:')));
  assert.ok(verbose.trace.includes('local:input'));
});
