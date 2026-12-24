import assert from "node:assert/strict";
import { test } from "node:test";
import { sleep } from "../src/async.ts";
import { segmentId, type Segment } from "../src/expression/segment.ts";
import { FakePlayer, FakeTTS, type Audio, type Player, type TTSEngine } from "../src/speech/audio.ts";
import { SpeechQueue, type Receipt } from "../src/speech/queue.ts";
import { RecordingStage, segment } from "./helpers.ts";

function setup(parts: { tts?: TTSEngine; player?: Player } = {}) {
  const receipts: Receipt[] = [];
  const stage = new RecordingStage();
  const queue = new SpeechQueue({
    tts: parts.tts ?? new FakeTTS(1), player: parts.player ?? new FakePlayer(), stage, prefetch: 2,
    emit: (r) => receipts.push(r),
  });
  const log = () => receipts.map((r) => `${r.kind} ${segmentId(r.segment)}`);
  return { queue, stage, receipts, log };
}

test("plays in order even when a later segment is synthesized first", async () => {
  const tts: TTSEngine = {
    simulated: true,
    async synthesize(text): Promise<Audio> {
      await sleep(text === "slow" ? 30 : 1);
      return { pcm: new Uint8Array(), sampleRate: 24_000, durationMs: 1 };
    },
  };
  const { queue, stage, log } = setup({ tts });
  queue.submit(segment(1, 0, "slow"));
  queue.submit(segment(1, 1, "fast"));
  await queue.settled();
  assert.deepEqual(log(), ["started 1-0", "finished 1-0", "started 1-1", "finished 1-1"]);
  assert.deepEqual(stage.log, ["slow", "fast"]);
});

test("interrupting stops the current segment and rejects the rest", async () => {
  const { queue, stage, receipts, log } = setup({ tts: new FakeTTS(50) });
  for (let i = 0; i < 3; i++) queue.submit(segment(1, i, "hello"));
  await sleep(100);
  queue.cancelThrough(1, "user_interrupt");
  queue.submit(segment(2, 0, "x"));
  await queue.settled();
  assert.deepEqual(log(), [
    "started 1-0", "rejected 1-1", "rejected 1-2", "interrupted 1-0", "started 2-0", "finished 2-0",
  ]);
  assert.deepEqual(stage.log, ["hello", "reset", "x"]);
  const interrupted = receipts.find((r) => r.kind === "interrupted")!;
  assert.equal(interrupted.reason, "user_interrupt");
  assert.ok(interrupted.playedFraction > 0.2 && interrupted.playedFraction < 0.9, `${interrupted.playedFraction}`);
});

test("late and out-of-order segments are rejected", async () => {
  const { queue, receipts } = setup();
  queue.cancelThrough(1, "stop");
  assert.equal(queue.submit(segment(1, 0, "late")), false);
  assert.equal(queue.submit(segment(2, 1, "ok")), true);
  assert.equal(queue.submit(segment(2, 0, "too late")), false);
  await queue.settled();
  assert.deepEqual(receipts.filter((r) => r.kind === "rejected").map((r) => r.reason), [
    "stale_generation", "out_of_order",
  ]);
});

test("a failed synthesis is rejected with no cue shown, and the next segment plays", async () => {
  const fake = new FakeTTS(1);
  const tts: TTSEngine = {
    simulated: true,
    synthesize: async (text) => {
      if (text === "bad") throw new Error("no voice");
      return fake.synthesize(text);
    },
  };
  const { queue, stage, log } = setup({ tts });
  queue.submit(segment(1, 0, "bad", "smile"));
  queue.submit(segment(1, 1, "good"));
  await queue.settled();
  assert.deepEqual(log(), ["rejected 1-0", "started 1-1", "finished 1-1"]);
  assert.deepEqual(stage.log, ["good"]);
});

test("a player failure after the start counts as interrupted", async () => {
  const player: Player = { simulated: true, play: async () => { throw new Error("device lost"); } };
  const { queue, log } = setup({ player });
  queue.submit(segment(1, 0, "hello"));
  await queue.settled();
  assert.deepEqual(log(), ["started 1-0", "interrupted 1-0"]);
});

test("engines that ignore the abort signal cannot block an interruption", async () => {
  const never = <T>() => new Promise<T>(() => {});
  for (const parts of [
    { tts: { simulated: true, synthesize: () => never<Audio>() } },
    { player: { simulated: true, play: () => never<void>() } },
  ]) {
    const { queue, receipts } = setup(parts);
    queue.submit(segment(1, 0, "hello"));
    await sleep(5);
    queue.cancelThrough(1, "stop");
    await queue.settled();
    assert.ok(queue.idle);
    assert.equal(receipts.filter((r) => r.kind !== "started").length, 1);
  }
});

test("every segment gets exactly one final receipt, whenever it is cancelled", async () => {
  await Promise.all(Array.from({ length: 40 }, async (_, ms) => {
    const { queue, receipts } = setup({ tts: new FakeTTS(2) });
    for (let i = 0; i < 4; i++) queue.submit(segment(1, i, "hello", "smile"));
    await sleep(ms);
    queue.cancelThrough(1, "stop");
    await queue.settled();
    for (let i = 0; i < 4; i++) {
      const kinds = receipts.filter((r) => r.segment.index === i).map((r) => r.kind).join(" ");
      assert.match(kinds, /^(rejected|started (finished|interrupted))$/, `segment ${i} cancelled after ${ms} ms`);
    }
  }));
});

test("cues run in order: lead-in, caption, then acts inside the sentence", async () => {
  const { queue, stage } = setup();
  const s: Segment = {
    generation: 1, index: 0,
    items: [
      { type: "act", name: "a" }, { type: "delay", ms: 1 }, { type: "act", name: "b" }, { type: "text", text: "one " },
      { type: "act", name: "c" }, { type: "text", text: "two" },
    ],
  };
  queue.submit(s);
  await queue.settled();
  assert.deepEqual(stage.log, ["act:a", "act:b", "one two", "act:c"]);
});

test("close leaves nothing running", async () => {
  const { queue, log } = setup({ tts: new FakeTTS(1000) });
  queue.submit(segment(1, 0, "hello"));
  await sleep(5);
  await queue.close();
  assert.deepEqual(log(), ["started 1-0", "interrupted 1-0"]);
  assert.equal(queue.submit(segment(2, 0, "x")), false);
});
