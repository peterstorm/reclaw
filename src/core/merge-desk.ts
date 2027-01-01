// ─── Merge Desk (/prs & /pr functional core) ─────────────────────────────────
//
// Pure parsing and formatting for the `/prs` (and `/pr`) Telegram command, which
// runs `merge-desk list` on the host so open pull requests and what each waits for
// can be checked on demand.

import type { MergeDeskListOutcome } from './host-inputs.js';
import { splitMessage } from './message-splitter.js';
import { type Result, err, ok } from './types.js';

const PRS_COMMAND_RE = /^\/prs?(?:\s+([\s\S]*))?$/i;
const MAX_FAILURE_DETAIL = 400;
const MAX_MESSAGE_LENGTH = 4096;

export const PRS_USAGE = 'Usage: /prs (or /pr) — list open pull requests and what each waits for.';

export type PrsCommand = { readonly kind: 'list' };

export type PrsCommandError = { readonly kind: 'unexpected-args' };

/** Parse a Telegram `/prs` or `/pr` message. Null when the text is not that command. */
export function parsePrsCommand(text: string): Result<PrsCommand, PrsCommandError> | null {
  const match = PRS_COMMAND_RE.exec(text.trim());
  if (match === null) return null;
  const rest = (match[1] ?? '').trim();
  return rest === '' ? ok({ kind: 'list' }) : err({ kind: 'unexpected-args' });
}

/** Format a `merge-desk list` outcome as plain text for Telegram. */
export function formatPrsReply(outcome: MergeDeskListOutcome): string {
  if (!outcome.ok) {
    const trimmed = outcome.detail.trim();
    if (trimmed === '') return 'Merge desk list failed: no diagnostic output';
    const detail =
      trimmed.length > MAX_FAILURE_DETAIL ? `${trimmed.slice(0, MAX_FAILURE_DETAIL)}…` : trimmed;
    return `Merge desk list failed: ${detail}`;
  }
  const lines = outcome.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0) return 'No open pull requests.';
  const heading =
    lines.length === 1 ? '1 open pull request:' : `${lines.length} open pull requests:`;
  return `${heading}\n\n${lines.join('\n')}`;
}

/** Format an outcome into Telegram-sized messages, breaking between PR lines and never mid-line. */
export function formatPrsReplies(outcome: MergeDeskListOutcome): readonly string[] {
  const reply = formatPrsReply(outcome);
  if (reply.length <= MAX_MESSAGE_LENGTH) return [reply];
  const chunks: string[] = [];
  let current = '';
  for (const line of reply.match(/[^\n]*\n|[^\n]+/g) ?? []) {
    if (current.length + line.length <= MAX_MESSAGE_LENGTH) {
      current += line;
      continue;
    }
    if (current !== '') chunks.push(current);
    if (line.length <= MAX_MESSAGE_LENGTH) {
      current = line;
      continue;
    }
    const pieces = splitMessage(line, MAX_MESSAGE_LENGTH);
    for (const piece of pieces.slice(0, -1)) chunks.push(piece);
    current = pieces.at(-1) ?? '';
  }
  if (current !== '') chunks.push(current);
  return chunks;
}
