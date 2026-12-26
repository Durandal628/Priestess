import { readFileSync } from "node:fs";
import { createEvent, type Event } from "../src/events.ts";

export function readExample(name: string): any {
  const url = new URL(`../../priestess-contracts/schemas/examples/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8"));
}

type EventFields = Partial<Pick<Event, "time" | "confidence" | "visibility" | "simulated" | "payload" | "eventId">>;

export function event(source: Event["source"], kind: string, text?: string, fields: EventFields = {}): Event {
  return createEvent({
    source, kind, time: 0, visibility: "private", simulated: true,
    ...(text === undefined ? {} : { payload: { text } }), ...fields,
  });
}
