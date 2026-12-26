import { randomUUID } from "node:crypto";
import { loadContract } from "@priestess/contracts/contracts.ts";
import { validate } from "@priestess/contracts/schema.ts";

export type Source = "mic" | "live_chat" | "control_panel" | "game" | "playback" | "tool" | "runtime";

export const VISIBILITIES = ["public", "private", "internal"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export function visibilityRank(visibility: Visibility): number {
  return VISIBILITIES.indexOf(visibility);
}

export const AUTHORITIES = ["untrusted", "system", "trusted", "operator"] as const;
export type Authority = (typeof AUTHORITIES)[number];

export function authorityRank(authority: Authority): number {
  return AUTHORITIES.indexOf(authority);
}

const SOURCE_AUTHORITY: Record<Source, Authority> = {
  control_panel: "operator",
  mic: "operator",
  game: "trusted",
  playback: "system",
  tool: "system",
  runtime: "system",
  live_chat: "untrusted",
};

export function sourceAuthority(source: Source): Authority {
  return SOURCE_AUTHORITY[source];
}

export interface Event {
  readonly eventId: string;
  readonly source: Source;
  readonly kind: string;
  readonly time: number;
  readonly confidence: number;
  readonly visibility: Visibility;
  readonly simulated: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
  readonly receivedAt?: number;
}

export function eventAuthority(event: Event): Authority {
  if (event.source !== "tool") return sourceAuthority(event.source);
  const origin = event.payload["originAuthority"];
  return AUTHORITIES.includes(origin as Authority) ? (origin as Authority) : "untrusted";
}

const KINDS: Record<Source, readonly string[]> = {
  mic: ["speech_started", "transcript_partial", "transcript_final", "speech_aborted"],
  live_chat: ["message"],
  control_panel: ["text", "stop", "correct", "take_over", "hand_back"],
  game: ["notice", "observation", "action_receipt", "control"],
  playback: ["started", "finished", "interrupted", "rejected"],
  tool: ["task_result"],
  runtime: ["reply_started", "reply_cancelled", "request_dropped", "segment_blocked", "segment_rewritten"],
};
const TEXT_KINDS = ["transcript_partial", "transcript_final", "message", "text", "notice", "correct"];
const SCHEMA = loadContract("event");

export class InvalidEvent extends Error {}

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

export class EventIngress {
  readonly sessionId: string;
  readonly #allowSimulated: boolean;
  readonly #handler: (event: Event) => void;
  readonly #rememberIds: number;
  readonly #clock: () => number;
  readonly #seen = new Set<string>();
  #queue: Event[] = [];
  #draining = false;

  constructor(options: {
    allowSimulated: boolean;
    handler: (event: Event) => void;
    rememberIds?: number;
    sessionId?: string;
    clock?: () => number;
  }) {
    this.#allowSimulated = options.allowSimulated;
    this.#handler = options.handler;
    this.#rememberIds = options.rememberIds ?? 10_000;
    this.#clock = options.clock ?? Date.now;
    this.sessionId = options.sessionId ?? randomUUID();
  }

  get idle(): boolean {
    return !this.#draining;
  }

  publish(input: Event): Admission {
    const parsed = parseEvent(input);
    if (parsed.simulated && !this.#allowSimulated) return "simulated_not_allowed";
    if (this.#seen.has(parsed.eventId)) return "duplicate";
    this.#seen.add(parsed.eventId);
    if (this.#seen.size > this.#rememberIds) this.#seen.delete(this.#seen.values().next().value!);
    const event = Object.freeze({
      ...parsed,
      sessionId: parsed.sessionId ?? this.sessionId,
      receivedAt: parsed.receivedAt ?? this.#clock(),
    });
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
