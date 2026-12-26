import type { DirectorConfig } from "@priestess/contracts/config.ts";
import { eventText, type Event } from "@priestess/experience/events.ts";

export type Floor = "open" | "user" | "priestess";
export type ReplyState = "idle" | "streaming";
export type PlaybackState = "idle" | "playing";

export interface Request {
  readonly event: Event;
  readonly priority: number;
  readonly expiresAt: number;
}

export type Command =
  | { readonly type: "start_reply"; readonly generation: number; readonly request: Request }
  | { readonly type: "cancel_generation"; readonly generation: number; readonly reason: string }
  | { readonly type: "drop_event"; readonly eventId: string; readonly reason: string };

export class Director {
  readonly #config: DirectorConfig;
  #floor: Floor = "open";
  #reply: ReplyState = "idle";
  #playback: PlaybackState = "idle";
  #generation = 0;
  #active: number | null = null;
  #activeSince = 0;
  #heardAnything = false;
  #outstanding = new Set<string>();
  #pending: Request[] = [];
  #floorDeadline = 0;

  constructor(config: DirectorConfig) {
    this.#config = config;
  }

  get state(): { floor: Floor; reply: ReplyState; playback: PlaybackState } {
    return { floor: this.#floor, reply: this.#reply, playback: this.#playback };
  }

  get idle(): boolean {
    return this.#active === null && this.#pending.length === 0 && this.#floor === "open";
  }

  get speaking(): boolean {
    return this.#active !== null;
  }

  isCurrent(generation: number): boolean {
    return this.#active === generation;
  }

  handle(event: Event, now: number): Command[] {
    const out: Command[] = [];
    const c = this.#config;
    switch (event.source) {
      case "playback":
        this.#onReceipt(event);
        break;
      case "control_panel":
        this.#onPanel(out, event, now);
        break;
      case "mic":
        this.#onMic(out, event, now);
        break;
      case "live_chat": {
        const length = [...eventText(event).trim()].length;
        if (length >= c.chatMinChars && length <= c.chatMaxChars) {
          this.#request(out, event, c.priorityLiveChat, c.ttlLiveChatMs, now);
        } else {
          out.push({ type: "drop_event", eventId: event.eventId, reason: "chat_length" });
        }
        break;
      }
      case "game":
        if (event.kind === "notice") this.#request(out, event, c.priorityGame, c.ttlGameMs, now);
        break;
      case "tool":
        if (event.payload["followUp"] === true) this.#request(out, event, c.priorityTool, c.ttlToolMs, now);
        break;
      case "runtime":
        break;
    }
    this.#advance(out, now);
    return out;
  }

  tick(now: number): Command[] {
    const out: Command[] = [];
    this.#advance(out, now);
    return out;
  }

  segmentQueued(generation: number, segmentId: string): void {
    if (this.isCurrent(generation)) this.#outstanding.add(segmentId);
  }

  replyFinished(generation: number, now: number): Command[] {
    if (!this.isCurrent(generation)) return [];
    this.#reply = "idle";
    return this.tick(now);
  }

  #onPanel(out: Command[], event: Event, now: number): void {
    switch (event.kind) {
      case "stop":
        this.#cancel(out, "stop");
        for (const r of this.#pending) out.push({ type: "drop_event", eventId: r.event.eventId, reason: "stop" });
        this.#pending = [];
        this.#floor = "open";
        return;
      case "text":
      case "correct":
        this.#cancel(out, "user_interrupt");
        this.#request(out, event, this.#config.priorityUser, this.#config.ttlUserMs, now);
    }
  }

  #onMic(out: Command[], event: Event, now: number): void {
    const confident = event.confidence >= this.#config.minConfidence;
    switch (event.kind) {
      case "speech_started":
        if (!confident) return;
        this.#cancel(out, "user_interrupt");
        this.#giveUserFloor(now);
        return;
      case "transcript_partial":
        if (this.#floor === "user") this.#giveUserFloor(now);
        return;
      case "transcript_final":
        if (confident) {
          this.#cancel(out, "user_interrupt");
          this.#request(out, event, this.#config.priorityUser, this.#config.ttlUserMs, now);
        } else {
          out.push({ type: "drop_event", eventId: event.eventId, reason: "low_confidence" });
        }
        this.#releaseUserFloor();
        return;
      case "speech_aborted":
        this.#releaseUserFloor();
    }
  }

  #onReceipt(event: Event): void {
    if (this.#active === null || event.payload["generation"] !== this.#active) return;
    if (event.kind === "started") {
      this.#playback = "playing";
      this.#heardAnything = true;
    } else {
      this.#outstanding.delete(String(event.payload["segmentId"]));
      this.#playback = "idle";
    }
  }

  #giveUserFloor(now: number): void {
    this.#floor = "user";
    this.#floorDeadline = now + this.#config.floorTimeoutMs;
  }

  #releaseUserFloor(): void {
    if (this.#floor === "user") this.#floor = "open";
  }

  #cancel(out: Command[], reason: string): void {
    if (this.#active === null) return;
    out.push({ type: "cancel_generation", generation: this.#active, reason });
    this.#endTurn();
  }

  #endTurn(): void {
    this.#active = null;
    this.#outstanding.clear();
    this.#reply = "idle";
    this.#playback = "idle";
    this.#floor = "open";
    this.#heardAnything = false;
  }

  #request(out: Command[], event: Event, priority: number, ttlMs: number, now: number): void {
    this.#pending.push({ event, priority, expiresAt: event.time + ttlMs });
    this.#expire(out, now);
    if (this.#pending.length > this.#config.maxPending) {
      const victim = this.#pending.reduce((a, b) => (b.priority < a.priority ? b : a));
      this.#pending = this.#pending.filter((r) => r !== victim);
      out.push({ type: "drop_event", eventId: victim.event.eventId, reason: "queue_full" });
    }
  }

  #expire(out: Command[], now: number): void {
    this.#pending = this.#pending.filter((r) => {
      if (r.expiresAt > now) return true;
      out.push({ type: "drop_event", eventId: r.event.eventId, reason: "expired" });
      return false;
    });
  }

  #advance(out: Command[], now: number): void {
    this.#expire(out, now);
    if (this.#floor === "user" && now >= this.#floorDeadline) this.#floor = "open";
    if (this.#active !== null && this.#reply === "idle" && this.#outstanding.size === 0) this.#endTurn();
    if (this.#active !== null && !this.#heardAnything && now - this.#activeSince >= this.#config.startDeadlineMs) {
      this.#cancel(out, "expired");
    }
    if (this.#active !== null || this.#floor !== "open" || this.#pending.length === 0) return;
    const request = this.#pending.reduce((a, b) => (b.priority > a.priority ? b : a));
    this.#pending = this.#pending.filter((r) => r !== request);
    this.#active = ++this.#generation;
    this.#activeSince = now;
    this.#heardAnything = false;
    this.#floor = "priestess";
    this.#reply = "streaming";
    out.push({ type: "start_reply", generation: this.#active, request });
  }
}
