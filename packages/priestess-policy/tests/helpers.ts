import { readFileSync } from "node:fs";
import { parseConfig, type Config } from "@priestess/contracts/config.ts";
import { createEvent, type Event } from "@priestess/experience/events.ts";

export const SHIPPED_CONFIG = new URL("../../priestess-airi-adapter/config/runtime.json", import.meta.url);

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
