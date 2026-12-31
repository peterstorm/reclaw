// ─── agy conversation metadata ────────────────────────────────────────────────
//
// agy records one row per conversation in `conversation_summaries.db`: which
// workspaces it touched and which agent ran it. The transcript itself lives in
// `brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`.
// Read-only: reclaw only inspects agy's conversations, never edits the index.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { isMissingPath } from './transcript-store.js';

/** One conversation agy indexed, with the path to its full transcript. */
export type AgyConversationRecord = Readonly<{
  conversationId: string;
  agentName: string;
  lastModifiedMs: number;
  transcriptPath: string;
}>;

export type ListAgyConversationsOptions = Readonly<{
  workspacePath: string;
  sinceMs: number;
  agentNames?: readonly string[];
  agyRoot?: string;
  onWarning?: (message: string) => void;
}>;

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/u, '');

/** The workspace URIs agy stores as a JSON array; malformed values match nothing. */
export function parseWorkspaceUris(raw: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // unread-failure: a malformed workspace_uris value names no workspace; the row is ignored.
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: readonly unknown[] = parsed;
  return entries.filter((entry): entry is string => typeof entry === 'string');
}

export function matchesWorkspaceUri(uris: readonly string[], workspacePath: string): boolean {
  const candidates = new Set([
    stripTrailingSlashes(`file://${workspacePath}`),
    stripTrailingSlashes(pathToFileURL(workspacePath).href),
  ]);
  return uris.some((uri) => candidates.has(stripTrailingSlashes(uri)));
}

/** Parse agy's `2026-12-31 19:01:19.113733489+00:00` (Go nanoseconds) or an ISO timestamp. */
export function parseSummaryTimestampMs(raw: string): number | null {
  const normalized = raw
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:)/u, '$1T$2')
    .replace(/(\.\d{3})\d+/u, '$1');
  if (normalized === '') return null;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

const conversationIdSchema = z
  .string()
  .min(1)
  .refine(
    (id) =>
      !id.includes('/') && !id.includes('\\') && !id.includes('\0') && id !== '.' && id !== '..',
    'conversation_id must be a single safe path segment',
  );

const summaryRowSchema = z.object({
  conversation_id: conversationIdSchema,
  workspace_uris: z.string(),
  agent_name: z.string(),
  last_modified_time: z.string(),
});

export function listAgyConversations(
  options: ListAgyConversationsOptions,
): readonly AgyConversationRecord[] {
  const agyRoot = options.agyRoot ?? join(homedir(), '.gemini', 'antigravity-cli');
  const dbPath = join(agyRoot, 'conversation_summaries.db');
  try {
    statSync(dbPath);
  } catch (error) {
    if (isMissingPath(error)) return [];
    throw error;
  }

  const agentNames = options.agentNames === undefined ? null : new Set(options.agentNames);
  const records: AgyConversationRecord[] = [];
  let badSchemaRows = 0;
  let badWorkspaceRows = 0;
  let badTimestampRows = 0;

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const rows: readonly unknown[] = db
      .prepare(
        'SELECT conversation_id, workspace_uris, agent_name, last_modified_time FROM conversation_summaries',
      )
      .all();
    for (const raw of rows) {
      const parsed = summaryRowSchema.safeParse(raw);
      if (!parsed.success) {
        // unread-failure: malformed summary row count is logged after the scan.
        badSchemaRows += 1;
        continue;
      }
      const row = parsed.data;
      if (agentNames !== null && !agentNames.has(row.agent_name)) continue;
      const uris = parseWorkspaceUris(row.workspace_uris);
      if (
        uris.length === 0 &&
        row.workspace_uris.trim() !== '' &&
        row.workspace_uris.trim() !== '[]'
      ) {
        badWorkspaceRows += 1;
      }
      if (!matchesWorkspaceUri(uris, options.workspacePath)) {
        continue;
      }
      const lastModifiedMs = parseSummaryTimestampMs(row.last_modified_time);
      if (lastModifiedMs === null) {
        if (row.last_modified_time.trim() !== '') badTimestampRows += 1;
        continue;
      }
      if (lastModifiedMs < options.sinceMs) continue;
      const transcriptPath = join(
        agyRoot,
        'brain',
        row.conversation_id,
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      );
      try {
        statSync(transcriptPath);
      } catch (error) {
        if (isMissingPath(error)) continue;
        throw error;
      }
      records.push({
        conversationId: row.conversation_id,
        agentName: row.agent_name,
        lastModifiedMs,
        transcriptPath,
      });
    }
  } finally {
    db.close();
  }
  if (badSchemaRows > 0 || badWorkspaceRows > 0 || badTimestampRows > 0) {
    const message = `skipped malformed summary rows in ${dbPath} (schema=${badSchemaRows}, workspace_uris=${badWorkspaceRows}, timestamp=${badTimestampRows})`;
    if (options.onWarning !== undefined) options.onWarning(message);
    else console.warn(`[agy-conversations] ${message}`);
  }
  return records;
}
