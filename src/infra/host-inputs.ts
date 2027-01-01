// ─── Host-collected skill inputs ─────────────────────────────────────────────
//
// Scheduled skills cannot always reach what they need from inside their
// sandbox: merge-desk, the transcript directories (Claude, Pi, agy), and the
// host's GitHub login for `gh api` live on the host. This adapter collects
// those inputs before the run and hands them to the prompt builder as typed
// variables.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { match } from 'ts-pattern';
import { errorMessage } from '../core/error-message.js';
import { type RawTranscriptSession, buildEvolveDigest } from '../core/evolve-transcripts.js';
import {
  type HostInputContext,
  type HostInputResolver,
  type HostInputValues,
  type MergeDeskListOutcome,
  failureDetail,
  formatMergeDeskOutcome,
} from '../core/host-inputs.js';
import { AGY_CHAT_AGENT_NAME } from '../core/transcript-records.js';
import { listAgyConversations } from './agy-conversations.js';
import { type GitActivityOptions, collectGitActivity } from './git-activity.js';
import {
  findRecentJsonlFiles,
  resolveTranscriptDirectories,
  writeFileAtomic,
} from './transcript-store.js';

export type { HostInputContext, HostInputResolver, HostInputValues, MergeDeskListOutcome };
export type { GhRunner } from './git-activity.js';
export { formatMergeDeskOutcome };

export type HostInputResolverOptions = Readonly<{
  readonly runMergeDeskList?: () => Promise<MergeDeskListOutcome>;
  readonly gitActivity?: GitActivityOptions | undefined;
  readonly homeDir?: string;
  readonly piSessionDir?: string;
  readonly agyRoot?: string;
  readonly evolveCacheDir?: string;
}>;

// ─── merge-desk list ──────────────────────────────────────────────────────────

const MERGE_DESK_TIMEOUT_MS = 15_000;
const MERGE_DESK_MAX_BUFFER = 4 * 1024 * 1024;

<<<<<<< HEAD
const defaultRunMergeDeskList = (): Promise<MergeDeskListOutcome> =>
=======
const mergeDeskFailureDetail = (
  problem: { readonly message: string },
  stdout: string,
  stderr: string,
): string => {
  const parts = [stderr, stdout, problem.message]
    .map((part) => part.trim())
    .filter((part) => part !== '');
  // Drop a later part whenever it already contains an earlier part (preferring raw stderr/stdout).
  const distinct = parts.filter(
    (part, index) => !parts.slice(0, index).some((earlier) => part.includes(earlier)),
  );
  return distinct.length > 0 ? distinct.join(' — ') : 'no diagnostic output';
};

export const runMergeDeskList = (): Promise<MergeDeskListOutcome> =>
>>>>>>> e62d372 (feat(prs): native /prs Telegram command for Merge Desk)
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
          resolve({ ok: false, detail: failureDetail(error, stdout, stderr) });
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

const readTextOrWarn = async (
  file: string,
  warn: (message: string) => void,
): Promise<string | null> => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    warn(`transcript not readable, skipped: ${file} (${errorMessage(error)})`);
    return null;
  }
};

/** Pi's `<timestamp>_<sessionId>.jsonl`; a filename without the timestamp keeps its stem. */
const piSessionId = (file: string): string => {
  const name = basename(file, '.jsonl');
  const separator = name.indexOf('_');
  return separator === -1 ? name : name.slice(separator + 1);
};

const sessionsFromFiles = async (
  backend: 'claude' | 'pi',
  files: readonly string[],
  warn: (message: string) => void,
): Promise<readonly RawTranscriptSession[]> => {
  const sessions: RawTranscriptSession[] = [];
  for (const file of files) {
    const rawJsonl = await readTextOrWarn(file, warn);
    if (rawJsonl === null) continue;
    const id = backend === 'claude' ? basename(file, '.jsonl') : piSessionId(file);
    sessions.push({ backend, id, file, rawJsonl });
  }
  return sessions;
};

const agySessions = async (
  options: {
    readonly workspacePath: string;
    readonly sinceMs: number;
    readonly agyRoot: string;
  },
  warn: (message: string) => void,
): Promise<readonly RawTranscriptSession[]> => {
  let conversations: ReturnType<typeof listAgyConversations>;
  try {
    conversations = listAgyConversations({
      workspacePath: options.workspacePath,
      sinceMs: options.sinceMs,
      agentNames: [AGY_CHAT_AGENT_NAME],
      agyRoot: options.agyRoot,
      onWarning: warn,
    });
  } catch (error) {
    warn(`agy conversation index not readable, skipped: ${errorMessage(error)}`);
    return [];
  }
  const sessions: RawTranscriptSession[] = [];
  for (const conversation of conversations) {
    const rawJsonl = await readTextOrWarn(conversation.transcriptPath, warn);
    if (rawJsonl === null) continue;
    sessions.push({
      backend: 'agy',
      id: conversation.conversationId,
      file: conversation.transcriptPath,
      rawJsonl,
      agyAgentName: conversation.agentName,
    });
  }
  return sessions;
};

// ─── Evolve digest ────────────────────────────────────────────────────────────

type EvolveDigestOptions = Readonly<{
  readonly workspacePath: string;
  readonly now: Date;
  readonly homeDir: string;
  readonly piSessionDir?: string;
  readonly agyRoot: string;
  readonly evolveCacheDir: string;
}>;

const collectEvolveDigest = async (options: EvolveDigestOptions): Promise<string> => {
  const sinceMs = options.now.getTime() - WINDOW_DAYS * DAY_MS;
  const scanWarnings: string[] = [];
  const warn = (message: string): void => {
    console.warn(`[host-inputs] ${message}`);
    scanWarnings.push(message);
  };
  const { claudeDir, piDir } = resolveTranscriptDirectories({
    workspacePath: options.workspacePath,
    homeDir: options.homeDir,
    ...(options.piSessionDir !== undefined ? { piSessionDir: options.piSessionDir } : {}),
  });
  const [claudeFiles, piFiles] = await Promise.all([
    findRecentJsonlFiles(claudeDir, { sinceMs, recursive: false, onWarning: warn }),
    findRecentJsonlFiles(piDir, { sinceMs, recursive: true, onWarning: warn }),
  ]);
  const [claude, pi, agy] = await Promise.all([
    sessionsFromFiles('claude', claudeFiles, warn),
    sessionsFromFiles('pi', piFiles, warn),
    agySessions(
      {
        workspacePath: options.workspacePath,
        sinceMs,
        agyRoot: options.agyRoot,
      },
      warn,
    ),
  ]);
  const digest = buildEvolveDigest([...claude, ...pi, ...agy], {
    generatedAt: options.now.toISOString(),
    windowDays: WINDOW_DAYS,
    scanWarnings,
  });
  const digestPath = join(options.evolveCacheDir, 'digest.json');
  await writeFileAtomic(digestPath, JSON.stringify(digest, null, 2));
  return digestPath;
};

// ─── Resolver ─────────────────────────────────────────────────────────────────

export function createHostInputResolver(options: HostInputResolverOptions = {}): HostInputResolver {
  const homeDir = options.homeDir ?? homedir();
  const agyRoot = options.agyRoot ?? join(homeDir, '.gemini', 'antigravity-cli');
  const evolveCacheDir =
    options.evolveCacheDir ?? join(homeDir, '.cache', 'reclaw', 'reclaw-evolve');
  const listMergeDesk = options.runMergeDeskList ?? runMergeDeskList;
  const gitActivityOptions: GitActivityOptions = options.gitActivity ?? {};

  return async (inputs, context) => {
    const values: { -readonly [K in keyof HostInputValues]: HostInputValues[K] } = {};
    for (const input of [...new Set(inputs)]) {
      const collected = await match(input)
        .with(
          'merge-desk-list',
          async (): Promise<HostInputValues> => ({
            mergeDeskList: formatMergeDeskOutcome(await listMergeDesk()),
          }),
        )
        .with(
          'evolve-digest',
          async (): Promise<HostInputValues> => ({
            evolveDigestPath: await collectEvolveDigest({
              workspacePath: context.workspacePath,
              now: context.now,
              homeDir,
              ...(options.piSessionDir !== undefined ? { piSessionDir: options.piSessionDir } : {}),
              agyRoot,
              evolveCacheDir,
            }),
          }),
        )
        .with(
          'git-activity',
          async (): Promise<HostInputValues> => ({
            gitActivity: await collectGitActivity(context, gitActivityOptions),
          }),
        )
        .exhaustive();
      Object.assign(values, collected);
    }
    return values;
  };
}
