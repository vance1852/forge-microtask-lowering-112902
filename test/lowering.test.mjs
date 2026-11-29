import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.mjs';
import { loadHosts, DEFAULT_REGISTRY } from '../src/hosts.mjs';
import { lower, fusionGroups, cannotInterchange, conflictEdges } from '../src/lowering.mjs';

const hosts = loadHosts();

test('相邻且互不影响的数据准备在 compact 上合并', () => {
  const program = parse(`workflow w {
  prepare alpha
  prepare beta
  microtask show draft
  await score
}`);
  const plan = lower(program, hosts.compact, DEFAULT_REGISTRY);
  assert.equal(plan.fusionReport.fused.length, 1);
  assert.deepEqual(plan.fusionReport.fused[0].members.map(m => m.name), ['alpha', 'beta']);
  // 两个准备步骤落在同一个 turn。
  const prepareTurn = plan.turns.find(t => t.entries.some(e => e.fused));
  assert.equal(prepareTurn.entries.length, 2);
});

test('native 关闭 combine，准备步骤不合并', () => {
  const program = parse('workflow w { prepare alpha \n prepare beta \n await score }');
  const plan = lower(program, hosts.native, DEFAULT_REGISTRY);
  assert.equal(plan.fusionReport.fused.length, 0);
  const prepareTurns = plan.turns.filter(t => t.entries.every(e => e.kind === 'prepare'));
  assert.equal(prepareTurns.length, 2);
});

test('微任务与撤销之间给出 cancel-visibility 冲突及两个源位置', () => {
  const program = parse(`workflow w {
  microtask show draft
  on cancel undo draft; cleanup
}`);
  const micro = program.steps.find(s => s.kind === 'microtask');
  const onCancel = program.steps.find(s => s.kind === 'on-cancel');
  const conflict = cannotInterchange(micro, onCancel, DEFAULT_REGISTRY);
  assert.equal(conflict.reason, 'cancel-visibility');
  assert.equal(conflict.firstStep, micro.id);
  assert.equal(conflict.secondStep, onCancel.id);
  // detail 回指微任务的真实源位置（行:列）。
  assert.ok(conflict.detail.includes(`${micro.loc.line}:${micro.loc.col}`));
});

test('await 是轮次边界，不能与其它步骤互换', () => {
  const program = parse('workflow w { prepare a \n await score }');
  const [prep, awaitStep] = program.steps;
  assert.equal(cannotInterchange(prep, awaitStep, DEFAULT_REGISTRY).reason, 'turn-boundary');
});

test('两个前台动作固定可见先后', () => {
  const program = parse('workflow w { microtask show a \n microtask show b }');
  const [a, b] = program.steps;
  assert.equal(cannotInterchange(a, b, DEFAULT_REGISTRY).reason, 'foreground-order');
});

test('冲突边集合覆盖样例规程的关键顺序约束', () => {
  const program = parse(`workflow preview {
 prepare input
 microtask show draft
 await score
 on cancel undo draft; cleanup
 on error emit retry
}`);
  const reasons = new Set(conflictEdges(program, DEFAULT_REGISTRY).map(e => e.reason));
  assert.ok(reasons.has('cancel-visibility'));
  assert.ok(reasons.has('turn-boundary'));
  assert.ok(reasons.has('cancel-order'));
  assert.ok(reasons.has('error-order'));
});

test('观察窗口区分 inline 与 deferred 宿主', () => {
  const program = parse('workflow w { microtask show draft \n await score }');
  const nativePlan = lower(program, hosts.native, DEFAULT_REGISTRY);
  const compactPlan = lower(program, hosts.compact, DEFAULT_REGISTRY);
  const nativeWindow = nativePlan.turns[0].observationWindows[0];
  const compactWindow = compactPlan.turns[0].observationWindows[0];
  assert.ok(nativeWindow.after.includes('observed:draft'));
  assert.ok(!compactWindow.after.includes('observed:draft'));
  assert.ok(compactWindow.before.some(x => x.includes('推迟')));
});

test('纯本地准备不形成融合组屏障之外的冲突', () => {
  const program = parse('workflow w { prepare a \n prepare b \n prepare c }');
  const groups = fusionGroups(program, DEFAULT_REGISTRY);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.length, 3);
});
