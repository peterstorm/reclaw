// ─── Merge Desk (/prs functional core) ───────────────────────────────────────
//
// Pure parsing and formatting for the `/prs` Telegram command, which runs
// `merge-desk list` on the host so open pull requests and what each waits for
// can be checked on demand.

import type { MergeDeskListOutcome } from './host-inputs.js';
import { type Result, err, ok } from './types.js';

const PRS_COMMAND_RE = /^\/prs(?:\s|$)/i;
const MAX_FAILURE_DETAIL = 400;

export const PRS_USAGE = 'Usage: /prs — list open pull requests and what each waits for.';

export type PrsCommand = { readonly kind: 'list' };

export type PrsCommandError = { readonly kind: 'unexpected-args' };

/** True for `/prs` (case-insensitive) and `/prs ...`, never `/prss` or mid-sentence text. */
export const isPrsCommand = (text: string): boolean => PRS_COMMAND_RE.test(text.trim());

/** Parse a Telegram `/prs` message. Accepts no arguments; rejects unexpected trailing tokens. */
export function parsePrsCommand(text: string): Result<PrsCommand, PrsCommandError> {
  const trimmed = text.trim();
  if (!isPrsCommand(trimmed)) return err({ kind: 'unexpected-args' });
  const rest = trimmed.slice('/prs'.length).trim();
  return rest === '' ? ok({ kind: 'list' }) : err({ kind: 'unexpected-args' });
}

/** Format a `merge-desk list` outcome as plain text for Telegram. */
export function formatPrsReply(outcome: MergeDeskListOutcome): string {
  if (!outcome.ok) {
    const detail = outcome.detail.trim().slice(0, MAX_FAILURE_DETAIL);
    return `Merge desk list failed: ${detail === '' ? 'no diagnostic output' : detail}`;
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
