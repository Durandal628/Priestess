/** The one agent. It turns a context into a stream; it does not decide when to speak or what to remember. */

import { eventText, type Event } from "../events.ts";
import type { MemorySnapshot } from "../memory/store.ts";
import type { Persona } from "../persona.ts";
import type { TaskResult, Tool } from "../tools.ts";
import type { LLMChunk, LLMClient, LLMRequest, Message } from "./llm.ts";

/** One exchange. `heard` holds only what playback receipts confirm. */
export interface Turn {
  readonly generation: number;
  readonly event: Event;
  heard: string;
  interrupted: boolean;
}

export interface TurnContext {
  readonly event: Event;
  readonly history: readonly Turn[];
  readonly toolResults: readonly TaskResult[];
  readonly memory?: MemorySnapshot;
}

/** How an input reads to her. Chat is labelled as someone else's words. */
function describe(event: Event): string {
  const text = eventText(event);
  if (event.source === "live_chat") return `（观众 ${event.payload["user"] ?? "匿名"} 的留言）${text}`;
  if (event.source === "game") return `（游戏中发生的事）${text}`;
  return text;
}

function list(title: string, lines: readonly string[]): string[] {
  return lines.length ? [`${title}：\n${lines.map((l) => `- ${l}`).join("\n")}`] : [];
}

export class CharacterAgent {
  readonly #llm: LLMClient;
  readonly #persona: Persona;
  readonly #tools: readonly Tool[];

  constructor(llm: LLMClient, persona: Persona, tools: readonly Tool[]) {
    this.#llm = llm;
    this.#persona = persona;
    this.#tools = tools;
  }

  reply(context: TurnContext, signal: AbortSignal): AsyncIterable<LLMChunk> {
    return this.#llm.stream(this.buildRequest(context), signal);
  }

  buildRequest(context: TurnContext): LLMRequest {
    const messages: Message[] = [];
    const exchange = (user: string, assistant: string) =>
      messages.push({ role: "user", content: user }, { role: "assistant", content: assistant });
    for (const example of this.#persona.examples) exchange(example.user, example.priestess);
    for (const turn of context.history) {
      exchange(describe(turn.event), (turn.heard || "（没有说出口）") + (turn.interrupted ? "——（被打断）" : ""));
    }
    messages.push({ role: "user", content: describe(context.event) });
    return { system: this.#system(context), messages, tools: this.#tools };
  }

  #system({ memory, toolResults }: TurnContext): string {
    const { baseline, facts, acts } = this.#persona;
    return [
      baseline,
      ...list("事实", facts.filter((f) => f.confirmed).map((f) => f.text)),
      `表演标记：在相应的话之前写 [ACT:名称] 或 [DELAY:秒数]。名称只能是：${acts.join("、")}。`,
      ...list("记忆", memory ? [
        ...memory.beliefs.map((b) => `${b.subject}：${b.statement}（把握 ${Math.round(b.confidence * 100)}%）`),
        ...memory.commitments.map((c) => `对${c.person}的承诺：${c.promise}`),
        ...memory.episodes.map((e) => `过往：${e.summary}`),
        ...memory.observations.map((o) => `关于${o.person}的观察：${o.observation}`),
        ...memory.tendencies.map((t) => `你逐渐形成的习惯：${t.description}`),
      ] : []),
      ...list("工具结果", toolResults.map((r) => `${r.name} [${r.status}] ${r.error ?? JSON.stringify(r.output)}`)),
    ].join("\n\n");
  }
}
