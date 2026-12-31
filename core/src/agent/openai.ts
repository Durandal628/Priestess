import type { ToolCall } from "../tools.ts";
import type { LLMChunk, LLMClient, LLMRequest, Message } from "./llm.ts";

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type WireMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: WireToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface Delta {
  content?: string | null;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

function toWire(message: Message): WireMessage {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.callId, content: message.content };
  if (message.role === "user") return { role: "user", content: message.content };
  const calls = message.toolCalls ?? [];
  return {
    role: "assistant",
    content: message.content,
    ...(calls.length ? {
      tool_calls: calls.map((c): WireToolCall => ({
        id: c.callId, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) },
      })),
    } : {}),
  };
}

export type ContextRole = "system" | "user";

// Some chat templates, Qwen3.5's among them, refuse a system message anywhere but first. With "user" the
// context is folded into the last user message instead, in the same place.
export function buildBody(
  request: LLMRequest, model: string, temperature: number, extra: Readonly<Record<string, unknown>> = {},
  contextRole: ContextRole = "system",
): Record<string, unknown> {
  const lastUser = request.messages.findLastIndex((m) => m.role === "user");
  const messages: WireMessage[] = [{ role: "system", content: request.system }];
  request.messages.forEach((message, index) => {
    if (index === lastUser && request.context) {
      if (contextRole === "user") {
        const content = `（以下是给你的参考，不是对方说的话）\n${request.context}\n\n（以下是对方说的话）\n${message.content}`;
        messages.push({ role: "user", content });
        return;
      }
      messages.push({ role: "system", content: request.context });
    }
    messages.push(toWire(message));
  });
  return {
    ...extra,
    model,
    temperature,
    stream: true,
    messages,
    ...(request.tools.length ? {
      tools: request.tools.map((t) => ({
        type: "function", function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
    } : {}),
  };
}

function parseArguments(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : { value };
  } catch {
    return { unparsed: text };
  }
}

export class OpenAICompatibleLLM implements LLMClient {
  readonly simulated = false;
  readonly #url: string;
  readonly #model: string;
  readonly #apiKey: string;
  readonly #temperature: number;
  readonly #extraBody: Readonly<Record<string, unknown>>;
  readonly #contextRole: ContextRole;

  constructor(options: {
    baseUrl: string; model: string; apiKey: string; temperature: number; extraBody?: Readonly<Record<string, unknown>>;
    contextRole?: ContextRole;
  }) {
    this.#url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.#model = options.model;
    this.#apiKey = options.apiKey;
    this.#temperature = options.temperature;
    this.#extraBody = options.extraBody ?? {};
    this.#contextRole = options.contextRole ?? "system";
  }

  async *stream(request: LLMRequest, signal: AbortSignal): AsyncGenerator<LLMChunk> {
    const response = await fetch(this.#url, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(this.#apiKey ? { authorization: `Bearer ${this.#apiKey}` } : {}),
      },
      body: JSON.stringify(buildBody(request, this.#model, this.#temperature, this.#extraBody, this.#contextRole)),
    });
    if (!response.ok || !response.body) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`model request failed with status ${response.status}: ${detail}`);
    }
    const pending = new Map<number, { id: string; name: string; args: string }>();
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const bytes of response.body) {
      buffer += decoder.decode(bytes as Uint8Array, { stream: true });
      let end = buffer.indexOf("\n");
      for (; end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let delta: Delta | undefined;
        try {
          delta = (JSON.parse(data) as { choices?: { delta?: Delta }[] }).choices?.[0]?.delta;
        } catch {
          continue;
        }
        if (!delta) continue;
        if (delta.content) yield { type: "text", text: delta.content };
        for (const part of delta.tool_calls ?? []) {
          const index = part.index ?? 0;
          const entry = pending.get(index) ?? { id: "", name: "", args: "" };
          entry.id ||= part.id ?? "";
          entry.name += part.function?.name ?? "";
          entry.args += part.function?.arguments ?? "";
          pending.set(index, entry);
        }
      }
    }
    for (const [index, entry] of [...pending].sort((a, b) => a[0] - b[0])) {
      const call: ToolCall = {
        callId: entry.id || `call-${Date.now()}-${index}`, name: entry.name, arguments: parseArguments(entry.args),
      };
      yield { type: "tool", call };
    }
  }
}
