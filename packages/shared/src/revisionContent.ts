/** Current recorder format; the initial SQL backfill used PostgreSQL jsonb text. */
export function serializeRevision(value: unknown, postgres = false): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const separator = postgres ? ', ' : ',';
  if (Array.isArray(value)) return '[' + value.map(item => serializeRevision(item, postgres)).join(separator) + ']';
  // Snapshot field names are ASCII. jsonb orders these by byte length, then byte value.
  const entries = Object.entries(value).sort(([a],[b]) => postgres
    ? a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)
    : a.localeCompare(b));
  return '{' + entries.map(([key,item]) => JSON.stringify(key) + (postgres ? ': ' : ':') + serializeRevision(item, postgres)).join(separator) + '}';
}
