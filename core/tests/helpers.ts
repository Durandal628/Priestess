import { readFileSync } from "node:fs";
import { parseConfig, type Config } from "../src/config.ts";
import { createEvent, type Event } from "../src/events.ts";
import type { Segment } from "../src/expression/segment.ts";
import type { Stage } from "../src/stage.ts";

export const ROOT = new URL("../../", import.meta.url);

export function readJson(path: string): any {
  return JSON.parse(readFileSync(new URL(path, ROOT), "utf8"));
}

/** The shipped config with some values replaced. */
export function config(changes: { [S in keyof Config]?: Partial<Config[S]> } = {}): Config {
  const data = readJson("config/runtime.json");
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

export class RecordingStage implements Stage {
  readonly log: string[] = [];
  act(name: string): void { this.log.push(`act:${name}`); }
  caption(text: string): void { this.log.push(text); }
  reset(): void { this.log.push("reset"); }
}
