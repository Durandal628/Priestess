import type { Visibility } from "../events.ts";

interface RecordBase {
  readonly id: string;
  readonly visibility: Visibility;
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
  readonly context?: string;
  readonly supersedes?: string;
}

export interface RelationshipObservation extends RecordBase {
  readonly person: string;
  readonly observation: string;
  readonly observedAt: number;
}

export interface Tendency extends RecordBase {
  readonly description: string;
  readonly strength: number;
  readonly baseline?: number;
  readonly floor?: number;
  readonly ceiling?: number;
  readonly maxStep?: number;
  readonly context?: string;
  readonly counterEvidence?: readonly string[];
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

export type Scope = keyof RecordTypes;
export type Versions = Readonly<Record<Scope, number>>;
export type Change = { [S in Scope]: { readonly scope: S; readonly record: RecordTypes[S] } }[Scope];

export interface Proposal {
  readonly changes: readonly Change[];
  readonly expectedVersions: Partial<Versions>;
  readonly reason: string;
}
