import assert from "node:assert/strict";
import { test } from "node:test";
import { sleep } from "../src/async.ts";
import { checkSchema, SchemaError, validate } from "../src/schema.ts";
import { loadContract } from "../src/contracts.ts";
import { DuplicateCallId, ToolScheduler, type TaskResult, type Tool } from "../src/tools.ts";

const tool = (name: string, run: Tool["run"]): Tool => ({
  name, description: name, run,
  parameters: {
    type: "object", additionalProperties: false, required: ["n"],
    properties: { n: { type: "integer", minimum: 0, maximum: 9 }, note: { type: "string", maxLength: 3 } },
  },
});

function setup(...tools: Tool[]) {
  const results: TaskResult[] = [];
  const scheduler = new ToolScheduler(tools, { maxConcurrent: 2, timeoutMs: 40, onResult: (r) => results.push(r) });
  return { scheduler, results };
}
const call = (callId: string, name: string, args: Record<string, unknown> = { n: 1 }) => ({ callId, name, arguments: args });

test("a call returns a result with its callId, matching the contract", async () => {
  const { scheduler, results } = setup(tool("double", async ({ n }) => (n as number) * 2));
  const result = await scheduler.submit(call("a", "double", { n: 4 }));
  assert.equal(result.status, "succeeded");
  assert.equal(result.output, 8);
  assert.deepEqual(results, [result]);
  validate(result, loadContract("task_result"));
});

test("bad calls are rejected without running", async () => {
  let ran = 0;
  const { scheduler } = setup(tool("t", async () => ran++));
  const bad = [{}, { n: "1" }, { n: 1.5 }, { n: 10 }, { n: 1, extra: true }, { n: 1, note: "long" }];
  for (const [i, args] of bad.entries()) {
    assert.equal((await scheduler.submit(call(`bad-${i}`, "t", args))).status, "rejected", JSON.stringify(args));
  }
  assert.equal((await scheduler.submit(call("x", "missing"))).status, "rejected");
  assert.equal(ran, 0);
});

test("a callId can never be reused", async () => {
  const { scheduler, results } = setup(tool("t", async () => 1));
  await scheduler.submit(call("a", "t"));
  assert.throws(() => scheduler.submit(call("a", "t")), DuplicateCallId);
  assert.throws(() => scheduler.submit(call("", "t")), DuplicateCallId);
  assert.equal(results.length, 1);
});

test("failure, timeout and cancellation are different results", async () => {
  const { scheduler, results } = setup(
    tool("fail", async () => { throw new Error("broken"); }),
    tool("hang", () => new Promise(() => {})), // ignores its signal
  );
  assert.equal((await scheduler.submit(call("f", "fail"))).status, "failed");
  assert.equal((await scheduler.submit(call("t", "hang"))).status, "timed_out");
  const pending = scheduler.submit(call("c", "hang"));
  await sleep(1);
  assert.equal(scheduler.cancel("c"), true);
  assert.equal((await pending).status, "cancelled");
  assert.equal(scheduler.cancel("c"), false);
  assert.deepEqual(results.map((r) => r.callId), ["f", "t", "c"]);
  assert.ok(scheduler.idle);
});

test("runs at most maxConcurrent at once, and close cancels the rest", async () => {
  let running = 0, peak = 0;
  const { scheduler, results } = setup(tool("t", async (_, signal) => {
    peak = Math.max(peak, ++running);
    try { await sleep(5, signal); } finally { running--; }
  }));
  await Promise.all([1, 2, 3, 4, 5].map((n) => scheduler.submit(call(`${n}`, "t"))));
  assert.equal(peak, 2);
  for (const id of ["a", "b", "c"]) void scheduler.submit(call(id, "t"));
  await scheduler.close();
  assert.deepEqual(results.slice(5).map((r) => r.status), ["cancelled", "cancelled", "cancelled"]);
});

test("schemas with unsupported rules are refused instead of ignored", () => {
  assert.throws(() => checkSchema({ type: "string", pattern: "x" }), SchemaError);
  assert.throws(() => checkSchema({ type: "object", properties: {} }), SchemaError);
  assert.throws(() => checkSchema({ type: "object", additionalProperties: false, required: ["a"] }), SchemaError);
});
