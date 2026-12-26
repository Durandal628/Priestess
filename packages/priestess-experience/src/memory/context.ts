import type { Visibility } from "../events.ts";
import type { MemoryReader, MemorySnapshot } from "./store.ts";

const POOL_FACTOR = 3;

const SINGLE_WEIGHT = 0.1;

function grams(text: string): Set<string> {
  const characters = [...text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")];
  const out = new Set<string>(characters);
  for (let i = 0; i + 1 < characters.length; i++) out.add(characters[i]! + characters[i + 1]!);
  return out;
}

function relevance(query: Set<string>, text: string): number {
  let score = 0;
  for (const gram of grams(text)) if (query.has(gram)) score += [...gram].length > 1 ? 1 : SINGLE_WEIGHT;
  return score;
}

function ranked<T>(records: readonly T[], query: Set<string>, text: (record: T) => string): T[] {
  return records
    .map((record, index) => ({ record, index, score: relevance(query, text(record)) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.record);
}

export class ContextCompiler {
  readonly #reader: MemoryReader;
  readonly #limit: number;
  readonly #reserve: number;
  readonly #pools = new Map<Visibility, { key: string; pool: MemorySnapshot }>();

  constructor(reader: MemoryReader, options: { limit: number; handoffReserve: number }) {
    this.#reader = reader;
    this.#limit = options.limit;
    this.#reserve = options.handoffReserve;
  }

  invalidate(): void {
    this.#pools.clear();
  }

  compile(audience: Visibility, scene: string): MemorySnapshot {
    const pool = this.#pool(audience);
    const query = grams(scene);
    const commitments = pool.commitments.slice(0, this.#reserve);
    const lists = {
      beliefs: ranked(pool.beliefs, query, (b) => `${b.subject}${b.statement}${b.context ?? ""}`),
      episodes: ranked(pool.episodes, query, (e) => e.summary),
      observations: ranked(pool.observations, query, (o) => `${o.person}${o.observation}`),
      tendencies: ranked(pool.tendencies, query, (t) => `${t.description}${t.context ?? ""}`),
    };
    const taken = { beliefs: 0, episodes: 0, observations: 0, tendencies: 0 };
    const names = Object.keys(lists) as (keyof typeof lists)[];
    let budget = this.#limit - commitments.length;
    for (let moved = true; budget > 0 && moved;) {
      moved = false;
      for (const name of names) {
        if (budget > 0 && taken[name] < lists[name].length) {
          taken[name]++;
          budget--;
          moved = true;
        }
      }
    }
    return {
      audience,
      versions: pool.versions,
      commitments,
      beliefs: lists.beliefs.slice(0, taken.beliefs),
      episodes: lists.episodes.slice(0, taken.episodes),
      observations: lists.observations.slice(0, taken.observations),
      tendencies: lists.tendencies.slice(0, taken.tendencies),
    };
  }

  #pool(audience: Visibility): MemorySnapshot {
    const key = JSON.stringify(this.#reader.versions());
    const cached = this.#pools.get(audience);
    if (cached?.key === key) return cached.pool;
    const pool = this.#reader.snapshot(audience, this.#limit * POOL_FACTOR);
    this.#pools.set(audience, { key, pool });
    return pool;
  }
}
