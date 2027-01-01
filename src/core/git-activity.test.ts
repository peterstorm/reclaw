import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type ActiveRepo,
  GIT_ACTIVITY_PROFILES,
  type GitCommitRecord,
  type PullRequest,
  activeReposSince,
  buildActiveReposArgs,
  buildBranchesArgs,
  buildCommitsArgs,
  buildOpenPullRequestsArgs,
  classifyGhFailure,
  compareCodePoints,
  computeGitActivityCutoff,
  dedupeCommitsBySha,
  formatGitActivity,
  gitActivityProfile,
  isFatalGhFailure,
  parseActiveRepos,
  parseBranches,
  parseCommits,
  parsePullRequests,
} from './git-activity.js';

const CPH = 'Europe/Copenhagen';

const activeRepo = (
  fullName: string,
  pushedAt: string | null = '2026-06-13T10:00:00Z',
): ActiveRepo => ({
  fullName,
  pushedAt,
});

const commit = (sha: string, title = 'Fix the thing'): GitCommitRecord => ({ sha, title });

const pr = (number: number, branch: string, title: string): PullRequest => ({
  number,
  branch,
  title,
});

// ─── Profiles ─────────────────────────────────────────────────────────────────

describe('git-activity profiles', () => {
  it('defines exactly the four profiles, with each skill’s window, page size and format', () => {
    expect(Object.keys(GIT_ACTIVITY_PROFILES).sort()).toEqual([
      'evening-journal',
      'insights-engine',
      'monthly-review',
      'weekly-review',
    ]);
    expect(gitActivityProfile('evening-journal')).toEqual({
      window: { kind: 'local-day-start' },
      perPage: 20,
      format: 'messages',
    });
    expect(gitActivityProfile('weekly-review')).toEqual({
      window: { kind: 'days-ago', days: 7 },
      perPage: 50,
      format: 'messages',
    });
    expect(gitActivityProfile('monthly-review')).toEqual({
      window: { kind: 'previous-month-start' },
      perPage: 100,
      format: 'messages',
    });
    expect(gitActivityProfile('insights-engine')).toEqual({
      window: { kind: 'days-ago', days: 14 },
      perPage: 100,
      format: 'counts',
    });
  });

  it('returns undefined for a skill without a profile and for object prototype keys', () => {
    expect(gitActivityProfile('morning-briefing')).toBeUndefined();
    expect(gitActivityProfile('toString')).toBeUndefined();
    expect(gitActivityProfile('constructor')).toBeUndefined();
  });
});

// ─── Cutoffs ──────────────────────────────────────────────────────────────────

describe('computeGitActivityCutoff', () => {
  const cutoffFor = (skillId: string, now: Date, timeZone = CPH): string => {
    const profile = gitActivityProfile(skillId);
    if (profile === undefined) throw new Error(`no profile for ${skillId}`);
    return computeGitActivityCutoff(profile, now, timeZone);
  };

  it('evening-journal starts at local midnight in winter (CET)', () => {
    expect(cutoffFor('evening-journal', new Date('2026-01-15T10:30:45.987Z'))).toBe(
      '2026-01-14T23:00:00Z',
    );
  });

  it('evening-journal starts at local midnight in summer (CEST)', () => {
    expect(cutoffFor('evening-journal', new Date('2026-06-13T12:00:00Z'))).toBe(
      '2026-06-12T22:00:00Z',
    );
  });

  it('evening-journal uses the local date across UTC midnight and year rollover', () => {
    expect(cutoffFor('evening-journal', new Date('2026-01-01T00:30:00Z'))).toBe(
      '2025-12-31T23:00:00Z',
    );
  });

  it('evening-journal handles both DST transition days', () => {
    // Spring forward 2026-03-29: local midnight is still CET (+1).
    expect(cutoffFor('evening-journal', new Date('2026-03-29T12:00:00Z'))).toBe(
      '2026-03-28T23:00:00Z',
    );
    // Fall back 2026-10-25: local midnight is still CEST (+2).
    expect(cutoffFor('evening-journal', new Date('2026-10-25T12:00:00Z'))).toBe(
      '2026-10-24T22:00:00Z',
    );
  });

  it('evening-journal handles a timezone whose DST starts at local midnight', () => {
    // Chile skips 2024-09-08 00:00 -> 01:00; the first instant of the local day is 04:00Z.
    expect(cutoffFor('evening-journal', new Date('2024-09-08T12:00:00Z'), 'America/Santiago')).toBe(
      '2024-09-08T04:00:00Z',
    );
  });

  it('weekly-review is exactly seven days before now, truncated to whole seconds', () => {
    expect(cutoffFor('weekly-review', new Date('2026-06-13T12:34:56.789Z'))).toBe(
      '2026-06-06T12:34:56Z',
    );
    // Absolute days, not a wall-clock shift across DST.
    expect(cutoffFor('weekly-review', new Date('2026-03-31T10:00:00.999Z'))).toBe(
      '2026-03-24T10:00:00Z',
    );
  });

  it('insights-engine is exactly fourteen days before now, across a year boundary', () => {
    expect(cutoffFor('insights-engine', new Date('2026-01-01T00:00:00.500Z'))).toBe(
      '2025-12-18T00:00:00Z',
    );
  });

  it('monthly-review anchors to the first of the previous month, including long months', () => {
    expect(cutoffFor('monthly-review', new Date('2026-03-31T12:00:00Z'))).toBe(
      '2026-01-31T23:00:00Z',
    );
    expect(cutoffFor('monthly-review', new Date('2026-05-31T12:00:00Z'))).toBe(
      '2026-03-31T22:00:00Z',
    );
  });

  it('monthly-review rolls over to December of the previous year in January', () => {
    expect(cutoffFor('monthly-review', new Date('2026-01-15T12:00:00Z'))).toBe(
      '2025-11-30T23:00:00Z',
    );
  });

  it('always produces a whole-second UTC timestamp no later than now', () => {
    const instants = fc.integer({
      min: Math.floor(Date.parse('2020-01-01T00:00:00Z') / 1000),
      max: Math.floor(Date.parse('2030-12-31T23:59:59Z') / 1000),
    });
    fc.assert(
      fc.property(
        instants,
        fc.constantFrom(CPH, 'America/New_York', 'UTC', 'Asia/Tokyo'),
        (s, tz) => {
          const now = new Date(s * 1000 + 123);
          for (const skillId of [
            'evening-journal',
            'weekly-review',
            'monthly-review',
            'insights-engine',
          ]) {
            const cutoff = cutoffFor(skillId, now, tz);
            expect(cutoff).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
            expect(Date.parse(cutoff)).toBeLessThanOrEqual(now.getTime());
            expect((Date.parse(cutoff) / 1000) % 1).toBe(0);
          }
        },
      ),
    );
  });
});

// ─── gh argv builders ─────────────────────────────────────────────────────────

describe('gh argv builders', () => {
  it('builds the active repository query', () => {
    expect(buildActiveReposArgs()).toEqual([
      'api',
      'user/repos?sort=pushed&per_page=30&type=owner',
      '--jq',
      '.[] | {full_name, pushed_at}',
    ]);
  });

  it('builds the paginated branch query', () => {
    expect(buildBranchesArgs('peterstorm/loom')).toEqual([
      'api',
      'repos/peterstorm/loom/branches?per_page=100',
      '--paginate',
      '--jq',
      '.[] | {name}',
    ]);
  });

  it('builds the commits query with GET fields and first-line jq', () => {
    const args = buildCommitsArgs('peterstorm/loom', 'feat/x', '2026-06-06T12:34:56Z', 50);
    expect(args).toEqual([
      'api',
      '-X',
      'GET',
      'repos/peterstorm/loom/commits',
      '--paginate',
      '-f',
      'sha=feat/x',
      '-f',
      'since=2026-06-06T12:34:56Z',
      '-f',
      'per_page=50',
      '--jq',
      '.[] | {sha, title: ((.commit.message // "") | split("\\n")[0] // "")}',
    ]);
  });

  it('builds the open pull request query', () => {
    expect(buildOpenPullRequestsArgs('peterstorm/loom')).toEqual([
      'api',
      'repos/peterstorm/loom/pulls?state=open&per_page=10',
      '--jq',
      '.[] | {number, branch: .head.ref, title}',
    ]);
  });

  it('keeps hostile branch names inside one sha= argument, never as shell or flags', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (branch) => {
        const args = buildCommitsArgs('peterstorm/loom', branch, '2026-01-01T00:00:00Z', 20);
        expect(args).toHaveLength(13);
        expect(args.filter((arg) => arg === `sha=${branch}`)).toHaveLength(1);
        expect(args[6]).toBe(`sha=${branch}`);
        expect(args[0]).toBe('api');
        expect(args[1]).toBe('-X');
        expect(args[2]).toBe('GET');
      }),
    );
  });

  it('keeps hostile repository names inside the single path argument', () => {
    for (const repo of ['peterstorm/loom', 'owner/repo.js', 'a-b/c_d.e']) {
      const args = buildBranchesArgs(repo);
      expect(args.filter((arg) => arg.includes(repo))).toHaveLength(1);
      expect(args[1]).toBe(`repos/${repo}/branches?per_page=100`);
    }
    const hostile = 'owner/repo; rm -rf / $(x)';
    const commits = buildCommitsArgs(hostile, 'main', '2026-01-01T00:00:00Z', 20);
    expect(commits.filter((arg) => arg.includes(hostile))).toHaveLength(1);
    expect(commits[3]).toBe(`repos/${hostile}/commits`);
  });
});

// ─── Parsers ──────────────────────────────────────────────────────────────────

describe('parseActiveRepos', () => {
  it('parses one compact JSON object per line and accepts empty output', () => {
    const raw = [
      JSON.stringify({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T10:00:00Z' }),
      JSON.stringify({ full_name: 'peterstorm/fugue', pushed_at: '2026-06-12T09:00:00Z' }),
    ].join('\n');
    expect(parseActiveRepos(raw)).toEqual({
      ok: true,
      value: [
        { fullName: 'peterstorm/loom', pushedAt: '2026-06-13T10:00:00Z' },
        { fullName: 'peterstorm/fugue', pushedAt: '2026-06-12T09:00:00Z' },
      ],
    });
    expect(parseActiveRepos('')).toEqual({ ok: true, value: [] });
    expect(parseActiveRepos('\n  \n')).toEqual({ ok: true, value: [] });
  });

  it('accepts valid names starting with punctuation and null pushed_at for empty repositories', () => {
    const raw = [
      JSON.stringify({ full_name: 'peterstorm/.github', pushed_at: '2026-06-13T10:00:00Z' }),
      JSON.stringify({ full_name: 'peterstorm/_repo', pushed_at: '2026-06-13T10:00:00Z' }),
      JSON.stringify({ full_name: 'peterstorm/-repo', pushed_at: '2026-06-13T10:00:00Z' }),
      JSON.stringify({ full_name: 'peterstorm/empty', pushed_at: null }),
    ].join('\n');
    expect(parseActiveRepos(raw)).toEqual({
      ok: true,
      value: [
        { fullName: 'peterstorm/.github', pushedAt: '2026-06-13T10:00:00Z' },
        { fullName: 'peterstorm/_repo', pushedAt: '2026-06-13T10:00:00Z' },
        { fullName: 'peterstorm/-repo', pushedAt: '2026-06-13T10:00:00Z' },
        { fullName: 'peterstorm/empty', pushedAt: null },
      ],
    });
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a JSON array', '[]'],
    ['a non-object', '"peterstorm/loom"'],
    ['a numeric full_name', JSON.stringify({ full_name: 7, pushed_at: '2026-06-13T10:00:00Z' })],
    ['a missing pushed_at', JSON.stringify({ full_name: 'peterstorm/loom' })],
    [
      'an unparseable pushed_at',
      JSON.stringify({ full_name: 'peterstorm/loom', pushed_at: 'soon' }),
    ],
    [
      'an extra path segment',
      JSON.stringify({ full_name: 'peterstorm/loom/extra', pushed_at: '2026-06-13T10:00:00Z' }),
    ],
    [
      'a query string in full_name',
      JSON.stringify({ full_name: 'peterstorm/loom?x=1', pushed_at: '2026-06-13T10:00:00Z' }),
    ],
    [
      'a parent segment',
      JSON.stringify({ full_name: '../loom', pushed_at: '2026-06-13T10:00:00Z' }),
    ],
    [
      'a dot repository',
      JSON.stringify({ full_name: 'peterstorm/.', pushed_at: '2026-06-13T10:00:00Z' }),
    ],
    [
      'an embedded double dot in the repository',
      JSON.stringify({ full_name: 'peterstorm/repo..evil', pushed_at: '2026-06-13T10:00:00Z' }),
    ],
    [
      'an embedded double dot in the owner',
      JSON.stringify({ full_name: 'a..b/loom', pushed_at: '2026-06-13T10:00:00Z' }),
    ],
    ['empty owner', JSON.stringify({ full_name: '/loom', pushed_at: '2026-06-13T10:00:00Z' })],
  ])('rejects %s', (_label, raw) => {
    const parsed = parseActiveRepos(raw);
    expect(parsed.ok).toBe(false);
  });

  it('reports the line number of a bad row', () => {
    const raw = [
      JSON.stringify({ full_name: 'peterstorm/loom', pushed_at: '2026-06-13T10:00:00Z' }),
      '{oops',
    ].join('\n');
    const parsed = parseActiveRepos(raw);
    expect(parsed).toEqual({ ok: false, error: expect.stringContaining('line 2') });
  });
});

describe('activeReposSince', () => {
  const repos: readonly ActiveRepo[] = [
    activeRepo('peterstorm/old', '2026-06-05T23:59:59Z'),
    activeRepo('peterstorm/empty', null),
    activeRepo('peterstorm/edge', '2026-06-06T12:34:56Z'),
    activeRepo('peterstorm/new', '2026-06-13T10:00:00Z'),
    activeRepo('peterstorm/new', '2026-06-13T11:00:00Z'),
  ];

  it('keeps repos pushed at or after the cutoff, in order, deduplicated and skips empty repos', () => {
    expect(activeReposSince(repos, '2026-06-06T12:34:56Z')).toEqual([
      'peterstorm/edge',
      'peterstorm/new',
    ]);
  });
});

describe('parseBranches', () => {
  it('parses branch names and accepts empty output', () => {
    const raw = [JSON.stringify({ name: 'main' }), JSON.stringify({ name: 'feat/x' })].join('\n');
    expect(parseBranches(raw)).toEqual({ ok: true, value: ['main', 'feat/x'] });
    expect(parseBranches('')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['malformed JSON', 'nope'],
    ['a non-object', '["main"]'],
    ['a numeric name', JSON.stringify({ name: 1 })],
    ['an empty name', JSON.stringify({ name: '' })],
    ['a newline in a name', JSON.stringify({ name: 'main\nrm -rf /' })],
    ['a NUL in a name', JSON.stringify({ name: 'main\u0000' })],
  ])('rejects %s', (_label, raw) => {
    expect(parseBranches(raw).ok).toBe(false);
  });
});

describe('parseCommits', () => {
  it('parses commits, flattens titles to the first line and accepts empty output', () => {
    const raw = [
      JSON.stringify({ sha: 'abcdef1234567890', title: 'Fix the thing\n\nBody line' }),
      JSON.stringify({ sha: 'ABCDEF1', title: '  Trim me  \r\nsecond line' }),
      JSON.stringify({ sha: '1234567', title: 'Line one\u2028line two' }),
      JSON.stringify({ sha: '7654321', title: '' }),
    ].join('\n');
    expect(parseCommits(raw)).toEqual({
      ok: true,
      value: [
        { sha: 'abcdef1234567890', title: 'Fix the thing' },
        { sha: 'abcdef1', title: 'Trim me' },
        { sha: '1234567', title: 'Line one' },
        { sha: '7654321', title: '' },
      ],
    });
    expect(parseCommits('')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['malformed JSON', '{bad'],
    ['a non-object', 'true'],
    ['a missing sha', JSON.stringify({ title: 'x' })],
    ['an invalid sha', JSON.stringify({ sha: 'not-a-sha', title: 'x' })],
    ['a numeric title', JSON.stringify({ sha: 'abcdef1', title: 3 })],
    ['a missing title', JSON.stringify({ sha: 'abcdef1' })],
  ])('rejects %s', (_label, raw) => {
    expect(parseCommits(raw).ok).toBe(false);
  });
});

describe('parsePullRequests', () => {
  it('parses pull requests and flattens titles', () => {
    const raw = [
      JSON.stringify({ number: 12, branch: 'feat/x', title: 'Add feature\n\nDetails' }),
      JSON.stringify({ number: 1, branch: 'main', title: 'Fix' }),
    ].join('\n');
    expect(parsePullRequests(raw)).toEqual({
      ok: true,
      value: [pr(12, 'feat/x', 'Add feature'), pr(1, 'main', 'Fix')],
    });
    expect(parsePullRequests('')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['malformed JSON', '{bad'],
    ['a non-object', 'null'],
    ['a zero number', JSON.stringify({ number: 0, branch: 'main', title: 'x' })],
    ['a fractional number', JSON.stringify({ number: 1.5, branch: 'main', title: 'x' })],
    ['a string number', JSON.stringify({ number: '1', branch: 'main', title: 'x' })],
    ['a bad branch', JSON.stringify({ number: 1, branch: 'main\nx', title: 'x' })],
    ['a missing title', JSON.stringify({ number: 1, branch: 'main' })],
  ])('rejects %s', (_label, raw) => {
    expect(parsePullRequests(raw).ok).toBe(false);
  });
});

// ─── Dedupe and branch order ──────────────────────────────────────────────────

describe('compareCodePoints', () => {
  it('orders supplementary code points after U+FFFD, unlike UTF-16 code units', () => {
    const emoji = '\u{1F600}';
    const replacement = '\uFFFD';
    expect(compareCodePoints(replacement, emoji)).toBeLessThan(0);
    expect(compareCodePoints(emoji, replacement)).toBeGreaterThan(0);
    expect(compareCodePoints('main', 'main')).toBe(0);
    expect(compareCodePoints('a', 'ab')).toBeLessThan(0);
  });
});

describe('dedupeCommitsBySha', () => {
  it('attributes a shared commit to main/master first, then by branch code point', () => {
    const shared = commit('abcdef1', 'Shared commit');
    const onlyFeature = commit('1234567', 'Feature only');
    const deduped = dedupeCommitsBySha([
      { branch: 'feat/z', commits: [shared] },
      { branch: 'feat/a', commits: [shared, onlyFeature] },
      { branch: 'master', commits: [commit('9999999', 'Master only')] },
      { branch: 'main', commits: [shared] },
    ]);
    expect(deduped).toEqual([
      { branch: 'main', sha: 'abcdef1', title: 'Shared commit' },
      { branch: 'master', sha: '9999999', title: 'Master only' },
      { branch: 'feat/a', sha: '1234567', title: 'Feature only' },
    ]);
  });

  it('prefers main over master when both contain the same commit', () => {
    const shared = commit('abcdef1', 'Shared');
    expect(
      dedupeCommitsBySha([
        { branch: 'master', commits: [shared] },
        { branch: 'main', commits: [shared] },
      ]),
    ).toEqual([{ branch: 'main', sha: 'abcdef1', title: 'Shared' }]);
  });

  it('prefers the lower code point branch when neither is main/master', () => {
    const shared = commit('abcdef1', 'Shared');
    expect(
      dedupeCommitsBySha([
        { branch: 'b-\u{1F600}', commits: [shared] },
        { branch: 'b-\uFFFD', commits: [shared] },
      ]),
    ).toEqual([{ branch: 'b-\uFFFD', sha: 'abcdef1', title: 'Shared' }]);
  });

  it('never duplicates a SHA, lowercases it, and outputs branches in main/master then code-point order', () => {
    const deduped = dedupeCommitsBySha([
      { branch: 'bugfix/y', commits: [commit('BBBBBBB', 'B'), commit('CCCCCCC', 'C')] },
      { branch: 'main', commits: [commit('AAAAAAA', 'A')] },
      { branch: 'feat/x', commits: [commit('DDDDDDD', 'D')] },
    ]);
    expect(deduped.map(({ branch, sha }) => [branch, sha])).toEqual([
      ['main', 'aaaaaaa'],
      ['bugfix/y', 'bbbbbbb'],
      ['bugfix/y', 'ccccccc'],
      ['feat/x', 'ddddddd'],
    ]);
  });

  it('keeps every unique SHA and assigns each once for arbitrary branch sets', () => {
    const shaArb = fc.stringMatching(/^[0-9a-f]{7}$/);
    const branchArb = fc.constantFrom('main', 'master', 'feat/a', 'feat/b', 'bugfix/x');
    const branchListArb = fc.array(
      fc.record({
        branch: branchArb,
        commits: fc.array(fc.record({ sha: shaArb, title: fc.string({ maxLength: 20 }) }), {
          maxLength: 5,
        }),
      }),
      { maxLength: 5 },
    );
    fc.assert(
      fc.property(branchListArb, (branches) => {
        const deduped = dedupeCommitsBySha(branches);
        const shas = deduped.map(({ sha }) => sha);
        expect(new Set(shas).size).toBe(shas.length);
        const uniqueInput = new Set(
          branches.flatMap(({ commits }) => commits.map(({ sha }) => sha.toLowerCase())),
        );
        expect(new Set(shas)).toEqual(uniqueInput);
      }),
    );
  });
});

// ─── Formatting ───────────────────────────────────────────────────────────────

describe('formatGitActivity', () => {
  const snapshot = {
    cutoff: '2026-06-06T12:34:56Z',
    repos: [
      {
        repo: 'peterstorm/loom',
        commits: [
          { branch: 'main', sha: 'aaaaaaa', title: 'Fix the thing' },
          { branch: 'main', sha: 'bbbbbbb', title: 'Second main commit' },
          { branch: 'feat/x', sha: 'ccccccc', title: 'Feature work' },
        ],
        pullRequests: [pr(12, 'feat/x', 'Add feature')],
      },
    ],
  };

  it('formats messages grouped by repo and branch, with open pull requests', () => {
    const result = formatGitActivity({ kind: 'complete', snapshot }, 'messages');
    expect(result).toBe(
      [
        'peterstorm/loom',
        'main aaaaaaa Fix the thing',
        'main bbbbbbb Second main commit',
        'feat/x ccccccc Feature work',
        '',
        'Open pull requests:',
        'peterstorm/loom #12 [feat/x] Add feature',
      ].join('\n'),
    );
  });

  it('formats counts with singular and plural commit wording', () => {
    const result = formatGitActivity({ kind: 'complete', snapshot }, 'counts');
    expect(result).toBe(
      [
        'peterstorm/loom: 2 commits on main, 1 commit on feat/x',
        '',
        'Open pull requests:',
        'peterstorm/loom #12 [feat/x] Add feature',
      ].join('\n'),
    );
  });

  it('handles a repo with no commits, no pull requests, and an empty repo list', () => {
    const emptyRepo = formatGitActivity(
      {
        kind: 'complete',
        snapshot: {
          cutoff: '2026-06-06T12:34:56Z',
          repos: [{ repo: 'peterstorm/loom', commits: [], pullRequests: [] }],
        },
      },
      'counts',
    );
    expect(emptyRepo).toContain('peterstorm/loom: 0 commits');
    expect(emptyRepo).toContain('Open pull requests: none');

    const noRepos = formatGitActivity(
      { kind: 'complete', snapshot: { cutoff: '2026-06-06T12:34:56Z', repos: [] } },
      'messages',
    );
    expect(noRepos).toBe(
      'No active repositories were pushed since 2026-06-06T12:34:56Z.\n\nOpen pull requests: none',
    );
    expect(noRepos).not.toBe('ALL_CLEAR');
  });

  it('renders zero-commit repositories and blank titles with placeholders in messages format', () => {
    const result = formatGitActivity(
      {
        kind: 'complete',
        snapshot: {
          cutoff: '2026-06-06T12:34:56Z',
          repos: [
            { repo: 'peterstorm/empty', commits: [], pullRequests: [] },
            {
              repo: 'peterstorm/loom',
              commits: [{ branch: 'main', sha: 'aaaaaaa', title: '   ' }],
              pullRequests: [pr(1, 'main', ' ')],
            },
          ],
        },
      },
      'messages',
    );
    expect(result).toContain('peterstorm/empty\n(no commits in this window)');
    expect(result).toContain('main aaaaaaa (no message)');
    expect(result).toContain('peterstorm/loom #1 [main] (no message)');
  });

  it('formats failure and partial blocks with capped, single-line details', () => {
    expect(formatGitActivity({ kind: 'failed', detail: '  auth broken  ' }, 'messages')).toBe(
      '(git-activity failed: auth broken)',
    );
    const partial = formatGitActivity(
      { kind: 'partial', snapshot, detail: 'feat/y failed' },
      'messages',
    );
    expect(partial.startsWith('(git-activity incomplete — feat/y failed)\n\n')).toBe(true);
    expect(partial).toContain('main aaaaaaa Fix the thing');
  });

  it('caps failure and partial details at 400 characters and never emits ALL_CLEAR', () => {
    const detailArb = fc.string();
    fc.assert(
      fc.property(
        detailArb,
        fc.constantFrom('messages', 'counts') as fc.Arbitrary<'messages' | 'counts'>,
        (detail, format) => {
          const failed = formatGitActivity({ kind: 'failed', detail }, format);
          const prefix = '(git-activity failed: ';
          expect(failed.startsWith(prefix)).toBe(true);
          expect(failed.endsWith(')')).toBe(true);
          expect(failed.length).toBeLessThanOrEqual(prefix.length + 400 + 1);
          expect(failed).not.toBe('ALL_CLEAR');

          const partial = formatGitActivity({ kind: 'partial', snapshot, detail }, format);
          const incompletePrefix = '(git-activity incomplete — ';
          expect(partial.startsWith(incompletePrefix)).toBe(true);
          expect(partial.split('\n\n')[0]?.length).toBeLessThanOrEqual(
            incompletePrefix.length + 400 + 1,
          );
          expect(partial).not.toBe('ALL_CLEAR');
        },
      ),
    );
  });
});

// ─── Error classification ─────────────────────────────────────────────────────

describe('classifyGhFailure', () => {
  it('classifies a missing gh binary', () => {
    expect(classifyGhFailure({ message: 'spawn gh ENOENT', code: 'ENOENT' })).toBe('missing-gh');
    expect(classifyGhFailure({ message: 'spawn gh ENOENT' })).toBe('missing-gh');
  });

  it('classifies authentication failures', () => {
    expect(
      classifyGhFailure({
        message: 'Command failed',
        stderr: 'To get started with GitHub CLI, please run: gh auth login',
      }),
    ).toBe('auth');
    expect(classifyGhFailure({ message: 'HTTP 401: Bad credentials', stderr: '' })).toBe('auth');
    expect(
      classifyGhFailure({ message: 'error', stderr: 'You are not logged into any GitHub hosts.' }),
    ).toBe('auth');
  });

  it('classifies rate limits', () => {
    expect(
      classifyGhFailure({
        message: 'gh: API rate limit exceeded for 1.2.3.4.',
        stderr: '',
      }),
    ).toBe('rate-limit');
    expect(classifyGhFailure({ message: 'You have exceeded a secondary rate limit' })).toBe(
      'rate-limit',
    );
  });

  it('classifies timeouts and everything else', () => {
    expect(classifyGhFailure({ message: 'Command failed', killed: true })).toBe('timeout');
    expect(classifyGhFailure({ message: 'ETIMEDOUT', code: 'ETIMEDOUT' })).toBe('timeout');
    expect(classifyGhFailure({ message: 'execFile timed out' })).toBe('timeout');
    expect(classifyGhFailure({ message: 'HTTP 500: Internal Server Error' })).toBe('other');
  });

  it('calls a killed process a timeout before reading its stderr', () => {
    expect(
      classifyGhFailure({
        message: 'Command failed',
        stderr: 'API rate limit exceeded',
        killed: true,
      }),
    ).toBe('timeout');
  });

  it('does not mistake paginated JSON on stdout for a fatal error', () => {
    expect(
      classifyGhFailure({
        message: 'Command failed: gh api repos/o/r/pulls',
        stderr: '',
        stdout: JSON.stringify({ title: 'fix auth unauthorized rate limit' }),
      }),
    ).toBe('other');
  });

  it('treats only missing-gh, auth and rate-limit as fatal', () => {
    expect(isFatalGhFailure('missing-gh')).toBe(true);
    expect(isFatalGhFailure('auth')).toBe(true);
    expect(isFatalGhFailure('rate-limit')).toBe(true);
    expect(isFatalGhFailure('timeout')).toBe(false);
    expect(isFatalGhFailure('other')).toBe(false);
  });
});
