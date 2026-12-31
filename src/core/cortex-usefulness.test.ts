import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_BUMP,
  DIVERGENCE_ALERT_STREAK,
  type DivergenceState,
  MIN_DEAD_FILES,
  type MemoryStoreSnapshot,
  RECALL_OVERLAP_THRESHOLD,
  type TranscriptBackend,
  analyzeTranscripts,
  extractAssistantText,
  extractRecallContent,
  extractSurfacedSummaries,
  formatUsefulnessAlert,
  jaccard,
  matchUsefulSummaries,
  parseDivergenceState,
  tokenize,
  unescapeHtml,
  updateDivergenceState,
} from './cortex-usefulness.js';

const SUMMARY_A = 'Alpha beta gamma delta epsilon';
const SUMMARY_B = 'Alpha beta gamma delta epsilon zeta';
const ASSISTANT_TEXT = SUMMARY_A;

const recallBlock = (...summaries: readonly string[]): string =>
  [
    '<!-- CORTEX_RECALL_START -->',
    '## Prompt-Relevant Memories',
    ...summaries.map((summary) => `- [gotcha] ${summary}`),
    '<!-- CORTEX_RECALL_END -->',
  ].join('\n');

const jsonl = (...records: readonly unknown[]): string =>
  records.map((record) => JSON.stringify(record)).join('\n');

const only = (
  backend: TranscriptBackend,
  ...raws: readonly string[]
): Readonly<Record<TranscriptBackend, readonly string[]>> => ({
  claude: backend === 'claude' ? raws : [],
  pi: backend === 'pi' ? raws : [],
  agy: backend === 'agy' ? raws : [],
});

const baseState = (over: Partial<DivergenceState> = {}): DivergenceState => ({
  streak: 0,
  last_divergence_date: null,
  last_match_date: null,
  recall_dead_streak: 0,
  last_recall_dead_date: null,
  last_recall_date: null,
  dead_backends: [],
  ...over,
});

describe('thresholds and bump constants', () => {
  it('keeps the calibrated values', () => {
    expect(RECALL_OVERLAP_THRESHOLD).toBe(0.1);
    expect(MIN_DEAD_FILES).toBe(3);
    expect(DIVERGENCE_ALERT_STREAK).toBe(3);
    expect(ACCESS_BUMP).toBe(2);
  });
});

describe('extractRecallContent', () => {
  it('reads the recall surface from each backend envelope', () => {
    const block = recallBlock(SUMMARY_A);
    expect(
      extractRecallContent('claude', {
        type: 'attachment',
        attachment: { hookEvent: 'UserPromptSubmit', content: block },
      }),
    ).toBe(block);
    expect(
      extractRecallContent('pi', {
        type: 'custom_message',
        customType: 'cortex-memory',
        content: block,
      }),
    ).toBe(block);
    expect(
      extractRecallContent('agy', {
        source: 'SYSTEM_SDK',
        type: 'SYSTEM_MESSAGE',
        content: block,
      }),
    ).toBe(block);
  });

  it('returns null for other records and handles missing content', () => {
    expect(
      extractRecallContent('claude', {
        type: 'attachment',
        attachment: { hookEvent: 'SessionStart', content: 'x' },
      }),
    ).toBeNull();
    expect(extractRecallContent('claude', { type: 'attachment' })).toBeNull();
    expect(
      extractRecallContent('pi', { type: 'custom_message', customType: 'other', content: 'x' }),
    ).toBeNull();
    expect(extractRecallContent('pi', { type: 'message', content: 'x' })).toBeNull();
    expect(
      extractRecallContent('agy', { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'x' }),
    ).toBeNull();
    expect(
      extractRecallContent('agy', {
        source: 'SYSTEM_SDK',
        type: 'PLANNER_RESPONSE',
        content: 'x',
      }),
    ).toBeNull();
    expect(extractRecallContent('agy', { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE' })).toBe('');
  });
});

describe('extractAssistantText', () => {
  it('reads assistant text from each backend envelope', () => {
    expect(
      extractAssistantText('claude', { type: 'assistant', message: { content: 'hello' } }),
    ).toBe('hello');
    expect(
      extractAssistantText('claude', {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'one' },
            { type: 'tool_use', name: 'Bash' },
            { type: 'text', text: 'two' },
          ],
        },
      }),
    ).toBe('one two');
    expect(
      extractAssistantText('pi', {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'a' },
            { type: 'thinking', thinking: 't' },
            { type: 'text', text: 'b' },
          ],
        },
      }),
    ).toBe('a b');
    expect(extractAssistantText('agy', { type: 'PLANNER_RESPONSE', content: 'answer' })).toBe(
      'answer',
    );
  });

  it('returns null outside the envelope and empty text for tool-only turns', () => {
    expect(extractAssistantText('claude', { type: 'user', message: { content: 'x' } })).toBeNull();
    expect(
      extractAssistantText('pi', { type: 'message', message: { role: 'user', content: [] } }),
    ).toBeNull();
    expect(extractAssistantText('agy', { type: 'SYSTEM_MESSAGE', content: 'x' })).toBeNull();
    expect(
      extractAssistantText('claude', {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Bash' }] },
      }),
    ).toBe('');
    expect(
      extractAssistantText('pi', {
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }] },
      }),
    ).toBe('');
    expect(
      extractAssistantText('agy', {
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command' }],
      }),
    ).toBe('');
  });
});

describe('extractSurfacedSummaries', () => {
  it('extracts only summary lines inside the recall block', () => {
    const recall = [
      '<!-- CORTEX_RECALL_START -->',
      '## Prompt-Relevant Memories',
      '- [gotcha] First summary, with "quotes" and $dollar',
      '- [decision] Second summary',
      '- not a summary line',
      '<!-- CORTEX_RECALL_END -->',
      '- [other] outside',
    ].join('\n');
    expect(extractSurfacedSummaries(recall)).toEqual([
      'First summary, with "quotes" and $dollar',
      'Second summary',
    ]);
  });

  it('returns none without a complete recall block', () => {
    expect(extractSurfacedSummaries('- [gotcha] no block')).toEqual([]);
    expect(extractSurfacedSummaries('<!-- CORTEX_RECALL_START -->\n- [gotcha] unclosed')).toEqual(
      [],
    );
  });
});

describe('tokenize and jaccard', () => {
  it('lowercases, drops stop words and short words, and splits punctuation', () => {
    expect([...tokenize('The quick-brown fox jumps!')].sort()).toEqual(
      ['brown', 'fox', 'jumps', 'quick'].sort(),
    );
  });

  it('has zero overlap for empty or disjoint sets and full overlap for equal sets', () => {
    expect(jaccard(tokenize(''), tokenize('alpha'))).toBe(0);
    expect(jaccard(tokenize('alpha'), tokenize('beta'))).toBe(0);
    expect(jaccard(tokenize('alpha beta'), tokenize('beta alpha'))).toBe(1);
  });

  it('is symmetric and bounded for arbitrary text', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const ta = tokenize(a);
        const tb = tokenize(b);
        const score = jaccard(ta, tb);
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(1);
        expect(jaccard(tb, ta)).toBe(score);
      }),
    );
  });
});

describe('analyzeTranscripts', () => {
  it('scores recall surfaces from Claude, Pi and agy', () => {
    const claude = jsonl(
      {
        type: 'attachment',
        attachment: { hookEvent: 'UserPromptSubmit', content: recallBlock(SUMMARY_A) },
      },
      { type: 'assistant', message: { content: [{ type: 'text', text: ASSISTANT_TEXT }] } },
    );
    const pi = jsonl(
      { type: 'custom_message', customType: 'cortex-memory', content: recallBlock(SUMMARY_A) },
      {
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] },
      },
    );
    const agy = jsonl(
      { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: recallBlock(SUMMARY_A) },
      { type: 'PLANNER_RESPONSE', content: ASSISTANT_TEXT },
    );

    const result = analyzeTranscripts({ claude: [claude], pi: [pi], agy: [agy] });

    expect(result.files).toBe(3);
    expect(result.recallTurns).toBe(3);
    expect(result.surfacedTotal).toBe(3);
    expect(result.byBackend).toEqual({
      claude: { files: 1, recallTurns: 1, surfacedTotal: 1 },
      pi: { files: 1, recallTurns: 1, surfacedTotal: 1 },
      agy: { files: 1, recallTurns: 1, surfacedTotal: 1 },
    });
    expect(result.deadBackends).toEqual([]);
    expect(result.useful).toEqual([{ summary: SUMMARY_A, score: 1 }]);
  });

  it('deduplicates summaries across backends, keeps the best score and sorts descending', () => {
    const multiRecall = recallBlock(SUMMARY_A, SUMMARY_B);
    const claude = jsonl(
      { type: 'attachment', attachment: { hookEvent: 'UserPromptSubmit', content: multiRecall } },
      { type: 'assistant', message: { content: [{ type: 'text', text: SUMMARY_A }] } },
    );
    const pi = jsonl(
      { type: 'custom_message', customType: 'cortex-memory', content: multiRecall },
      {
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'alpha beta' }] },
      },
    );

    const result = analyzeTranscripts({ claude: [claude], pi: [pi], agy: [] });

    expect(result.useful).toEqual([
      { summary: SUMMARY_A, score: 1 },
      { summary: SUMMARY_B, score: 0.833 },
    ]);
    expect(result.surfacedTotal).toBe(4);
    expect(result.recallTurns).toBe(2);
  });

  it.each(['claude', 'pi', 'agy'] as const)(
    'does not clear a pending recall on a tool-only %s assistant turn',
    (backend) => {
      const transcripts: Readonly<Record<TranscriptBackend, string>> = {
        claude: jsonl(
          {
            type: 'attachment',
            attachment: { hookEvent: 'UserPromptSubmit', content: recallBlock(SUMMARY_A) },
          },
          {
            type: 'assistant',
            message: { content: [{ type: 'tool_use', name: 'Bash' }] },
          },
          {
            type: 'assistant',
            message: { content: [{ type: 'text', text: ASSISTANT_TEXT }] },
          },
        ),
        pi: jsonl(
          { type: 'custom_message', customType: 'cortex-memory', content: recallBlock(SUMMARY_A) },
          {
            type: 'message',
            message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }] },
          },
          {
            type: 'message',
            message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] },
          },
        ),
        agy: jsonl(
          { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: recallBlock(SUMMARY_A) },
          { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] },
          { type: 'PLANNER_RESPONSE', content: ASSISTANT_TEXT },
        ),
      };

      const raw = transcripts[backend] ?? '';
      const result = analyzeTranscripts(only(backend, raw));

      expect(result.useful).toEqual([{ summary: SUMMARY_A, score: 1 }]);
    },
  );

  it('skips malformed lines without losing the rest of the transcript', () => {
    const raw = [
      'not json',
      JSON.stringify({
        type: 'attachment',
        attachment: { hookEvent: 'UserPromptSubmit', content: recallBlock(SUMMARY_A) },
      }),
      '{broken',
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: ASSISTANT_TEXT }] },
      }),
    ].join('\n');

    expect(analyzeTranscripts(only('claude', raw)).useful).toEqual([
      { summary: SUMMARY_A, score: 1 },
    ]);
  });

  it('does not clear a pending recall on whitespace-only assistant text', () => {
    const raw = jsonl(
      {
        type: 'attachment',
        attachment: { hookEvent: 'UserPromptSubmit', content: recallBlock(SUMMARY_A) },
      },
      { type: 'assistant', message: { content: [{ type: 'text', text: '  \n\t ' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: ASSISTANT_TEXT }] } },
    );
    expect(analyzeTranscripts(only('claude', raw)).useful).toEqual([
      { summary: SUMMARY_A, score: 1 },
    ]);
  });

  it('clears a pending recall after the first non-empty assistant turn so later turns cannot match it', () => {
    const raw = jsonl(
      { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: recallBlock(SUMMARY_A) },
      { type: 'PLANNER_RESPONSE', content: 'unrelated initial response tokens' },
      { type: 'PLANNER_RESPONSE', content: ASSISTANT_TEXT },
    );
    expect(analyzeTranscripts(only('agy', raw)).useful).toEqual([]);
  });

  it('includes a summary at the exact 0.1 overlap threshold and drops one just below it', () => {
    // 1 shared token out of 10 unique tokens => Jaccard = 0.10 exactly.
    const exactSummary = 'shared tok1 tok2 tok3 tok4 tok5';
    const exactReply = 'shared rep1 rep2 rep3 rep4';
    // 1 shared token out of 11 unique tokens => Jaccard = 1/11 < 0.10.
    const belowSummary = 'shared tok1 tok2 tok3 tok4 tok5 tok6';
    const raw = jsonl(
      {
        type: 'attachment',
        attachment: {
          hookEvent: 'UserPromptSubmit',
          content: recallBlock(exactSummary, belowSummary),
        },
      },
      { type: 'assistant', message: { content: [{ type: 'text', text: exactReply }] } },
    );
    expect(analyzeTranscripts(only('claude', raw)).useful).toEqual([
      { summary: exactSummary, score: 0.1 },
    ]);
  });

  it('drops summaries below the overlap threshold', () => {
    const raw = jsonl(
      {
        type: 'attachment',
        attachment: { hookEvent: 'UserPromptSubmit', content: recallBlock(SUMMARY_A) },
      },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'completely unrelated words' }] },
      },
    );
    expect(analyzeTranscripts(only('claude', raw)).useful).toEqual([]);
  });

  it('marks a backend dead only when it has at least three files and no recall turns', () => {
    const quiet = jsonl({ type: 'assistant', message: { content: 'hello' } });
    const agyWithRecall = jsonl(
      { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: recallBlock(SUMMARY_A) },
      { type: 'PLANNER_RESPONSE', content: ASSISTANT_TEXT },
    );

    const result = analyzeTranscripts({
      claude: [quiet, quiet, quiet],
      pi: [quiet, quiet],
      agy: [quiet, quiet, agyWithRecall],
    });

    expect(result.byBackend).toEqual({
      claude: { files: 3, recallTurns: 0, surfacedTotal: 0 },
      pi: { files: 2, recallTurns: 0, surfacedTotal: 0 },
      agy: { files: 3, recallTurns: 1, surfacedTotal: 1 },
    });
    expect(result.deadBackends).toEqual(['claude']);
  });
});

describe('unescapeHtml', () => {
  it('unescapes the five entities in the calibrated order', () => {
    expect(unescapeHtml('&lt;tag&gt; &quot;q&quot; &#39;a&#39; &amp; tail')).toBe(
      '<tag> "q" \'a\' & tail',
    );
    expect(unescapeHtml('&amp;lt;')).toBe('&lt;');
    expect(unescapeHtml('plain')).toBe('plain');
  });
});

describe('matchUsefulSummaries', () => {
  const project: MemoryStoreSnapshot = {
    db: '/workspace/.memory/cortex.db',
    byExact: new Map([
      ['alpha summary', 'p-1'],
      ['beta summary', 'p-2'],
    ]),
  };
  const globalStore: MemoryStoreSnapshot = {
    db: '/home/u/.local/share/cortex/global.db',
    byExact: new Map([
      ['beta summary', 'g-2'],
      ['gamma summary', 'g-3'],
    ]),
  };

  it('searches stores in order, deduplicates pairs, and counts unmatched', () => {
    const result = matchUsefulSummaries(
      ['beta summary', 'alpha summary', 'missing', 'beta summary', 'gamma summary'],
      [project, globalStore],
    );
    expect(result.matched).toEqual([
      { db: project.db, id: 'p-2' },
      { db: project.db, id: 'p-1' },
      { db: globalStore.db, id: 'g-3' },
    ]);
    expect(result.unmatched).toBe(1);
  });

  it('falls back to the HTML-unescaped summary when the raw text misses', () => {
    const store: MemoryStoreSnapshot = {
      db: 'db',
      byExact: new Map([
        ['a < b & c', 'id-1'],
        ['raw &amp; match', 'id-2'],
      ]),
    };
    const result = matchUsefulSummaries(['a &lt; b &amp; c', 'raw &amp; match'], [store]);
    expect(result.matched).toEqual([
      { db: 'db', id: 'id-1' },
      { db: 'db', id: 'id-2' },
    ]);
    expect(result.unmatched).toBe(0);
  });

  it('prefers the raw summary match before unescaping', () => {
    const store: MemoryStoreSnapshot = {
      db: 'db',
      byExact: new Map([
        ['a &lt; b', 'raw-id'],
        ['a < b', 'unescaped-id'],
      ]),
    };
    expect(matchUsefulSummaries(['a &lt; b'], [store]).matched).toEqual([
      { db: 'db', id: 'raw-id' },
    ]);
  });

  it('matches nothing when there are no stores', () => {
    const result = matchUsefulSummaries(['a', 'b', 'a'], []);
    expect(result.matched).toEqual([]);
    expect(result.unmatched).toBe(3);
  });

  it('never emits a pair that is not in a store', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1 })),
        fc.dictionary(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), { maxKeys: 5 }),
        (summaries, entries) => {
          const stores: readonly MemoryStoreSnapshot[] = [
            { db: 'db', byExact: new Map(Object.entries(entries)) },
          ];
          const result = matchUsefulSummaries(summaries, stores);
          expect(result.unmatched).toBeLessThanOrEqual(summaries.length);
          const keys = result.matched.map((pair) => `${pair.db}#${pair.id}`);
          expect(new Set(keys).size).toBe(keys.length);
          for (const pair of result.matched) {
            expect(pair.db).toBe('db');
            expect(Object.values(entries)).toContain(pair.id);
          }
        },
      ),
    );
  });
});

describe('updateDivergenceState', () => {
  it('starts from zero on the first run and marks healthy recall', () => {
    const state = updateDivergenceState(null, {
      today: '2026-12-31',
      usefulCount: 0,
      matchedCount: 0,
      deadBackends: [],
    });
    expect(state).toEqual(baseState({ last_recall_date: '2026-12-31' }));
  });

  it('resets the matcher streak and records the match date when something matched', () => {
    const previous = baseState({
      streak: 2,
      last_divergence_date: '2026-12-29',
      last_match_date: '2026-12-20',
    });
    const state = updateDivergenceState(previous, {
      today: '2026-12-31',
      usefulCount: 3,
      matchedCount: 1,
      deadBackends: [],
    });
    expect(state.streak).toBe(0);
    expect(state.last_match_date).toBe('2026-12-31');
    expect(state.last_divergence_date).toBe('2026-12-29');
  });

  it('counts consecutive days with useful summaries but zero matches', () => {
    let state: DivergenceState | null = null;
    for (const [day, expected] of [
      ['2026-12-29', 1],
      ['2026-12-30', 2],
      ['2026-12-31', 3],
    ] as const) {
      state = updateDivergenceState(state, {
        today: day,
        usefulCount: 2,
        matchedCount: 0,
        deadBackends: [],
      });
      expect(state.streak).toBe(expected);
      expect(state.last_divergence_date).toBe(day);
      expect(state.last_match_date).toBeNull();
    }
  });

  it('leaves the matcher counters alone on a day with no useful summaries', () => {
    const previous = baseState({
      streak: 1,
      last_divergence_date: '2026-12-30',
      last_match_date: '2026-12-28',
    });
    const state = updateDivergenceState(previous, {
      today: '2026-12-31',
      usefulCount: 0,
      matchedCount: 0,
      deadBackends: [],
    });
    expect(state.streak).toBe(1);
    expect(state.last_divergence_date).toBe('2026-12-30');
    expect(state.last_match_date).toBe('2026-12-28');
  });

  it('tracks recall death per day and clears it on the next healthy day', () => {
    const first = updateDivergenceState(baseState({ last_recall_date: '2026-12-20' }), {
      today: '2026-12-29',
      usefulCount: 0,
      matchedCount: 0,
      deadBackends: ['pi'],
    });
    expect(first.recall_dead_streak).toBe(1);
    expect(first.last_recall_dead_date).toBe('2026-12-29');
    expect(first.last_recall_date).toBe('2026-12-20');
    expect(first.dead_backends).toEqual(['pi']);

    const second = updateDivergenceState(first, {
      today: '2026-12-30',
      usefulCount: 0,
      matchedCount: 0,
      deadBackends: ['pi', 'claude'],
    });
    expect(second.recall_dead_streak).toBe(2);
    expect(second.dead_backends).toEqual(['pi', 'claude']);

    const cleared = updateDivergenceState(second, {
      today: '2026-12-31',
      usefulCount: 0,
      matchedCount: 0,
      deadBackends: [],
    });
    expect(cleared.recall_dead_streak).toBe(0);
    expect(cleared.last_recall_dead_date).toBe('2026-12-30');
    expect(cleared.last_recall_date).toBe('2026-12-31');
    expect(cleared.dead_backends).toEqual([]);
  });

  it('updates both trackers independently and never mutates its input', () => {
    const previous = baseState({ streak: 2, recall_dead_streak: 1 });
    const snapshot = structuredClone(previous);
    const state = updateDivergenceState(previous, {
      today: '2026-12-31',
      usefulCount: 1,
      matchedCount: 0,
      deadBackends: ['agy'],
    });
    expect(previous).toEqual(snapshot);
    expect(state.streak).toBe(3);
    expect(state.recall_dead_streak).toBe(2);
    expect(state.dead_backends).toEqual(['agy']);
  });
});

describe('parseDivergenceState', () => {
  const state = baseState({
    streak: 2,
    last_match_date: '2026-12-30',
    recall_dead_streak: 1,
    dead_backends: ['pi'],
  });

  it('round-trips a stored state', () => {
    expect(parseDivergenceState(JSON.stringify(state))).toEqual(state);
  });

  it('returns null for missing or corrupt input', () => {
    expect(parseDivergenceState(undefined)).toBeNull();
    expect(parseDivergenceState('not json')).toBeNull();
    expect(parseDivergenceState('null')).toBeNull();
    expect(parseDivergenceState('[]')).toBeNull();
  });

  it('rejects wrong field types, unknown backends, and inconsistent recall-dead pairs', () => {
    expect(parseDivergenceState(JSON.stringify({ streak: 'x' }))).toBeNull();
    expect(
      parseDivergenceState(JSON.stringify({ ...state, dead_backends: ['not-a-backend'] })),
    ).toBeNull();
    expect(parseDivergenceState(JSON.stringify({ ...state, last_match_date: 42 }))).toBeNull();
    expect(
      parseDivergenceState(JSON.stringify({ recall_dead_streak: 3, dead_backends: [] })),
    ).toBeNull();
    expect(
      parseDivergenceState(JSON.stringify({ recall_dead_streak: 0, dead_backends: ['pi'] })),
    ).toBeNull();
  });

  it('fills absent fields from the default state', () => {
    expect(parseDivergenceState(JSON.stringify({ streak: 2 }))).toEqual(baseState({ streak: 2 }));
  });
});

describe('formatUsefulnessAlert', () => {
  it('stays silent when neither streak has reached the alert threshold', () => {
    expect(formatUsefulnessAlert(baseState({ streak: 2, recall_dead_streak: 2 }))).toBeNull();
  });

  it('warns about matcher divergence at three consecutive days', () => {
    expect(
      formatUsefulnessAlert(baseState({ streak: 3, last_divergence_date: '2026-12-31' })),
    ).toBe(
      '⚠️ Cortex-usefulness matcher divergence: useful>0 but matched=0 for 3 days running. Step 2 lookup is failing — schema/format may have drifted. Investigate before the signal becomes meaningless.',
    );
  });

  it('warns about recall death naming the dead backends', () => {
    expect(
      formatUsefulnessAlert(baseState({ recall_dead_streak: 4, dead_backends: ['pi', 'agy'] })),
    ).toBe(
      "⚠️ Cortex-usefulness recall death on backend(s) pi, agy: transcripts scanned but 0 CORTEX_RECALL blocks found for 4 days running. The recall hook or that backend's transcript format likely changed — usefulness signal from those runs is being dropped silently. Investigate.",
    );
  });

  it('emits both warning lines when both trackers alert', () => {
    const alert = formatUsefulnessAlert(
      baseState({ streak: 3, recall_dead_streak: 3, dead_backends: ['claude'] }),
    );
    expect(alert).toContain('matcher divergence');
    expect(alert).toContain('recall death on backend(s) claude');
    expect(alert?.split('\n')).toHaveLength(2);
  });
});
