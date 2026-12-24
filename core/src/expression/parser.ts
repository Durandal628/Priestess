/**
 * Splits a character stream into segments and parses cues.
 *
 * Cue syntax: [ACT:name] and [DELAY:seconds]. Cues may arrive split across chunks. A malformed or
 * unknown cue is removed and recorded in `problems`; it is never spoken. A cue belongs to the text
 * that follows it. DELAY always begins a segment, because audio is synthesized a segment at a time.
 */

import type { Cue, Item, Segment } from "./segment.ts";

const PREFIXES = ["[ACT:", "[DELAY:"];
const CUE = /^\[(ACT|DELAY):([^\]\n]*)\]/i;
const MAX_CUE_CHARS = 64;
const ENDS = "。！？!?";
const CLOSERS = "”’」』）)\"'】》";
const SOFT = "，,；;：:、";
const SPEAKABLE = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

export interface ParserOptions {
  readonly acts: ReadonlySet<string>;
  readonly softMaxChars: number;
  readonly hardMaxChars: number;
  readonly maxDelayMs: number;
}

export class SegmentParser {
  readonly problems: string[] = [];
  readonly #generation: number;
  readonly #options: ParserOptions;
  #buffer = "";
  #items: Item[] = [];
  #run = ""; // text since the last cue
  #chars = 0;
  #speakable = false;
  #ending = ""; // the character that may have ended the sentence
  #index = 0;
  #out: Segment[] = [];

  constructor(generation: number, options: ParserOptions) {
    this.#generation = generation;
    this.#options = options;
  }

  feed(chunk: string): Segment[] {
    this.#buffer += chunk;
    this.#drain(false);
    return this.#take();
  }

  finish(): Segment[] {
    this.#drain(true);
    this.#close(true);
    return this.#take();
  }

  #take(): Segment[] {
    const out = this.#out;
    this.#out = [];
    return out;
  }

  #drain(final: boolean): void {
    while (this.#buffer) {
      if (this.#buffer[0] === "[") {
        const outcome = this.#takeCue(final);
        if (outcome === "wait") return;
        if (outcome === "taken") continue;
      }
      const first = this.#buffer.charCodeAt(0);
      if (first >= 0xd800 && first <= 0xdbff && this.#buffer.length === 1 && !final) return; // half an emoji
      const char = String.fromCodePoint(this.#buffer.codePointAt(0)!);
      this.#buffer = this.#buffer.slice(char.length);
      this.#takeChar(char);
    }
  }

  #takeCue(final: boolean): "taken" | "text" | "wait" {
    const head = this.#buffer.slice(0, MAX_CUE_CHARS);
    const upper = head.toUpperCase();
    if (!PREFIXES.some((p) => upper.startsWith(p) || p.startsWith(upper))) return "text";
    const match = CUE.exec(head);
    if (!match) {
      if (!head.includes("\n") && head.length < MAX_CUE_CHARS && !final) return "wait";
      if (!PREFIXES.some((p) => upper.startsWith(p))) return "text"; // e.g. a reply that ends in "["
      const broken = head.split("\n", 1)[0]!;
      this.problems.push(`unterminated cue: ${broken}`);
      this.#buffer = this.#buffer.slice(broken.length);
      return "taken";
    }
    this.#buffer = this.#buffer.slice(match[0].length);
    if (this.#ending) this.#close();
    const cue = this.#parseCue(match[1]!.toUpperCase(), match[2]!.trim());
    if (!cue) {
      this.problems.push(`invalid cue: ${match[0]}`);
      return "taken";
    }
    if (cue.type === "delay") this.#close();
    this.#flushRun();
    this.#items.push(cue);
    return "taken";
  }

  #parseCue(kind: string, value: string): Cue | null {
    if (kind === "ACT") {
      const name = value.toLowerCase();
      return this.#options.acts.has(name) ? { type: "act", name } : null;
    }
    if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) return null;
    return { type: "delay", ms: Math.min(Number(value) * 1000, this.#options.maxDelayMs) };
  }

  #takeChar(char: string): void {
    if (this.#ending) {
      if (CLOSERS.includes(char) || ENDS.includes(char) || (char === "." && this.#ending === ".")) {
        this.#append(char);
        return;
      }
      if (this.#ending !== "." || SPACE.test(char)) this.#close(); // "3.14" does not end a sentence
      this.#ending = "";
    }
    if (char === "\n") return this.#close();
    if (SPACE.test(char) && this.#chars === 0) return;
    this.#append(char);
    const { softMaxChars, hardMaxChars } = this.#options;
    if (ENDS.includes(char) || char === ".") this.#ending = char;
    else if (this.#chars >= hardMaxChars || (this.#chars >= softMaxChars && SOFT.includes(char))) this.#close();
  }

  #append(char: string): void {
    this.#run += char;
    this.#chars++;
    this.#speakable ||= SPEAKABLE.test(char);
  }

  #flushRun(): void {
    if (this.#run) this.#items.push({ type: "text", text: this.#run });
    this.#run = "";
  }

  /** End the segment if it has something to say. At the end of the reply, cues alone also count. */
  #close(final = false): void {
    if (!this.#speakable && !final) return;
    this.#flushRun();
    const items = this.#items.filter((i) => this.#speakable || i.type !== "text");
    this.#items = [];
    this.#chars = 0;
    this.#speakable = false;
    this.#ending = "";
    if (items.length) this.#out.push({ generation: this.#generation, index: this.#index++, items });
  }
}
