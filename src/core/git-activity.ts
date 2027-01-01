// ─── Git activity (functional core) ───────────────────────────────────────────
//
// The pure shape of the host-collected git-activity input: the four skill
// profiles, cutoff math, safe `gh api` argv builders, strict JSONL parsers,
// SHA dedupe, formatting and failure classification. The infra adapter runs
// `gh` and calls these; nothing here performs I/O.

import { localDate, localMidnightUtc } from './clock.js';
import { type UnknownRecord, isRecord } from './is-record.js';
import { monthBefore } from './spending.js';
import { type Result, assertNever, err, ok } from './types.js';

// ─── Profiles ─────────────────────────────────────────────────────────────────

const GIT_ACTIVITY_SKILL_IDS = [
  'evening-journal',
  'weekly-review',
  'monthly-review',
  'insights-engine',
] as const;
export type GitActivitySkillId = (typeof GIT_ACTIVITY_SKILL_IDS)[number];

export type GitActivityOutputFormat = 'messages' | 'counts';

export type GitActivityWindow =
  | Readonly<{ readonly kind: 'local-day-start' }>
  | Readonly<{ readonly kind: 'days-ago'; readonly days: number }>
  | Readonly<{ readonly kind: 'previous-month-start' }>;

export type GitActivityProfile = Readonly<{
  readonly window: GitActivityWindow;
  /** Page size for the per-branch commit query. */
  readonly perPage: number;
  readonly format: GitActivityOutputFormat;
}>;

export const GIT_ACTIVITY_PROFILES: Readonly<Record<GitActivitySkillId, GitActivityProfile>> = {
  'evening-journal': {
    window: { kind: 'local-day-start' },
    perPage: 20,
    format: 'messages',
  },
  'weekly-review': {
    window: { kind: 'days-ago', days: 7 },
    perPage: 50,
    format: 'messages',
  },
  'monthly-review': {
    window: { kind: 'previous-month-start' },
    perPage: 100,
    format: 'messages',
  },
  'insights-engine': {
    window: { kind: 'days-ago', days: 14 },
    perPage: 100,
    format: 'counts',
  },
};

/** The profile for a skill, or undefined when that skill does not use git-activity. */
export function gitActivityProfile(skillId: string): GitActivityProfile | undefined {
  return Object.hasOwn(GIT_ACTIVITY_PROFILES, skillId)
    ? GIT_ACTIVITY_PROFILES[skillId as GitActivitySkillId]
    : undefined;
}

// ─── Cutoffs ──────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

const wholeSecondUtc = (ms: number): string =>
  `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;

/**
 * The UTC cutoff for a profile as `YYYY-MM-DDTHH:MM:SSZ`.
 *
 * Local-day and previous-month boundaries are local midnight in `timeZone`;
 * the rolling windows are absolute days before `now`. Milliseconds are floored.
 */
export function computeGitActivityCutoff(
  profile: Pick<GitActivityProfile, 'window'>,
  now: Date,
  timeZone: string,
): string {
  const { window } = profile;
  switch (window.kind) {
    case 'local-day-start': {
      const day = localDate(now, timeZone);
      return wholeSecondUtc(localMidnightUtc(day, timeZone).getTime());
    }
    case 'days-ago':
      return wholeSecondUtc(now.getTime() - window.days * DAY_MS);
    case 'previous-month-start': {
      const firstOfLastMonth = monthBefore(localDate(now, timeZone)).from;
      return wholeSecondUtc(localMidnightUtc(firstOfLastMonth, timeZone).getTime());
    }
    default:
      return assertNever(window);
  }
}

// ─── gh argv builders (execFile arguments, never a shell string) ──────────────

export function buildActiveReposArgs(): readonly string[] {
  return [
    'api',
    'user/repos?sort=pushed&per_page=30&type=owner',
    '--jq',
    '.[] | {full_name, pushed_at}',
  ];
}

export function buildBranchesArgs(fullName: string): readonly string[] {
  return ['api', `repos/${fullName}/branches?per_page=100`, '--paginate', '--jq', '.[] | {name}'];
}

export function buildCommitsArgs(
  fullName: string,
  branch: string,
  since: string,
  perPage: number,
): readonly string[] {
  return [
    'api',
    '-X',
    'GET',
    `repos/${fullName}/commits`,
    '--paginate',
    '-f',
    `sha=${branch}`,
    '-f',
    `since=${since}`,
    '-f',
    `per_page=${perPage}`,
    '--jq',
    '.[] | {sha, title: ((.commit.message // "") | split("\\n")[0] // "")}',
  ];
}

export function buildOpenPullRequestsArgs(fullName: string): readonly string[] {
  return [
    'api',
    `repos/${fullName}/pulls?state=open&per_page=10`,
    '--jq',
    '.[] | {number, branch: .head.ref, title}',
  ];
}

// ─── Strict JSONL parsers ─────────────────────────────────────────────────────

const FULL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;

const hasControlChar = (raw: string): boolean => {
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const isValidFullName = (raw: string): boolean => {
  if (!FULL_NAME_RE.test(raw) || raw.includes('..')) return false;
  const [owner, repo] = raw.split('/');
  return owner !== undefined && repo !== undefined && owner !== '.' && repo !== '.';
};

const isValidBranchName = (raw: string): boolean => raw.length > 0 && !hasControlChar(raw);

const flattenTitle = (raw: string): string => (raw.split(LINE_BREAK_RE)[0] ?? '').trim();

const parseJsonl = <T>(
  raw: string,
  parseRow: (record: UnknownRecord) => Result<T, string>,
): Result<readonly T[], string> => {
  const rows: T[] = [];
  const lines = raw.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = (lines[index] ?? '').replace(/\r$/, '');
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return err(`line ${index + 1}: invalid JSON`);
    }
    if (!isRecord(parsed)) return err(`line ${index + 1}: expected a JSON object`);
    const row = parseRow(parsed);
    if (!row.ok) return err(`line ${index + 1}: ${row.error}`);
    rows.push(row.value);
  }
  return ok(rows);
};

export type ActiveRepo = Readonly<{
  readonly fullName: string;
  /** Null for an empty repository GitHub has never recorded a push for. */
  readonly pushedAt: string | null;
}>;

export function parseActiveRepos(raw: string): Result<readonly ActiveRepo[], string> {
  return parseJsonl<ActiveRepo>(raw, (record) => {
    const fullName = record.full_name;
    if (typeof fullName !== 'string') return err('full_name must be a string');
    if (!isValidFullName(fullName)) return err(`invalid repository full_name: ${fullName}`);
    const pushedAt = record.pushed_at;
    if (pushedAt === null) return ok({ fullName, pushedAt: null });
    if (typeof pushedAt !== 'string') return err('pushed_at must be a string or null');
    if (Number.isNaN(Date.parse(pushedAt))) return err('pushed_at must be an ISO timestamp');
    return ok({ fullName, pushedAt });
  });
}

/** Repos pushed at or after `since`, in API order, deduplicated by full name. */
export function activeReposSince(repos: readonly ActiveRepo[], since: string): readonly string[] {
  const sinceMs = Date.parse(since);
  if (Number.isNaN(sinceMs)) throw new Error(`invalid git-activity cutoff: ${since}`);
  const seen = new Set<string>();
  const names: string[] = [];
  for (const repo of repos) {
    if (repo.pushedAt === null || Date.parse(repo.pushedAt) < sinceMs) continue;
    if (seen.has(repo.fullName)) continue;
    seen.add(repo.fullName);
    names.push(repo.fullName);
  }
  return names;
}

export function parseBranches(raw: string): Result<readonly string[], string> {
  return parseJsonl(raw, (record) => {
    const name = record.name;
    if (typeof name !== 'string') return err('name must be a string');
    if (!isValidBranchName(name)) return err('name must be a non-empty single-line branch name');
    return ok(name);
  });
}

export type GitCommitRecord = Readonly<{
  readonly sha: string;
  readonly title: string;
}>;

export function parseCommits(raw: string): Result<readonly GitCommitRecord[], string> {
  return parseJsonl(raw, (record) => {
    const sha = record.sha;
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) return err('sha must be a git hex SHA');
    const title = record.title;
    if (typeof title !== 'string') return err('title must be a string');
    return ok({ sha: sha.toLowerCase(), title: flattenTitle(title) });
  });
}

export type PullRequest = Readonly<{
  readonly number: number;
  readonly branch: string;
  readonly title: string;
}>;

export function parsePullRequests(raw: string): Result<readonly PullRequest[], string> {
  return parseJsonl(raw, (record) => {
    const number = record.number;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
      return err('number must be a positive integer');
    }
    const branch = record.branch;
    if (typeof branch !== 'string' || !isValidBranchName(branch)) {
      return err('branch must be a single-line branch name');
    }
    const title = record.title;
    if (typeof title !== 'string') return err('title must be a string');
    return ok({ number, branch, title: flattenTitle(title) });
  });
}

// ─── Dedupe and order ─────────────────────────────────────────────────────────

/** Lexicographic comparison by Unicode code point (not UTF-16 code unit). */
export function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const nextA = ia.next();
    const nextB = ib.next();
    if (nextA.done === true && nextB.done === true) return 0;
    if (nextA.done === true) return -1;
    if (nextB.done === true) return 1;
    const ca = nextA.value.codePointAt(0) ?? 0;
    const cb = nextB.value.codePointAt(0) ?? 0;
    if (ca !== cb) return ca - cb;
  }
}

const isDefaultBranch = (branch: string): boolean => branch === 'main' || branch === 'master';

/** main/master first (main before master), then every other branch by code point. */
function compareBranches(a: string, b: string): number {
  const rankA = isDefaultBranch(a) ? 0 : 1;
  const rankB = isDefaultBranch(b) ? 0 : 1;
  return rankA !== rankB ? rankA - rankB : compareCodePoints(a, b);
}

export type BranchCommits = Readonly<{
  readonly branch: string;
  readonly commits: readonly GitCommitRecord[];
}>;

export type DedupedCommit = Readonly<{
  readonly branch: string;
  readonly sha: string;
  readonly title: string;
}>;

/**
 * One commit per SHA: a commit on main/master belongs there (main before master),
 * otherwise to the first branch by code-point order. Output is ordered by branch
 * priority, then SHA and title.
 */
export function dedupeCommitsBySha(branches: readonly BranchCommits[]): readonly DedupedCommit[] {
  const ordered = [...branches].sort((a, b) => compareBranches(a.branch, b.branch));
  const seen = new Set<string>();
  const deduped: DedupedCommit[] = [];
  for (const { branch, commits } of ordered) {
    for (const commit of commits) {
      const sha = commit.sha.toLowerCase();
      if (seen.has(sha)) continue;
      seen.add(sha);
      deduped.push({ branch, sha, title: commit.title });
    }
  }
  return deduped.sort(
    (a, b) =>
      compareBranches(a.branch, b.branch) ||
      compareCodePoints(a.sha, b.sha) ||
      compareCodePoints(a.title, b.title),
  );
}

// ─── Formatting ───────────────────────────────────────────────────────────────

export type RepoActivity = Readonly<{
  readonly repo: string;
  readonly commits: readonly DedupedCommit[];
  readonly pullRequests: readonly PullRequest[];
}>;

export type GitActivitySnapshot = Readonly<{
  readonly cutoff: string;
  readonly repos: readonly RepoActivity[];
}>;

export type GitActivityCollection =
  | Readonly<{ readonly kind: 'failed'; readonly detail: string }>
  | Readonly<{ readonly kind: 'complete'; readonly snapshot: GitActivitySnapshot }>
  | Readonly<{
      readonly kind: 'partial';
      readonly snapshot: GitActivitySnapshot;
      readonly detail: string;
    }>;

const MAX_DETAIL_CHARS = 400;

const capDetail = (detail: string): string => {
  const normalized = detail.trim().replace(/\s+/g, ' ');
  return (normalized.length > 0 ? normalized : 'no diagnostic detail').slice(0, MAX_DETAIL_CHARS);
};

const formatFailure = (detail: string): string => `(git-activity failed: ${capDetail(detail)})`;

const formatIncomplete = (detail: string): string =>
  `(git-activity incomplete — ${capDetail(detail)})`;

const displayTitle = (title: string): string =>
  title.trim().length > 0 ? title.trim() : '(no message)';

const formatCommitCount = (count: number, branch: string): string =>
  `${count} ${count === 1 ? 'commit' : 'commits'} on ${branch}`;

const formatCountsRepo = ({ repo, commits }: RepoActivity): string => {
  if (commits.length === 0) return `${repo}: 0 commits`;
  const counts = new Map<string, number>();
  for (const commit of commits) {
    counts.set(commit.branch, (counts.get(commit.branch) ?? 0) + 1);
  }
  const branches = [...counts.keys()].sort(compareBranches);
  return `${repo}: ${branches.map((branch) => formatCommitCount(counts.get(branch) ?? 0, branch)).join(', ')}`;
};

const formatMessagesRepo = ({ repo, commits }: RepoActivity): string => {
  const lines = [repo];
  if (commits.length === 0) {
    lines.push('(no commits in this window)');
  } else {
    for (const commit of commits) {
      lines.push(`${commit.branch} ${commit.sha.slice(0, 7)} ${displayTitle(commit.title)}`);
    }
  }
  return lines.join('\n');
};

const formatSnapshot = (snapshot: GitActivitySnapshot, format: GitActivityOutputFormat): string => {
  const sections: string[] = [];
  if (snapshot.repos.length === 0) {
    sections.push(`No active repositories were pushed since ${snapshot.cutoff}.`);
  } else if (format === 'messages') {
    sections.push(...snapshot.repos.map(formatMessagesRepo));
  } else {
    sections.push(...snapshot.repos.map(formatCountsRepo));
  }
  const pullRequests = snapshot.repos.flatMap((repo) =>
    repo.pullRequests.map(
      (pr) => `${repo.repo} #${pr.number} [${pr.branch}] ${displayTitle(pr.title)}`,
    ),
  );
  sections.push(
    pullRequests.length === 0
      ? 'Open pull requests: none'
      : ['Open pull requests:', ...pullRequests].join('\n'),
  );
  return sections.join('\n\n');
};

/** Render a failed, complete or partial collection as the `{{gitActivity}}` prompt value. */
export function formatGitActivity(
  collection: GitActivityCollection,
  format: GitActivityOutputFormat,
): string {
  switch (collection.kind) {
    case 'failed':
      return formatFailure(collection.detail);
    case 'complete':
      return formatSnapshot(collection.snapshot, format);
    case 'partial':
      return `${formatIncomplete(collection.detail)}\n\n${formatSnapshot(collection.snapshot, format)}`;
    default:
      return assertNever(collection);
  }
}

// ─── Host execution constants and error classification ───────────────────────

export const GIT_ACTIVITY_PER_CALL_TIMEOUT_MS = 60_000;
export const GIT_ACTIVITY_OVERALL_TIMEOUT_MS = 300_000;
export const GIT_ACTIVITY_BRANCH_CONCURRENCY = 8;

export type FatalGhFailureKind = 'missing-gh' | 'auth' | 'rate-limit';
export type GhFailureKind = FatalGhFailureKind | 'timeout' | 'other';

export function isFatalGhFailure(kind: GhFailureKind): kind is FatalGhFailureKind {
  return kind === 'missing-gh' || kind === 'auth' || kind === 'rate-limit';
}

export type GhDiagnostic = Readonly<{
  readonly message: string;
  readonly stderr?: string | undefined;
  readonly stdout?: string | undefined;
  readonly code?: string | number | null | undefined;
  readonly killed?: boolean | undefined;
}>;

/**
 * Classify a failed `gh` invocation: missing binary, auth, rate limit, timeout, or other.
 *
 * Stdout is paginated JSON data and may contain commit titles that read like errors, so it is
 * inspected only when stderr and the process message carry no text. A killed process is a
 * timeout before any stderr pattern: it stopped mid-call, not because GitHub refused it.
 */
export function classifyGhFailure(diagnostic: GhDiagnostic): GhFailureKind {
  const stderr = (diagnostic.stderr ?? '').trim();
  const message = diagnostic.message.trim();
  const text = (
    stderr !== '' ? `${stderr}\n${message}` : message !== '' ? message : (diagnostic.stdout ?? '')
  ).toLowerCase();

  if (
    diagnostic.code === 'ENOENT' ||
    /\benoent\b/.test(text) ||
    /\bno such file or directory\b/.test(text) ||
    /\bspawn gh\b.*\bfailed\b/.test(text)
  ) {
    return 'missing-gh';
  }
  if (diagnostic.killed === true || diagnostic.code === 'ETIMEDOUT') {
    return 'timeout';
  }
  if (/rate limit|secondary rate|abuse detection|http 429|too many requests/.test(text)) {
    return 'rate-limit';
  }
  if (
    /not logged in|not logged into|gh auth login|to get started with github cli|http 401|bad credentials|authentication required|requires authentication|unauthorized|invalid token|token (?:has )?expired/.test(
      text,
    )
  ) {
    return 'auth';
  }
  if (/\btimed? ?out\b|\btimeout\b/.test(text)) {
    return 'timeout';
  }
  return 'other';
}

export type GhFailure = Readonly<{
  readonly kind: GhFailureKind;
  readonly detail: string;
}>;

export type GhResult =
  | Readonly<{ readonly ok: true; readonly stdout: string }>
  | Readonly<{ readonly ok: false; readonly failure: GhFailure }>;

export type GhCallOptions = Readonly<{
  readonly timeoutMs: number;
}>;

/** The host port that runs `gh` with an argument array; tests substitute a fake. */
export type GhRunner = (args: readonly string[], options: GhCallOptions) => Promise<GhResult>;
