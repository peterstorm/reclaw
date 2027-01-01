import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GhCallOptions, GhFailureKind, GhResult, GhRunner } from '../core/git-activity.js';
import type { HostInputContext } from '../core/host-inputs.js';
import type { SkillId } from '../core/types.js';
import { collectGitActivity, defaultRunGh } from './git-activity.js';

const NOW = new Date('2026-06-13T12:00:00Z');

const context = (skillId: string, now = NOW): HostInputContext => ({
  workspacePath: '/workspace',
  now,
  skillId: skillId as SkillId,
  timezone: 'Europe/Copenhagen',
});

const jsonl = (...rows: readonly unknown[]): string =>
  rows.map((row) => JSON.stringify(row)).join('\n');

const ok = (stdout: string): GhResult => ({ ok: true, stdout });
const fail = (kind: GhFailureKind, detail: string): GhResult => ({
  ok: false,
  failure: { kind, detail },
});

const isActiveQuery = (args: readonly string[]): boolean =>
  args.includes('user/repos?sort=pushed&per_page=30&type=owner');
const isBranchesQuery = (args: readonly string[]): boolean =>
  args.some((arg) => arg.startsWith('repos/') && arg.includes('/branches'));
const isCommitsQuery = (args: readonly string[]): boolean =>
  args.some((arg) => arg.startsWith('repos/') && arg.endsWith('/commits'));
const isPullsQuery = (args: readonly string[]): boolean =>
  args.some((arg) => arg.startsWith('repos/') && arg.includes('/pulls?'));

const branchOf = (args: readonly string[]): string | undefined =>
  args.find((arg) => arg.startsWith('sha='))?.slice('sha='.length);

const repoOf = (args: readonly string[]): string => {
  for (const arg of args) {
    if (!arg.startsWith('repos/')) continue;
    const match = /^repos\/(.+?)\/(?:branches(?:\?.*)?|commits|pulls\?.*)$/.exec(arg);
    if (match?.[1] !== undefined) return match[1];
  }
  return '';
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('collectGitActivity', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const cases = [
    {
      skillId: 'evening-journal',
      perPage: 20,
      since: '2026-06-12T22:00:00Z',
      format: 'messages',
    },
    {
      skillId: 'weekly-review',
      perPage: 50,
      since: '2026-06-06T12:00:00Z',
      format: 'messages',
    },
    {
      skillId: 'monthly-review',
      perPage: 100,
      since: '2026-04-30T22:00:00Z',
      format: 'messages',
    },
    {
      skillId: 'insights-engine',
      perPage: 100,
      since: '2026-05-30T12:00:00Z',
      format: 'counts',
    },
  ] as const;

  it('collects git activity for all four skills with their own profile', async () => {
    for (const entry of cases) {
      const calls: Array<{ readonly args: readonly string[]; readonly options: GhCallOptions }> =
        [];
      const runGh: GhRunner = async (args, options) => {
        calls.push({ args, options });
        if (isActiveQuery(args)) {
          return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
        }
        if (isBranchesQuery(args)) {
          return ok(jsonl({ name: 'main' }, { name: 'feat/x' }));
        }
        if (isCommitsQuery(args)) {
          const branch = branchOf(args);
          return ok(
            jsonl({
              sha: branch === 'main' ? 'aaaaaaa' : 'bbbbbbb',
              title: branch === 'main' ? 'Fix the thing' : 'Feature work',
            }),
          );
        }
        if (isPullsQuery(args)) {
          return ok(jsonl({ number: 12, branch: 'feat/x', title: 'Add feature' }));
        }
        throw new Error(`unexpected gh args: ${args.join(' ')}`);
      };

      const output = await collectGitActivity(context(entry.skillId), { runGh });

      expect(output).not.toMatch(/^\(git-activity (?:failed|incomplete)/);
      expect(output).toContain('peterstorm/loom');
      expect(output).toContain('Open pull requests:');
      expect(output).toContain('peterstorm/loom #12 [feat/x] Add feature');
      if (entry.format === 'messages') {
        expect(output).toContain('main aaaaaaa Fix the thing');
        expect(output).toContain('feat/x bbbbbbb Feature work');
      } else {
        expect(output).toContain('peterstorm/loom: 1 commit on main, 1 commit on feat/x');
        expect(output).not.toContain('main aaaaaaa Fix the thing');
      }

      const commitCall = calls.find((call) => isCommitsQuery(call.args));
      expect(commitCall?.args).toContain(`per_page=${entry.perPage}`);
      expect(commitCall?.args).toContain(`since=${entry.since}`);
      expect(commitCall?.options.timeoutMs).toBe(60_000);
      expect(calls.every((call) => call.options.timeoutMs > 0)).toBe(true);
    }
  });

  it('reports zero active repositories without querying branches', async () => {
    const calls: string[][] = [];
    const runGh: GhRunner = async (args) => {
      calls.push([...args]);
      if (isActiveQuery(args)) return ok('');
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('evening-journal'), { runGh });

    expect(calls).toHaveLength(1);
    expect(output).toBe(
      'No active repositories were pushed since 2026-06-12T22:00:00Z.\n\nOpen pull requests: none',
    );
  });

  it('formats a Step A failure instead of throwing', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) return fail('other', 'network down');
      throw new Error('should not query further');
    };

    await expect(collectGitActivity(context('weekly-review'), { runGh })).resolves.toBe(
      '(git-activity failed: network down)',
    );
  });

  it('formats a thrown gh runner error instead of rejecting', async () => {
    const runGh: GhRunner = async () => {
      throw new Error('socket hang up');
    };

    await expect(collectGitActivity(context('weekly-review'), { runGh })).resolves.toBe(
      '(git-activity failed: socket hang up)',
    );
  });

  it('returns a failure block for a skill without a git-activity profile', async () => {
    const runGh = vi.fn<GhRunner>();
    const output = await collectGitActivity(context('morning-briefing'), { runGh });
    expect(output).toBe(
      '(git-activity failed: no git-activity profile for skill "morning-briefing")',
    );
    expect(runGh).not.toHaveBeenCalled();
  });

  it('includes succeeded branches in a partial block when one branch query fails', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) {
        return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
      }
      if (isBranchesQuery(args)) return ok(jsonl({ name: 'main' }, { name: 'feat/x' }));
      if (isCommitsQuery(args)) {
        if (branchOf(args) === 'feat/x') return fail('other', 'branch boom');
        return ok(jsonl({ sha: 'aaaaaaa', title: 'Main commit' }));
      }
      if (isPullsQuery(args)) {
        return ok(jsonl({ number: 3, branch: 'main', title: 'Existing PR' }));
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), { runGh });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('branch boom');
    expect(output).toContain('main aaaaaaa Main commit');
    expect(output).not.toContain('feat/x bbbbbbb');
    expect(output).toContain('peterstorm/loom #3 [main] Existing PR');
  });

  it('short-circuits remaining queries on a fatal auth failure', async () => {
    const calls: string[][] = [];
    const runGh: GhRunner = async (args) => {
      calls.push([...args]);
      if (isActiveQuery(args)) {
        return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
      }
      if (isBranchesQuery(args)) return ok(jsonl({ name: 'main' }, { name: 'feat/x' }));
      if (isCommitsQuery(args)) return fail('auth', 'gh auth login required');
      if (isPullsQuery(args)) return ok('');
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), {
      runGh,
      branchConcurrency: 1,
    });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('gh auth login required');
    expect(calls).toHaveLength(3);
    expect(calls.some((args) => args.some((arg) => arg === 'sha=feat/x'))).toBe(false);
    expect(calls.some((args) => isPullsQuery(args))).toBe(false);
  });

  it('stops at the overall deadline and reports a partial/incomplete block', async () => {
    const calls: string[][] = [];
    const runGh: GhRunner = async (args) => {
      calls.push([...args]);
      if (isActiveQuery(args)) {
        return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
      }
      if (isBranchesQuery(args)) return ok(jsonl({ name: 'main' }));
      if (isCommitsQuery(args)) return new Promise<GhResult>(() => {});
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('evening-journal'), {
      runGh,
      overallTimeoutMs: 40,
      perCallTimeoutMs: 5_000,
      branchConcurrency: 1,
    });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('deadline');
    expect(calls).toHaveLength(3);
    expect(calls.some((args) => isPullsQuery(args))).toBe(false);
  });

  it('bounds branch query concurrency and queries repositories one at a time', async () => {
    let active = 0;
    let maxActive = 0;
    const events: string[] = [];
    const runGh: GhRunner = async (args) => {
      const repo = repoOf(args);
      if (isActiveQuery(args)) {
        return ok(
          jsonl(
            { full_name: 'peterstorm/one', pushed_at: '2026-06-13T11:00:00Z' },
            { full_name: 'peterstorm/two', pushed_at: '2026-06-13T11:00:00Z' },
          ),
        );
      }
      if (isBranchesQuery(args)) {
        events.push(`${repo}:branches:start`);
        if (repo === 'peterstorm/one') {
          return ok(jsonl(...Array.from({ length: 12 }, (_, i) => ({ name: `b${i}` }))));
        }
        return ok(jsonl({ name: 'main' }));
      }
      if (isCommitsQuery(args)) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const branch = branchOf(args) ?? '';
        const index = branch.startsWith('b') ? Number(branch.slice(1)) : 0;
        await sleep(10);
        active -= 1;
        return ok(
          jsonl({
            sha: (Number.isFinite(index) ? index : 0).toString(16).padStart(7, '0'),
            title: `commit ${branch}`,
          }),
        );
      }
      if (isPullsQuery(args)) {
        events.push(`${repo}:pulls:done`);
        return ok('');
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), {
      runGh,
      branchConcurrency: 3,
    });

    expect(output).not.toMatch(/^\(git-activity (?:failed|incomplete)/);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(events.indexOf('peterstorm/two:branches:start')).toBeGreaterThan(
      events.indexOf('peterstorm/one:pulls:done'),
    );
  });

  it('formats malformed Step A JSONL as a failure', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) return ok('{bad');
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), { runGh });
    expect(output).toMatch(/^\(git-activity failed: invalid active repositories output: /);
  });

  it('formats an invalid timezone as a failure instead of throwing', async () => {
    const runGh = vi.fn<GhRunner>();
    const output = await collectGitActivity(
      { ...context('evening-journal'), timezone: 'Not/AZone' },
      { runGh },
    );
    expect(output).toMatch(/^\(git-activity failed: invalid cutoff: /);
    expect(runGh).not.toHaveBeenCalled();
  });

  it('continues remaining branches and open PRs when one branch hits the per-call timeout', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) {
        return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
      }
      if (isBranchesQuery(args)) {
        return ok(jsonl({ name: 'main' }, { name: 'hang' }, { name: 'feat/x' }));
      }
      if (isCommitsQuery(args)) {
        const branch = branchOf(args);
        if (branch === 'hang') return new Promise<GhResult>(() => {});
        return ok(
          jsonl({
            sha: branch === 'main' ? 'aaaaaaa' : 'bbbbbbb',
            title: branch === 'main' ? 'Main commit' : 'Feature work',
          }),
        );
      }
      if (isPullsQuery(args)) return ok(jsonl({ number: 7, branch: 'feat/x', title: 'Open PR' }));
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), {
      runGh,
      perCallTimeoutMs: 30,
      overallTimeoutMs: 5_000,
      branchConcurrency: 2,
    });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('hang: gh call timed out after 30ms');
    expect(output).toContain('main aaaaaaa Main commit');
    expect(output).toContain('feat/x bbbbbbb Feature work');
    expect(output).toContain('peterstorm/loom #7 [feat/x] Open PR');
  });

  it('records malformed or failed branches while still collecting open PRs and later repos', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) {
        return ok(
          jsonl(
            { full_name: 'peterstorm/one', pushed_at: '2026-06-13T11:00:00Z' },
            { full_name: 'peterstorm/two', pushed_at: '2026-06-13T10:00:00Z' },
          ),
        );
      }
      const repo = repoOf(args);
      if (isBranchesQuery(args)) {
        if (repo === 'peterstorm/one') return fail('other', 'branches boom');
        return ok('{bad');
      }
      if (isPullsQuery(args)) {
        if (repo === 'peterstorm/one') {
          return ok(jsonl({ number: 1, branch: 'main', title: 'First PR' }));
        }
        return ok(jsonl({ number: 2, branch: 'main', title: 'Second PR' }));
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), { runGh });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('peterstorm/one: branches query failed: branches boom');
    expect(output).toContain('peterstorm/two: invalid branches output:');
    expect(output).toContain('peterstorm/one #1 [main] First PR');
    expect(output).toContain('peterstorm/two #2 [main] Second PR');
    expect(output).toContain('(no commits in this window)');
  });

  it('keeps collected commits when a commit or open PR payload is malformed', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) {
        return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
      }
      if (isBranchesQuery(args)) return ok(jsonl({ name: 'main' }, { name: 'feat' }));
      if (isCommitsQuery(args)) {
        if (branchOf(args) === 'feat') return ok('{bad');
        return ok(jsonl({ sha: 'aaaaaaa', title: 'Main commit' }));
      }
      if (isPullsQuery(args)) return ok('{bad');
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), { runGh });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('feat: invalid commits output:');
    expect(output).toContain('invalid open PR output:');
    expect(output).toContain('main aaaaaaa Main commit');
  });

  it('reports a total failure when every query for every active repo fails', async () => {
    const runGh: GhRunner = async (args) => {
      if (isActiveQuery(args)) {
        return ok(jsonl({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T11:00:00Z' }));
      }
      if (isBranchesQuery(args)) return fail('other', 'branches boom');
      if (isPullsQuery(args)) return fail('other', 'pr boom');
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), { runGh });

    expect(output.startsWith('(git-activity failed: ')).toBe(true);
    expect(output).toContain('branches boom');
    expect(output).toContain('pr boom');
    expect(output).not.toContain('(no commits in this window)');
  });

  it('short-circuits queued branches and later repositories on a fatal rate limit', async () => {
    const calls: string[][] = [];
    const runGh: GhRunner = async (args) => {
      calls.push([...args]);
      if (isActiveQuery(args)) {
        return ok(
          jsonl(
            { full_name: 'peterstorm/one', pushed_at: '2026-06-13T11:00:00Z' },
            { full_name: 'peterstorm/two', pushed_at: '2026-06-13T10:00:00Z' },
          ),
        );
      }
      const repo = repoOf(args);
      if (isBranchesQuery(args)) {
        if (repo === 'peterstorm/one') {
          return ok(jsonl(...Array.from({ length: 8 }, (_, i) => ({ name: `b${i}` }))));
        }
        return ok(jsonl({ name: 'main' }));
      }
      if (isCommitsQuery(args)) {
        const branch = branchOf(args);
        if (branch === 'b0') return fail('rate-limit', 'HTTP 403 API rate limit exceeded');
        await sleep(10);
        return ok(jsonl({ sha: 'bbbbbbb', title: `commit ${branch}` }));
      }
      if (isPullsQuery(args)) return ok('');
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const output = await collectGitActivity(context('weekly-review'), {
      runGh,
      branchConcurrency: 3,
    });

    expect(output.startsWith('(git-activity incomplete — ')).toBe(true);
    expect(output).toContain('fatal rate-limit error: HTTP 403 API rate limit exceeded');
    const queriedBranches = calls.filter(isCommitsQuery).map(branchOf);
    expect(queriedBranches).toContain('b0');
    expect(queriedBranches.some((branch) => branch !== undefined && /^b[3-7]$/.test(branch))).toBe(
      false,
    );
    expect(calls.some((args) => isBranchesQuery(args) && repoOf(args) === 'peterstorm/two')).toBe(
      false,
    );
    expect(calls.some(isPullsQuery)).toBe(false);
  });

  it('turns a missing gh binary into a failure sentence via the default runner', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-activity-bin-'));
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    vi.stubEnv('PATH', emptyBin);
    try {
      const output = await collectGitActivity(context('evening-journal'));
      expect(output).toMatch(/^\(git-activity failed: .+\)$/);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const STUB_GH = `#!/bin/sh
printf '%s\\n' "$@" > "$GH_ARGS_FILE"
case "$GH_STUB_MODE" in
  auth) echo "To get started with GitHub CLI, please run: gh auth login" >&2; exit 1 ;;
  rate) echo "HTTP 403: API rate limit exceeded" >&2; exit 1 ;;
  slow) exec sleep 5 ;;
esac
printf '%s\\n' '{"name":"main"}'
`;

const withStubGh = async (
  run: (paths: { readonly root: string; readonly argsFile: string }) => Promise<void>,
): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), 'git-activity-gh-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), STUB_GH, { mode: 0o755 });
  const argsFile = join(root, 'args');
  vi.stubEnv('PATH', `${bin}:/bin:/usr/bin:/run/current-system/sw/bin`);
  vi.stubEnv('GH_ARGS_FILE', argsFile);
  try {
    await run({ root, argsFile });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
};

describe('defaultRunGh', () => {
  it('forwards argv without a shell and returns stdout', async () => {
    await withStubGh(async ({ root, argsFile }) => {
      vi.stubEnv('GH_STUB_MODE', 'ok');
      const hostile = `feat/x; touch ${join(root, 'pwned')}`;
      const result = await defaultRunGh(['api', 'repos/o/r/commits', '-f', `sha=${hostile}`], {
        timeoutMs: 2_000,
      });
      expect(result).toEqual({ ok: true, stdout: '{"name":"main"}\n' });
      expect(readFileSync(argsFile, 'utf8').split('\n').filter(Boolean)).toEqual([
        'api',
        'repos/o/r/commits',
        '-f',
        `sha=${hostile}`,
      ]);
      expect(existsSync(join(root, 'pwned'))).toBe(false);
    });
  });

  it('classifies auth and rate-limit exits and a timeout', async () => {
    await withStubGh(async () => {
      vi.stubEnv('GH_STUB_MODE', 'auth');
      expect(await defaultRunGh(['api', 'user'], { timeoutMs: 1_000 })).toMatchObject({
        ok: false,
        failure: { kind: 'auth' },
      });

      vi.stubEnv('GH_STUB_MODE', 'rate');
      expect(await defaultRunGh(['api', 'user'], { timeoutMs: 1_000 })).toMatchObject({
        ok: false,
        failure: { kind: 'rate-limit' },
      });

      vi.stubEnv('GH_STUB_MODE', 'slow');
      const startedAt = Date.now();
      expect(await defaultRunGh(['api', 'user'], { timeoutMs: 50 })).toMatchObject({
        ok: false,
        failure: { kind: 'timeout' },
      });
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    });
  });
});
