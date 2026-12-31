import { type UnknownRecord, isRecord } from '../../core/is-record.js';

/** One stdout line as a JSON object, or null for blank, non-JSON and non-object lines. */
export function parseJsonLine(line: string): UnknownRecord | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // unread-failure: a CLI also prints plain text to stdout; only its JSON events are read.
    return null;
  }
}
