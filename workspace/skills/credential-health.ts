/**
 * Credential health: probes the host's own logins and relays the script's verdict.
 *
 * An in-process script skill: no agent subprocess, no LLM. It runs `scripts/credential-health.ts`
 * on the host (where `agy usage` works without agy's sandbox), and reports through
 * `formatCredentialHealthOutcome`: silence for ALL_CLEAR, the script's message verbatim otherwise,
 * and a loud failure when the run or its output is unusable. A monitor that fails quietly is
 * worse than no monitor: silence from this skill must always mean "checked, everything is fine".
 */

import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ScriptOutcome, ScriptRun } from '../../src/core/script-skill.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Below the skill's 900s timeout, so a hung run still reports failure. */
const CHILD_TIMEOUT_MS = 14 * 60_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const FAILURE_PREFIX = '🔴 credential-health could not run: ';
const MAX_REASON_LENGTH = 300;

export type CredentialHealthRun =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly stdout: string;
      readonly stderr: string;
      readonly error: string;
    };

const failure = (reason: string): ScriptOutcome => ({
  kind: 'message',
  text: `${FAILURE_PREFIX}${reason}`,
});

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const lastNonEmptyLine = (text: string): string | null => {
  const lines = text
    .split(/\r?\n/)
    .map(oneLine)
    .filter((line) => line !== '');
  return lines.at(-1) ?? null;
};

const nonzeroReason = (outcome: Extract<CredentialHealthRun, { ok: false }>): string => {
  const reason =
    lastNonEmptyLine(outcome.stderr) ?? lastNonEmptyLine(outcome.stdout) ?? oneLine(outcome.error);
  return (reason === '' ? 'the script failed without output' : reason).slice(0, MAX_REASON_LENGTH);
};

/**
 * The outcome for one run of `scripts/credential-health.ts`. Unreadable or missing output is a
 * message, never silence and never ALL_CLEAR.
 */
export function formatCredentialHealthOutcome(outcome: CredentialHealthRun): ScriptOutcome {
  if (!outcome.ok) return failure(nonzeroReason(outcome));

  const trimmed = outcome.stdout.trim();
  if (trimmed === 'ALL_CLEAR') return { kind: 'silent' };

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return failure('the script printed output that is not JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return failure('the script printed JSON with no usable message');
  }
  const message: unknown = 'message' in raw ? raw.message : undefined;
  if (typeof message !== 'string' || message.trim() === '') {
    return failure('the script printed JSON with no usable message');
  }
  if (message.trim() === 'ALL_CLEAR') return { kind: 'silent' };
  return { kind: 'message', text: message };
}

export const run: ScriptRun = () =>
  new Promise((resolve) => {
    execFile(
      'bun',
      ['scripts/credential-health.ts'],
      { cwd: REPO_ROOT, timeout: CHILD_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES },
      (error, stdout, stderr) => {
        resolve(
          error === null
            ? formatCredentialHealthOutcome({ ok: true, stdout })
            : formatCredentialHealthOutcome({
                ok: false,
                stdout,
                stderr,
                error: error.message,
              }),
        );
      },
    );
  });
