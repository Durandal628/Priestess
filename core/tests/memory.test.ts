import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Belief, Change, Versions } from "../src/memory/records.ts";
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
  committer.appendEvent(
    event("live_chat", "message", "hello", { eventId: "public", simulated: false, visibility: "public" }),
  );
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
