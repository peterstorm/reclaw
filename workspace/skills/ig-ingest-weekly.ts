/**
 * Weekly Instagram ingest: keeps the @bashi_fuirkashi notes current so `roadmap-relate` has
 * new reels to fold. Before this job the only way new reels reached the vault was someone
 * sending the account to `ig-ingest` by hand (last run before it: 2026-11-17).
 *
 * An in-process script skill: no agent subprocess, no LLM. It runs `scripts/ig-ingest.ts` for
 * the newest posts (existing notes are skipped, so a quiet week costs one small Apify scrape,
 * about $0.05) and reports through `reportIngest`: a message when posts were saved or failed,
 * silence otherwise. The wording and the decision are `src/core/ig-ingest-report.ts`.
 */

import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportIngest } from '../../src/core/ig-ingest-report.js';
import type { ScriptOutcome, ScriptRun } from '../../src/core/script-skill.js';

export const HANDLE = 'bashi_fuirkashi';
/** The account posts a few times a week; 20 covers a missed fortnight. */
export const POSTS_PER_RUN = 20;
/** Whisper and OCR take about a minute per new post; the skill's own timeout is the outer bound. */
const CHILD_TIMEOUT_MS = 40 * 60_000;

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** stdout of one ingest run. `ig-ingest.ts` exits 1 when a post failed, still printing its JSON. */
const ingest = (limit: number): Promise<Readonly<{ stdout: string; failure: string | null }>> =>
  new Promise((resolve) => {
    execFile(
      'bun',
      ['scripts/ig-ingest.ts', `@${HANDLE}`, '--limit', String(limit)],
      { cwd: REPO_ROOT, timeout: CHILD_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          stdout,
          failure:
            error === null
              ? null
              : (stderr.trim().split('\n').at(-1) ?? error.message).slice(0, 300),
        }),
    );
  });

/** One run with an explicit limit (the tests and a manual check use 1). */
export const runWithLimit = async (limit: number): Promise<ScriptOutcome> => {
  const { stdout, failure } = await ingest(limit);
  if (stdout.trim() === '') {
    return {
      kind: 'message',
      text: `ig-ingest-weekly: @${HANDLE} run printed nothing${failure === null ? '' : `: ${failure}`}.`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return {
      kind: 'message',
      text: `ig-ingest-weekly: @${HANDLE} run printed output that is not JSON${failure === null ? '' : `: ${failure}`}.`,
    };
  }
  return reportIngest(HANDLE, raw);
};

export const run: ScriptRun = () => runWithLimit(POSTS_PER_RUN);
