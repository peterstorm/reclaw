import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type Phase,
  type Review,
  type RunState,
  type ShownReview,
  decidedText,
  outputText,
  parseReviewPress,
  parseShownReview,
  progressOf,
  reviewCallbackData,
  reviewText,
  reviewTokenFrom,
  runStateSchema,
  serializeShownReview,
} from './fugue-review.js';

const TOKEN = reviewTokenFrom('AAAAbbbbCCCC-_12');
const review = (over: Partial<Review> = {}): Review => ({
  runId: 'run-1',
  dagId: 'newsletter',
  nodeId: 'review',
  opening: 'opening-1',
  prompt: 'Send this?',
  actsAs: 'nobody in particular',
  output: 'Dear reader',
  ...over,
});
const shownReview = (over: Partial<ShownReview> = {}): ShownReview => ({
  token: TOKEN,
  runId: 'run-1',
  dagId: 'newsletter',
  nodeId: 'review',
  opening: 'opening-1',
  text: 'the text',
  whole: true,
  phase: 'waiting',
  status: null,
  alarmed: false,
  messages: [],
  ...over,
});

const phases: readonly Phase[] = ['waiting', 'approved', 'rejected', 'decided'];
const phase = fc.constantFrom(...phases);
const runState = fc.oneof(
  fc.constantFrom<RunState>(
    ...(
      [
        'going',
        'at-a-review',
        'needs-its-initiator',
        'completed',
        'rejected',
        'expired',
        'unknown',
      ] as const
    ).map((kind) => ({ kind })),
  ),
  fc
    .string({ unit: 'binary', maxLength: 3_000 })
    .map((message): RunState => ({ kind: 'failed', message })),
);

describe('the message of a review', () => {
  it('has what is asked, who acts, until when, and the output last', () => {
    const { text, whole } = reviewText(review(), Date.UTC(2027, 0, 2, 12), 'Europe/Copenhagen');
    expect(whole).toBe(true);
    expect(text).toBe(
      [
        '📋 Review: newsletter',
        'Send this?',
        '',
        'The next step acts as: nobody in particular',
        'Open until: 2 Jan 2027, 13:00',
        'Run: run-1',
        '',
        'Output:',
        'Dear reader',
      ].join('\n'),
    );
  });

  it('fits in a Telegram message, whatever is in it and whatever is said about it later', () => {
    const long = fc.string({ unit: 'binary', minLength: 1, maxLength: 9_000 });
    fc.assert(
      fc.property(
        fc.record({ prompt: long, dagId: long, actsAs: long, output: long }),
        phase,
        runState,
        (over, before, run) => {
          const { text } = reviewText(review(over), 0, 'UTC');
          const said = progressOf({ phase: before, dagId: over.dagId, runId: 'r' }, run, true);
          expect(decidedText(said?.status ?? '', { text }).length).toBeLessThanOrEqual(4096);
          expect((said?.alarm ?? '').length).toBeLessThanOrEqual(4096);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('is whole exactly when it ends with all of the output, and says above the output when it is not', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 6_000 }), (length) => {
        const output = 'x'.repeat(length);
        const { text, whole } = reviewText(review({ output }), 0, 'UTC');
        expect(text.endsWith(`Output:\n${output}`)).toBe(whole);
        expect(text.includes(`Only the start of the output (${length} characters)`)).toBe(!whole);
      }),
    );
  });

  it('shows an output that is not text as JSON', () => {
    expect(outputText({ a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}');
    expect(outputText(undefined)).toBe('');
  });
});

describe('the buttons', () => {
  it('fit in 64 bytes and come back as what they were', () => {
    for (const action of ['approve', 'reject', 'show'] as const) {
      const data = reviewCallbackData(action, TOKEN);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(parseReviewPress(data)).toEqual({ action, token: TOKEN });
    }
  });

  it('are no others', () => {
    for (const data of ['', 'stop:42', 'fugue:', 'fugue:approve:short', `fugue:delete:${TOKEN}`]) {
      expect(parseReviewPress(data)).toBeNull();
    }
    expect(parseReviewPress(`${reviewCallbackData('approve', TOKEN)}x`)).toBeNull();
  });
});

describe('a stored review', () => {
  it('comes back as it was stored', () => {
    const messages = fc.array(fc.record({ chatId: fc.integer(), messageId: fc.nat() }));
    const text = fc.string({ unit: 'grapheme', minLength: 1 });
    fc.assert(
      fc.property(
        fc.record({ text, phase, messages, whole: fc.boolean(), alarmed: fc.boolean() }),
        fc.option(text),
        (over, status) => {
          const stored = shownReview({ ...over, status });
          expect(parseShownReview(JSON.parse(serializeShownReview(stored)))).toEqual(stored);
        },
      ),
    );
  });

  it('is nothing when it is damaged', () => {
    for (const raw of [
      null,
      {},
      { ...shownReview(), token: 'x' },
      { ...shownReview(), phase: 'gone' },
    ]) {
      expect(parseShownReview(raw)).toBeNull();
    }
  });
});

describe('the state of a run', () => {
  it.each<[object, RunState]>([
    [{ status: 'queued' }, { kind: 'going' }],
    [{ status: 'running' }, { kind: 'going' }],
    [{ status: 'one-fugue-adds-later' }, { kind: 'going' }],
    [{ status: 'suspended', review: {} }, { kind: 'at-a-review' }],
    [{ status: 'awaiting-reauthorization' }, { kind: 'needs-its-initiator' }],
    [{ status: 'completed', output: 1 }, { kind: 'completed' }],
    [{ status: 'failed', error: { kind: 'rejected', message: 'no' } }, { kind: 'rejected' }],
    [{ status: 'failed', error: { kind: 'review-expired' } }, { kind: 'expired' }],
    [
      { status: 'failed', error: { kind: 'node-crash', message: 'A step failed' } },
      { kind: 'failed', message: 'A step failed' },
    ],
    [
      { status: 'failed', error: { kind: 'timeout' } },
      { kind: 'failed', message: 'timeout' },
    ],
    [{ status: 'failed' }, { kind: 'failed', message: 'failed' }],
  ])('%j is %j', (answer, state) => {
    expect(runStateSchema.parse(answer)).toEqual(state);
  });
});

describe('what a review says next', () => {
  const next = (before: Phase, run: RunState, hasNewReview = false) =>
    progressOf({ phase: before, dagId: 'newsletter', runId: 'run-1' }, run, hasNewReview);

  it('nothing, while the run still waits and nobody decided', () => {
    expect(next('waiting', { kind: 'at-a-review' })).toBeUndefined();
    expect(next('waiting', { kind: 'at-a-review' }, true)?.phase).toBe('decided');
  });

  it('never opens a review again, nor changes who decided it', () => {
    fc.assert(
      fc.property(phase, runState, fc.boolean(), (before, run, hasNewReview) => {
        const after = next(before, run, hasNewReview)?.phase;
        if (after !== undefined) expect(after).toBe(before === 'waiting' ? 'decided' : before);
      }),
    );
  });

  it('says the same when it is asked again, so nothing is edited twice', () => {
    fc.assert(
      fc.property(phase, runState, fc.boolean(), (before, run, hasNewReview) => {
        const once = next(before, run, hasNewReview);
        if (once === undefined || once.ended) return;
        expect(next(once.phase, run, hasNewReview)).toEqual(once);
      }),
    );
  });

  it.each<[Phase, RunState['kind'], string]>([
    ['waiting', 'going', 'Decided. The run goes on.'],
    ['approved', 'going', '✅ Approved. The run goes on.'],
    ['waiting', 'completed', '✅ Approved. The run has finished.'],
    ['approved', 'completed', '✅ Approved. The run has finished.'],
    ['waiting', 'rejected', '❌ Rejected. The run has ended.'],
    ['rejected', 'rejected', '❌ Rejected. The run has ended.'],
    ['approved', 'rejected', '✅ Approved. The run was rejected at a later review.'],
    ['waiting', 'expired', '⌛ Nobody decided in time. The run has ended.'],
    ['approved', 'expired', '✅ Approved. Nobody decided a later review in time.'],
    ['approved', 'failed', '⚠️ ✅ Approved. The run failed: why'],
    ['waiting', 'failed', '⚠️ The run failed: why'],
    ['approved', 'unknown', 'Fugue no longer knows this run.'],
  ])('%s and %s: %s', (before, kind, status) => {
    const run: RunState = kind === 'failed' ? { kind, message: 'why' } : { kind };
    expect(next(before, run)?.status).toBe(status);
    expect(next(before, run)?.alarm !== undefined).toBe(kind === 'failed');
  });
});
