import type { GenerationProvider } from "@proj-airi/provider-inference";
import { sleep } from "@priestess/contracts/async.ts";
import type { LLMConfig } from "@priestess/contracts/config.ts";

export interface Model {
  readonly simulated: boolean;
  readonly name: string;
  readonly provider: GenerationProvider;
}

interface WireMessage {
  readonly role: string;
  readonly content?: unknown;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly { readonly id: string; readonly function: { readonly name: string } }[];
}

const CONTEXT_MARK = "\n[Context]\n";
const TIME_PREFIX = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /;

function textOf(message: WireMessage | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("");
}

function providerFor(baseUrl: string, apiKey: string, fetcher?: typeof fetch): GenerationProvider {
  const baseURL = `${baseUrl.replace(/\/+$/, "")}/`;
  return {
    generation: (model) => ({
      protocol: "chat-completions",
      config: { model, baseURL, apiKey, ...(fetcher ? { fetch: fetcher } : {}) },
    }),
  };
}

export function fakeModelFetch(delayMs = 10): typeof fetch {
  let calls = 0;
  return async (_input, init) => {
    const { messages = [] } = JSON.parse(String(init?.body ?? "{}")) as { messages?: WireMessage[] };
    const signal = init?.signal ?? undefined;
    const said = textOf(messages.findLast((m) => m.role === "user")).split(CONTEXT_MARK)[0]!.replace(TIME_PREFIX, "");
    const last = messages.at(-1);
    let reply = `[ACT:soft_smile]我听见了：“${said}”[DELAY:0.2]不过现在说话的是假模型，[ACT:look_away]还不是我。`;
    let call: string | null = null;
    if (last?.role === "tool") {
      const asked = messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === last.tool_call_id);
      reply = `[ACT:neutral]工具 ${asked?.function.name ?? "?"} 的回答是：${textOf(last)}`;
    } else if (/几点|time/i.test(said)) {
      call = "get_time";
      reply = "[ACT:thoughtful]我去看一眼时间。";
    } else if (/长|long/i.test(said)) {
      reply = "[ACT:neutral]这是一段较长的假回复。";
      for (let n = 1; n <= 6; n++) reply += `这是第${n}句，你可以随时打断我。`;
    }
    const encoder = new TextEncoder();
    const line = (delta: Record<string, unknown>, finish: string | null = null) => encoder.encode(`data: ${JSON.stringify({
      id: "fake", object: "chat.completion.chunk", created: 0, model: "fake",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(line({ role: "assistant", content: "" }));
          for (let start = 0; start < reply.length; start += 4) {
            await sleep(delayMs, signal);
            controller.enqueue(line({ content: reply.slice(start, start + 4) }));
          }
          if (call) {
            controller.enqueue(line({
              tool_calls: [{ index: 0, id: `fake-${++calls}`, type: "function", function: { name: call, arguments: "{}" } }],
            }));
          }
          controller.enqueue(line({}, call ? "tool_calls" : "stop"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

export function createModel(config: LLMConfig, env: NodeJS.ProcessEnv = process.env): Model {
  if (config.provider === "fake") {
    return { simulated: true, name: "fake", provider: providerFor("http://fake.invalid/v1", "", fakeModelFetch()) };
  }
  const apiKey = env[config.apiKeyEnv] ?? "";
  if (config.provider === "cloud" && !apiKey) {
    throw new Error(`set the environment variable ${config.apiKeyEnv} to use the cloud model`);
  }
  return { simulated: false, name: config.model, provider: providerFor(config.baseUrl, apiKey) };
}
