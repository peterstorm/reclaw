// ─── Evolve transcript mining (functional core) ───────────────────────────────
//
// The four transcript-mined steps of reclaw-evolve.yaml as pure functions:
// classify conversational sessions across Claude, Pi and agy, extract user turns,
// sample them deterministically, and mine correction signals and tool trigrams.

import { type UnknownRecord, isRecord } from './is-record.js';
import {
  AGY_CHAT_AGENT_NAME,
  extractAssistantText,
  parseJsonlRecords,
  recordField,
  stringField,
  textBlocks,
} from './transcript-records.js';
import { type AgentBackendName, assertNever } from './types.js';

export type EvolveBackend = AgentBackendName;

type BaseTranscriptSession = Readonly<{
  id: string;
  file: string;
  rawJsonl: string;
}>;

export type RawTranscriptSession =
  | (BaseTranscriptSession & Readonly<{ backend: 'claude' | 'pi' }>)
  | (BaseTranscriptSession & Readonly<{ backend: 'agy'; agyAgentName: string }>);

export type UserTurn = Readonly<{
  ts: string;
  sid: string;
  file: string;
  backend: EvolveBackend;
  text: string;
}>;

export type CorrectionSignal = Readonly<{
  ts: string;
  sid: string;
  file: string;
  backend: EvolveBackend;
  userText: string;
  priorAssistantText: string | null;
}>;

export type ToolTrigram = Readonly<{
  sequence: string;
  count: number;
  sessionCount: number;
}>;

export type EvolveDigest = Readonly<{
  generatedAt: string;
  windowDays: number;
  byBackend: Readonly<Record<EvolveBackend, number>>;
  sessionCount: number;
  userTurnCount: number;
  sampledUserTurnCount: number;
  corrections: readonly CorrectionSignal[];
  trigrams: readonly ToolTrigram[];
  scanWarnings: readonly string[];
}>;

const MAX_SAMPLED_USER_TURNS = 200;
const MAX_CORRECTIONS = 30;
const MAX_TRIGRAMS = 30;

const PERSONA_MARKER = 'You are a personal AI assistant';
const SCHEDULED_MARKER = 'Reclaw scheduled skill run:';
const LEGACY_SEPARATOR = '---\n\n';

type ParsedSession = Readonly<{
  session: RawTranscriptSession;
  records: readonly UnknownRecord[];
}>;

const parseSession = (session: RawTranscriptSession): ParsedSession => ({
  session,
  records: parseJsonlRecords(session.rawJsonl),
});

// ─── Backend record readers ───────────────────────────────────────────────────

const AGY_REQUEST_OPEN = '<USER_REQUEST>';
const AGY_REQUEST_CLOSE = '</USER_REQUEST>';

const claudeUserText = (record: UnknownRecord): string | null => {
  if (record.type !== 'user') return null;
  const message = recordField(record, 'message');
  if (message === null) return null;
  const content = message.content;
  return typeof content === 'string' ? content : null;
};

const piUserText = (record: UnknownRecord): string | null => {
  if (record.type !== 'message') return null;
  const message = recordField(record, 'message');
  if (message === null || message.role !== 'user') return null;
  return textBlocks(message.content, 'text', '\n');
};

/** The user's words inside `<USER_REQUEST>...</USER_REQUEST>`, using the last closing tag so a prompt may quote one. */
const agyUserText = (record: UnknownRecord): string | null => {
  if (record.type !== 'USER_INPUT') return null;
  const content = stringField(record, 'content') ?? '';
  const from = content.indexOf(AGY_REQUEST_OPEN);
  const to = content.lastIndexOf(AGY_REQUEST_CLOSE);
  const text =
    from === -1 || to < from + AGY_REQUEST_OPEN.length
      ? content
      : content.slice(from + AGY_REQUEST_OPEN.length, to);
  return text.trim();
};

const userTextOf = (backend: EvolveBackend, record: UnknownRecord): string | null => {
  switch (backend) {
    case 'claude':
      return claudeUserText(record);
    case 'pi':
      return piUserText(record);
    case 'agy':
      return agyUserText(record);
    default:
      return assertNever(backend);
  }
};

// ─── Session steps and user turns ─────────────────────────────────────────────

type SessionStep =
  | Readonly<{ kind: 'user'; turn: UserTurn }>
  | Readonly<{ kind: 'assistant'; text: string }>;

const stripLegacyPrefix = (text: string): string => {
  if (!text.startsWith(PERSONA_MARKER)) return text;
  const separator = text.indexOf(LEGACY_SEPARATOR);
  return separator === -1 ? text : text.slice(separator + LEGACY_SEPARATOR.length);
};

const userTurnOf = (
  session: RawTranscriptSession,
  record: UnknownRecord,
  rawText: string,
  firstUser: boolean,
): UserTurn => {
  const ts =
    session.backend === 'agy'
      ? (stringField(record, 'created_at') ?? '')
      : (stringField(record, 'timestamp') ?? '');
  const sid = stringField(record, 'sessionId') ?? session.id;
  const text = firstUser ? stripLegacyPrefix(rawText) : rawText;
  return { ts, sid, file: session.file, backend: session.backend, text };
};

const sessionStepsFromParsed = ({ session, records }: ParsedSession): readonly SessionStep[] => {
  const steps: SessionStep[] = [];
  let firstUser = true;
  for (const record of records) {
    const assistant = extractAssistantText(session.backend, record);
    if (assistant !== null) {
      steps.push({ kind: 'assistant', text: assistant });
      continue;
    }
    const rawText = userTextOf(session.backend, record);
    if (rawText === null) continue;
    steps.push({ kind: 'user', turn: userTurnOf(session, record, rawText, firstUser) });
    firstUser = false;
  }
  return steps;
};

const extractUserTurnsFromParsed = (parsed: readonly ParsedSession[]): readonly UserTurn[] =>
  parsed.flatMap((entry) =>
    sessionStepsFromParsed(entry).flatMap((step) => (step.kind === 'user' ? [step.turn] : [])),
  );

export const extractUserTurns = (sessions: readonly RawTranscriptSession[]): readonly UserTurn[] =>
  extractUserTurnsFromParsed(sessions.map(parseSession));

// ─── Session classification ───────────────────────────────────────────────────

const isInternalCortexPrompt = (text: string): boolean =>
  text.includes('Classify relationships between memory pairs') ||
  text.includes('You are a memory pruner') ||
  (text.includes('Extract memories from this') && text.includes('session')) ||
  /Time: [\s\S]*Step 1/u.test(text) ||
  /Today is[\s\S]*Step 1/u.test(text);

const systemPromptText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const entries: readonly unknown[] = value;
    return entries.filter((entry): entry is string => typeof entry === 'string').join('\n');
  }
  return '';
};

const isClaudePromptSnapshot = (record: UnknownRecord): boolean => {
  const attachment = recordField(record, 'attachment');
  if (attachment === null || attachment.type !== 'prompt_snapshot') return false;
  const prompt = systemPromptText(attachment.systemPrompt);
  return prompt.includes(PERSONA_MARKER) && !prompt.includes(SCHEDULED_MARKER);
};

const isPiSystemMessage = (record: UnknownRecord): boolean => {
  if (record.type !== 'message') return false;
  const message = recordField(record, 'message');
  if (message === null || message.role !== 'system') return false;
  const sections = recordField(message, 'sections');
  const addendum = sections === null ? '' : systemPromptText(sections.addendum);
  return addendum.includes(PERSONA_MARKER) && !addendum.includes(SCHEDULED_MARKER);
};

const firstRawUserText = (
  session: RawTranscriptSession,
  records: readonly UnknownRecord[],
): string | null => {
  for (const record of records) {
    const text = userTextOf(session.backend, record);
    if (text !== null) return text;
  }
  return null;
};

const isLegacyPersonaTurn = (text: string): boolean =>
  text.includes(PERSONA_MARKER) && text.includes('---');

const isConversationalParsed = ({ session, records }: ParsedSession): boolean => {
  const first = firstRawUserText(session, records);
  if (first === null || first === '' || isInternalCortexPrompt(first)) return false;
  switch (session.backend) {
    case 'claude':
      return records.some(isClaudePromptSnapshot) || isLegacyPersonaTurn(first);
    case 'pi':
      return records.some(isPiSystemMessage) || isLegacyPersonaTurn(first);
    case 'agy':
      return session.agyAgentName === AGY_CHAT_AGENT_NAME;
    default:
      return assertNever(session);
  }
};

export const isConversationalSession = (session: RawTranscriptSession): boolean => {
  if (session.backend === 'agy' && session.agyAgentName !== AGY_CHAT_AGENT_NAME) return false;
  return isConversationalParsed(parseSession(session));
};

// ─── Session-stratified sampling ──────────────────────────────────────────────

const sessionKeyOfTurn = (turn: UserTurn): string =>
  `${turn.backend}\u0000${turn.sid}\u0000${turn.file}`;

const groupTurnsBySession = (turns: readonly UserTurn[]): readonly (readonly UserTurn[])[] => {
  const groups = new Map<string, UserTurn[]>();
  for (const turn of turns) {
    const key = sessionKeyOfTurn(turn);
    const existing = groups.get(key);
    if (existing === undefined) groups.set(key, [turn]);
    else existing.push(turn);
  }
  return [...groups.values()];
};

const quotasFor = (sizes: readonly number[], cap: number): readonly number[] => {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= cap) return [...sizes];
  const exact = sizes.map((size) => (size * cap) / total);
  const floors = exact.map((value) => Math.floor(value));
  const order = exact
    .map((value, index) => ({ index, remainder: value - (floors[index] ?? 0) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  const quotas = [...floors];
  let remaining = cap - floors.reduce((sum, quota) => sum + quota, 0);
  for (const { index } of order) {
    if (remaining <= 0) break;
    quotas[index] = (quotas[index] ?? 0) + 1;
    remaining -= 1;
  }
  return quotas;
};

const selectEvenly = <T>(items: readonly T[], quota: number): readonly T[] => {
  if (quota <= 0) return [];
  if (quota >= items.length) return items;
  const selected: T[] = [];
  for (let index = 0; index < quota; index += 1) {
    const position = Math.floor(((index + 0.5) * items.length) / quota);
    const item = items[position];
    if (item !== undefined) selected.push(item);
  }
  return selected;
};

export const sampleUserTurns = (
  turns: readonly UserTurn[],
  cap = MAX_SAMPLED_USER_TURNS,
): readonly UserTurn[] => {
  if (turns.length <= cap) return turns;
  const groups = groupTurnsBySession(turns);
  const quotas = quotasFor(
    groups.map((group) => group.length),
    cap,
  );
  return groups.flatMap((group, index) => selectEvenly(group, quotas[index] ?? 0));
};

// ─── Correction signals ───────────────────────────────────────────────────────

const CORRECTION_HIGH_PRECISION_RE = /\b(nope|wrong|not what|redo|instead)\b/i;
const CORRECTION_SHOULD_RE = /you should(?:'ve| have| not have)/i;
const CORRECTION_NOISY_RE = /\b(no|stop|never)\b/i;
const CORRECTION_DIRECTIVE_RE = /\b(you|your|should|always|instead)\b/i;

const isHighPrecisionCorrection = (text: string): boolean =>
  CORRECTION_HIGH_PRECISION_RE.test(text) || CORRECTION_SHOULD_RE.test(text);

export const isCorrectionTurn = (text: string): boolean =>
  isHighPrecisionCorrection(text) ||
  (CORRECTION_NOISY_RE.test(text) && CORRECTION_DIRECTIVE_RE.test(text));

const baseTurnKey = (turn: UserTurn): string =>
  `${turn.backend}\u0000${turn.sid}\u0000${turn.file}\u0000${turn.ts}\u0000${turn.text}`;

const countTurns = (turns: readonly UserTurn[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const turn of turns) {
    const key = baseTurnKey(turn);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

const mineCorrectionsFromParsed = (
  parsed: readonly ParsedSession[],
  turns?: readonly UserTurn[],
): readonly CorrectionSignal[] => {
  const selected = turns === undefined ? null : countTurns(turns);
  const highPrecision: CorrectionSignal[] = [];
  const noisyDirective: CorrectionSignal[] = [];

  for (const entry of parsed) {
    let priorAssistantText: string | null = null;
    for (const step of sessionStepsFromParsed(entry)) {
      if (step.kind === 'assistant') {
        if (step.text.trim() === '') continue;
        priorAssistantText = step.text;
        continue;
      }
      const turn = step.turn;
      if (selected !== null) {
        const key = baseTurnKey(turn);
        const remaining = selected.get(key) ?? 0;
        if (remaining === 0) continue;
        if (remaining === 1) selected.delete(key);
        else selected.set(key, remaining - 1);
      }
      if (!isCorrectionTurn(turn.text)) continue;
      const signal: CorrectionSignal = {
        ts: turn.ts,
        sid: turn.sid,
        file: turn.file,
        backend: turn.backend,
        userText: turn.text,
        priorAssistantText,
      };
      if (isHighPrecisionCorrection(turn.text)) highPrecision.push(signal);
      else noisyDirective.push(signal);
    }
  }

  return [...highPrecision, ...noisyDirective].slice(0, MAX_CORRECTIONS);
};

export const mineCorrections = (
  sessions: readonly RawTranscriptSession[],
  turns?: readonly UserTurn[],
): readonly CorrectionSignal[] => mineCorrectionsFromParsed(sessions.map(parseSession), turns);

// ─── Tool trigrams ────────────────────────────────────────────────────────────

const toolNamesFromBlocks = (
  content: unknown,
  blockType: 'tool_use' | 'toolCall' | null,
): readonly string[] => {
  if (!Array.isArray(content)) return [];
  const blocks: readonly unknown[] = content;
  return blocks.flatMap((block) => {
    if (!isRecord(block)) return [];
    if (blockType !== null && block.type !== blockType) return [];
    const name = stringField(block, 'name');
    return name === null ? [] : [name.toLowerCase()];
  });
};

const toolNamesOfRecord = (backend: EvolveBackend, record: UnknownRecord): readonly string[] => {
  switch (backend) {
    case 'claude': {
      if (record.type !== 'assistant') return [];
      const message = recordField(record, 'message');
      return message === null ? [] : toolNamesFromBlocks(message.content, 'tool_use');
    }
    case 'pi': {
      if (record.type !== 'message') return [];
      const message = recordField(record, 'message');
      if (message === null || message.role !== 'assistant') return [];
      return toolNamesFromBlocks(message.content, 'toolCall');
    }
    case 'agy':
      return record.type === 'PLANNER_RESPONSE' ? toolNamesFromBlocks(record.tool_calls, null) : [];
    default:
      return assertNever(backend);
  }
};

const collapseRuns = (tools: readonly string[]): readonly string[] => {
  const collapsed: string[] = [];
  for (const tool of tools) {
    if (collapsed[collapsed.length - 1] !== tool) collapsed.push(tool);
  }
  return collapsed;
};

const trigramsOf = (tools: readonly string[]): readonly string[] => {
  const sequences: string[] = [];
  for (let index = 0; index + 2 < tools.length; index += 1) {
    sequences.push(tools.slice(index, index + 3).join(' '));
  }
  return sequences;
};

const compareSequences = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

type TrigramStats = { count: number; sessions: Set<string> };

const mineToolTrigramsFromParsed = (parsed: readonly ParsedSession[]): readonly ToolTrigram[] => {
  const stats = new Map<string, TrigramStats>();
  for (const { session, records } of parsed) {
    const names: string[] = [];
    for (const record of records) {
      names.push(...toolNamesOfRecord(session.backend, record));
    }
    const collapsed = collapseRuns(names);
    const sessionKey = `${session.backend}\u0000${session.id}\u0000${session.file}`;
    for (const sequence of trigramsOf(collapsed)) {
      const existing = stats.get(sequence);
      if (existing === undefined) {
        stats.set(sequence, { count: 1, sessions: new Set([sessionKey]) });
      } else {
        existing.count += 1;
        existing.sessions.add(sessionKey);
      }
    }
  }
  return [...stats.entries()]
    .map(([sequence, entry]) => ({
      sequence,
      count: entry.count,
      sessionCount: entry.sessions.size,
    }))
    .sort((a, b) => b.count - a.count || compareSequences(a.sequence, b.sequence))
    .slice(0, MAX_TRIGRAMS);
};

export const mineToolTrigrams = (
  sessions: readonly RawTranscriptSession[],
): readonly ToolTrigram[] => mineToolTrigramsFromParsed(sessions.map(parseSession));

// ─── Digest ───────────────────────────────────────────────────────────────────

export const buildEvolveDigest = (
  sessions: readonly RawTranscriptSession[],
  options: {
    readonly generatedAt: string;
    readonly windowDays: number;
    readonly scanWarnings?: readonly string[];
  },
): EvolveDigest => {
  const conversational: ParsedSession[] = [];
  for (const session of sessions) {
    if (session.backend === 'agy' && session.agyAgentName !== AGY_CHAT_AGENT_NAME) continue;
    const parsed = parseSession(session);
    if (isConversationalParsed(parsed)) conversational.push(parsed);
  }
  const backendCount = (backend: EvolveBackend): number =>
    conversational.filter(({ session }) => session.backend === backend).length;
  const byBackend: Readonly<Record<EvolveBackend, number>> = {
    claude: backendCount('claude'),
    pi: backendCount('pi'),
    agy: backendCount('agy'),
  };
  const allTurns = extractUserTurnsFromParsed(conversational);
  const sampledTurns = sampleUserTurns(allTurns);
  const corrections = mineCorrectionsFromParsed(conversational, sampledTurns);
  const trigrams = mineToolTrigramsFromParsed(conversational);
  return {
    generatedAt: options.generatedAt,
    windowDays: options.windowDays,
    byBackend,
    sessionCount: conversational.length,
    userTurnCount: allTurns.length,
    sampledUserTurnCount: sampledTurns.length,
    corrections,
    trigrams,
    scanWarnings: options.scanWarnings ?? [],
  };
};
