// ─── Host-collected skill inputs ─────────────────────────────────────────────
//
// Scheduled skills cannot always reach what they need from inside their
// sandbox: merge-desk and the transcript directories (Claude, Pi, agy) live on
// the host. This adapter collects those inputs before the run and hands them to
// the prompt builder as typed variables.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type Dirent,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { match } from 'ts-pattern';
import { errorMessage } from '../core/error-message.js';
import {
  type EvolveBackend,
  type EvolveDigest,
  type RawTranscriptSession,
  buildEvolveDigest,
} from '../core/evolve-transcripts.js';
import type { HostInputName } from '../core/types.js';
import { listAgyConversations } from './agy-conversations.js';
import { mangleCwd, manglePiCwd } from './cortex-extract.js';

// ─── Types ────────────────────────────────────────────────────────────────────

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

export type HostInputResolverOptions = Readonly<{
  readonly runMergeDeskList?: () => Promise<MergeDeskListOutcome>;
  readonly homeDir?: string;
  readonly agyRoot?: string;
  readonly evolveCacheDir?: string;
}>;

// ─── merge-desk list ──────────────────────────────────────────────────────────

const MERGE_DESK_TIMEOUT_MS = 15_000;
const MERGE_DESK_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_MERGE_DESK_DETAIL = 400;

export function formatMergeDeskOutcome(result: MergeDeskListOutcome): string {
  if (!result.ok) {
    return `(merge-desk list failed: ${result.detail.trim().slice(0, MAX_MERGE_DESK_DETAIL)})`;
  }
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : '(none — no open pull requests)';
}

const mergeDeskFailureDetail = (
  problem: { readonly message: string },
  stdout: string,
  stderr: string,
): string => {
  const parts = [stderr, stdout, problem.message]
    .map((part) => part.trim())
    .filter((part) => part !== '');
  // execFile's message embeds stderr; keep it only when it adds something new.
  const distinct = parts.filter(
    (part, index) => !parts.slice(0, index).some((earlier) => part.includes(earlier)),
  );
  return distinct.length > 0 ? distinct.join(' — ') : 'no diagnostic output';
};

const defaultRunMergeDeskList = (): Promise<MergeDeskListOutcome> =>
  new Promise((resolve) => {
    try {
      execFile(
        'merge-desk',
        ['list'],
        { timeout: MERGE_DESK_TIMEOUT_MS, maxBuffer: MERGE_DESK_MAX_BUFFER },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ ok: true, stdout });
            return;
          }
          resolve({ ok: false, detail: mergeDeskFailureDetail(error, stdout, stderr) });
        },
      );
    } catch (error) {
      // The outcome carries the failure; collecting a host input never throws into the job.
      resolve({ ok: false, detail: errorMessage(error) });
    }
  });

// ─── Transcript discovery ─────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 7;

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

type JsonlScanOptions = Readonly<{ readonly sinceMs: number; readonly recursive: boolean }>;

const readDirectoryOrSkip = (directory: string): readonly Dirent[] | null => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return null;
    console.warn(
      `[host-inputs] transcript directory not readable, skipped: ${directory} (${errorMessage(error)})`,
    );
    return null;
  }
};

const isRecentJsonlFile = (path: string, sinceMs: number): boolean => {
  try {
    const stats = statSync(path);
    return stats.isFile() && stats.mtimeMs >= sinceMs;
  } catch (error) {
    console.warn(`[host-inputs] transcript stat failed, skipped: ${path} (${errorMessage(error)})`);
    return false;
  }
};

const compareDirents = (a: Dirent, b: Dirent): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const findJsonlFiles = (directory: string, options: JsonlScanOptions): readonly string[] => {
  const entries = readDirectoryOrSkip(directory);
  if (entries === null) return [];
  const files: string[] = [];
  for (const entry of [...entries].sort(compareDirents)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (options.recursive) files.push(...findJsonlFiles(path, options));
      continue;
    }
    if (
      entry.isFile() &&
      entry.name.endsWith('.jsonl') &&
      isRecentJsonlFile(path, options.sinceMs)
    ) {
      files.push(path);
    }
  }
  return files;
};

const readTranscript = (
  backend: EvolveBackend,
  id: string,
  file: string,
  agyAgentName?: string,
): RawTranscriptSession | null => {
  try {
    const rawJsonl = readFileSync(file, 'utf8');
    return { backend, id, file, rawJsonl, ...(agyAgentName !== undefined ? { agyAgentName } : {}) };
  } catch (error) {
    console.warn(
      `[host-inputs] transcript not readable, skipped: ${file} (${errorMessage(error)})`,
    );
    return null;
  }
};

/** Pi's `<timestamp>_<sessionId>.jsonl`; a filename without the timestamp keeps its stem. */
const piSessionId = (file: string): string => {
  const name = basename(file, '.jsonl');
  const separator = name.indexOf('_');
  return separator === -1 ? name : name.slice(separator + 1);
};

const sessionsFromFiles = (
  backend: 'claude' | 'pi',
  files: readonly string[],
): readonly RawTranscriptSession[] =>
  files.flatMap((file) => {
    const id = backend === 'claude' ? basename(file, '.jsonl') : piSessionId(file);
    const session = readTranscript(backend, id, file);
    return session === null ? [] : [session];
  });

const agySessions = (options: {
  readonly workspacePath: string;
  readonly sinceMs: number;
  readonly agyRoot: string;
}): readonly RawTranscriptSession[] => {
  let conversations: ReturnType<typeof listAgyConversations>;
  try {
    conversations = listAgyConversations({
      workspacePath: options.workspacePath,
      sinceMs: options.sinceMs,
      agentNames: ['reclaw'],
      agyRoot: options.agyRoot,
    });
  } catch (error) {
    console.warn(
      `[host-inputs] agy conversation index not readable, skipped: ${errorMessage(error)}`,
    );
    return [];
  }
  return conversations.flatMap((conversation) => {
    const session = readTranscript(
      'agy',
      conversation.conversationId,
      conversation.transcriptPath,
      conversation.agentName,
    );
    return session === null ? [] : [session];
  });
};

// ─── Evolve digest ────────────────────────────────────────────────────────────

type EvolveDigestOptions = Readonly<{
  readonly workspacePath: string;
  readonly now: Date;
  readonly homeDir: string;
  readonly agyRoot: string;
  readonly evolveCacheDir: string;
}>;

const writeDigestAtomic = (path: string, digest: EvolveDigest): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(digest, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tempPath, path);
};

const collectEvolveDigest = (options: EvolveDigestOptions): string => {
  const sinceMs = options.now.getTime() - WINDOW_DAYS * DAY_MS;
  const claudeFiles = findJsonlFiles(
    join(options.homeDir, '.claude', 'projects', mangleCwd(options.workspacePath)),
    { sinceMs, recursive: false },
  );
  const piFiles = findJsonlFiles(
    join(options.homeDir, '.pi', 'agent', 'sessions', manglePiCwd(options.workspacePath)),
    { sinceMs, recursive: true },
  );
  const sessions = [
    ...sessionsFromFiles('claude', claudeFiles),
    ...sessionsFromFiles('pi', piFiles),
    ...agySessions({
      workspacePath: options.workspacePath,
      sinceMs,
      agyRoot: options.agyRoot,
    }),
  ];
  const digest = buildEvolveDigest(sessions, {
    generatedAt: options.now.toISOString(),
    windowDays: WINDOW_DAYS,
  });
  const digestPath = join(options.evolveCacheDir, 'digest.json');
  writeDigestAtomic(digestPath, digest);
  return digestPath;
};

// ─── Resolver ─────────────────────────────────────────────────────────────────

export function createHostInputResolver(options: HostInputResolverOptions = {}): HostInputResolver {
  const homeDir = options.homeDir ?? homedir();
  const agyRoot = options.agyRoot ?? join(homeDir, '.gemini', 'antigravity-cli');
  const evolveCacheDir =
    options.evolveCacheDir ?? join(homeDir, '.cache', 'reclaw', 'reclaw-evolve');
  const runMergeDeskList = options.runMergeDeskList ?? defaultRunMergeDeskList;

  return async (inputs, context) => {
    const values: { -readonly [K in keyof HostInputValues]: HostInputValues[K] } = {};
    for (const input of [...new Set(inputs)]) {
      const collected = await match(input)
        .with(
          'merge-desk-list',
          async (): Promise<HostInputValues> => ({
            mergeDeskList: formatMergeDeskOutcome(await runMergeDeskList()),
          }),
        )
        .with(
          'evolve-digest',
          async (): Promise<HostInputValues> => ({
            evolveDigestPath: collectEvolveDigest({
              workspacePath: context.workspacePath,
              now: context.now,
              homeDir,
              agyRoot,
              evolveCacheDir,
            }),
          }),
        )
        .exhaustive();
      Object.assign(values, collected);
    }
    return values;
  };
}
