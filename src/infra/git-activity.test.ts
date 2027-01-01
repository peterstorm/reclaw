import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GhCallOptions, GhFailureKind, GhResult, GhRunner } from '../core/git-activity.js';
import type { HostInputContext } from '../core/host-inputs.js';
import type { SkillId } from '../core/types.js';
import { collectGitActivity } from './git-activity.js';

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
  args.some((arg) => arg.startsWith('repos/') && arg.endsWith('/branches'));
const isCommitsQuery = (args: readonly string[]): boolean =>
  args.some((arg) => arg.startsWith('repos/') && arg.endsWith('/commits'));
const isPullsQuery = (args: readonly string[]): boolean =>
  args.some((arg) => arg.startsWith('repos/') && arg.includes('/pulls?'));

const branchOf = (args: readonly string[]): string | undefined =>
  args.find((arg) => arg.startsWith('sha='))?.slice('sha='.length);

const repoOf = (args: readonly string[]): string => {
  const path = args.find(
    (arg) =>
      arg.startsWith('repos/') &&
      (arg.endsWith('/branches') || arg.endsWith('/commits') || arg.includes('/pulls?')),
  );
  if (path === undefined) return '';
  const rest = path.slice('repos/'.length);
  if (rest.endsWith('/branches')) return rest.slice(0, -'/branches'.length);
  if (rest.endsWith('/commits')) return rest.slice(0, -'/commits'.length);
  const pullsAt = rest.indexOf('/pulls?');
  return pullsAt === -1 ? '' : rest.slice(0, pullsAt);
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
