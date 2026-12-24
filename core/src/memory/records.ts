/** Typed memory records and the proposals that carry them to the committer. */

import type { Visibility } from "../events.ts";

interface RecordBase {
  readonly id: string;
  readonly visibility: Visibility;
  /** eventIds this rests on; at least one. */
  readonly evidence: readonly string[];
}

export interface Episode extends RecordBase {
  readonly startedAt: number;
  readonly endedAt: number;
  readonly summary: string;
}

export interface Belief extends RecordBase {
  readonly subject: string;
  readonly statement: string;
  readonly confidence: number;
  readonly retracted: boolean;
}

/** What was observed, not a score. Interpretations belong in beliefs. */
export interface RelationshipObservation extends RecordBase {
  readonly person: string;
  readonly observation: string;
  readonly observedAt: number;
}

/** A habit that grew from experience. It sits beside the persona baseline and never edits it. */
export interface Tendency extends RecordBase {
  readonly description: string;
  readonly strength: number;
}

export interface Commitment extends RecordBase {
  readonly person: string;
  readonly promise: string;
  readonly dueAt: number | null;
  readonly status: "open" | "kept" | "broken" | "withdrawn";
}

export interface RecordTypes {
  episodes: Episode;
  beliefs: Belief;
  relationship_observations: RelationshipObservation;
  tendencies: Tendency;
  commitments: Commitment;
}

/** A scope is a table name and the unit of versioning. */
export type Scope = keyof RecordTypes;
export type Versions = Readonly<Record<Scope, number>>;
export type Change = { [S in Scope]: { readonly scope: S; readonly record: RecordTypes[S] } }[Scope];

/** Changes to commit together, and the versions they were based on (from a snapshot). */
export interface Proposal {
  readonly changes: readonly Change[];
  readonly expectedVersions: Partial<Versions>;
  readonly reason: string;
}
