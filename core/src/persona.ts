/** Who she is: a baseline and examples, versioned by hand. The runtime only reads them. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadContract } from "./contracts.ts";
import { validate } from "./schema.ts";

export interface Persona {
  readonly version: string;
  readonly name: string;
  readonly baseline: string;
  readonly acts: readonly string[];
  readonly facts: readonly { readonly text: string; readonly confirmed: boolean }[];
  readonly examples: readonly { readonly user: string; readonly priestess: string }[];
}

export class PersonaError extends Error {}

const SCHEMA = loadContract("persona");

export function loadPersona(root: string, version: string): Persona {
  const folder = join(root, version);
  let persona: Persona;
  try {
    const data: unknown = JSON.parse(readFileSync(join(folder, "persona.json"), "utf8"));
    validate(data, SCHEMA, "persona");
    persona = { ...(data as Persona), baseline: readFileSync(join(folder, "baseline.md"), "utf8").trim() };
  } catch (error) {
    throw new PersonaError(`cannot load persona ${version}: ${(error as Error).message}`);
  }
  if (persona.version !== version) {
    throw new PersonaError(`folder ${version} contains persona version ${persona.version}`);
  }
  if (!persona.baseline || !persona.acts.includes("neutral")) {
    throw new PersonaError("a persona needs a baseline and a neutral act");
  }
  return persona;
}
