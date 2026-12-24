/** The LLM interface. Cloud and local models are interchangeable behind `LLMClient`. */

import { sleep } from "../async.ts";
import type { LLMConfig } from "../config.ts";
import { NotBuiltError } from "../errors.ts";
import type { Tool, ToolCall } from "../tools.ts";

export interface Message {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface LLMRequest {
  readonly system: string;
  readonly messages: readonly Message[];
  readonly tools: readonly Tool[];
}

export type LLMChunk = { readonly type: "text"; readonly text: string } | { readonly type: "tool"; readonly call: ToolCall };

export interface LLMClient {
  /** Yield chunks as they arrive. Aborting must close the connection. */
  stream(request: LLMRequest, signal: AbortSignal): AsyncIterable<LLMChunk>;
}

/** No model: fixed text, streamed a few characters at a time. It says that it is fake. */
export class FakeLLM implements LLMClient {
  readonly #delayMs: number;
  #calls = 0;

  constructor(delayMs = 10) {
    this.#delayMs = delayMs;
  }

  async *stream(request: LLMRequest, signal: AbortSignal): AsyncGenerator<LLMChunk> {
    const said = request.messages.at(-1)?.content ?? "";
    let reply = `[ACT:soft_smile]我听见了：“${said}”[DELAY:0.2]不过现在说话的是假模型，[ACT:look_away]还不是我。`;
    if (/几点|time/i.test(said)) {
      yield { type: "tool", call: { callId: `fake-${++this.#calls}`, name: "get_time", arguments: {} } };
      reply = "[ACT:thoughtful]我去看一眼时间。[DELAY:0.2]结果会在下一轮给我。";
    } else if (/长|long/i.test(said)) {
      reply = "[ACT:neutral]这是一段较长的假回复。";
      for (let n = 1; n <= 6; n++) reply += `这是第${n}句，你可以随时打断我。`;
    }
    for (let start = 0; start < reply.length; start += 4) {
      await sleep(this.#delayMs, signal);
      yield { type: "text", text: reply.slice(start, start + 4) };
    }
  }
}

/** Phase A builds `cloud`; `local` follows with the same interface. */
export function createLLM(config: Pick<LLMConfig, "provider">): LLMClient {
  switch (config.provider) {
    case "fake": return new FakeLLM();
    case "cloud": throw new NotBuiltError("cloud LLM client", "A");
    case "local": throw new NotBuiltError("local LLM client", "after A");
  }
}
