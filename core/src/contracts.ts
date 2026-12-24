/** Loads the JSON Schemas shared with the Python services. */

import { readFileSync } from "node:fs";
import { checkSchema, type Schema } from "./schema.ts";

export type ContractName =
  | "event" | "tool_call" | "task_result" | "tts_request" | "game_control" | "config" | "persona";

export function loadContract(name: ContractName): Schema {
  const url = new URL(`../../contracts/${name}.schema.json`, import.meta.url);
  const schema: unknown = JSON.parse(readFileSync(url, "utf8"));
  checkSchema(schema, name);
  return schema;
}
