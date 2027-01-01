// ─── Merge Desk (/prs & /pr functional core) ─────────────────────────────────
//
// Pure parsing and formatting for the `/prs` (and `/pr`) Telegram command, which
// runs `merge-desk list` on the host so open pull requests and what each waits for
// can be checked on demand.

import type { MergeDeskListOutcome } from './host-inputs.js';
import { type Result, err, ok } from './types.js';

const PRS_COMMAND_RE = /^\/prs?(?:\s|$)/i;
const PRS_PREFIX_RE = /^\/prs?/i;
const MAX_FAILURE_DETAIL = 400;

export const PRS_USAGE = 'Usage: /prs (or /pr) — list open pull requests and what each waits for.';

export type PrsCommand = { readonly kind: 'list' };

export type PrsCommandError =
  | { readonly kind: 'not-prs-command' }
  | { readonly kind: 'unexpected-args' };

/** True for `/pr`, `/prs` (case-insensitive) and `/pr(s) ...`, never `/prss` or mid-sentence text. */
export const isPrsCommand = (text: string): boolean => PRS_COMMAND_RE.test(text.trim());

/** Parse a Telegram `/prs` or `/pr` message. Accepts no arguments; rejects unexpected trailing tokens. */
export function parsePrsCommand(text: string): Result<PrsCommand, PrsCommandError> {
  const trimmed = text.trim();
  if (!isPrsCommand(trimmed)) return err({ kind: 'not-prs-command' });
  const rest = trimmed.replace(PRS_PREFIX_RE, '').trim();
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
