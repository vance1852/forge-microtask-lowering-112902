import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.mjs';

test('解析样例规程并保留源位置与步骤编号', () => {
  const source = `
workflow preview {
 prepare input
 microtask show draft
 await score
 on cancel undo draft; cleanup
 on error emit retry
}`;
  const program = parse(source);
  assert.equal(program.name, 'preview');
  assert.deepEqual(program.steps.map(s => s.kind), [
    'prepare',
    'microtask',
    'await',
    'on-cancel',
    'on-error',
  ]);
  const micro = program.steps.find(s => s.kind === 'microtask');
  assert.equal(micro.name, 'show-draft');
  assert.equal(micro.loc.line, 4);
  const onCancel = program.steps.find(s => s.kind === 'on-cancel');
  assert.deepEqual(onCancel.actions.map(a => a.kind), ['undo', 'cleanup']);
});

test('支持有界完成声明 bounded within', () => {
  const program = parse(`workflow w {
  prepare a
  on cancel undo a; cleanup bounded within 3
}`);
  const cleanup = program.steps.find(s => s.kind === 'on-cancel').actions.find(a => a.kind === 'cleanup');
  assert.equal(cleanup.bound, 3);
});

test('支持 timer、return 与注释', () => {
  const program = parse(`workflow w { # header
  prepare a
  timer ping
  await score
  return result
}`);
  assert.ok(program.steps.some(s => s.kind === 'timer' && s.name === 'ping'));
  assert.ok(program.steps.some(s => s.kind === 'return' && s.name === 'result'));
});

test('非法界值抛语义错误', () => {
  assert.throws(
    () => parse('workflow w { on cancel cleanup bounded within 0 }'),
    err => err.code === 'ORCH_SEMANTIC',
  );
});

test('on 后只允许 cancel 或 error', () => {
  assert.throws(() => parse('workflow w { on foo bar }'), err => err.code === 'ORCH_PARSE');
});
