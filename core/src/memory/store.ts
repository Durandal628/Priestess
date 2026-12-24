/** One committer writes; readers take consistent snapshots. */

import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { VISIBILITIES, visibilityRank, type Event, type Visibility } from "../events.ts";
import type { Change, Proposal, RecordTypes, Scope, Versions } from "./records.ts";

const SCHEMA_SQL = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

interface Table {
  /** Record field to column, besides id, visibility and evidence. */
  readonly columns: Readonly<Record<string, string>>;
  readonly text: string;
  readonly appendOnly: boolean;
}

const TABLES: Record<Scope, Table> = {
  episodes: {
    columns: { startedAt: "started_at", endedAt: "ended_at", summary: "summary" },
    text: "summary",
    appendOnly: true,
  },
  beliefs: {
    columns: { subject: "subject", statement: "statement", confidence: "confidence", retracted: "retracted" },
    text: "statement",
    appendOnly: false,
  },
  relationship_observations: {
    columns: { person: "person", observation: "observation", observedAt: "observed_at" },
    text: "observation",
    appendOnly: true,
  },
  tendencies: {
    columns: { description: "description", strength: "strength" },
    text: "description",
    appendOnly: false,
  },
  commitments: {
    columns: { person: "person", promise: "promise", dueAt: "due_at", status: "status" },
    text: "promise",
    appendOnly: false,
  },
};
const SCOPES = Object.keys(TABLES) as Scope[];

/** Another committer holds this database. */
export class CommitterBusy extends Error {}
/** The proposal breaks a rule. Nothing was written. */
export class MemoryRejected extends Error {}
/** The state changed since the proposal's snapshot. Nothing was written; take a new snapshot. */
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

function readVersions(db: DatabaseSync): Versions {
  const versions = Object.fromEntries(SCOPES.map((s) => [s, 0])) as Record<Scope, number>;
  for (const row of db.prepare("SELECT scope, MAX(version) AS version FROM state_versions GROUP BY scope").all()) {
    versions[row["scope"] as Scope] = row["version"] as number;
  }
  return versions;
}

/** The only writer. A lock keeps a second one out, in this process or another; a crash releases it. */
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
      this.#lock.exec("BEGIN EXCLUSIVE"); // held, never committed, until close
    } catch (error) {
      this.#lock.close();
      if (/locked|busy/i.test((error as Error).message)) throw new CommitterBusy(path);
      throw error;
    }
    try {
      this.#db = new DatabaseSync(path, { timeout: 5000 });
      this.#db.exec("PRAGMA journal_mode = WAL");
      this.#db.exec(SCHEMA_SQL);
    } catch (error) {
      this.#lock.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
    this.#lock.close();
  }

  /** Log an event. Returns false if this eventId is already there. */
  appendEvent(event: Event): boolean {
    const result = this.#db
      .prepare("INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        event.eventId, event.source, event.kind, event.time, event.confidence, event.visibility,
        Number(event.simulated), JSON.stringify(event.payload),
      );
    return result.changes === 1;
  }

  /** Apply all of a proposal or none of it. Returns the versions afterwards. */
  commit(proposal: Proposal): Versions {
    if (!proposal.changes.length) throw new MemoryRejected("empty proposal");
    const scopes = SCOPES.filter((s) => proposal.changes.some((c) => c.scope === s));
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const versions = { ...readVersions(this.#db) };
      for (const scope of scopes) {
        const expected = proposal.expectedVersions[scope];
        if (expected === undefined) throw new MemoryRejected(`no expected version for ${scope}`);
        if (expected !== versions[scope]) {
          throw new VersionConflict(`${scope} is at version ${versions[scope]}, proposal expected ${expected}`);
        }
      }
      for (const change of proposal.changes) {
        this.#checkEvidence(change);
        this.#write(change);
      }
      const bump = this.#db.prepare("INSERT INTO state_versions VALUES (?, ?, ?, ?)");
      for (const scope of scopes) bump.run(scope, ++versions[scope], this.#clock(), proposal.reason);
      this.#db.exec("COMMIT");
      return versions;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #checkEvidence({ scope, record }: Change): void {
    if (!record.evidence.length) throw new MemoryRejected(`${scope}/${record.id} has no evidence`);
    const find = this.#db.prepare("SELECT simulated, visibility FROM events WHERE event_id = ?");
    for (const eventId of record.evidence) {
      const event = find.get(eventId);
      if (!event) throw new MemoryRejected(`evidence ${eventId} is not in the event log`);
      if (event["simulated"] && !this.#allowSimulated) throw new MemoryRejected(`evidence ${eventId} is simulated`);
      if (visibilityRank(record.visibility) < visibilityRank(event["visibility"] as Visibility)) {
        throw new MemoryRejected(`${scope}/${record.id} would be more visible than its evidence`);
      }
    }
  }

  #write({ scope, record }: Change): void {
    const table = TABLES[scope];
    const fields = record as unknown as Record<string, SQLInputValue | boolean>;
    const row: Record<string, SQLInputValue> = {
      id: record.id,
      visibility: record.visibility,
      evidence: JSON.stringify(record.evidence),
    };
    for (const [field, column] of Object.entries(table.columns)) {
      const value = fields[field];
      if (value === undefined) throw new MemoryRejected(`${scope}/${record.id} lacks ${field}`);
      row[column] = typeof value === "boolean" ? Number(value) : value;
    }
    const names = Object.keys(row);
    const verb = table.appendOnly ? "INSERT" : "INSERT OR REPLACE";
    try {
      this.#db
        .prepare(`${verb} INTO ${scope} (${names.join(", ")}) VALUES (${names.map((n) => `:${n}`).join(", ")})`)
        .run(row);
    } catch (error) {
      throw new MemoryRejected(`${scope}/${record.id}: ${(error as Error).message}`);
    }
    this.#db.prepare("DELETE FROM memory_fts WHERE scope = ? AND record_id = ?").run(scope, record.id);
    if (scope === "beliefs" && record.retracted) return;
    this.#db
      .prepare("INSERT INTO memory_fts (text, scope, record_id, visibility) VALUES (?, ?, ?, ?)")
      .run(row[table.text]!, scope, record.id, record.visibility);
  }
}

/** Read-only access to a database the committer has created. */
export class MemoryReader {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  }

  close(): void {
    this.#db.close();
  }

  /** Everything as of one moment, limited to what this audience may learn. */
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
    // Trigram search cannot match one or two characters, and many Chinese words are two.
    const indexed = [...term].length >= 3;
    const sql =
      `SELECT scope, record_id, text FROM memory_fts WHERE ${indexed ? "memory_fts MATCH ?" : "instr(text, ?) > 0"} ` +
      `AND visibility IN (${marks(allowed)}) ORDER BY ${indexed ? "rank" : "rowid DESC"} LIMIT ?`;
    return this.#db
      .prepare(sql)
      .all(indexed ? `"${term.replaceAll('"', '""')}"` : term, ...allowed, limit)
      .map((r) => ({ scope: r["scope"] as Scope, recordId: r["record_id"] as string, text: r["text"] as string }));
  }

  #read<S extends Scope>(scope: S, audience: Visibility, limit: number, where: string, order: string): RecordTypes[S][] {
    const allowed = allowedFor(audience);
    const rows = this.#db
      .prepare(`SELECT * FROM ${scope} WHERE ${where} AND visibility IN (${marks(allowed)}) ORDER BY ${order} LIMIT ?`)
      .all(...allowed, limit);
    return rows.map((row) => {
      const record: Record<string, unknown> = {
        id: row["id"],
        visibility: row["visibility"],
        evidence: JSON.parse(row["evidence"] as string),
      };
      for (const [field, column] of Object.entries(TABLES[scope].columns)) record[field] = row[column];
      if (scope === "beliefs") record["retracted"] = Boolean(record["retracted"]);
      return record as unknown as RecordTypes[S];
    });
  }
}

function allowedFor(audience: Visibility): Visibility[] {
  return VISIBILITIES.filter((v) => visibilityRank(v) <= visibilityRank(audience));
}

function marks(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}
