// ─── Shared transcript envelope readers (functional core) ─────────────────────
//
// Pure JSONL record helpers shared by cortex-usefulness and reclaw-evolve so
// Claude, Pi, and agy wire-format knowledge lives in one place.

import { type UnknownRecord, isRecord } from './is-record.js';
import { type AgentBackendName, assertNever } from './types.js';

/** The agy agent name used for interactive Telegram chat conversations. */
export const AGY_CHAT_AGENT_NAME = 'reclaw';

/** The agy agent name used for scheduled skills, research, and background tasks. */
export const AGY_SCHEDULED_AGENT_NAME = 'reclaw-scheduled';

export const stringField = (record: UnknownRecord, key: string): string | null => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

export const recordField = (record: UnknownRecord, key: string): UnknownRecord | null => {
  const value = record[key];
  return isRecord(value) ? value : null;
};

/** Parse one JSONL line into an object record, or null when malformed or non-object. */
export const parseJsonRecord = (line: string): UnknownRecord | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // unread-failure: one malformed JSONL line is skipped; the rest of the transcript is scanned.
    return null;
  }
  return isRecord(parsed) ? parsed : null;
};

/** Parse every valid JSON object line of a JSONL transcript. */
export const parseJsonlRecords = (rawJsonl: string): readonly UnknownRecord[] => {
  const records: UnknownRecord[] = [];
  for (const line of rawJsonl.split('\n')) {
    if (line === '') continue;
    const record = parseJsonRecord(line);
    if (record !== null) records.push(record);
  }
  return records;
};

/** Join text content from a string or an array of content blocks (optionally filtered by `blockType`). */
export const textBlocks = (
  content: unknown,
  blockType: string | null,
  separator: string,
): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks: readonly unknown[] = content;
  return blocks
    .flatMap((block) => {
      if (!isRecord(block)) return [];
      if (blockType !== null && block.type !== blockType) return [];
      const text = stringField(block, 'text');
      return text === null ? [] : [text];
    })
    .join(separator);
};

/**
 * The assistant's plain text for `backend`, or null when the record is not an assistant turn.
 * Tool-only assistant turns return `''` (empty string) rather than `null`.
 */
export function extractAssistantText(
  backend: AgentBackendName,
  record: UnknownRecord,
): string | null {
  switch (backend) {
    case 'claude': {
      if (record.type !== 'assistant') return null;
      const message = recordField(record, 'message');
      return message === null ? null : textBlocks(message.content, null, ' ');
    }
    case 'pi': {
      if (record.type !== 'message') return null;
      const message = recordField(record, 'message');
      if (message === null || message.role !== 'assistant') return null;
      return textBlocks(message.content, null, ' ');
    }
    case 'agy': {
      if (record.type !== 'PLANNER_RESPONSE') return null;
      return stringField(record, 'content') ?? '';
    }
    default:
      return assertNever(backend);
  }
}
