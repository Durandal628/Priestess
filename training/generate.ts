// Asks the cloud model for more things people say, and several replies to each, for a person to choose from.
// node training/generate.ts [prompts per kind, default 12] [replies per prompt, default 4]
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../core/src/config.ts";
import { addLine, FILES, fault, persona, promptMessages, readLines, ROOT, type Candidates, type Prompt, type Seed } from "./lib.ts";

const [perKind, perPrompt] = [Number(process.argv[2] ?? 12), Number(process.argv[3] ?? 4)];
if (!(perKind > 0) || !(perPrompt > 1)) throw new Error("usage: generate.ts [prompts per kind] [replies per prompt, 2 or more]");
if (existsSync(`${ROOT}.env`)) process.loadEnvFile(`${ROOT}.env`);
const { llm } = loadConfig(`${ROOT}config/live.json`);
const key = process.env[llm.apiKeyEnv];
if (!key) throw new Error(`put ${llm.apiKeyEnv} in .env first`);

async function ask(messages: readonly { role: string; content: string }[], temperature: number): Promise<string> {
  const response = await fetch(`${llm.baseUrl}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(llm.timeoutMs),
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ ...llm.extraBody, model: llm.model, temperature, messages }),
  });
  if (!response.ok) throw new Error(`model request failed with status ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const data = (await response.json()) as { choices: { message: { content: string } }[] };
  return data.choices[0]!.message.content.trim();
}

const who = persona();
const seeds = readLines<Seed>(FILES.seeds);
const scenarios = JSON.parse(readFileSync(FILES.scenarios, "utf8")) as Record<string, { about: string; says: string[] }>;
const done = readLines<Candidates>(FILES.candidates);
const known = new Set([...seeds, ...done].map((p) => p.say));

function sample<T>(items: readonly T[], count: number): T[] {
  return [...items].sort(() => Math.random() - 0.5).slice(0, count);
}

function guide(prompt: Prompt): string {
  const near = sample(seeds.filter((s) => s.kind === prompt.kind), 4);
  const far = sample(seeds.filter((s) => s.kind !== prompt.kind), 3);
  const shown = [...near, ...far].map((s) => `对方：${s.say}\n像她：${s.good}\n不像她：${s.bad}\n原因：${s.why}`);
  return `下面是判断她像不像的例子。学的是取舍，不要照抄句子：\n\n${shown.join("\n\n")}\n\n` +
    "只写她这一次说的话，以 [ACT:名称] 开头，不超过三句，不引用游戏里的原台词，不编造剧情。";
}

for (const [kind, { about, says }] of Object.entries(scenarios)) {
  const fresh = says.filter((s) => !known.has(s));
  if (fresh.length < perKind) {
    const text = await ask([{
      role: "user",
      content: `直播间里，${about}。写 ${perKind * 2} 句不同的人会真的打出来的话，口语，长短不一，每行一句，不编号。` +
        `已有的不要重复：\n${[...known, ...says].slice(-80).join("\n")}`,
    }], 1.1);
    fresh.push(...text.split("\n").map((l) => l.replace(/^[\s\d.、\-*]+/, "").trim()).filter((l) => l && l.length <= 60 && !known.has(l)));
  }
  let kept = 0;
  for (const say of [...new Set(fresh)].slice(0, perKind)) {
    known.add(say);
    const prompt: Prompt = { id: `${kind}-${crypto.randomUUID().slice(0, 8)}`, kind, from: Math.random() < 0.6 ? "viewer" : "doctor", say };
    const [system, ...rest] = promptMessages(who, prompt, "system");
    const messages = [{ role: "system", content: `${system!.content}\n\n${guide(prompt)}` }, ...rest];
    const replies = await Promise.all(Array.from({ length: perPrompt }, (_, i) => ask(messages, 0.7 + 0.15 * i)));
    const usable = [...new Set(replies)].filter((r) => fault(r, who.acts) === null && !seeds.some((s) => s.good === r));
    if (usable.length < 2) continue;
    addLine(FILES.candidates, { ...prompt, replies: usable } satisfies Candidates);
    kept++;
  }
  console.log(`${kind}: ${kept} new prompts to review`);
}
console.log("Next: node training/review.ts");
