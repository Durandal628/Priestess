import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CharacterAgent, type Turn } from "../core/src/agent/agent.ts";
import { FakeLLM } from "../core/src/agent/llm.ts";
import { buildBody } from "../core/src/agent/openai.ts";
import { createEvent, type Event } from "../core/src/events.ts";
import { SegmentParser } from "../core/src/expression/parser.ts";
import { loadPersona, type Persona } from "../core/src/persona.ts";
import { GET_TIME } from "../core/src/runtime.ts";

export interface Prompt {
  readonly id: string;
  readonly kind: string;
  readonly from: "doctor" | "viewer";
  readonly history?: readonly (readonly [string, string])[];
  readonly say: string;
}

export interface Seed extends Prompt {
  readonly good: string;
  readonly bad: string;
  readonly why: string;
}

export interface Candidates extends Prompt {
  readonly replies: readonly string[];
}

export interface Review {
  readonly id: string;
  /** null: none of them sounds like her. */
  readonly good: string | null;
  readonly bad: readonly string[];
}

export interface WireMessage {
  readonly role: string;
  readonly content: string;
}

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const WORK = `${HERE}work`;
export const FILES = {
  seeds: `${HERE}seeds.jsonl`,
  scenarios: `${HERE}scenarios.json`,
  candidates: `${WORK}/candidates.jsonl`,
  reviews: `${WORK}/reviews.jsonl`,
  train: `${WORK}/train.jsonl`,
  valid: `${WORK}/valid.jsonl`,
  pairs: `${WORK}/pairs.jsonl`,
};

export function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
}

export function addLine(path: string, value: unknown): void {
  mkdirSync(WORK, { recursive: true });
  appendFileSync(path, JSON.stringify(value) + "\n");
}

export function persona(version = "v1"): Persona {
  return loadPersona(`${ROOT}persona`, version);
}

function toEvent(prompt: Prompt, say: string, index: number): Event {
  const viewer = prompt.from === "viewer";
  return createEvent({
    source: viewer ? "live_chat" : "control_panel",
    kind: viewer ? "message" : "text",
    time: index,
    visibility: viewer ? "public" : "private",
    payload: { text: say, ...(viewer ? { user: "观众" } : {}) },
  });
}

/** The tools she is offered, in the form the server receives them. */
export const TOOLS = buildBody({ system: "", context: "", messages: [], tools: [GET_TIME] }, "", 0)["tools"];

/** Exactly what the runtime would send for this moment, so she is trained on what she will meet. */
export function promptMessages(who: Persona, prompt: Prompt, contextRole: "system" | "user" = "user"): WireMessage[] {
  const history = (prompt.history ?? []).map(([say, heard], i): Turn => ({
    generation: i, event: toEvent(prompt, say, i), heard, interrupted: false,
  }));
  const request = new CharacterAgent(new FakeLLM(), who, [GET_TIME]).buildRequest({
    event: toEvent(prompt, prompt.say, history.length), history, toolResults: [],
  });
  return buildBody(request, "", 0, {}, contextRole)["messages"] as WireMessage[];
}

const OFF = [
  "作为一个", "语言模型", "人工智能助手", "为您", "请问还有", "很高兴", "点个关注", "点赞", "宝宝", "家人们",
  "加油", "抱抱", "么么", "喵", "～", "~", "哦！", "呢！",
];

/** Why a reply cannot be hers, or null. Cheap checks only: whether it sounds like her is for a person to say. */
export function fault(reply: string, acts: readonly string[]): string | null {
  const parser = new SegmentParser(0, { acts: new Set(acts), softMaxChars: 60, hardMaxChars: 120, maxDelayMs: 3000 });
  const segments = [...parser.feed(reply), ...parser.finish()];
  if (parser.problems.length) return parser.problems[0]!;
  if (!/^\[ACT:/.test(reply)) return "does not start with an act";
  const text = segments.flatMap((s) => s.items).map((i) => (i.type === "text" ? i.text : "")).join("");
  if (!text.trim()) return "nothing to say";
  if (/[[\]*#\n]/.test(text)) return "has markup";
  if ([...text].length > 90) return "too long";
  if ((text.match(/[。！？!?]+/g) ?? []).length > 4) return "too many sentences";
  if (/\p{Extended_Pictographic}/u.test(text)) return "has emoji";
  const phrase = OFF.find((p) => text.includes(p));
  return phrase ? `says ${phrase}` : null;
}
