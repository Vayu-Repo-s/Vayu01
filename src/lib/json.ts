import type { Json } from "@/lib/supabase/database.types";

/**
 * Convert a value into Postgres-ready JSON (jsonb). Values that JSON cannot
 * hold (undefined, functions, symbols) are dropped, as JSON.stringify does.
 */
export function toJson(value: unknown): Json | null {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  if (text === undefined) return null;
  return normalise(JSON.parse(text));
}

function normalise(value: unknown): Json {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(normalise);
  if (typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const [key, entry] of Object.entries(value)) out[key] = normalise(entry);
    return out;
  }
  return null;
}
