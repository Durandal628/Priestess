// Turns the seeds and the reviewed replies into training files.
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { FILES, fault, persona, promptMessages, readLines, TOOLS, WORK, type Candidates, type Prompt, type Review, type Seed } from "./lib.ts";

const who = persona();
const reviews = new Map(readLines<Review>(FILES.reviews).map((r) => [r.id, r]));
const rows: { prompt: Prompt; good: string; bad: readonly string[] }[] = [
  ...readLines<Seed>(FILES.seeds).map((s) => ({ prompt: s, good: s.good, bad: [s.bad] })),
  ...readLines<Candidates>(FILES.candidates).flatMap((c) => {
    const review = reviews.get(c.id);
    return review?.good ? [{ prompt: c, good: review.good, bad: review.bad }] : [];
  }),
];
for (const { prompt, good } of rows) {
  const problem = fault(good, who.acts);
  if (problem) throw new Error(`${prompt.id}: ${problem}`);
}

// Held out by id, so the same exchanges stay unseen however often this runs.
const heldOut = (id: string) => createHash("sha256").update(id).digest()[0]! < 26;
const lines = (items: readonly unknown[]) => items.map((i) => JSON.stringify(i) + "\n").join("");
const example = ({ prompt, good }: (typeof rows)[number]) => ({ id: prompt.id, prompt: promptMessages(who, prompt), tools: TOOLS, completion: good });
const train = rows.filter((r) => !heldOut(r.prompt.id));
const valid = rows.filter((r) => heldOut(r.prompt.id));
mkdirSync(WORK, { recursive: true });
writeFileSync(FILES.train, lines(train.map(example)));
writeFileSync(FILES.valid, lines(valid.map(example)));
writeFileSync(FILES.pairs, lines(train.flatMap((r) => r.bad.map((bad) => ({ ...example(r), rejected: bad })))));
console.log(`${train.length} to train on, ${valid.length} held out. Persona ${who.version}.`);
if (rows.length < 300) console.log(`Aim for 300 or more before training: ${300 - rows.length} to go.`);
