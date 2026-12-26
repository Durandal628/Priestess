import assert from "node:assert/strict";
import { test } from "node:test";
import { ReleaseGate } from "../src/expression/gate.ts";
import { SegmentParser } from "../src/expression/parser.ts";
import { leadIn, segmentText, timedActs, type Segment } from "../src/expression/segment.ts";
import { segment } from "./helpers.ts";

const options = { acts: new Set(["neutral", "smile"]), softMaxChars: 20, hardMaxChars: 30, maxDelayMs: 3000 };

function brief(segments: readonly Segment[]): string[] {
  return segments.map((s) =>
    s.items.map((i) => (i.type === "text" ? i.text : i.type === "act" ? `<${i.name}>` : `<${i.ms}>`)).join(""));
}

function parse(text: string, chunkSize = text.length): { segments: string[]; problems: string[] } {
  const parser = new SegmentParser(1, options);
  const out: Segment[] = [];
  for (let i = 0; i < text.length; i += chunkSize) out.push(...parser.feed(text.slice(i, i + chunkSize)));
  out.push(...parser.finish());
  assert.deepEqual(out.map((s) => s.index), out.map((_, i) => i));
  return { segments: brief(out), problems: parser.problems };
}

test("splits sentences and keeps closing marks", () => {
  assert.deepEqual(parse("你好。“真的？！”是的\n好").segments, ["你好。", "“真的？！”", "是的", "好"]);
  assert.deepEqual(parse("It is 3.14. Yes... Really?").segments, ["It is 3.14.", "Yes...", "Really?"]);
});

test("the result does not depend on how the stream is chunked", () => {
  const text = "[ACT:smile]你好，[ACT:neutral]博士。[DELAY:0.5]😀 3.14 对吗？[ACT:nope]好[x]的。[ACT:smile]";
  const whole = parse(text);
  for (let size = 1; size <= 12; size++) assert.deepEqual(parse(text, size), whole, `chunk size ${size}`);
  assert.deepEqual(whole.segments, ["<smile>你好，<neutral>博士。", "<500>😀 3.14 对吗？", "好[x]的。", "<smile>"]);
});

test("a sentence is released as soon as the next one begins", () => {
  const parser = new SegmentParser(1, options);
  assert.deepEqual(brief(parser.feed("你好。")), []);
  assert.deepEqual(brief(parser.feed("我")), ["你好。"]);
});

test("bad cues are removed and reported, never spoken", () => {
  for (const cue of ["[ACT:explode]", "[ACT:]", "[DELAY:soon]", "[DELAY:-1]", "[DELAY:0]", "[DELAY:Infinity]"]) {
    const { segments, problems } = parse(`前${cue}后。`);
    assert.deepEqual(segments, ["前后。"], cue);
    assert.equal(problems.length, 1, cue);
  }
  assert.deepEqual(parse("好。[ACT:smi").segments, ["好。"]);
  assert.deepEqual(parse("好。[ACT:smi\n下一句。").segments, ["好。", "下一句。"]);
});

test("ordinary brackets are text, and cue names ignore case", () => {
  assert.deepEqual(parse("[注] 好 [").segments, ["[注] 好 ["]);
  assert.deepEqual(parse("[act: Smile]好").segments, ["<smile>好"]);
});

test("a delay starts a new segment and is capped", () => {
  assert.deepEqual(parse("等[DELAY:99]好。").segments, ["等", "<3000>好。"]);
});

test("long text is split, at a comma when possible", () => {
  assert.deepEqual(parse("字".repeat(22) + "，" + "字".repeat(35)).segments, [
    "字".repeat(22) + "，", "字".repeat(30), "字".repeat(5),
  ]);
});

test("acts inside a sentence know their position", () => {
  const parser = new SegmentParser(1, options);
  const [s] = [...parser.feed("一二[ACT:smile]三四"), ...parser.finish()];
  assert.deepEqual(timedActs(s!), [{ at: 0.5, name: "smile" }]);
});

test("the gate passes a segment whole or not at all", () => {
  const gate = new ReleaseGate((g) => g === 2, ["Secret", "密码"]);
  const good = segment(2, 0, "你好。", "smile");
  assert.deepEqual(gate.check(good), { released: true, segment: good, rewritten: false });
  assert.deepEqual(gate.check(segment(1, 0, "你好。", "smile")), { released: false, reason: "stale_generation" });
  for (const text of ["the SECRET is", "ｓｅｃｒｅｔ", "s e-c.r e t", "密 码"]) {
    assert.deepEqual(gate.check(segment(2, 0, text, "smile")), { released: false, reason: "blocked_term" }, text);
  }
});

test("a cue cannot hide a blocked term by splitting it", () => {
  const gate = new ReleaseGate(() => true, ["密码"]);
  const split: Segment = {
    generation: 1, index: 0,
    items: [{ type: "text", text: "密" }, { type: "act", name: "smile" }, { type: "text", text: "码" }],
  };
  assert.equal(gate.check(split).released, false);
});

test("a rewrite keeps the cues bound to the sentence, and the result is checked again", () => {
  const gate = new ReleaseGate(() => true, ["密码"], [{ from: "该死", to: "糟糕" }, { from: "口令", to: "密码" }]);
  const cued: Segment = {
    generation: 1, index: 3,
    items: [
      { type: "act", name: "smile" }, { type: "delay", ms: 200 }, { type: "text", text: "该死，" },
      { type: "act", name: "neutral" }, { type: "text", text: "又输了。" },
    ],
  };
  const decision = gate.check(cued);
  assert.ok(decision.released && decision.rewritten);
  assert.equal(segmentText(decision.segment), "糟糕，又输了。");
  assert.deepEqual(leadIn(decision.segment), [{ type: "act", name: "smile" }, { type: "delay", ms: 200 }]);
  assert.deepEqual(timedActs(decision.segment).map((a) => a.name), ["neutral"]);
  assert.equal(decision.segment.index, 3);
  assert.deepEqual(gate.check(segment(1, 0, "口令是什么")), { released: false, reason: "rewrite_failed" });
  const erase = new ReleaseGate(() => true, [], [{ from: "嗯", to: "" }]);
  assert.deepEqual(erase.check(segment(1, 0, "嗯", "smile")), { released: false, reason: "rewrite_failed" });
});
