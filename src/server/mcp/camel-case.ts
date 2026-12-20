/**
 * MCP tools answer in camelCase, like the typed resources (`sourceId`, `clientSourceId`,
 * `rawJson`). The expense ops read SQL rows (`source_id`, `raw_json`) for the web app, so their
 * MCP tools pass the result through here. A stored record's `raw_json` becomes the parsed
 * `rawJson` object and is left as stored (FreshBooks-shaped, snake_case), as on other records.
 */
const RAW_KEYS = new Set(["raw_json", "rawJson"]);

const camel = (key: string) => key.replaceAll(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function parseRaw(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function camelCaseKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => camelCaseKeys(v)) as T;
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (RAW_KEYS.has(key)) out.rawJson = parseRaw(v);
    else out[camel(key)] = camelCaseKeys(v);
  }
  return out as T;
}
