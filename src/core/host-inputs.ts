// ─── Host-collected skill inputs (domain port & formatting) ───────────────────
//
// Owned by the domain so scheduled-handler imports this port inward from core,
// and PromptContext composes HostInputValues from a single source of truth.

import type { HostInputName, SkillId } from './types.js';

export type HostInputValues = Readonly<{
  readonly mergeDeskList?: string;
  readonly evolveDigestPath?: string;
  readonly gitActivity?: string;
}>;

export type HostInputContext = Readonly<{
  readonly workspacePath: string;
  readonly now: Date;
  readonly skillId: SkillId;
  readonly timezone: string;
}>;

export type HostInputResolver = (
  inputs: readonly HostInputName[],
  context: HostInputContext,
) => Promise<HostInputValues>;

export type MergeDeskListOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly detail: string };

const MAX_MERGE_DESK_DETAIL = 400;

/** Compose distinct diagnostic parts from a failed host command, preferring raw output over the error message. */
export function failureDetail(
  problem: { readonly message: string },
  stdout: string,
  stderr: string,
): string {
  const parts = [stderr, stdout, problem.message]
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const distinct = parts.filter(
    (part, index) => !parts.slice(0, index).some((earlier) => part.includes(earlier)),
  );
  return distinct.length > 0 ? distinct.join(' — ') : 'no diagnostic output';
}

export function formatMergeDeskOutcome(result: MergeDeskListOutcome): string {
  if (!result.ok) {
    return `(merge-desk list failed: ${result.detail.trim().slice(0, MAX_MERGE_DESK_DETAIL)})`;
  }
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : '(none — no open pull requests)';
}
