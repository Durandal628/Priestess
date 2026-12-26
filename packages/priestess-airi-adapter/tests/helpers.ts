import { readFileSync } from "node:fs";
import { parseConfig, type Config } from "@priestess/contracts/config.ts";
import { createEvent, type Event } from "@priestess/experience/events.ts";
import type { Segment } from "../src/expression/segment.ts";

export const CHARACTER = new URL("../../../characters/priestess", import.meta.url).pathname;

export const SHIPPED_CONFIG = new URL("../config/runtime.json", import.meta.url);

export function readConfig(): any {
  return JSON.parse(readFileSync(SHIPPED_CONFIG, "utf8"));
}

export function config(changes: { [S in keyof Config]?: Partial<Config[S]> } = {}): Config {
  const data = readConfig();
  for (const [section, values] of Object.entries(changes)) Object.assign(data[section], values);
  return parseConfig(data);
}

type EventFields = Partial<Pick<Event, "time" | "confidence" | "visibility" | "simulated" | "payload" | "eventId">>;

export function event(source: Event["source"], kind: string, text?: string, fields: EventFields = {}): Event {
  return createEvent({
    source, kind, time: 0, visibility: "private", simulated: true,
    ...(text === undefined ? {} : { payload: { text } }), ...fields,
  });
}

export function segment(generation: number, index: number, text: string, act?: string): Segment {
  return { generation, index, items: [...(act ? [{ type: "act" as const, name: act }] : []), { type: "text", text }] };
}
