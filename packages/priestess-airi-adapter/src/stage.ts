import { sleep } from "@priestess/contracts/async.ts";
import type { StageAct, StageConfig } from "@priestess/contracts/config.ts";
import { audioToWav, type Audio, type Player } from "./audio.ts";

export interface Stage {
  act(name: string): void;

  caption(text: string): void;

  reset(): void;
}

export class ConsoleStage implements Stage {
  readonly #write: (line: string) => void;

  constructor(write: (line: string) => void = console.log) {
    this.#write = write;
  }

  act(name: string): void {
    this.#write(`    (${name})`);
  }

  caption(text: string): void {
    this.#write(`Priestess: ${text}`);
  }

  reset(): void {
    this.#write("    (interrupted; back to neutral)");
  }
}

export function both(...stages: readonly Stage[]): Stage {
  return {
    act: (name) => stages.forEach((stage) => stage.act(name)),
    caption: (text) => stages.forEach((stage) => stage.caption(text)),
    reset: () => stages.forEach((stage) => stage.reset()),
  };
}

export type StageMessage =
  | { readonly type: "hello"; readonly settleMs: number }
  | { readonly type: "bye" }
  | { readonly type: "play"; readonly id: string; readonly durationMs: number }
  | { readonly type: "stop"; readonly id: string }
  | { readonly type: "act"; readonly name: string; readonly emotion: StageAct["emotion"]; readonly pose: StageAct["pose"] }
  | { readonly type: "caption"; readonly text: string }
  | { readonly type: "reset" };

export interface StageLink {
  readonly connected: boolean;

  attach(send: (message: StageMessage) => void, close: () => void): () => void;

  clip(id: string): Uint8Array | undefined;

  played(id: string, outcome: "ended" | "failed", detail?: string): boolean;
}

export interface AiriStage {
  readonly stage: Stage;
  readonly player: Player;
  readonly link: StageLink;
}

const REPLACED_CLOSE_MS = 1000;

export function createAiriStage(config: StageConfig, log: (message: string) => void = () => {}): AiriStage {
  const acts = new Map(config.acts.map((entry) => [entry.act, entry]));
  const clips = new Map<string, Uint8Array>();
  const waiting = new Map<string, { resolve: () => void; reject: (error: unknown) => void }>();
  let page: { send: (message: StageMessage) => void; close: () => void } | null = null;
  let count = 0;

  const send = (message: StageMessage): void => page?.send(message);
  const fail = (reason: string): void => {
    for (const { reject } of waiting.values()) reject(new Error(reason));
  };

  return {
    stage: {
      act(name) {
        const entry = acts.get(name);
        if (entry) send({ type: "act", name, emotion: entry.emotion, pose: entry.pose });
        else log(`the stage has no look for the act ${name}`);
      },
      caption: (text) => send({ type: "caption", text }),
      reset: () => send({ type: "reset" }),
    },
    player: {
      simulated: false,
      async play(audio: Audio, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        if (!page) throw new Error("no stage page is connected");
        if (!audio.pcm.byteLength) return sleep(audio.durationMs, signal);
        const id = `clip-${++count}`;
        const done = Promise.withResolvers<void>();
        const stop = () => {
          send({ type: "stop", id });
          done.reject(signal.reason);
        };
        clips.set(id, audioToWav(audio));
        waiting.set(id, done);
        signal.addEventListener("abort", stop, { once: true });
        send({ type: "play", id, durationMs: audio.durationMs });
        try {
          await done.promise;
        } finally {
          signal.removeEventListener("abort", stop);
          waiting.delete(id);
          clips.delete(id);
        }
      },
    },
    link: {
      get connected() {
        return page !== null;
      },
      attach(sendToPage, close) {
        const mine = { send: sendToPage, close };
        if (page) {
          log("another stage page connected; the earlier one is closed");
          const earlier = page;
          fail("the stage page was replaced");
          earlier.send({ type: "bye" });
          setTimeout(() => earlier.close(), REPLACED_CLOSE_MS).unref();
        }
        page = mine;
        sendToPage({ type: "hello", settleMs: config.settleMs });
        return () => {
          if (page !== mine) return;
          page = null;
          fail("the stage page went away");
        };
      },
      clip: (id) => clips.get(id),
      played(id, outcome, detail) {
        const done = waiting.get(id);
        if (!done) return false;
        if (outcome === "ended") done.resolve();
        else done.reject(new Error(`the stage could not play it: ${detail ?? "unknown"}`));
        return true;
      },
    },
  };
}
