/**
 * A strict subset of JSON Schema, used for contracts, config and tool arguments.
 *
 * A keyword outside the subset is an error when the schema is loaded, so a constraint is never
 * silently ignored. Objects must say whether they allow additional properties.
 */

export type Schema = { readonly [key: string]: unknown };

export class SchemaError extends Error {}

const ANNOTATIONS = ["$schema", "title", "description"];
const KEYWORDS: Record<string, string[]> = {
  object: ["properties", "required", "additionalProperties"],
  array: ["items"],
  string: ["enum", "minLength", "maxLength"],
  integer: ["enum", "minimum", "maximum"],
  number: ["enum", "minimum", "maximum"],
  boolean: [],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(value: unknown, type: string): boolean {
  switch (type) {
    case "object": return isObject(value);
    case "array": return Array.isArray(value);
    case "integer": return Number.isSafeInteger(value);
    case "number": return Number.isFinite(value);
    default: return typeof value === type;
  }
}

export function checkSchema(schema: unknown, path = "$"): asserts schema is Schema {
  if (!isObject(schema)) throw new SchemaError(`${path}: a schema must be an object`);
  const type = schema["type"];
  if (type !== undefined && (typeof type !== "string" || !Object.hasOwn(KEYWORDS, type))) {
    throw new SchemaError(`${path}: unsupported type ${JSON.stringify(type)}`);
  }
  const allowed = [...ANNOTATIONS, "type", ...(type === undefined ? [] : KEYWORDS[type as string]!)];
  const unknown = Object.keys(schema).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new SchemaError(`${path}: unsupported keywords: ${unknown.join(", ")}`);
  if (type === "object") {
    if (typeof schema["additionalProperties"] !== "boolean") {
      throw new SchemaError(`${path}: additionalProperties must be true or false`);
    }
    const properties = schema["properties"] ?? {};
    const required = schema["required"] ?? [];
    if (!isObject(properties) || !Array.isArray(required)) throw new SchemaError(`${path}: malformed object schema`);
    const missing = required.filter((name) => !Object.hasOwn(properties, name));
    if (missing.length) throw new SchemaError(`${path}: required but not declared: ${missing.join(", ")}`);
    for (const [name, child] of Object.entries(properties)) checkSchema(child, `${path}.${name}`);
  }
  if (type === "array" && schema["items"] !== undefined) checkSchema(schema["items"], `${path}[]`);
}

/** Throws a SchemaError that names the first problem. */
export function validate(value: unknown, schema: Schema, path = "$"): void {
  const s = schema as {
    type?: string; enum?: unknown[]; minimum?: number; maximum?: number; minLength?: number; maxLength?: number;
    items?: Schema; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean;
  };
  if (s.type === undefined) return;
  if (!matches(value, s.type)) throw new SchemaError(`${path}: expected ${s.type}`);
  if (s.enum && !s.enum.includes(value)) throw new SchemaError(`${path}: must be one of ${s.enum.join(", ")}`);
  if (typeof value === "number" && (value < (s.minimum ?? -Infinity) || value > (s.maximum ?? Infinity))) {
    throw new SchemaError(`${path}: out of range`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (length < (s.minLength ?? 0) || length > (s.maxLength ?? Infinity)) throw new SchemaError(`${path}: bad length`);
  }
  if (Array.isArray(value) && s.items) value.forEach((item, i) => validate(item, s.items!, `${path}[${i}]`));
  if (isObject(value)) {
    const properties = s.properties ?? {};
    for (const name of s.required ?? []) {
      if (!Object.hasOwn(value, name)) throw new SchemaError(`${path}: missing ${name}`);
    }
    for (const [name, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) validate(item, properties[name]!, `${path}.${name}`);
      else if (!s.additionalProperties) throw new SchemaError(`${path}: unexpected ${name}`);
    }
  }
}
