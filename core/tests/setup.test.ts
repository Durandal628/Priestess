import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CharacterAgent } from "../src/agent/agent.ts";
import { FakeLLM } from "../src/agent/llm.ts";
import { ConfigError, parseConfig } from "../src/config.ts";
import { loadContract } from "../src/contracts.ts";
import { NotBuiltError } from "../src/errors.ts";
import { loadPersona, PersonaError } from "../src/persona.ts";
import { UNBUILT } from "../src/status.ts";
import { config, event, readJson, ROOT } from "./helpers.ts";

const PERSONA = new URL("persona", ROOT).pathname;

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
});

test("every contract loads", () => {
  for (const name of ["event", "tool_call", "task_result", "tts_request", "game_control", "config", "persona"] as const) {
    loadContract(name);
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
