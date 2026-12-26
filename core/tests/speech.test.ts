import assert from "node:assert/strict";
import { test } from "node:test";
import { sleep } from "../src/async.ts";
import { segmentId, type Segment } from "../src/expression/segment.ts";
import { FakePlayer, FakeTTS, type Audio, type Player, type TTSEngine } from "../src/speech/audio.ts";
import { SpeechQueue, type Receipt, type SpeechLimits } from "../src/speech/queue.ts";
import { RecordingStage, segment } from "./helpers.ts";

function setup(parts: { tts?: TTSEngine; player?: Player; limits?: Partial<SpeechLimits> } = {}) {
  const receipts: Receipt[] = [];
  const stage = new RecordingStage();
  const queue = new SpeechQueue({
    tts: parts.tts ?? new FakeTTS(1), player: parts.player ?? new FakePlayer(), stage, prefetch: 2,
    emit: (r) => receipts.push(r), ...(parts.limits ? { limits: parts.limits } : {}),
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

const reasons = (receipts: Receipt[]) => receipts.map((r) => `${r.kind} ${segmentId(r.segment)} ${r.reason ?? ""}`.trim());

test("a synthesis that never returns is given up, with the rest of that reply", async () => {
  const fake = new FakeTTS(1);
  const tts: TTSEngine = {
    simulated: true,
    synthesize: (text) => (text === "stuck" ? new Promise<Audio>(() => {}) : fake.synthesize(text)),
  };
  const { queue, stage, receipts } = setup({ tts, limits: { synthesisTimeoutMs: 20 } });
  queue.submit(segment(1, 0, "stuck", "smile"));
  queue.submit(segment(1, 1, "after"));
  await queue.settled();
  assert.equal(queue.submit(segment(1, 2, "later")), false);
  queue.submit(segment(2, 0, "next reply"));
  await queue.settled();
  assert.deepEqual(reasons(receipts), [
    "rejected 1-1 synthesis_timeout", "rejected 1-0 synthesis_timeout", "rejected 1-2 synthesis_timeout",
    "started 2-0", "finished 2-0",
  ]);
  assert.deepEqual(stage.log, ["next reply"]);
});

test("playback that overruns its audio is cut", async () => {
  const player: Player = { simulated: true, play: () => new Promise<void>(() => {}) };
  const { queue, stage, receipts } = setup({ player, limits: { playbackGraceMs: 10 } });
  queue.submit(segment(1, 0, "hello"));
  await queue.settled();
  assert.deepEqual(reasons(receipts), ["started 1-0", "interrupted 1-0 playback_timeout"]);
  assert.deepEqual(stage.log, ["hello", "reset"]);
});

test("after too long a silence the rest of the reply is dropped instead of resumed", async () => {
  const { queue, stage, receipts } = setup({ limits: { maxGapMs: 20 } });
  queue.submit(segment(1, 0, "first"));
  await queue.settled();
  await sleep(40);
  queue.submit(segment(1, 1, "too late"));
  queue.submit(segment(1, 2, "also late"));
  await queue.settled();
  queue.submit(segment(2, 0, "new reply"));
  await queue.settled();
  assert.deepEqual(reasons(receipts), [
    "started 1-0", "finished 1-0", "rejected 1-2 gap_exceeded", "rejected 1-1 gap_exceeded", "started 2-0", "finished 2-0",
  ]);
  assert.deepEqual(stage.log, ["first", "new reply"]);
});

test("a cue never comes before its sentence is announced, and the receipt says when sound began", async () => {
  const order: string[] = [];
  const stage = { act: (n: string) => order.push(`act:${n}`), caption: () => order.push("audio"), reset: () => {} };
  const receipts: Receipt[] = [];
  const queue = new SpeechQueue({
    tts: new FakeTTS(1), player: new FakePlayer(), stage, prefetch: 1, clock: () => 500,
    emit: (r) => { receipts.push(r); order.push(r.kind); },
  });
  queue.submit(segment(1, 0, "hello", "smile"));
  await queue.settled();
  assert.deepEqual(order, ["started", "act:smile", "audio", "finished"]);
  assert.deepEqual(receipts.map((r) => r.audioStartedAt), [null, 500]);
});
