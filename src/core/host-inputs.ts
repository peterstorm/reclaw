// ─── Host-collected skill inputs (domain port & formatting) ───────────────────
//
// Owned by the domain so scheduled-handler imports this port inward from core,
// and PromptContext composes HostInputValues from a single source of truth.

import type { HostInputName } from './types.js';

export type HostInputValues = Readonly<{
  readonly mergeDeskList?: string;
  readonly evolveDigestPath?: string;
}>;

export type HostInputContext = Readonly<{
  readonly workspacePath: string;
  readonly now: Date;
}>;

export type HostInputResolver = (
  inputs: readonly HostInputName[],
  context: HostInputContext,
) => Promise<HostInputValues>;

export type MergeDeskListOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly detail: string };

const MAX_MERGE_DESK_DETAIL = 400;

export function formatMergeDeskOutcome(result: MergeDeskListOutcome): string {
  if (!result.ok) {
    return `(merge-desk list failed: ${result.detail.trim().slice(0, MAX_MERGE_DESK_DETAIL)})`;
  }
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : '(none — no open pull requests)';
}
