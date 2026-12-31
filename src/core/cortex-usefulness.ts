// ─── Cortex usefulness (functional core) ──────────────────────────────────────
//
// Which recalled memories the assistant actually used, what that means for the
// divergence tracker, and the warning it emits. No I/O: `src/infra/cortex-usefulness.ts`
// reads the transcripts and stores, bumps the matched rows, and persists the tracker.

import { z } from 'zod';
import { type UnknownRecord, isRecord } from './is-record.js';
import { assertNever } from './types.js';

export type TranscriptBackend = 'claude' | 'pi' | 'agy';

/** Calibrated 2026-05-07: catches ~1% of surfaced memories as used, mostly genuine. */
export const RECALL_OVERLAP_THRESHOLD = 0.1;
/** 1–2 stray transcripts from an idle backend are not a dead one (false alarm 2026-11-10). */
export const MIN_DEAD_FILES = 3;
export const DIVERGENCE_ALERT_STREAK = 3;
/** Small on purpose: five successful uses ≈ one full point of ranking weight. */
export const ACCESS_BUMP = 2;

// ─── Envelope readers ─────────────────────────────────────────────────────────

const stringField = (record: UnknownRecord, key: string): string | null => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

const recordField = (record: UnknownRecord, key: string): UnknownRecord | null => {
  const value = record[key];
  return isRecord(value) ? value : null;
};

const messageText = (message: UnknownRecord): string => {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks: readonly unknown[] = content;
  return blocks
    .flatMap((block) => {
      if (!isRecord(block)) return [];
      const text = stringField(block, 'text');
      return text === null ? [] : [text];
    })
    .join(' ');
};

/** The recall text of an envelope for `backend`, or null when the record is not one. */
export function extractRecallContent(
  backend: TranscriptBackend,
  record: UnknownRecord,
): string | null {
  switch (backend) {
    case 'claude': {
      if (record.type !== 'attachment') return null;
      const attachment = recordField(record, 'attachment');
      if (attachment === null || attachment.hookEvent !== 'UserPromptSubmit') return null;
      return stringField(attachment, 'content') ?? '';
    }
    case 'pi': {
      if (record.type !== 'custom_message' || record.customType !== 'cortex-memory') return null;
      return stringField(record, 'content') ?? '';
    }
    case 'agy': {
      if (record.source !== 'SYSTEM_SDK' || record.type !== 'SYSTEM_MESSAGE') return null;
      return stringField(record, 'content') ?? '';
    }
    default:
      return assertNever(backend);
  }
}

/** The assistant's plain text for `backend`, or null when the record is not an assistant turn. */
export function extractAssistantText(
  backend: TranscriptBackend,
  record: UnknownRecord,
): string | null {
  switch (backend) {
    case 'claude': {
      if (record.type !== 'assistant') return null;
      const message = recordField(record, 'message');
      return message === null ? null : messageText(message);
    }
    case 'pi': {
      if (record.type !== 'message') return null;
      const message = recordField(record, 'message');
      if (message === null || message.role !== 'assistant') return null;
      return messageText(message);
    }
    case 'agy': {
      if (record.type !== 'PLANNER_RESPONSE') return null;
      // Empty when the response is tool-only, so the caller skips it without clearing the recall.
      return stringField(record, 'content') ?? '';
    }
    default:
      return assertNever(backend);
  }
}

const RECALL_BLOCK_RE = /<!-- CORTEX_RECALL_START -->([\s\S]*?)<!-- CORTEX_RECALL_END -->/u;
const SURFACED_LINE_RE = /^- \[\w+\] (.+)$/u;

/** The `- [type] summary` lines inside the recall block (empty when there is no block). */
export function extractSurfacedSummaries(recallText: string): readonly string[] {
  const block = RECALL_BLOCK_RE.exec(recallText);
  if (block === null) return [];
  const body = block[1] ?? '';
  const summaries: string[] = [];
  for (const line of body.split('\n')) {
    const match = SURFACED_LINE_RE.exec(line);
    const summary = match?.[1];
    if (summary !== undefined) summaries.push(summary);
  }
  return summaries;
}

// ─── Token overlap ────────────────────────────────────────────────────────────

// Stop words mirror the prompt-recall STOP_WORDS subset.
const STOP_WORDS: ReadonlySet<string> = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'be',
  'to',
  'of',
  'and',
  'or',
  'in',
  'on',
  'for',
  'with',
  'that',
  'this',
  'it',
  'as',
  'at',
  'by',
  'from',
  'but',
  'if',
  'then',
  'also',
  'can',
  'will',
  'would',
  'should',
  'could',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'not',
  'no',
  'yes',
  'use',
  'make',
  'get',
  'set',
  'run',
  'show',
  'tell',
  'what',
  'how',
  'where',
  'when',
  'why',
  'who',
  'which',
]);

export function tokenize(text: string): ReadonlySet<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 2 && !STOP_WORDS.has(token)),
  );
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

// ─── Transcript analysis ──────────────────────────────────────────────────────

export type BackendScan = Readonly<{
  files: number;
  recallTurns: number;
  surfacedTotal: number;
}>;

export type UsefulSummary = Readonly<{
  summary: string;
  score: number;
}>;

export type TranscriptAnalysis = Readonly<{
  files: number;
  recallTurns: number;
  surfacedTotal: number;
  byBackend: Readonly<Record<TranscriptBackend, BackendScan>>;
  deadBackends: readonly TranscriptBackend[];
  useful: readonly UsefulSummary[];
}>;

const parseJsonRecord = (line: string): UnknownRecord | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // unread-failure: one malformed JSONL line is skipped; the rest of the transcript is scanned.
    return null;
  }
  return isRecord(parsed) ? parsed : null;
};

const scanText = (
  backend: TranscriptBackend,
  raw: string,
  bestPerSummary: Map<string, number>,
): Readonly<{ recallTurns: number; surfacedTotal: number }> => {
  let recallTurns = 0;
  let surfacedTotal = 0;
  let currentRecall: readonly string[] | null = null;

  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const record = parseJsonRecord(line);
    if (record === null) continue;

    const recall = extractRecallContent(backend, record);
    if (recall !== null) {
      const surfaced = extractSurfacedSummaries(recall);
      if (surfaced.length > 0) {
        currentRecall = surfaced;
        recallTurns += 1;
        surfacedTotal += surfaced.length;
      }
      continue;
    }

    if (currentRecall === null) continue;
    const text = extractAssistantText(backend, record);
    if (text === null) continue;
    // Skip tool-only / empty assistant turns but DON'T clear currentRecall —
    // attribute the recall to the next turn that actually has text.
    if (text === '') continue;

    const assistantTokens = tokenize(text);
    for (const summary of currentRecall) {
      const score = jaccard(tokenize(summary), assistantTokens);
      if (score >= RECALL_OVERLAP_THRESHOLD) {
        const previous = bestPerSummary.get(summary);
        if (previous === undefined || score > previous) bestPerSummary.set(summary, score);
      }
    }
    currentRecall = null;
  }

  return { recallTurns, surfacedTotal };
};

const scanBackend = (
  backend: TranscriptBackend,
  raws: readonly string[],
  bestPerSummary: Map<string, number>,
): BackendScan => {
  let recallTurns = 0;
  let surfacedTotal = 0;
  for (const raw of raws) {
    const scanned = scanText(backend, raw, bestPerSummary);
    recallTurns += scanned.recallTurns;
    surfacedTotal += scanned.surfacedTotal;
  }
  return { files: raws.length, recallTurns, surfacedTotal };
};

export function analyzeTranscripts(
  inputs: Readonly<Record<TranscriptBackend, readonly string[]>>,
): TranscriptAnalysis {
  const bestPerSummary = new Map<string, number>();
  const byBackend: Readonly<Record<TranscriptBackend, BackendScan>> = {
    claude: scanBackend('claude', inputs.claude, bestPerSummary),
    pi: scanBackend('pi', inputs.pi, bestPerSummary),
    agy: scanBackend('agy', inputs.agy, bestPerSummary),
  };
  const scans: readonly (readonly [TranscriptBackend, BackendScan])[] = [
    ['claude', byBackend.claude],
    ['pi', byBackend.pi],
    ['agy', byBackend.agy],
  ];
  const files = scans.reduce((sum, [, scan]) => sum + scan.files, 0);
  const recallTurns = scans.reduce((sum, [, scan]) => sum + scan.recallTurns, 0);
  const surfacedTotal = scans.reduce((sum, [, scan]) => sum + scan.surfacedTotal, 0);
  // A backend with transcripts but no recall blocks is parser drift for THAT backend.
  const deadBackends = scans
    .filter(([, scan]) => scan.files >= MIN_DEAD_FILES && scan.recallTurns === 0)
    .map(([backend]) => backend);
  const useful = [...bestPerSummary.entries()]
    .map(([summary, score]) => ({ summary, score: Number(score.toFixed(3)) }))
    .sort((a, b) => b.score - a.score);
  return { files, recallTurns, surfacedTotal, byBackend, deadBackends, useful };
}

// ─── Summary lookup ───────────────────────────────────────────────────────────

export type MemoryStoreSnapshot = Readonly<{
  /** The database file the snapshot was read from; pairs name it so Step 3 bumps there. */
  db: string;
  /** Active memories of the store, keyed by their exact stored summary. */
  byExact: ReadonlyMap<string, string>;
}>;

export type MatchedMemory = Readonly<{ db: string; id: string }>;

export type MatchResult = Readonly<{
  matched: readonly MatchedMemory[];
  unmatched: number;
}>;

export function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

export function matchUsefulSummaries(
  summaries: readonly string[],
  stores: readonly MemoryStoreSnapshot[],
): MatchResult {
  const matched: MatchedMemory[] = [];
  const seen = new Set<string>();
  let unmatched = 0;

  for (const summary of summaries) {
    let hit: MatchedMemory | null = null;
    for (const store of stores) {
      for (const candidate of [summary, unescapeHtml(summary)]) {
        const id = store.byExact.get(candidate);
        if (id !== undefined) {
          hit = { db: store.db, id };
          break;
        }
      }
      if (hit !== null) break;
    }
    if (hit === null) {
      unmatched += 1;
      continue;
    }
    const key = `${hit.db}#${hit.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      matched.push(hit);
    }
  }

  return { matched, unmatched };
}

// ─── Divergence tracker ───────────────────────────────────────────────────────

export type DivergenceState = Readonly<{
  streak: number;
  last_divergence_date: string | null;
  last_match_date: string | null;
  recall_dead_streak: number;
  last_recall_dead_date: string | null;
  last_recall_date: string | null;
  dead_backends: readonly TranscriptBackend[];
}>;

const EMPTY_DIVERGENCE: DivergenceState = {
  streak: 0,
  last_divergence_date: null,
  last_match_date: null,
  recall_dead_streak: 0,
  last_recall_dead_date: null,
  last_recall_date: null,
  dead_backends: [],
};

const backendSchema = z.enum(['claude', 'pi', 'agy']);

const divergenceStateSchema = z.object({
  streak: z.number().int().nonnegative().default(0),
  last_divergence_date: z.string().nullable().default(null),
  last_match_date: z.string().nullable().default(null),
  recall_dead_streak: z.number().int().nonnegative().default(0),
  last_recall_dead_date: z.string().nullable().default(null),
  last_recall_date: z.string().nullable().default(null),
  dead_backends: z.array(backendSchema).default([]),
});

export function parseDivergenceState(raw: string | undefined): DivergenceState | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // unread-failure: a corrupt tracker starts from zero; the shell says so before calling.
    return null;
  }
  const result = divergenceStateSchema.safeParse(parsed);
  // unread-failure: a state that does not parse is discarded, so the tracker starts from zero.
  return result.success ? result.data : null;
}

export function updateDivergenceState(
  previous: DivergenceState | null,
  input: {
    readonly today: string;
    readonly usefulCount: number;
    readonly matchedCount: number;
    readonly deadBackends: readonly TranscriptBackend[];
  },
): DivergenceState {
  const base = previous ?? EMPTY_DIVERGENCE;
  let streak = base.streak;
  let lastDivergenceDate = base.last_divergence_date;
  let lastMatchDate = base.last_match_date;

  // Mode 1: matcher divergence (only meaningful when there was something to match).
  if (input.usefulCount > 0) {
    if (input.matchedCount > 0) {
      streak = 0;
      lastMatchDate = input.today;
    } else {
      streak += 1;
      lastDivergenceDate = input.today;
    }
  }

  // Mode 2: recall death, evaluated per backend.
  const recallDead = input.deadBackends.length > 0;
  return {
    streak,
    last_divergence_date: lastDivergenceDate,
    last_match_date: lastMatchDate,
    recall_dead_streak: recallDead ? base.recall_dead_streak + 1 : 0,
    last_recall_dead_date: recallDead ? input.today : base.last_recall_dead_date,
    last_recall_date: recallDead ? base.last_recall_date : input.today,
    dead_backends: recallDead ? [...input.deadBackends] : [],
  };
}

export function formatUsefulnessAlert(state: DivergenceState): string | null {
  const lines: string[] = [];
  if (state.streak >= DIVERGENCE_ALERT_STREAK) {
    lines.push(
      `⚠️ Cortex-usefulness matcher divergence: useful>0 but matched=0 for ${state.streak} days running. Step 2 lookup is failing — schema/format may have drifted. Investigate before the signal becomes meaningless.`,
    );
  }
  if (state.recall_dead_streak >= DIVERGENCE_ALERT_STREAK) {
    lines.push(
      `⚠️ Cortex-usefulness recall death on backend(s) ${state.dead_backends.join(', ')}: transcripts scanned but 0 CORTEX_RECALL blocks found for ${state.recall_dead_streak} days running. The recall hook or that backend's transcript format likely changed — usefulness signal from those runs is being dropped silently. Investigate.`,
    );
  }
  return lines.length === 0 ? null : lines.join('\n');
}
