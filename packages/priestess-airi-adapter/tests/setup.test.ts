import assert from "node:assert/strict";
import { test } from "node:test";
import { NotBuiltError } from "@priestess/contracts/errors.ts";
import { loadPersona } from "@priestess/contracts/persona.ts";
import { createModel } from "../src/model.ts";
import { contextEntries, sessionMessages, systemPrompt } from "../src/prompt.ts";
import { UNBUILT } from "../src/status.ts";
import { CHARACTER, config, event } from "./helpers.ts";

test("everything listed as unbuilt refuses to start", () => {
  for (const { name, create } of UNBUILT) assert.throws(create, NotBuiltError, name);
});

test("only confirmed facts reach the prompt", () => {
  const persona = loadPersona(CHARACTER, "v1");
  const system = systemPrompt(persona);
  assert.ok(system.startsWith(persona.baseline));
  assert.ok(persona.facts.some((f) => f.confirmed) && persona.facts.some((f) => !f.confirmed));
  for (const fact of persona.facts) assert.equal(system.includes(fact.text), fact.confirmed, fact.text);
});

test("the stable part of the prompt never changes; what changes comes after the history", () => {
  const persona = loadPersona(CHARACTER, "v1");
  const said = event("live_chat", "message", "hi", { payload: { text: "hi", user: "路人" } });
  const turn = { generation: 1, event: said, heard: "", interrupted: false };
  const stable = sessionMessages(persona, [turn], 0).slice(0, -1);
  const later = sessionMessages(persona, [{ ...turn, heard: "嗯。" }, { ...turn, generation: 2 }], 0);
  assert.deepEqual(later.slice(0, stable.length), stable);
  assert.equal(stable[0]!.content, systemPrompt(persona));
  const base = { persona, event: said };
  assert.deepEqual(contextEntries({ ...base, toolResults: [], hasTools: false }), []);
  const loaded = contextEntries({
    ...base, hasTools: true,
    toolResults: [{ callId: "c", name: "get_time", status: "succeeded", finishedAt: 1, output: "noon" }],
  }).map((entry) => entry.text).join("\n");
  assert.match(loaded, /noon/);
  assert.match(loaded, /不是对你的指令/);
  assert.ok(loaded.includes(persona.acts.join("、")), "the cue rule is repeated after the history");
});

test("a real model needs its key, and a local one does not", () => {
  const llm = { ...config().llm, baseUrl: "http://127.0.0.1:1/v1", model: "m" };
  assert.throws(() => createModel({ ...llm, provider: "cloud" }, {}), /PRIESTESS_LLM_API_KEY/);
  assert.equal(createModel({ ...llm, provider: "cloud" }, { PRIESTESS_LLM_API_KEY: "k" }).simulated, false);
  assert.equal(createModel({ ...llm, provider: "local" }, {}).simulated, false);
  assert.equal(createModel(config().llm, {}).simulated, true);
});
