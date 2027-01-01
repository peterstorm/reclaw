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
  type PullRequest,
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

export type { GhCallOptions, GhFailure, GhResult, GhRunner } from '../core/git-activity.js';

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

/** Resolve after `ms` with null when `promise` has not settled; clears its timer on settlement. */
const raceWithTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> =>
  new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    promise.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    });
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
  const cutoff = computeGitActivityCutoff(profile, context.now, context.timezone);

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
    if (result === null && hitsDeadline) deadlineHit = true;
    if (Date.now() >= deadlineAt) deadlineHit = true;
    if (result === null) {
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
    let aborted = false;
    let nextIndex = 0;
    const workers = Math.min(branchConcurrency, branchNames.length);
    const worker = async (): Promise<void> => {
      while (!aborted) {
        if (fatal !== undefined || deadlineHit) {
          aborted = true;
          return;
        }
        const index = nextIndex;
        nextIndex += 1;
        if (index >= branchNames.length) return;
        const branch = branchNames[index];
        if (branch === undefined) return;
        const result = await callGh(buildCommitsArgs(repo, branch, cutoff, profile.perPage));
        if (deadlineHit) {
          aborted = true;
          return;
        }
        if (!result.ok) {
          if (isFatalGhFailure(result.failure.kind)) {
            if (fatal === undefined) fatal = result.failure;
            aborted = true;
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

  const collectRepo = async (repo: string): Promise<RepoActivity> => {
    let branchNames: readonly string[] = [];
    const branchesResult = await callGh(buildBranchesArgs(repo));
    if (!deadlineHit) {
      if (!branchesResult.ok) {
        if (isFatalGhFailure(branchesResult.failure.kind)) {
          if (fatal === undefined) fatal = branchesResult.failure;
        } else {
          problems.push(`${repo}: branches query failed: ${branchesResult.failure.detail}`);
        }
      } else {
        const parsed = parseBranches(branchesResult.stdout);
        if (!parsed.ok) {
          problems.push(`${repo}: invalid branches output: ${parsed.error}`);
        } else {
          branchNames = parsed.value;
        }
      }
    }

    const branchResults =
      fatal === undefined && !deadlineHit && branchNames.length > 0
        ? await runBranchQueries(repo, branchNames)
        : [];

    let pullRequests: readonly PullRequest[] = [];
    if (fatal === undefined && !deadlineHit) {
      const prResult = await callGh(buildOpenPullRequestsArgs(repo));
      if (!deadlineHit) {
        if (!prResult.ok) {
          if (isFatalGhFailure(prResult.failure.kind)) {
            if (fatal === undefined) fatal = prResult.failure;
          } else {
            problems.push(`${repo}: open PR query failed: ${prResult.failure.detail}`);
          }
        } else {
          const parsed = parsePullRequests(prResult.stdout);
          if (!parsed.ok) {
            problems.push(`${repo}: invalid open PR output: ${parsed.error}`);
          } else {
            pullRequests = parsed.value;
          }
        }
      }
    }

    return {
      repo,
      commits: dedupeCommitsBySha(branchResults),
      pullRequests,
    };
  };

  // Sequential repositories; branches within one repository run concurrently.
  const repoActivities: RepoActivity[] = [];
  for (const repo of activeRepos) {
    if (fatal !== undefined || deadlineHit) break;
    repoActivities.push(await collectRepo(repo));
  }

  const details = [...problems];
  if (deadlineHit) details.push(`overall deadline of ${overallTimeoutMs}ms exceeded`);
  if (fatal !== undefined) details.push(`fatal ${fatal.kind} error: ${fatal.detail}`);

  if (details.length === 0) {
    return formatGitActivity(
      { kind: 'complete', snapshot: { cutoff, repos: repoActivities } },
      profile.format,
    );
  }

  const detail = details.join('; ');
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
