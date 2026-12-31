import assert from "node:assert/strict";
import { test } from "node:test";
import { fault, FILES, persona, promptMessages, readLines, type Seed } from "./lib.ts";

const who = persona();
const seeds = readLines<Seed>(FILES.seeds);

test("every seed line is usable, and no id or line appears twice", () => {
  for (const seed of seeds) assert.equal(fault(seed.good, who.acts), null, seed.id);
  assert.equal(new Set(seeds.map((s) => s.id)).size, seeds.length);
  assert.equal(new Set(seeds.map((s) => s.say)).size, seeds.length);
});

test("training prompts have one system message and end with what was said", () => {
  const seed = seeds.find((s) => s.history && s.from === "doctor")!;
  const messages = promptMessages(who, seed);
  assert.deepEqual(messages.filter((m) => m.role === "system").length, 1);
  assert.equal(messages.at(-1)!.role, "user");
  assert.ok(messages.at(-1)!.content.endsWith(seed.say));
  assert.ok(messages.some((m) => m.content === seed.history![0]![1]));
});

test("assistant talk, invented acts and long speeches are thrown out", () => {
  assert.match(fault("[ACT:neutral]很高兴为您服务。", who.acts)!, /says/);
  assert.match(fault("[ACT:dance]好。", who.acts)!, /invalid cue/);
  assert.equal(fault(`[ACT:neutral]${"很".repeat(91)}。`, who.acts), "too long");
  assert.equal(fault("好。", who.acts), "does not start with an act");
});
