/** The one entry for everything that happens: mic, live chat, control panel, game and playback. */

import { randomUUID } from "node:crypto";
import { loadContract } from "./contracts.ts";
import { validate } from "./schema.ts";

export type Source = "mic" | "live_chat" | "control_panel" | "game" | "playback";

/** From most to least open. */
export const VISIBILITIES = ["public", "private", "internal"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export function visibilityRank(visibility: Visibility): number {
  return VISIBILITIES.indexOf(visibility);
}

export interface Event {
  readonly eventId: string;
  readonly source: Source;
  readonly kind: string;
  /** When it happened, in Unix milliseconds. */
  readonly time: number;
  readonly confidence: number;
  readonly visibility: Visibility;
  readonly simulated: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
}

const KINDS: Record<Source, readonly string[]> = {
  mic: ["speech_started", "transcript_partial", "transcript_final", "speech_aborted"],
  live_chat: ["message"],
  control_panel: ["text", "stop"],
  game: ["notice"],
  playback: ["started", "finished", "interrupted", "rejected"],
};
const TEXT_KINDS = ["transcript_partial", "transcript_final", "message", "text", "notice"];
const SCHEMA = loadContract("event");

export class InvalidEvent extends Error {}

/** Check data from outside. Every field is required, so a sender cannot forget `simulated`. */
export function parseEvent(data: unknown): Event {
  try {
    validate(data, SCHEMA, "event");
  } catch (error) {
    throw new InvalidEvent((error as Error).message);
  }
  const event = data as Event;
  if (!KINDS[event.source].includes(event.kind)) {
    throw new InvalidEvent(`${event.source} has no event kind ${JSON.stringify(event.kind)}`);
  }
  if (TEXT_KINDS.includes(event.kind) && !eventText(event).trim()) {
    throw new InvalidEvent(`${event.source}.${event.kind} needs payload.text`);
  }
  return Object.freeze({ ...event, payload: Object.freeze({ ...event.payload }) });
}

type Defaults = "eventId" | "confidence" | "simulated" | "payload";

export function createEvent(fields: Omit<Event, Defaults> & Partial<Pick<Event, Defaults>>): Event {
  return parseEvent({ eventId: randomUUID(), confidence: 1, simulated: false, payload: {}, ...fields });
}

export function eventText(event: Event): string {
  const text = event.payload["text"];
  return typeof text === "string" ? text : "";
}

export type Admission = "accepted" | "duplicate" | "simulated_not_allowed";

/** Admits each event once and hands them, in order, to a single handler. */
export class EventIngress {
  readonly #allowSimulated: boolean;
  readonly #handler: (event: Event) => void;
  readonly #rememberIds: number;
  readonly #seen = new Set<string>();
  #queue: Event[] = [];
  #draining = false;

  constructor(options: { allowSimulated: boolean; handler: (event: Event) => void; rememberIds?: number }) {
    this.#allowSimulated = options.allowSimulated;
    this.#handler = options.handler;
    this.#rememberIds = options.rememberIds ?? 10_000;
  }

  get idle(): boolean {
    return !this.#draining;
  }

  /** Never calls the handler directly, so publishing is safe from anywhere. */
  publish(input: Event): Admission {
    const event = parseEvent(input);
    if (event.simulated && !this.#allowSimulated) return "simulated_not_allowed";
    if (this.#seen.has(event.eventId)) return "duplicate";
    this.#seen.add(event.eventId);
    if (this.#seen.size > this.#rememberIds) this.#seen.delete(this.#seen.values().next().value!);
    this.#queue.push(event);
    if (!this.#draining) {
      this.#draining = true;
      queueMicrotask(() => this.#drain());
    }
    return "accepted";
  }

  #drain(): void {
    for (let event = this.#queue.shift(); event; event = this.#queue.shift()) this.#handler(event);
    this.#draining = false;
  }
}
