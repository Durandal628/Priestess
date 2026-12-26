import assert from "node:assert/strict";
import { test } from "node:test";
import type { DirectorConfig } from "@priestess/contracts/config.ts";
import { Director } from "../src/director.ts";
import { config, event } from "./helpers.ts";

const director = (changes: Partial<DirectorConfig> = {}) => new Director(config({ director: changes }).director);
const typed = (text = "hello", time = 0) => event("control_panel", "text", text, { time });
const chat = (text = "hello", time = 0) => event("live_chat", "message", text, { time });
const notice = (text = "wave 2", time = 0) => event("game", "notice", text, { time });
const receipt = (kind: string, generation: number, segmentId: string) =>
  event("playback", kind, undefined, { payload: { generation, segmentId } });

const brief = (commands: ReturnType<Director["handle"]>) =>
  commands.map((c) => {
    if (c.type === "start_reply") return `start ${c.generation} ${c.request.event.payload["text"]}`;
    return c.type === "cancel_generation" ? `cancel ${c.generation} ${c.reason}` : `drop ${c.reason}`;
  });

test("floor, reply and playback are separate and overlap", () => {
  const d = director();
  assert.deepEqual(brief(d.handle(typed(), 0)), ["start 1 hello"]);
  assert.deepEqual(d.state, { floor: "priestess", reply: "streaming", playback: "idle" });
  d.segmentQueued(1, "1-0");
  d.handle(receipt("started", 1, "1-0"), 0);
  assert.deepEqual(d.state, { floor: "priestess", reply: "streaming", playback: "playing" });
  d.replyFinished(1, 0);
  assert.deepEqual(d.state, { floor: "priestess", reply: "idle", playback: "playing" });
  d.handle(receipt("finished", 1, "1-0"), 0);
  assert.deepEqual(d.state, { floor: "open", reply: "idle", playback: "idle" });
  assert.ok(d.idle);
});

test("waiting requests run by priority, then oldest first", () => {
  const d = director();
  d.handle(typed("active"), 0);
  for (const e of [chat("chat 1"), chat("chat 2"), notice("game")]) assert.deepEqual(d.handle(e, 0), []);
  assert.deepEqual(brief(d.replyFinished(1, 0)), ["start 2 game"]);
  assert.deepEqual(brief(d.replyFinished(2, 0)), ["start 3 chat 1"]);
  assert.deepEqual(brief(d.replyFinished(3, 0)), ["start 4 chat 2"]);
});

test("the user interrupts; chat and game do not", () => {
  const d = director();
  d.handle(chat("first"), 0);
  assert.deepEqual(d.handle(notice(), 0), []);
  assert.deepEqual(brief(d.handle(typed("wait"), 0)), ["cancel 1 user_interrupt", "start 2 wait"]);
});

test("speaking interrupts at once and holds the floor until the transcript", () => {
  const d = director();
  d.handle(typed(), 0);
  assert.deepEqual(brief(d.handle(event("mic", "speech_started"), 0)), ["cancel 1 user_interrupt"]);
  assert.equal(d.state.floor, "user");
  assert.deepEqual(d.handle(chat(), 0), [], "nobody talks over the user");
  assert.deepEqual(brief(d.handle(event("mic", "transcript_final", "listen"), 0)), ["start 2 listen"]);
});

test("noise neither interrupts nor gets an answer", () => {
  const d = director();
  d.handle(typed(), 0);
  assert.deepEqual(d.handle(event("mic", "speech_started", undefined, { confidence: 0.2 }), 0), []);
  assert.deepEqual(brief(d.handle(event("mic", "transcript_final", "uh", { confidence: 0.2 }), 0)), [
    "drop low_confidence",
  ]);
  assert.ok(d.isCurrent(1));
});

test("the floor returns when speech is aborted or no transcript arrives", () => {
  const d = director({ floorTimeoutMs: 1000 });
  d.handle(event("mic", "speech_started"), 0);
  d.handle(event("mic", "speech_aborted"), 1);
  assert.equal(d.state.floor, "open");
  d.handle(event("mic", "speech_started"), 0);
  d.handle(event("mic", "transcript_partial", "so"), 900);
  d.tick(1500);
  assert.equal(d.state.floor, "user", "a partial transcript extends the wait");
  d.tick(1900);
  assert.equal(d.state.floor, "open");
});

test("stop cancels the reply and everything waiting", () => {
  const d = director();
  d.handle(typed(), 0);
  d.handle(chat(), 0);
  assert.deepEqual(brief(d.handle(event("control_panel", "stop"), 0)), ["cancel 1 stop", "drop stop"]);
  assert.ok(d.idle);
});

test("late receipts and finishes from a cancelled generation change nothing", () => {
  const d = director();
  d.handle(typed("one"), 0);
  d.segmentQueued(1, "1-0");
  d.handle(typed("two"), 0);
  d.segmentQueued(2, "2-0");
  const before = d.state;
  d.handle(receipt("started", 1, "1-0"), 0);
  assert.deepEqual(d.state, before);
  d.handle(receipt("interrupted", 1, "1-0"), 0);
  assert.deepEqual(d.replyFinished(1, 0), []);
  assert.deepEqual(d.state, before);
  assert.ok(d.isCurrent(2) && !d.isCurrent(1));
});

test("a request that waited too long is dropped, not answered late", () => {
  const d = director({ ttlLiveChatMs: 1000 });
  d.handle(typed(), 0);
  d.handle(chat("old", 0), 0);
  d.handle(chat("new", 500), 500);
  assert.deepEqual(brief(d.tick(1000)), ["drop expired"]);
  assert.deepEqual(brief(d.replyFinished(1, 1200)), ["start 2 new"]);
  assert.deepEqual(brief(d.handle(chat("late", 0), 9000)), ["drop expired"], "late on arrival");
});

test("a full queue drops the least important, oldest request", () => {
  const d = director({ maxPending: 2 });
  d.handle(typed(), 0);
  d.handle(chat("older"), 0);
  d.handle(chat("newer"), 0);
  assert.deepEqual(brief(d.handle(notice("g"), 0)), ["drop queue_full"]);
  assert.deepEqual(brief(d.replyFinished(1, 0)), ["start 2 g"]);
  assert.deepEqual(brief(d.replyFinished(2, 0)), ["start 3 newer"]);
});

test("chat outside the length limits is dropped", () => {
  const d = director();
  assert.deepEqual(brief(d.handle(chat("a"), 0)), ["drop chat_length"]);
  assert.deepEqual(brief(d.handle(chat("a".repeat(201)), 0)), ["drop chat_length"]);
});

test("a tool result that arrives late gets a turn of its own, without interrupting", () => {
  const d = director();
  const result = (followUp: boolean) =>
    event("tool", "task_result", undefined, { payload: { callId: "c1", name: "slow", status: "succeeded", followUp } });
  assert.deepEqual(d.handle(result(false), 0), [], "a result handed to its own reply needs no turn");
  d.handle(chat("first"), 0);
  d.handle(chat("second"), 0);
  assert.deepEqual(d.handle(result(true), 0), []);
  const next = d.replyFinished(1, 0);
  assert.equal(next[0]!.type === "start_reply" && next[0]!.request.event.source, "tool");
});

test("a reply that has not begun to play by the deadline is cancelled silently", () => {
  const d = director({ startDeadlineMs: 1000 });
  d.handle(typed("one"), 0);
  assert.deepEqual(brief(d.tick(999)), []);
  assert.deepEqual(brief(d.tick(1000)), ["cancel 1 expired"]);
  assert.ok(d.idle);
  d.handle(typed("two", 2000), 2000);
  d.segmentQueued(2, "2-0");
  d.handle(receipt("started", 2, "2-0"), 2100);
  assert.deepEqual(brief(d.tick(9000)), [], "once she is audible the deadline no longer applies");
});

test("a correction interrupts like speech; other panel and machine events do not ask for a reply", () => {
  const d = director();
  d.handle(chat("first"), 0);
  for (const e of [
    event("control_panel", "take_over"), event("game", "observation"), event("game", "action_receipt"),
    event("runtime", "segment_blocked"),
  ]) {
    assert.deepEqual(d.handle(e, 0), []);
  }
  assert.deepEqual(brief(d.handle(event("control_panel", "correct", "不是这样"), 0)), [
    "cancel 1 user_interrupt", "start 2 不是这样",
  ]);
});
