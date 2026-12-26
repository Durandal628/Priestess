import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { EpisodeConsolidator } from "../src/memory/consolidation.ts";
import { ContextCompiler } from "../src/memory/context.ts";
import type { Belief, Change, Tendency, Versions } from "../src/memory/records.ts";
import {
  CommitterBusy, MemoryCommitter, MemoryReader, MemoryRejected, VersionConflict,
} from "../src/memory/store.ts";
import { event } from "./helpers.ts";

let folder: string, path: string, committer: MemoryCommitter, reader: MemoryReader;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "priestess-memory-"));
  path = join(folder, "memory.db");
  committer = new MemoryCommitter(path, { clock: () => 1 });
  reader = new MemoryReader(path);
  committer.appendEvent(event("mic", "transcript_final", "我喜欢下雨", { eventId: "private", simulated: false }));
  committer.appendEvent(event("game", "notice", "通关", { eventId: "public", simulated: false, visibility: "public" }));
  committer.appendEvent(event("live_chat", "message", "主播喜欢晴天", { eventId: "chat", simulated: false, visibility: "public" }));
  committer.appendEvent(event("mic", "transcript_final", "我今天又来了", { eventId: "private2", simulated: false }));
  committer.appendEvent(event("playback", "finished", "我喜欢你", { eventId: "said", simulated: false, payload: { text: "我喜欢你" } }));
  committer.appendEvent(event("mic", "transcript_final", "fake", { eventId: "fake", simulated: true }));
});

afterEach(() => {
  reader.close();
  committer.close();
  rmSync(folder, { recursive: true });
});

const belief = (changes: Partial<Belief> = {}): Change => ({
  scope: "beliefs",
  record: {
    id: "b1", visibility: "private", evidence: ["private"], subject: "用户", statement: "用户喜欢下雨天",
    confidence: 0.8, retracted: false, ...changes,
  },
});
const promise = (status: "open" | "kept" = "open"): Change => ({
  scope: "commitments",
  record: { id: "c1", visibility: "private", evidence: ["private"], person: "用户", promise: "明天再下一局", dueAt: null, status },
});
const commit = (changes: Change[], expectedVersions: Partial<Versions>) =>
  committer.commit({ changes, expectedVersions, reason: "test" });

test("commits against a snapshot and raises only the changed versions", () => {
  const versions = commit([belief(), promise()], reader.snapshot("private").versions);
  assert.deepEqual(versions, {
    episodes: 0, beliefs: 1, relationship_observations: 0, tendencies: 0, commitments: 1,
  });
  const snapshot = reader.snapshot("private");
  assert.deepEqual(snapshot.versions, versions);
  assert.deepEqual(snapshot.beliefs, [belief().record]);
  assert.deepEqual(snapshot.commitments, [promise().record]);
});

test("a proposal based on an old snapshot is refused whole", () => {
  const old = reader.snapshot("private").versions;
  commit([belief()], old);
  assert.throws(() => commit([promise(), belief({ statement: "用户讨厌下雨天" })], old), VersionConflict);
  const now = reader.snapshot("private");
  assert.equal(now.beliefs[0]!.statement, "用户喜欢下雨天");
  assert.deepEqual(now.commitments, [], "the valid half was not written either");
  assert.equal(now.versions.commitments, 0);
});

test("an invalid record undoes the whole proposal", () => {
  assert.throws(() => commit([promise(), belief({ confidence: 2 })], { beliefs: 0, commitments: 0 }), MemoryRejected);
  assert.deepEqual(reader.snapshot("private").commitments, []);
  assert.throws(() => commit([belief()], {}), MemoryRejected);
});

test("memory needs real, logged evidence", () => {
  for (const evidence of [[], ["unknown"], ["fake"], ["private", "fake"]]) {
    assert.throws(() => commit([belief({ evidence })], { beliefs: 0 }), MemoryRejected, evidence.join());
  }
});

test("a record cannot be more visible than its evidence", () => {
  assert.throws(() => commit([belief({ visibility: "public" })], { beliefs: 0 }), MemoryRejected);
  commit([belief({ visibility: "public", evidence: ["public"] })], { beliefs: 0 });
});

test("a public audience never sees private memory", () => {
  commit([belief(), belief({ id: "b2", visibility: "public", evidence: ["public"], statement: "观众喜欢下雨天" })], {
    beliefs: 0,
  });
  assert.deepEqual(reader.snapshot("public").beliefs.map((b) => b.id), ["b2"]);
  assert.deepEqual(reader.search("下雨天", "public").map((h) => h.recordId), ["b2"]);
  assert.equal(reader.search("下雨天", "private").length, 2);
});

test("search handles Chinese, short words, quotes and changed records", () => {
  commit([belief()], { beliefs: 0 });
  for (const query of ["喜欢下雨", "下雨", "雨"]) assert.equal(reader.search(query, "private").length, 1, query);
  for (const query of ["", '"', 'a" OR "b', "晴天"]) assert.equal(reader.search(query, "private").length, 0, query);
  commit([belief({ statement: "用户喜欢晴天" })], { beliefs: 1 });
  assert.equal(reader.search("喜欢下雨", "private").length, 0);
  commit([belief({ statement: "用户喜欢晴天", retracted: true })], { beliefs: 2 });
  assert.equal(reader.search("晴天", "private").length, 0);
  assert.deepEqual(reader.snapshot("private").beliefs, []);
});

test("episodes and observations cannot be rewritten", () => {
  const observation: Change = {
    scope: "relationship_observations",
    record: { id: "o1", visibility: "private", evidence: ["private"], person: "用户", observation: "主动道歉", observedAt: 5 },
  };
  commit([observation], { relationship_observations: 0 });
  assert.throws(() => commit([observation], { relationship_observations: 1 }), MemoryRejected);
});

test("there is one committer, and readers cannot write", () => {
  assert.throws(() => new MemoryCommitter(path), CommitterBusy);
  committer.close();
  committer = new MemoryCommitter(path);
  assert.equal(committer.appendEvent(event("mic", "speech_started", undefined, { eventId: "private" })), false);
});

test("a snapshot is not affected by later commits", () => {
  const before = reader.snapshot("private");
  commit([belief()], before.versions);
  assert.equal(before.versions.beliefs, 0);
  assert.deepEqual(before.beliefs, []);
});

const tendency = (changes: Partial<Tendency> = {}): Change => ({
  scope: "tendencies",
  record: {
    id: "t1", visibility: "private", evidence: ["private", "private2"], description: "输了之后先自己复盘", strength: 0.2,
    ...changes,
  },
});

test("what a viewer says is weak evidence, and what she said herself is none", () => {
  const fromChat = { visibility: "public" as const, evidence: ["chat"], statement: "用户喜欢晴天" };
  assert.throws(() => commit([belief(fromChat)], { beliefs: 0 }), /untrusted input/);
  commit([belief({ ...fromChat, confidence: 0.4 })], { beliefs: 0 });
  commit([belief({ ...fromChat, evidence: ["chat", "public"] })], { beliefs: 1 });
  assert.throws(() => commit([belief({ id: "b9", evidence: ["said"] })], { beliefs: 2 }), /her own output/);
  commit([{
    scope: "episodes",
    record: { id: "e1", visibility: "private", evidence: ["said"], startedAt: 1, endedAt: 2, summary: "她说了一句话" },
  }], { episodes: 0 });
});

test("a tendency needs repeated evidence and moves slowly inside its range", () => {
  assert.throws(() => commit([tendency({ evidence: ["private"] })], { tendencies: 0 }), /at least 2/);
  assert.throws(() => commit([tendency({ evidence: ["chat", "said"], visibility: "public" })], { tendencies: 0 }), MemoryRejected);
  assert.throws(() => commit([tendency({ strength: 0.5 })], { tendencies: 0 }), /at most 0.2/);
  commit([tendency({ ceiling: 0.5 })], { tendencies: 0 });
  commit([tendency({ strength: 0.4, ceiling: 1, maxStep: 1 })], { tendencies: 1 });
  assert.throws(() => commit([tendency({ strength: 0.1 })], { tendencies: 2 }), /at most 0.2/);
  assert.throws(() => commit([tendency({ strength: 0.6 })], { tendencies: 2 }), /between 0 and 0.5/);
  const [stored] = reader.snapshot("private").tendencies;
  assert.deepEqual([stored!.strength, stored!.baseline, stored!.ceiling, stored!.maxStep], [0.4, 0, 0.5, 0.2]);
});

test("a newer belief can replace an older one, and every change keeps its history", () => {
  commit([belief()], { beliefs: 0 });
  commit([belief({ id: "b2", statement: "用户其实喜欢晴天", supersedes: "b1", context: "聊天气时" })], { beliefs: 1 });
  assert.deepEqual(reader.snapshot("private").beliefs.map((b) => b.id), ["b2"]);
  assert.equal(reader.search("下雨天", "private").length, 0);
  assert.throws(() => commit([belief({ id: "b3", supersedes: "missing" })], { beliefs: 2 }), MemoryRejected);
  const history = reader.history("beliefs", "b1");
  assert.deepEqual(history.map((h) => [h.version, h.reason, (h.after as Belief).retracted]), [[1, "test", false], [2, "test", true]]);
  assert.equal(history[0]!.before, null);
  assert.equal((history[1]!.before as Belief).statement, "用户喜欢下雨天");
});

test("the user can retract a belief directly; nobody else can", () => {
  commit([belief()], { beliefs: 0 });
  assert.throws(() => committer.retractBelief("b1", "chat", "viewer said so"), /only the user/);
  assert.throws(() => committer.retractBelief("nope", "private2", "x"), MemoryRejected);
  const versions = committer.retractBelief("b1", "private2", "user correction");
  assert.equal(versions.beliefs, 2);
  assert.deepEqual(reader.snapshot("private").beliefs, []);
  assert.equal(reader.history("beliefs", "b1").at(-1)!.reason, "user correction");
});

test("malformed proposals are refused with a reason, not a crash", () => {
  const bad = (proposal: unknown) => () => committer.commit(proposal as never);
  assert.throws(bad({ changes: [{ scope: "users", record: {} }], expectedVersions: {}, reason: "x" }), /unknown scope/);
  assert.throws(bad({ changes: [{ scope: "constructor", record: {} }], expectedVersions: {}, reason: "x" }), /unknown scope/);
  assert.throws(bad({ changes: [belief()], expectedVersions: { beliefs: 0 }, reason: " " }), /reason/);
  assert.throws(bad({ changes: "all", reason: "x" }), MemoryRejected);
  assert.throws(() => commit([belief({ confidence: "high" as never })], { beliefs: 0 }), /confidence must be number/);
  assert.throws(() => commit([belief({ visibility: "secret" as never })], { beliefs: 0 }), /visibility/);
  assert.throws(() => commit([belief({ evidence: "private" as never })], { beliefs: 0 }), /evidence/);
  assert.deepEqual(reader.snapshot("private").beliefs, []);
});

test("a database from the first version is upgraded in place", () => {
  const old = join(folder, "old.db");
  const db = new DatabaseSync(old);
  db.exec(`
    CREATE TABLE events (event_id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, time REAL NOT NULL,
      confidence REAL NOT NULL, visibility TEXT NOT NULL, simulated INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    CREATE TABLE beliefs (id TEXT PRIMARY KEY, subject TEXT NOT NULL, statement TEXT NOT NULL, confidence REAL NOT NULL,
      retracted INTEGER NOT NULL, visibility TEXT NOT NULL, evidence TEXT NOT NULL) STRICT;
    CREATE TABLE tendencies (id TEXT PRIMARY KEY, description TEXT NOT NULL, strength REAL NOT NULL,
      visibility TEXT NOT NULL, evidence TEXT NOT NULL) STRICT;
    INSERT INTO events VALUES ('old', 'mic', 'transcript_final', 5, 1, 'private', 0, '{"text":"旧的一句话"}');
    INSERT INTO beliefs VALUES ('b0', '用户', '用户养了一只猫', 0.9, 0, 'private', '["old"]');
  `);
  db.close();
  const upgraded = new MemoryCommitter(old);
  const view = new MemoryReader(old);
  try {
    assert.deepEqual(view.snapshot("private").beliefs.map((b) => b.statement), ["用户养了一只猫"]);
    assert.deepEqual(view.eventsAfter(0).map((e) => [e.eventId, e.sessionId]), [["old", undefined]]);
    upgraded.commit({ changes: [belief({ id: "b1", evidence: ["old"], context: "新字段" })], expectedVersions: { beliefs: 0 }, reason: "after upgrade" });
    assert.equal(view.snapshot("private").beliefs.find((b) => b.id === "b1")!.context, "新字段");
  } finally {
    view.close();
    upgraded.close();
  }
  const reopened = new DatabaseSync(old);
  assert.equal(reopened.prepare("PRAGMA user_version").get()!["user_version"], 2);
  reopened.exec("PRAGMA user_version = 99");
  reopened.close();
  assert.throws(() => new MemoryCommitter(old), /schema 99/);
});

test("the compiled context follows the scene, keeps room for promises, and respects the audience", () => {
  const beliefs = ["用户喜欢下雨天", "用户讨厌迟到", "用户在学统计", "用户养了一只猫"].map((statement, i) =>
    belief({ id: `b${i}`, statement, confidence: 0.9 - i / 10 }));
  const promises: Change[] = [1, 2, 3].map((n) => ({
    scope: "commitments",
    record: { id: `c${n}`, visibility: "private", evidence: ["private"], person: "用户", promise: `约定${n}`, dueAt: n, status: "open" },
  }));
  commit([...beliefs, ...promises], { beliefs: 0, commitments: 0 });
  const compiler = new ContextCompiler(reader, { limit: 4, handoffReserve: 2 });
  const context = compiler.compile("private", "你的那只猫今天怎么样");
  assert.deepEqual(context.commitments.map((c) => c.id), ["c1", "c2"]);
  assert.deepEqual(context.beliefs.map((b) => b.statement), ["用户养了一只猫", "用户喜欢下雨天"]);
  assert.deepEqual(compiler.compile("private", "统计作业").beliefs[0]!.statement, "用户在学统计");
  assert.deepEqual(compiler.compile("public", "猫").beliefs, []);
  committer.retractBelief("b3", "private2", "猫是邻居的");
  assert.ok(!compiler.compile("private", "你的那只猫今天怎么样").beliefs.some((b) => b.id === "b3"), "a commit refreshes it");
});

test("quiet stretches of the event log become episodes, once, from real events only", async () => {
  let now = 0;
  const log = (source: "mic" | "playback", id: string, text: string, time: number, simulated = false) =>
    committer.appendEvent({
      ...event(source, source === "mic" ? "transcript_final" : "finished", text, { eventId: id, time, simulated, payload: { text } }),
      sessionId: "s1",
    });
  const consolidator = new EpisodeConsolidator({ committer, reader, allowSimulated: false, episodeGapMs: 1000, clock: () => now });
  log("mic", "u1", "今天打了五层", 10_000);
  log("playback", "p1", "辛苦了。", 10_200);
  log("playback", "p2", "假的声音", 10_300, true);
  log("mic", "u2", "明天继续", 20_000);
  now = 20_500;
  assert.equal(await consolidator.run(AbortSignal.timeout(1000)), 2, "the setup events and the first exchange are closed");
  const episodes = () => reader.snapshot("private").episodes;
  assert.deepEqual(episodes().map((e) => e.summary).filter((s) => s.includes("五层")), ["博士：今天打了五层 她：辛苦了。"]);
  assert.deepEqual(episodes().find((e) => e.summary.includes("五层"))!.evidence, ["u1", "p1"]);
  assert.ok(!episodes().some((e) => e.summary.includes("明天")), "the last exchange may still be going on");
  now = 30_000;
  assert.equal(await consolidator.run(AbortSignal.timeout(1000)), 1);
  assert.equal(await consolidator.run(AbortSignal.timeout(1000)), 0, "nothing is consolidated twice");
  const busy = new EpisodeConsolidator({ committer, reader, allowSimulated: false, episodeGapMs: 1000, clock: () => now, busy: () => true });
  log("mic", "u3", "还在吗", 40_000);
  now = 50_000;
  assert.equal(await busy.run(AbortSignal.timeout(1000)), 0, "it yields while she is busy");
});
