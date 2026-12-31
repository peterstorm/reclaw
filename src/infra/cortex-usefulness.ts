// ─── Cortex usefulness (imperative shell) ─────────────────────────────────────
//
// Reads the last 24h of transcripts from Claude, Pi and agy, asks the pure core
// what was used, bumps matched active memories in both cortex stores, and keeps
// the divergence tracker and observability files under ~/.cache/reclaw/.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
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
import { listAgyConversations } from './agy-conversations.js';
import { mangleCwd, manglePiCwd } from './cortex-extract.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const AGY_AGENT_NAMES = ['reclaw', 'reclaw-scheduled'] as const;

export type CortexUsefulnessOptions = Readonly<{
  workspacePath: string;
  homeDir?: string;
  xdgDataHome?: string;
  agyRoot?: string;
  now?: () => Date;
}>;

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

// ─── Transcripts ──────────────────────────────────────────────────────────────

const readTranscriptFiles = (directory: string, sinceMs: number): readonly string[] => {
  let names: readonly string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  const raws: string[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.jsonl')).sort()) {
    const path = join(directory, name);
    try {
      const stats = statSync(path);
      if (!stats.isFile() || stats.mtimeMs < sinceMs) continue;
      raws.push(readFileSync(path, 'utf8'));
    } catch (error) {
      if (isEnoent(error)) continue;
      console.error('transcript not readable, skipped:', path, errorMessage(error));
    }
  }
  return raws;
};

const readAgyTranscripts = (options: {
  readonly workspacePath: string;
  readonly sinceMs: number;
  readonly agyRoot: string;
}): readonly string[] => {
  const conversations = listAgyConversations({
    workspacePath: options.workspacePath,
    sinceMs: options.sinceMs,
    agentNames: AGY_AGENT_NAMES,
    agyRoot: options.agyRoot,
  });
  const raws: string[] = [];
  for (const conversation of conversations) {
    try {
      raws.push(readFileSync(conversation.transcriptPath, 'utf8'));
    } catch (error) {
      if (isEnoent(error)) continue;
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

const readActiveMemories = (path: string): MemoryStoreSnapshot | null => {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = z
        .array(memoryRowSchema)
        .parse(db.prepare("SELECT id, summary FROM memories WHERE status = 'active'").all());
      return { db: path, byExact: new Map(rows.map((row) => [row.summary, row.id])) };
    } finally {
      db.close();
    }
  } catch (error) {
    // Said out loud: a store that silently fails to open is how this step matched nothing for weeks.
    console.error('store not readable, skipped:', path, errorMessage(error));
    return null;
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
      const update = db.prepare(
        `UPDATE memories SET access_count = access_count + ${ACCESS_BUMP}, last_accessed_at = ?, updated_at = ? WHERE id = ?`,
      );
      for (const id of ids) update.run(nowIso, nowIso, id);
    } finally {
      db.close();
    }
  }
};

// ─── Observability and tracker ────────────────────────────────────────────────

const writeFileAtomic = (path: string, contents: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, contents, { encoding: 'utf8', mode: 0o600 });
  renameSync(tempPath, path);
};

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

const readDivergenceState = (path: string): DivergenceState | null => {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (!isEnoent(error)) {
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

export const runCortexUsefulness = (options: CortexUsefulnessOptions): Promise<ScriptOutcome> => {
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

  const analysis = analyzeTranscripts({
    claude: readTranscriptFiles(
      join(homeDir, '.claude', 'projects', mangleCwd(options.workspacePath)),
      sinceMs,
    ),
    pi: readTranscriptFiles(
      join(homeDir, '.pi', 'agent', 'sessions', manglePiCwd(options.workspacePath)),
      sinceMs,
    ),
    agy: readAgyTranscripts({
      workspacePath: options.workspacePath,
      sinceMs,
      agyRoot,
    }),
  });

  writeFileAtomic(join(runDir, 'step1.json'), step1Contents(analysis));

  const storePaths = [
    join(options.workspacePath, '.memory', 'cortex.db'),
    join(xdgDataHome, 'cortex', 'global.db'),
  ];
  const stores = storePaths.flatMap((path) => {
    const snapshot = readActiveMemories(path);
    return snapshot === null ? [] : [snapshot];
  });

  const match = matchUsefulSummaries(
    analysis.useful.map(({ summary }) => summary),
    stores,
  );
  writeFileAtomic(join(runDir, 'matched.json'), JSON.stringify(match.matched));

  bumpMatchedMemories(match.matched, nowIso);

  const state = updateDivergenceState(readDivergenceState(divergencePath), {
    today,
    usefulCount: analysis.useful.length,
    matchedCount: match.matched.length,
    deadBackends: analysis.deadBackends,
  });
  writeFileAtomic(divergencePath, JSON.stringify(state, null, 2));

  const alert = formatUsefulnessAlert(state);
  return Promise.resolve(alert === null ? { kind: 'silent' } : { kind: 'message', text: alert });
};
