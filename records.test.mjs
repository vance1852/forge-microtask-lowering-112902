import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("两种时序有相似清理结果，实际观察序列不同。", async () => {
  const { records } = await readInput();
  assert.ok(records.traces[0].seq.includes("observed:show"));
  assert.ok(!records.traces[1].seq.includes("observed:show"));
  assert.notEqual(records.receipts[0].state,records.receipts[1].state);
  const seen=[];
  queueMicrotask(()=>seen.push("queue"));
  await Promise.resolve().then(()=>seen.push("promise"));
  assert.deepEqual(seen,["queue","promise"]);
});
