// ─── Cortex usefulness (imperative shell) ─────────────────────────────────────
//
// Reads the last 24h of transcripts from Claude, Pi and agy, asks the pure core
// what was used, bumps matched active memories in both cortex stores, and keeps
// the divergence tracker and observability files under ~/.cache/reclaw/.

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ACCESS_BUMP,
  type BackendScan,
  type DivergenceState,
  type MatchedMemory,
  type MemoryStoreSnapshot,
  type TranscriptAnalysis,
  analyzeTranscripts,
  formatUsefulnessAlert,
  matchUsefulSummaries,
  parseDivergenceState,
  updateDivergenceState,
} from '../core/cortex-usefulness.js';
import { errorMessage } from '../core/error-message.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { AGY_CHAT_AGENT_NAME, AGY_SCHEDULED_AGENT_NAME } from '../core/transcript-records.js';
import { listAgyConversations } from './agy-conversations.js';
import {
  findRecentJsonlFiles,
  isMissingPath,
  resolveTranscriptDirectories,
  writeFileAtomic,
} from './transcript-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const AGY_AGENT_NAMES = [AGY_CHAT_AGENT_NAME, AGY_SCHEDULED_AGENT_NAME] as const;

export type CortexUsefulnessOptions = Readonly<{
  workspacePath: string;
  homeDir?: string;
  xdgDataHome?: string;
  piSessionDir?: string;
  agyRoot?: string;
  now?: () => Date;
}>;

// ─── Transcripts ──────────────────────────────────────────────────────────────

const readTranscriptFiles = async (
  directory: string,
  sinceMs: number,
  recursive: boolean,
): Promise<readonly string[]> => {
  const files = await findRecentJsonlFiles(directory, {
    sinceMs,
    recursive,
    rethrowDirectoryErrors: true,
    onWarning: (message) => console.error(`[cortex-usefulness] ${message}`),
  });
  const raws: string[] = [];
  for (const path of files) {
    try {
      raws.push(await readFile(path, 'utf8'));
    } catch (error) {
      if (isMissingPath(error)) continue;
      console.error('transcript not readable, skipped:', path, errorMessage(error));
    }
  }
  return raws;
};

const readAgyTranscripts = async (options: {
  readonly workspacePath: string;
  readonly sinceMs: number;
  readonly agyRoot: string;
}): Promise<readonly string[]> => {
  const conversations = listAgyConversations({
    workspacePath: options.workspacePath,
    sinceMs: options.sinceMs,
    agentNames: AGY_AGENT_NAMES,
    agyRoot: options.agyRoot,
  });
  const raws: string[] = [];
  for (const conversation of conversations) {
    try {
      raws.push(await readFile(conversation.transcriptPath, 'utf8'));
    } catch (error) {
      if (isMissingPath(error)) continue;
      console.error(
        'transcript not readable, skipped:',
        conversation.transcriptPath,
        errorMessage(error),
      );
    }
  }
  return raws;
};

// ─── Cortex stores ────────────────────────────────────────────────────────────

const memoryRowSchema = z.object({ id: z.string(), summary: z.string() });

/**
 * Load active memories from one optional SQLite store. An absent database file
 * (ENOENT) returns null; permission errors (EACCES), symlink loops, corruption,
 * locks, and schema drift throw so a broken store is never hidden behind the
 * other store's matches.
 */
const readActiveMemories = async (path: string): Promise<MemoryStoreSnapshot | null> => {
  try {
    await stat(path);
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const rows = z
      .array(memoryRowSchema)
      .parse(db.prepare("SELECT id, summary FROM memories WHERE status = 'active'").all());
    return { db: path, byExact: new Map(rows.map((row) => [row.summary, row.id])) };
  } finally {
    db.close();
  }
};

const bumpMatchedMemories = (matched: readonly MatchedMemory[], nowIso: string): void => {
  const idsByDb = new Map<string, string[]>();
  for (const { db, id } of matched) {
    const ids = idsByDb.get(db);
    if (ids === undefined) idsByDb.set(db, [id]);
    else ids.push(id);
  }
  for (const [path, ids] of idsByDb) {
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('BEGIN IMMEDIATE');
      try {
        const update = db.prepare(
          `UPDATE memories SET access_count = access_count + ${ACCESS_BUMP}, last_accessed_at = ?, updated_at = ? WHERE id = ?`,
        );
        for (const id of ids) update.run(nowIso, nowIso, id);
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // unread-failure: the original error is rethrown below.
        }
        throw error;
      }
    } finally {
      db.close();
    }
  }
};

// ─── Observability and tracker ────────────────────────────────────────────────

const scanJson = (scan: BackendScan): Record<string, number> => ({
  files: scan.files,
  recall_turns: scan.recallTurns,
  surfaced_total: scan.surfacedTotal,
});

const step1Contents = (analysis: TranscriptAnalysis): string =>
  JSON.stringify(
    {
      files: analysis.files,
      recall_turns: analysis.recallTurns,
      surfaced_total: analysis.surfacedTotal,
      by_backend: {
        claude: scanJson(analysis.byBackend.claude),
        pi: scanJson(analysis.byBackend.pi),
        agy: scanJson(analysis.byBackend.agy),
      },
      dead_backends: analysis.deadBackends,
      useful: analysis.useful,
    },
    null,
    2,
  );

const readDivergenceState = async (path: string): Promise<DivergenceState | null> => {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (!isMissingPath(error)) {
      console.error('divergence state not readable, starting fresh:', path, errorMessage(error));
    }
    return null;
  }
  const state = parseDivergenceState(raw);
  if (state === null) {
    console.error('divergence state not in the expected format, starting fresh:', path);
  }
  return state;
};

// ─── The run ──────────────────────────────────────────────────────────────────

export const runCortexUsefulness = async (
  options: CortexUsefulnessOptions,
): Promise<ScriptOutcome> => {
  const homeDir = options.homeDir ?? homedir();
  const envXdgDataHome = process.env.XDG_DATA_HOME;
  const xdgDataHome =
    options.xdgDataHome ??
    (envXdgDataHome !== undefined && envXdgDataHome !== ''
      ? envXdgDataHome
      : join(homeDir, '.local', 'share'));
  const agyRoot = options.agyRoot ?? join(homeDir, '.gemini', 'antigravity-cli');
  const now = options.now ?? (() => new Date());
  const at = now();
  const nowIso = at.toISOString();
  const today = nowIso.slice(0, 10);
  const sinceMs = at.getTime() - DAY_MS;

  const runDir = join(homeDir, '.cache', 'reclaw', 'cortex-usefulness');
  const divergencePath = join(homeDir, '.cache', 'reclaw', 'cortex-usefulness-divergence.json');
  const { claudeDir, piDir } = resolveTranscriptDirectories({
    workspacePath: options.workspacePath,
    homeDir,
    ...(options.piSessionDir !== undefined ? { piSessionDir: options.piSessionDir } : {}),
  });

  const [claude, pi, agy] = await Promise.all([
    readTranscriptFiles(claudeDir, sinceMs, false),
    readTranscriptFiles(piDir, sinceMs, true),
    readAgyTranscripts({
      workspacePath: options.workspacePath,
      sinceMs,
      agyRoot,
    }),
  ]);
  const analysis = analyzeTranscripts({ claude, pi, agy });

  await writeFileAtomic(join(runDir, 'step1.json'), step1Contents(analysis));

  const storePaths = [
    join(options.workspacePath, '.memory', 'cortex.db'),
    join(xdgDataHome, 'cortex', 'global.db'),
  ];
  const loadedStores = await Promise.all(storePaths.map(readActiveMemories));
  const stores = loadedStores.filter(
    (snapshot): snapshot is MemoryStoreSnapshot => snapshot !== null,
  );

  const match = matchUsefulSummaries(
    analysis.useful.map(({ summary }) => summary),
    stores,
  );
  await writeFileAtomic(join(runDir, 'matched.json'), JSON.stringify(match.matched));

  bumpMatchedMemories(match.matched, nowIso);

  const state = updateDivergenceState(await readDivergenceState(divergencePath), {
    today,
    usefulCount: analysis.useful.length,
    matchedCount: match.matched.length,
    deadBackends: analysis.deadBackends,
  });
  await writeFileAtomic(divergencePath, JSON.stringify(state, null, 2));

  const alert = formatUsefulnessAlert(state);
  return alert === null ? { kind: 'silent' } : { kind: 'message', text: alert };
};
