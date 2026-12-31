import { sleep } from "../async.ts";
import type { LLMConfig } from "../config.ts";
import type { Tool, ToolCall } from "../tools.ts";
import { OpenAICompatibleLLM } from "./openai.ts";

export type Message =
  | { readonly role: "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string; readonly toolCalls?: readonly ToolCall[] }
  | { readonly role: "tool"; readonly callId: string; readonly name: string; readonly content: string };

export interface LLMRequest {
  readonly system: string;
  readonly messages: readonly Message[];
  readonly context: string;
  readonly tools: readonly Tool[];
}

export type LLMChunk = { readonly type: "text"; readonly text: string } | { readonly type: "tool"; readonly call: ToolCall };

export interface LLMClient {
  readonly simulated: boolean;
  stream(request: LLMRequest, signal: AbortSignal): AsyncIterable<LLMChunk>;
}

export function lastUserText(messages: readonly Message[]): string {
  return messages.findLast((m) => m.role === "user")?.content ?? "";
}

export class FakeLLM implements LLMClient {
  readonly simulated = true;
  readonly #delayMs: number;
  #calls = 0;

  constructor(delayMs = 10) {
    this.#delayMs = delayMs;
  }

  async *stream(request: LLMRequest, signal: AbortSignal): AsyncGenerator<LLMChunk> {
    const said = lastUserText(request.messages);
    const last = request.messages.at(-1);
    let reply = `[ACT:soft_smile]我听见了：“${said}”[DELAY:0.2]不过现在说话的是假模型，[ACT:look_away]还不是我。`;
    if (last?.role === "tool") {
      reply = `[ACT:neutral]工具 ${last.name} 的回答是：${last.content}`;
    } else if (/几点|time/i.test(said)) {
      yield { type: "tool", call: { callId: `fake-${++this.#calls}`, name: "get_time", arguments: {} } };
      reply = "[ACT:thoughtful]我去看一眼时间。";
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

export function createLLM(config: LLMConfig, env: NodeJS.ProcessEnv = process.env): LLMClient {
  if (config.provider === "fake") return new FakeLLM();
  const apiKey = env[config.apiKeyEnv] ?? "";
  if (config.provider === "cloud" && !apiKey) {
    throw new Error(`set the environment variable ${config.apiKeyEnv} to use the cloud model`);
  }
  return new OpenAICompatibleLLM({
    baseUrl: config.baseUrl, model: config.model, apiKey, temperature: config.temperature,
    ...(config.extraBody ? { extraBody: config.extraBody } : {}),
    ...(config.contextRole ? { contextRole: config.contextRole } : {}),
  });
}
