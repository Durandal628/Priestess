import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  authorityRank, eventAuthority, VISIBILITIES, visibilityRank, type Event, type Source, type Visibility,
} from "../events.ts";
import type { Change, Proposal, RecordTypes, Scope, Versions } from "./records.ts";

const SCHEMA_SQL = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const SCHEMA_VERSION = 2;
const ADDED_COLUMNS: readonly (readonly [string, string, string])[] = [
  ["events", "session_id", "TEXT"],
  ["events", "received_at", "REAL"],
  ["beliefs", "context", "TEXT"],
  ["beliefs", "supersedes", "TEXT"],
  ["tendencies", "baseline", "REAL"],
  ["tendencies", "floor", "REAL"],
  ["tendencies", "ceiling", "REAL"],
  ["tendencies", "max_step", "REAL"],
  ["tendencies", "context", "TEXT"],
  ["tendencies", "counter_evidence", "TEXT"],
];
const DEFAULT_MAX_STEP = 0.2;
const TENDENCY_MIN_EVIDENCE = 2;
const UNTRUSTED_CONFIDENCE_CAP = 0.5;
const OWN_OUTPUT: readonly Source[] = ["playback", "runtime"];

type FieldType = "string" | "number" | "boolean" | "strings";

interface Field {
  readonly column: string;
  readonly type: FieldType;
  readonly optional?: boolean;
  readonly nullable?: boolean;
}

interface Table {
  readonly fields: Readonly<Record<string, Field>>;
  readonly text: string;
  readonly appendOnly: boolean;
}

const TABLES: Record<Scope, Table> = {
  episodes: {
    fields: {
      startedAt: { column: "started_at", type: "number" },
      endedAt: { column: "ended_at", type: "number" },
      summary: { column: "summary", type: "string" },
    },
    text: "summary",
    appendOnly: true,
  },
  beliefs: {
    fields: {
      subject: { column: "subject", type: "string" },
      statement: { column: "statement", type: "string" },
      confidence: { column: "confidence", type: "number" },
      retracted: { column: "retracted", type: "boolean" },
      context: { column: "context", type: "string", optional: true },
      supersedes: { column: "supersedes", type: "string", optional: true },
    },
    text: "statement",
    appendOnly: false,
  },
  relationship_observations: {
    fields: {
      person: { column: "person", type: "string" },
      observation: { column: "observation", type: "string" },
      observedAt: { column: "observed_at", type: "number" },
    },
    text: "observation",
    appendOnly: true,
  },
  tendencies: {
    fields: {
      description: { column: "description", type: "string" },
      strength: { column: "strength", type: "number" },
      baseline: { column: "baseline", type: "number", optional: true },
      floor: { column: "floor", type: "number", optional: true },
      ceiling: { column: "ceiling", type: "number", optional: true },
      maxStep: { column: "max_step", type: "number", optional: true },
      context: { column: "context", type: "string", optional: true },
      counterEvidence: { column: "counter_evidence", type: "strings", optional: true },
    },
    text: "description",
    appendOnly: false,
  },
  commitments: {
    fields: {
      person: { column: "person", type: "string" },
      promise: { column: "promise", type: "string" },
      dueAt: { column: "due_at", type: "number", nullable: true },
      status: { column: "status", type: "string" },
    },
    text: "promise",
    appendOnly: false,
  },
};
const SCOPES = Object.keys(TABLES) as Scope[];

export class CommitterBusy extends Error {}
export class MemoryRejected extends Error {}
export class VersionConflict extends Error {}

export interface MemorySnapshot {
  readonly audience: Visibility;
  readonly versions: Versions;
  readonly episodes: readonly RecordTypes["episodes"][];
  readonly beliefs: readonly RecordTypes["beliefs"][];
  readonly observations: readonly RecordTypes["relationship_observations"][];
  readonly tendencies: readonly RecordTypes["tendencies"][];
  readonly commitments: readonly RecordTypes["commitments"][];
}

export interface SearchHit {
  readonly scope: Scope;
  readonly recordId: string;
  readonly text: string;
}

export interface StoredEvent extends Event {
  readonly cursor: number;
}

export interface StateChange {
  readonly scope: Scope;
  readonly version: number;
  readonly recordId: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly reason: string;
  readonly committedAt: number;
}

type Row = Record<string, unknown>;

function isScope(value: unknown): value is Scope {
  return typeof value === "string" && Object.hasOwn(TABLES, value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v);
}

function readVersions(db: DatabaseSync): Versions {
  const versions = Object.fromEntries(SCOPES.map((s) => [s, 0])) as Record<Scope, number>;
  for (const row of db.prepare("SELECT scope, MAX(version) AS version FROM state_versions GROUP BY scope").all()) {
    if (isScope(row["scope"])) versions[row["scope"]] = row["version"] as number;
  }
  return versions;
}

function toRecord<S extends Scope>(scope: S, row: Row): RecordTypes[S] {
  const record: Row = {
    id: row["id"],
    visibility: row["visibility"],
    evidence: JSON.parse(row["evidence"] as string),
  };
  for (const [name, field] of Object.entries(TABLES[scope].fields)) {
    const value = row[field.column];
    if (value === null || value === undefined) {
      if (field.nullable) record[name] = null;
      continue;
    }
    if (field.type === "boolean") record[name] = Boolean(value);
    else if (field.type === "strings") record[name] = JSON.parse(value as string);
    else record[name] = value;
  }
  return record as unknown as RecordTypes[S];
}

function toEvent(row: Row): StoredEvent {
  return {
    cursor: row["rowid"] as number,
    eventId: row["event_id"] as string,
    source: row["source"] as Source,
    kind: row["kind"] as string,
    time: row["time"] as number,
    confidence: row["confidence"] as number,
    visibility: row["visibility"] as Visibility,
    simulated: Boolean(row["simulated"]),
    payload: JSON.parse(row["payload"] as string),
    ...(row["session_id"] === null ? {} : { sessionId: row["session_id"] as string }),
    ...(row["received_at"] === null ? {} : { receivedAt: row["received_at"] as number }),
  };
}

function migrate(db: DatabaseSync): void {
  const version = db.prepare("PRAGMA user_version").get()!["user_version"] as number;
  if (version > SCHEMA_VERSION) throw new Error(`memory database has schema ${version}; this code knows ${SCHEMA_VERSION}`);
  db.exec(SCHEMA_SQL);
  for (const [table, column, type] of ADDED_COLUMNS) {
    const present = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c["name"] === column);
    if (!present) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

export class MemoryCommitter {
  readonly #lock: DatabaseSync;
  readonly #db: DatabaseSync;
  readonly #allowSimulated: boolean;
  readonly #clock: () => number;

  constructor(path: string, options: { allowSimulated?: boolean; clock?: () => number } = {}) {
    this.#allowSimulated = options.allowSimulated ?? false;
    this.#clock = options.clock ?? Date.now;
    mkdirSync(dirname(path), { recursive: true });
    this.#lock = new DatabaseSync(`${path}.lock`, { timeout: 0 });
    try {
      this.#lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      this.#lock.close();
      if (/locked|busy/i.test((error as Error).message)) throw new CommitterBusy(path);
      throw error;
    }
    try {
      this.#db = new DatabaseSync(path, { timeout: 5000 });
      this.#db.exec("PRAGMA journal_mode = WAL");
      migrate(this.#db);
    } catch (error) {
      this.#lock.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
    this.#lock.close();
  }

  appendEvent(event: Event): boolean {
    const result = this.#db
      .prepare(
        "INSERT OR IGNORE INTO events (event_id, source, kind, time, confidence, visibility, simulated, payload, " +
        "session_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.eventId, event.source, event.kind, event.time, event.confidence, event.visibility,
        Number(event.simulated), JSON.stringify(event.payload), event.sessionId ?? null, event.receivedAt ?? null,
      );
    return result.changes === 1;
  }

  setMeta(key: string, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  commit(proposal: Proposal): Versions {
    if (typeof proposal !== "object" || proposal === null || !Array.isArray(proposal.changes)) {
      throw new MemoryRejected("a proposal needs a list of changes");
    }
    if (!proposal.changes.length) throw new MemoryRejected("empty proposal");
    if (typeof proposal.reason !== "string" || !proposal.reason.trim()) throw new MemoryRejected("a proposal needs a reason");
    for (const change of proposal.changes) {
      if (!isScope(change?.scope)) throw new MemoryRejected(`unknown scope ${JSON.stringify(change?.scope)}`);
    }
    const scopes = SCOPES.filter((s) => proposal.changes.some((c) => c.scope === s));
    return this.#transaction(proposal.reason, scopes, proposal.expectedVersions ?? {}, (next) => {
      for (const change of proposal.changes) this.#apply(change, next[change.scope]);
    });
  }

  retractBelief(id: string, evidenceEventId: string, reason: string): Versions {
    return this.#transaction(reason, ["beliefs"], null, (next) => {
      const [evidence] = this.#evidence([evidenceEventId], `beliefs/${id}`);
      if (authorityRank(eventAuthority(evidence!)) < authorityRank("operator")) {
        throw new MemoryRejected("only the user can retract a belief directly");
      }
      const row = this.#db.prepare("SELECT * FROM beliefs WHERE id = ?").get(id);
      if (!row) throw new MemoryRejected(`beliefs/${id} does not exist`);
      const before = toRecord("beliefs", row);
      const after = { ...before, retracted: true, evidence: [...new Set([...before.evidence, evidenceEventId])] };
      this.#db
        .prepare("UPDATE beliefs SET retracted = 1, evidence = ? WHERE id = ?")
        .run(JSON.stringify(after.evidence), id);
      this.#db.prepare("DELETE FROM memory_fts WHERE scope = 'beliefs' AND record_id = ?").run(id);
      this.#logChange("beliefs", next.beliefs, id, before, after);
    });
  }

  #transaction(
    reason: string, scopes: readonly Scope[], expected: Partial<Versions> | null, work: (next: Versions) => void,
  ): Versions {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const versions = { ...readVersions(this.#db) };
      for (const scope of scopes) {
        if (expected) {
          const wanted = expected[scope];
          if (wanted === undefined) throw new MemoryRejected(`no expected version for ${scope}`);
          if (wanted !== versions[scope]) {
            throw new VersionConflict(`${scope} is at version ${versions[scope]}, proposal expected ${wanted}`);
          }
        }
        versions[scope]++;
      }
      work(versions);
      const bump = this.#db.prepare("INSERT INTO state_versions VALUES (?, ?, ?, ?)");
      for (const scope of scopes) bump.run(scope, versions[scope], this.#clock(), reason);
      this.#db.exec("COMMIT");
      return versions;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #apply(change: Change, version: number): void {
    const { scope, record } = change;
    const label = `${scope}/${record?.id}`;
    if (typeof record !== "object" || record === null || typeof record.id !== "string" || !record.id) {
      throw new MemoryRejected(`${scope}: a record needs an id`);
    }
    if (!VISIBILITIES.includes(record.visibility)) throw new MemoryRejected(`${label} has no valid visibility`);
    if (!isStrings(record.evidence) || !record.evidence.length) throw new MemoryRejected(`${label} has no evidence`);
    const previous = this.#db.prepare(`SELECT * FROM ${scope} WHERE id = ?`).get(record.id);
    const evidence = this.#evidence(record.evidence, label);
    for (const event of evidence) {
      if (visibilityRank(record.visibility) < visibilityRank(event.visibility)) {
        throw new MemoryRejected(`${label} would be more visible than its evidence`);
      }
    }
    let stored: Change["record"] = record;
    if (change.scope !== "episodes" && evidence.every((e) => OWN_OUTPUT.includes(e.source))) {
      throw new MemoryRejected(`${label} rests only on her own output, which is not a fact`);
    }
    if (change.scope === "beliefs") this.#checkBelief(change.record, evidence, label, version);
    if (change.scope === "tendencies") stored = this.#checkTendency(change.record, previous, evidence, label);
    this.#write(scope, stored, label);
    this.#logChange(scope, version, record.id, previous ? toRecord(scope, previous) : null, stored);
  }

  #checkBelief(record: RecordTypes["beliefs"], evidence: readonly Event[], label: string, version: number): void {
    const trusted = evidence.some((e) => authorityRank(eventAuthority(e)) >= authorityRank("trusted"));
    if (!trusted && record.confidence > UNTRUSTED_CONFIDENCE_CAP) {
      throw new MemoryRejected(
        `${label} rests only on untrusted input, so its confidence cannot exceed ${UNTRUSTED_CONFIDENCE_CAP}`,
      );
    }
    if (record.supersedes === undefined) return;
    if (record.supersedes === record.id) throw new MemoryRejected(`${label} cannot supersede itself`);
    const old = this.#db.prepare("SELECT * FROM beliefs WHERE id = ?").get(record.supersedes);
    if (!old) throw new MemoryRejected(`${label} supersedes ${record.supersedes}, which does not exist`);
    const before = toRecord("beliefs", old);
    if (before.retracted) return;
    this.#db.prepare("UPDATE beliefs SET retracted = 1 WHERE id = ?").run(record.supersedes);
    this.#db.prepare("DELETE FROM memory_fts WHERE scope = 'beliefs' AND record_id = ?").run(record.supersedes);
    this.#logChange("beliefs", version, record.supersedes, before, { ...before, retracted: true });
  }

  #checkTendency(
    record: RecordTypes["tendencies"], previous: Row | undefined, evidence: readonly Event[], label: string,
  ): RecordTypes["tendencies"] {
    if (new Set(record.evidence).size < TENDENCY_MIN_EVIDENCE) {
      throw new MemoryRejected(`${label} needs at least ${TENDENCY_MIN_EVIDENCE} separate events as evidence`);
    }
    if (!evidence.some((e) => authorityRank(eventAuthority(e)) >= authorityRank("trusted"))) {
      throw new MemoryRejected(`${label} rests only on untrusted input`);
    }
    if (record.counterEvidence !== undefined) {
      if (!isStrings(record.counterEvidence)) throw new MemoryRejected(`${label} has malformed counterEvidence`);
      this.#evidence(record.counterEvidence, label);
    }
    const old = previous ? toRecord("tendencies", previous) : null;
    const baseline = old?.baseline ?? record.baseline ?? 0;
    const floor = old?.floor ?? record.floor ?? 0;
    const ceiling = old?.ceiling ?? record.ceiling ?? 1;
    const maxStep = old?.maxStep ?? record.maxStep ?? DEFAULT_MAX_STEP;
    for (const [name, value] of Object.entries({ baseline, floor, ceiling, maxStep, strength: record.strength })) {
      if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new MemoryRejected(`${label}: ${name} must be 0 to 1`);
    }
    if (floor > ceiling || baseline < floor || baseline > ceiling) throw new MemoryRejected(`${label} has an impossible range`);
    if (record.strength < floor || record.strength > ceiling) {
      throw new MemoryRejected(`${label}: strength must stay between ${floor} and ${ceiling}`);
    }
    const from = old?.strength ?? baseline;
    if (Math.abs(record.strength - from) > maxStep + 1e-9) {
      throw new MemoryRejected(`${label}: strength may move by at most ${maxStep} at a time, from ${from}`);
    }
    return { ...record, baseline, floor, ceiling, maxStep };
  }

  #evidence(ids: readonly string[], label: string): Event[] {
    const find = this.#db.prepare("SELECT rowid, * FROM events WHERE event_id = ?");
    return ids.map((eventId) => {
      const row = find.get(eventId);
      if (!row) throw new MemoryRejected(`${label}: evidence ${eventId} is not in the event log`);
      const event = toEvent(row);
      if (event.simulated && !this.#allowSimulated) throw new MemoryRejected(`${label}: evidence ${eventId} is simulated`);
      return event;
    });
  }

  #write(scope: Scope, record: Change["record"], label: string): void {
    const table = TABLES[scope];
    const given = record as unknown as Row;
    const row: Record<string, SQLInputValue> = {
      id: record.id,
      visibility: record.visibility,
      evidence: JSON.stringify(record.evidence),
    };
    for (const [name, field] of Object.entries(table.fields)) {
      const value = given[name];
      if (value === undefined || value === null) {
        if (value === undefined ? !field.optional : !field.nullable) throw new MemoryRejected(`${label} lacks ${name}`);
        row[field.column] = null;
        continue;
      }
      const valid = field.type === "strings"
        ? isStrings(value)
        : field.type === "number" ? Number.isFinite(value) : typeof value === field.type;
      if (!valid) throw new MemoryRejected(`${label}: ${name} must be ${field.type}`);
      row[field.column] = field.type === "strings"
        ? JSON.stringify(value)
        : field.type === "boolean" ? Number(value) : (value as SQLInputValue);
    }
    const names = Object.keys(row);
    const verb = table.appendOnly ? "INSERT" : "INSERT OR REPLACE";
    try {
      this.#db
        .prepare(`${verb} INTO ${scope} (${names.join(", ")}) VALUES (${names.map((n) => `:${n}`).join(", ")})`)
        .run(row);
    } catch (error) {
      throw new MemoryRejected(`${label}: ${(error as Error).message}`);
    }
    this.#db.prepare("DELETE FROM memory_fts WHERE scope = ? AND record_id = ?").run(scope, record.id);
    if (scope === "beliefs" && given["retracted"]) return;
    this.#db
      .prepare("INSERT INTO memory_fts (text, scope, record_id, visibility) VALUES (?, ?, ?, ?)")
      .run(row[table.text]!, scope, record.id, record.visibility);
  }

  #logChange(scope: Scope, version: number, recordId: string, before: unknown, after: unknown): void {
    this.#db
      .prepare("INSERT INTO state_changes (scope, version, record_id, before, after) VALUES (?, ?, ?, ?, ?)")
      .run(scope, version, recordId, before === null ? null : JSON.stringify(before), JSON.stringify(after));
  }
}

export class MemoryReader {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  }

  close(): void {
    this.#db.close();
  }

  versions(): Versions {
    return readVersions(this.#db);
  }

  snapshot(audience: Visibility, limit = 20): MemorySnapshot {
    this.#db.exec("BEGIN");
    try {
      return {
        audience,
        versions: readVersions(this.#db),
        episodes: this.#read("episodes", audience, limit, "1", "ended_at DESC"),
        beliefs: this.#read("beliefs", audience, limit, "retracted = 0", "confidence DESC"),
        observations: this.#read("relationship_observations", audience, limit, "1", "observed_at DESC"),
        tendencies: this.#read("tendencies", audience, limit, "1", "strength DESC"),
        commitments: this.#read("commitments", audience, limit, "status = 'open'", "due_at IS NULL, due_at"),
      };
    } finally {
      this.#db.exec("ROLLBACK");
    }
  }

  search(query: string, audience: Visibility, limit = 10): SearchHit[] {
    const term = query.trim();
    if (!term) return [];
    const allowed = allowedFor(audience);
    const indexed = [...term].length >= 3;
    const sql =
      `SELECT scope, record_id, text FROM memory_fts WHERE ${indexed ? "memory_fts MATCH ?" : "instr(text, ?) > 0"} ` +
      `AND visibility IN (${marks(allowed)}) ORDER BY ${indexed ? "rank" : "rowid DESC"} LIMIT ?`;
    return this.#db
      .prepare(sql)
      .all(indexed ? `"${term.replaceAll('"', '""')}"` : term, ...allowed, limit)
      .map((r) => ({ scope: r["scope"] as Scope, recordId: r["record_id"] as string, text: r["text"] as string }));
  }

  eventsAfter(cursor: number, limit = 500): StoredEvent[] {
    return this.#db
      .prepare("SELECT rowid, * FROM events WHERE rowid > ? ORDER BY rowid LIMIT ?")
      .all(cursor, limit)
      .map(toEvent);
  }

  meta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row ? (row["value"] as string) : null;
  }

  history(scope: Scope, recordId: string): StateChange[] {
    return this.#db
      .prepare(
        "SELECT c.scope, c.version, c.record_id, c.before, c.after, v.reason, v.committed_at FROM state_changes c " +
        "JOIN state_versions v ON v.scope = c.scope AND v.version = c.version " +
        "WHERE c.scope = ? AND c.record_id = ? ORDER BY c.version",
      )
      .all(scope, recordId)
      .map((r) => ({
        scope: r["scope"] as Scope,
        version: r["version"] as number,
        recordId: r["record_id"] as string,
        before: r["before"] === null ? null : JSON.parse(r["before"] as string),
        after: JSON.parse(r["after"] as string),
        reason: r["reason"] as string,
        committedAt: r["committed_at"] as number,
      }));
  }

  #read<S extends Scope>(scope: S, audience: Visibility, limit: number, where: string, order: string): RecordTypes[S][] {
    const allowed = allowedFor(audience);
    return this.#db
      .prepare(`SELECT * FROM ${scope} WHERE ${where} AND visibility IN (${marks(allowed)}) ORDER BY ${order} LIMIT ?`)
      .all(...allowed, limit)
      .map((row) => toRecord(scope, row));
  }
}

function allowedFor(audience: Visibility): Visibility[] {
  return VISIBILITIES.filter((v) => visibilityRank(v) <= visibilityRank(audience));
}

function marks(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}
