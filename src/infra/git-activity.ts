// ─── Host git-activity adapter ────────────────────────────────────────────────
//
// Runs `gh api` with argument arrays on the host (never a shell), parses the
// JSONL output through the pure core, and formats the prompt value. Failures
// are values, not exceptions: collecting a host input never fails the job.

import { execFile } from 'node:child_process';
import { errorMessage } from '../core/error-message.js';
import {
  type BranchCommits,
  GIT_ACTIVITY_BRANCH_CONCURRENCY,
  GIT_ACTIVITY_OVERALL_TIMEOUT_MS,
  GIT_ACTIVITY_PER_CALL_TIMEOUT_MS,
  type GhDiagnostic,
  type GhFailure,
  type GhResult,
  type GhRunner,
  type GitActivityCollection,
  type GitActivityProfile,
  type RepoActivity,
  activeReposSince,
  buildActiveReposArgs,
  buildBranchesArgs,
  buildCommitsArgs,
  buildOpenPullRequestsArgs,
  classifyGhFailure,
  computeGitActivityCutoff,
  dedupeCommitsBySha,
  formatGitActivity,
  gitActivityProfile,
  isFatalGhFailure,
  parseActiveRepos,
  parseBranches,
  parseCommits,
  parsePullRequests,
} from '../core/git-activity.js';
import { failureDetail } from '../core/host-inputs.js';
import type { HostInputContext } from '../core/host-inputs.js';
import type { Result } from '../core/types.js';

export type { GhRunner } from '../core/git-activity.js';

const GIT_ACTIVITY_MAX_BUFFER = 16 * 1024 * 1024;

export type GitActivityOptions = Readonly<{
  readonly runGh?: GhRunner | undefined;
  readonly perCallTimeoutMs?: number | undefined;
  readonly overallTimeoutMs?: number | undefined;
  readonly branchConcurrency?: number | undefined;
}>;

// ─── Default gh runner ────────────────────────────────────────────────────────

/** Run `gh` with argv directly (no shell). Missing binary, auth and timeout are values. */
export const defaultRunGh: GhRunner = (args, { timeoutMs }) =>
  new Promise((resolve) => {
    try {
      execFile(
        'gh',
        [...args],
        { timeout: timeoutMs, maxBuffer: GIT_ACTIVITY_MAX_BUFFER },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ ok: true, stdout });
            return;
          }
          const diagnostic: GhDiagnostic = {
            message: error.message,
            stderr,
            stdout,
            code: error.code,
            killed: error.killed,
          };
          resolve({
            ok: false,
            failure: {
              kind: classifyGhFailure(diagnostic),
              detail: failureDetail(error, stdout, stderr),
            },
          });
        },
      );
    } catch (error) {
      const detail = errorMessage(error);
      resolve({
        ok: false,
        failure: { kind: classifyGhFailure({ message: detail }), detail },
      });
    }
  });

// ─── Collection ───────────────────────────────────────────────────────────────

const positiveOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;

const positiveIntOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;

/** Resolve after `ms` with null when `promise` has not settled; clears its timer on either outcome. */
const raceWithTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const failedCollection = (detail: string, format: GitActivityProfile['format']): string =>
  formatGitActivity({ kind: 'failed', detail }, format);

/**
 * Collect the host git-activity prompt value for a skill's context. Never
 * rejects: failures and partial results are formatted blocks.
 */
export async function collectGitActivity(
  context: HostInputContext,
  options: GitActivityOptions = {},
): Promise<string> {
  const profile = gitActivityProfile(context.skillId);
  if (profile === undefined) {
    return failedCollection(`no git-activity profile for skill "${context.skillId}"`, 'messages');
  }

  const runGh = options.runGh ?? defaultRunGh;
  const perCallTimeoutMs = positiveOr(options.perCallTimeoutMs, GIT_ACTIVITY_PER_CALL_TIMEOUT_MS);
  const overallTimeoutMs = positiveOr(options.overallTimeoutMs, GIT_ACTIVITY_OVERALL_TIMEOUT_MS);
  const branchConcurrency = positiveIntOr(
    options.branchConcurrency,
    GIT_ACTIVITY_BRANCH_CONCURRENCY,
  );
  const deadlineAt = Date.now() + overallTimeoutMs;
  let cutoff: string;
  try {
    cutoff = computeGitActivityCutoff(profile, context.now, context.timezone);
  } catch (error) {
    return failedCollection(`invalid cutoff: ${errorMessage(error)}`, profile.format);
  }

  const problems: string[] = [];
  let fatal: GhFailure | undefined;
  let deadlineHit = false;

  const callGh = async (args: readonly string[]): Promise<GhResult> => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      deadlineHit = true;
      return {
        ok: false,
        failure: {
          kind: 'timeout',
          detail: `overall deadline of ${overallTimeoutMs}ms exceeded`,
        },
      };
    }
    const timeoutMs = Math.max(1, Math.min(perCallTimeoutMs, remaining));
    const hitsDeadline = timeoutMs >= remaining;
    const result = await raceWithTimeout(
      Promise.resolve()
        .then(() => runGh(args, { timeoutMs }))
        .catch((error: unknown): GhResult => {
          const detail = errorMessage(error);
          return { ok: false, failure: { kind: classifyGhFailure({ message: detail }), detail } };
        }),
      timeoutMs,
    );
    if (result === null) {
      if (hitsDeadline) deadlineHit = true;
      return {
        ok: false,
        failure: { kind: 'timeout', detail: `gh call timed out after ${timeoutMs}ms` },
      };
    }
    return result;
  };

  // Step A: active repositories pushed since the cutoff.
  const activeResult = await callGh(buildActiveReposArgs());
  if (deadlineHit) {
    return failedCollection(`overall deadline of ${overallTimeoutMs}ms exceeded`, profile.format);
  }
  if (!activeResult.ok) {
    return failedCollection(activeResult.failure.detail, profile.format);
  }
  const activeParsed = parseActiveRepos(activeResult.stdout);
  if (!activeParsed.ok) {
    return failedCollection(
      `invalid active repositories output: ${activeParsed.error}`,
      profile.format,
    );
  }
  const activeRepos = activeReposSince(activeParsed.value, cutoff);
  if (activeRepos.length === 0) {
    return formatGitActivity({ kind: 'complete', snapshot: { cutoff, repos: [] } }, profile.format);
  }

  const runBranchQueries = async (
    repo: string,
    branchNames: readonly string[],
  ): Promise<readonly BranchCommits[]> => {
    const branchResults: BranchCommits[] = [];
    const failures: string[] = [];
    let nextIndex = 0;
    const workers = Math.min(branchConcurrency, branchNames.length);
    const worker = async (): Promise<void> => {
      while (fatal === undefined && !deadlineHit) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= branchNames.length) return;
        const branch = branchNames[index];
        if (branch === undefined) return;
        const result = await callGh(buildCommitsArgs(repo, branch, cutoff, profile.perPage));
        if (deadlineHit) return;
        if (!result.ok) {
          if (isFatalGhFailure(result.failure.kind)) {
            if (fatal === undefined) fatal = result.failure;
            return;
          }
          failures.push(`${branch}: ${result.failure.detail}`);
          continue;
        }
        const parsed = parseCommits(result.stdout);
        if (!parsed.ok) {
          failures.push(`${branch}: invalid commits output: ${parsed.error}`);
          continue;
        }
        branchResults.push({ branch, commits: parsed.value });
      }
    };
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (failures.length > 0) {
      problems.push(`${repo}: branch queries failed (${failures.length}): ${failures.join('; ')}`);
    }
    return branchResults;
  };

  const runQuery = async <T>(
    repo: string,
    label: string,
    args: readonly string[],
    parse: (raw: string) => Result<T, string>,
  ): Promise<T | null> => {
    const result = await callGh(args);
    if (deadlineHit) return null;
    if (!result.ok) {
      if (isFatalGhFailure(result.failure.kind)) {
        if (fatal === undefined) fatal = result.failure;
      } else {
        problems.push(`${repo}: ${label} query failed: ${result.failure.detail}`);
      }
      return null;
    }
    const parsed = parse(result.stdout);
    if (!parsed.ok) {
      problems.push(`${repo}: invalid ${label} output: ${parsed.error}`);
      return null;
    }
    return parsed.value;
  };

  const collectRepo = async (repo: string): Promise<RepoActivity | null> => {
    const branchNames = await runQuery(repo, 'branches', buildBranchesArgs(repo), parseBranches);
    const branchResults =
      branchNames !== null && fatal === undefined && !deadlineHit && branchNames.length > 0
        ? await runBranchQueries(repo, branchNames)
        : [];

    const pullRequests =
      fatal === undefined && !deadlineHit
        ? await runQuery(repo, 'open PR', buildOpenPullRequestsArgs(repo), parsePullRequests)
        : null;

    if (branchNames === null && pullRequests === null) return null;
    return {
      repo,
      commits: dedupeCommitsBySha(branchResults),
      pullRequests: pullRequests ?? [],
    };
  };

  // Sequential repositories; branches within one repository run concurrently.
  const repoActivities: RepoActivity[] = [];
  for (const repo of activeRepos) {
    if (fatal !== undefined || deadlineHit) break;
    const activity = await collectRepo(repo);
    if (activity !== null) repoActivities.push(activity);
  }

  const details = [
    ...(deadlineHit ? [`overall deadline of ${overallTimeoutMs}ms exceeded`] : []),
    ...(fatal !== undefined ? [`fatal ${fatal.kind} error: ${fatal.detail}`] : []),
    ...problems,
  ];

  if (details.length === 0) {
    return formatGitActivity(
      { kind: 'complete', snapshot: { cutoff, repos: repoActivities } },
      profile.format,
    );
  }

  const detail = details.join('; ');
  console.warn(`[git-activity] ${detail}`);
  if (repoActivities.length === 0) {
    return failedCollection(detail, profile.format);
  }
  const collection: GitActivityCollection = {
    kind: 'partial',
    snapshot: { cutoff, repos: repoActivities },
    detail,
  };
  return formatGitActivity(collection, profile.format);
}
