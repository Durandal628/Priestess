import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { EventIngress, InvalidEvent, parseEvent, type Event } from "../src/events.ts";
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
