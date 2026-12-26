import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config.ts";
import { loadContract } from "../src/contracts.ts";
import { loadPersona, PersonaError } from "../src/persona.ts";
import { validate } from "../src/schema.ts";

const PERSONA = new URL("../../../characters/priestess", import.meta.url).pathname;
const SHIPPED_CONFIG = new URL("../../priestess-airi-adapter/config/runtime.json", import.meta.url);

function readJson(url: URL): any {
  return JSON.parse(readFileSync(url, "utf8"));
}

test("the shipped config is valid and mistakes are errors", () => {
  parseConfig(readJson(SHIPPED_CONFIG));
  const broken = (change: (data: any) => void) => {
    const data = readJson(SHIPPED_CONFIG);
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
    validate(readJson(new URL(`../schemas/examples/${name}.json`, import.meta.url)), loadContract(name), name);
  }
});

test("persona examples only use acts the persona has", () => {
  const { acts, examples } = loadPersona(PERSONA, "v1");
  for (const { priestess } of examples) {
    for (const [, name] of priestess.matchAll(/\[ACT:(\w+)\]/g)) assert.ok(acts.includes(name!), name!);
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
