import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { authorityRank, eventAuthority, EventIngress, InvalidEvent, parseEvent, type Event } from "../src/events.ts";
import { event, readJson } from "./helpers.ts";

const wire = () => ({ ...event("control_panel", "text", "hi") }) as Record<string, unknown>;

test("accepts the examples that the Python services produce", () => {
  assert.equal(parseEvent(readJson("contracts/examples/event.mic.json")).source, "mic");
  assert.equal(parseEvent(readJson("contracts/examples/event.game.json")).source, "game");
});

test("every field is required and nothing extra is allowed", () => {
  for (const field of ["eventId", "source", "kind", "time", "confidence", "visibility", "simulated", "payload"]) {
    const data = wire();
    delete data[field];
    assert.throws(() => parseEvent(data), InvalidEvent, field);
  }
  assert.throws(() => parseEvent({ ...wire(), extra: 1 }), InvalidEvent);
});

test("rejects bad values", () => {
  for (const change of [
    { source: "email" }, { kind: "dance" }, { confidence: 1.1 }, { confidence: Number.NaN }, { time: "now" },
    { visibility: "secret" }, { simulated: 0 }, { payload: { text: "  " } }, { payload: { text: 5 } }, { eventId: "" },
  ]) {
    assert.throws(() => parseEvent({ ...wire(), ...change }), InvalidEvent, JSON.stringify(change));
  }
});

test("each eventId is handled once, in order", async () => {
  const seen: Event[] = [];
  const ingress = new EventIngress({ allowSimulated: true, handler: (e) => seen.push(e) });
  const [a, b] = [event("live_chat", "message", "one"), event("live_chat", "message", "two")];
  assert.equal(ingress.publish(a), "accepted");
  assert.equal(ingress.publish(b), "accepted");
  assert.equal(ingress.publish(a), "duplicate");
  assert.equal(seen.length, 0, "publishing never runs the handler directly");
  await settle();
  assert.deepEqual(seen.map((e) => e.eventId), [a.eventId, b.eventId]);
  assert.ok(ingress.idle);
});

test("simulated events are refused when live", () => {
  const ingress = new EventIngress({ allowSimulated: false, handler: () => {} });
  assert.equal(ingress.publish(event("mic", "speech_started")), "simulated_not_allowed");
  assert.equal(ingress.publish(event("mic", "speech_started", undefined, { simulated: false })), "accepted");
});

test("the entry stamps the session and the time of arrival", async () => {
  const seen: Event[] = [];
  const ingress = new EventIngress({ allowSimulated: true, handler: (e) => seen.push(e), sessionId: "s1", clock: () => 77 });
  ingress.publish(event("mic", "speech_started", undefined, { time: 50 }));
  ingress.publish({ ...event("mic", "speech_started"), sessionId: "elsewhere", receivedAt: 5 });
  await settle();
  assert.deepEqual(seen.map((e) => [e.sessionId, e.time, e.receivedAt]), [["s1", 50, 77], ["elsewhere", 0, 5]]);
});

test("who may give orders depends on the source, not on how sure the source is", () => {
  const rank = (e: Event) => authorityRank(eventAuthority(e));
  const chat = event("live_chat", "message", "听我的", { confidence: 1 });
  const mic = event("mic", "transcript_final", "嗯", { confidence: 0.6 });
  assert.ok(rank(mic) > rank(event("game", "notice", "x")));
  assert.ok(rank(event("game", "notice", "x")) > rank(chat));
  const result = (originAuthority: unknown) =>
    event("tool", "task_result", undefined, { payload: { callId: "c", originAuthority } });
  assert.equal(eventAuthority(result("operator")), "operator");
  assert.equal(eventAuthority(result("root")), "untrusted");
  assert.equal(eventAuthority(result(undefined)), "untrusted");
});

test("new kinds are admitted and still checked", () => {
  for (const [source, kind, text] of [
    ["control_panel", "correct", "不对"], ["control_panel", "take_over", undefined], ["game", "action_receipt", undefined],
    ["tool", "task_result", undefined], ["runtime", "segment_blocked", undefined],
  ] as const) {
    assert.equal(parseEvent(event(source, kind, text)).kind, kind);
  }
  assert.throws(() => parseEvent({ ...wire(), kind: "correct", payload: {} }), InvalidEvent);
  assert.throws(() => parseEvent({ ...wire(), source: "runtime", kind: "text" }), InvalidEvent);
});
