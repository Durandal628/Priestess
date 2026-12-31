import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ACTS, Motion, type Pose } from "../src/motion.ts";
import { loadPersona } from "../src/persona.ts";
import { ROOT } from "./helpers.ts";

const FRAME = 1000 / 60;

function seeded(seed = 7): () => number {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

function run(motion: Motion, ms: number, each: (pose: Pose, at: number) => void = () => {}): Pose {
  let pose = motion.advance(0);
  for (let at = 0; at < ms; at += FRAME) each(pose = motion.advance(FRAME), at);
  return pose;
}

test("the head never jumps, however commands pile up", () => {
  const motion = new Motion(seeded());
  const random = seeded(3);
  const names = [...ACTS];
  let last = run(motion, 1000);
  let lastStep = [0, 0, 0];
  let nextAt = 0;
  run(motion, 60_000, (pose, at) => {
    const step = [pose.angleX - last.angleX, pose.angleY - last.angleY, pose.angleZ - last.angleZ];
    step.forEach((s, i) => {
      assert.ok(Math.abs(s) < 4, `moved ${s} degrees in one frame at ${at}`);
      const atLimit = Math.abs([pose.angleX, pose.angleY, pose.angleZ][i]!) === 30;
      if (!atLimit) assert.ok(Math.abs(s - lastStep[i]!) < 2.5, `speed jumped by ${s - lastStep[i]!} at ${at}`);
    });
    last = pose;
    lastStep = step;
    if (at < nextAt) return;
    if (random() < 0.15) motion.reset();
    else motion.act(names[Math.floor(random() * names.length)]!);
    nextAt = at + random() * 900;
  });
});

test("left alone she keeps moving and does not repeat herself", () => {
  const motion = new Motion(seeded());
  const xs: number[] = [];
  let still = 0;
  let longest = 0;
  let blinks = 0;
  let last = run(motion, 1000);
  run(motion, 60_000, (pose) => {
    xs.push(pose.angleX);
    still = Math.abs(pose.angleX - last.angleX) + Math.abs(pose.angleZ - last.angleZ) < 0.002 ? still + 1 : 0;
    longest = Math.max(longest, still);
    if (pose.eyesOpen < 0.1 && last.eyesOpen >= 0.1) blinks++;
    last = pose;
  });
  assert.ok(longest < 30, "never frozen for half a second");
  assert.ok(Math.max(...xs) - Math.min(...xs) > 20, "she looks around");
  assert.ok(blinks > 8 && blinks < 40, `${blinks} blinks`);
});

test("a posture lasts until the next one; a gesture passes", () => {
  const motion = new Motion(() => 0.5);
  motion.act("look_away");
  assert.ok(run(motion, 3000).angleX > 18);
  assert.ok(run(motion, 20_000).angleX > 18, "still looking away");
  motion.act("neutral");
  assert.ok(Math.abs(run(motion, 3000).angleX) < 8);
  let lowest = 0;
  motion.act("nod");
  run(motion, 1200, (pose) => { lowest = Math.min(lowest, pose.angleY); });
  assert.ok(lowest < -6, "she nodded");
  assert.ok(Math.abs(run(motion, 1500).angleY) < 4, "and came back");
  assert.equal(motion.act("backflip"), false);
});

test("the mouth moves only while she speaks, and an interruption closes it", () => {
  const motion = new Motion(seeded());
  assert.equal(run(motion, 1000).mouthOpen, 0);
  let widest = 0;
  motion.speak(1500);
  run(motion, 1500, (pose) => { widest = Math.max(widest, pose.mouthOpen); });
  assert.ok(widest > 0.5);
  assert.ok(run(motion, 400).mouthOpen < 0.02);
  motion.speak(60_000);
  run(motion, 1000);
  motion.reset();
  assert.ok(run(motion, 400).mouthOpen < 0.02);
});

test("she has a movement for every act the persona can write", () => {
  for (const name of loadPersona(fileURLToPath(new URL("persona", ROOT)), "v1").acts) assert.ok(ACTS.has(name), name);
});
