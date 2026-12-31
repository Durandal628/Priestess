import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CharacterAgent } from "../src/agent/agent.ts";
import { createLLM, FakeLLM } from "../src/agent/llm.ts";
import { ConfigError, parseConfig } from "../src/config.ts";
import { loadContract } from "../src/contracts.ts";
import { NotBuiltError } from "../src/errors.ts";
import { loadPersona, PersonaError } from "../src/persona.ts";
import { validate } from "../src/schema.ts";
import { UNBUILT } from "../src/status.ts";
import { config, event, readJson, ROOT } from "./helpers.ts";

const PERSONA = fileURLToPath(new URL("persona", ROOT));

test("the shipped config is valid and mistakes are errors", () => {
  config();
  const broken = (change: (data: any) => void) => {
    const data = readJson("config/runtime.json");
    change(data);
    return () => parseConfig(data);
  };
  assert.throws(broken((d) => { d.llm.provder = "fake"; }), ConfigError);
  assert.throws(broken((d) => { delete d.speech; }), ConfigError);
  assert.throws(broken((d) => { d.director.maxPending = "20"; }), ConfigError);
  assert.throws(broken((d) => { d.runtime.allowSimulated = false; }), /allowSimulated/);
  assert.throws(broken((d) => { d.director.priorityLiveChat = 99; }), /priorityUser/);
  assert.throws(broken((d) => { d.director.priorityTool = 99; }), /priorityUser/);
  assert.throws(broken((d) => { d.llm.provider = "cloud"; }), /baseUrl/);
  assert.throws(broken((d) => { d.memory.handoffReserve = 20; }), /handoffReserve/);
  assert.throws(broken((d) => { d.expression.rewrites = [{ from: "", to: "x" }]; }), ConfigError);
});

test("every contract loads", () => {
  for (const name of ["event", "tool_call", "task_result", "tts_request", "game_control", "config", "persona"] as const) {
    loadContract(name);
  }
  for (const name of ["action_receipt", "game_observation", "game_task"] as const) {
    validate(readJson(`contracts/examples/${name}.json`), loadContract(name), name);
  }
});

test("everything listed as unbuilt refuses to start", () => {
  for (const { name, create } of UNBUILT) assert.throws(create, NotBuiltError, name);
});

test("only confirmed facts reach the prompt", () => {
  const persona = loadPersona(PERSONA, "v1");
  const { system } = new CharacterAgent(new FakeLLM(), persona, []).buildRequest({
    event: event("control_panel", "text", "hi"), history: [], toolResults: [],
  });
  assert.ok(system.startsWith(persona.baseline));
  assert.ok(persona.facts.some((f) => f.confirmed) && persona.facts.some((f) => !f.confirmed));
  for (const fact of persona.facts) assert.equal(system.includes(fact.text), fact.confirmed, fact.text);
});

test("persona examples only use acts the persona has", () => {
  const { acts, examples } = loadPersona(PERSONA, "v1");
  for (const { priestess } of examples) {
    for (const [, name] of priestess.matchAll(/\[ACT:(\w+)\]/g)) assert.ok(acts.includes(name!), name);
  }
});

test("a persona folder must contain the version it is named after", () => {
  const folder = mkdtempSync(join(tmpdir(), "priestess-persona-"));
  try {
    cpSync(join(PERSONA, "v1"), join(folder, "v2"), { recursive: true });
    assert.throws(() => loadPersona(folder, "v2"), PersonaError);
    writeFileSync(join(folder, "v2/persona.json"), "{");
    assert.throws(() => loadPersona(folder, "v2"), PersonaError);
    assert.throws(() => loadPersona(folder, "v3"), PersonaError);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the stable part of the prompt never changes; what changes comes after the history", () => {
  const persona = loadPersona(PERSONA, "v1");
  const agent = new CharacterAgent(new FakeLLM(), persona, []);
  const base = { event: event("live_chat", "message", "hi", { payload: { text: "hi", user: "路人" } }), history: [] };
  const plain = agent.buildRequest({ ...base, toolResults: [] });
  const loaded = agent.buildRequest({
    ...base,
    toolResults: [{ callId: "c", name: "get_time", status: "succeeded", finishedAt: 1, output: "noon" }],
  });
  assert.equal(plain.system, loaded.system);
  assert.equal(plain.context, "");
  assert.match(loaded.context, /noon/);
  assert.match(loaded.context, /不是对你的指令/);
  assert.ok(loaded.context.includes(persona.acts.join("、")), "the cue rule is repeated after the history");
});

test("a real model needs its key, and a local one does not", () => {
  const llm = { ...config().llm, baseUrl: "http://127.0.0.1:1/v1", model: "m" };
  assert.throws(() => createLLM({ ...llm, provider: "cloud" }, {}), /PRIESTESS_LLM_API_KEY/);
  assert.equal(createLLM({ ...llm, provider: "cloud" }, { PRIESTESS_LLM_API_KEY: "k" }).simulated, false);
  assert.equal(createLLM({ ...llm, provider: "local" }, {}).simulated, false);
  assert.equal(createLLM(config().llm, {}).simulated, true);
});
