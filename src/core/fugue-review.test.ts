import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type OpenReview,
  type Review,
  type RunState,
  type ShownReview,
  WHY_QUESTION,
  YES_WORDS,
  decidedText,
  fugueAccessSchema,
  outputText,
  parseReviewPress,
  parseShownReview,
  planReply,
  planRound,
  progressOf,
  replyMeaning,
  reviewCallbackData,
  reviewText,
  reviewTokenFrom,
  runStateSchema,
  serializeShownReview,
} from './fugue-review.js';

const TOKEN = reviewTokenFrom('AAAAbbbbCCCC-_12');
const OTHER = reviewTokenFrom('AAAAbbbbCCCC-_34');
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
type State = ShownReview['state'];
const WAITING: State = { phase: 'waiting' };
const decided = (
  phase: 'approved' | 'rejected' | 'decided',
  said: string | null = null,
): State => ({
  phase,
  said,
});
const shownReview = (over: Partial<ShownReview> = {}): ShownReview => ({
  token: TOKEN,
  runId: 'run-1',
  dagId: 'newsletter',
  nodeId: 'review',
  opening: 'opening-1',
  text: 'the text',
  whole: true,
  state: WAITING,
  messages: [],
  questions: [],
  outputs: [],
  alarmed: [],
  ...over,
});

const state = fc.oneof(
  fc.constant(WAITING),
  fc
    .tuple(fc.constantFrom('approved', 'rejected', 'decided'), fc.option(fc.string()))
    .map(([phase, said]) => decided(phase, said)),
);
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

describe('the address of a Fugue host', () => {
  const originOf = (url: string) => fugueAccessSchema.safeParse({ url, token: 't' }).data?.url;

  it.each([
    'https://fugue.example',
    'http://localhost:3000',
    'http://127.0.0.1:3000/',
    'http://[::1]:3000',
  ])('can be %s', (url) => {
    expect(originOf(url)).toBe(url.replace(/\/$/, ''));
  });

  it.each([
    'fugue',
    'http://fugue.example',
    'https://fugue.example/team',
    'https://me:pw@fugue.example',
    'ftp://localhost',
  ])('cannot be %s', (url) => {
    expect(originOf(url)).toBeUndefined();
  });

  it('comes with a token', () => {
    const access = { url: 'https://fugue.example', token: '' };
    expect(fugueAccessSchema.safeParse(access).success).toBe(false);
  });
});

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
        state,
        runState,
        (over, before, run) => {
          const { text } = reviewText(review(over), 0, 'UTC');
          const said = progressOf({ state: before, dagId: over.dagId, runId: 'r' }, run, true);
          expect(decidedText(said?.status ?? '', { text }).length).toBeLessThanOrEqual(4096);
          expect(said?.kind === 'ended' ? (said.alarm ?? '').length : 0).toBeLessThanOrEqual(4096);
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
    for (const action of ['approve', 'reject', 'just-reject', 'show'] as const) {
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

describe('what a reply means', () => {
  it.each([
    ...[
      'yes',
      'Yes!',
      ' OK. ',
      'go  ahead',
      'LGTM',
      '👍',
      '👍🏽',
      '👍👍',
      'ok👍',
      '\u{1F44D}\uFE0F',
      '✅\uFE0F',
    ],
    ...['Ja', 'Yes, merge it', 'ship it!', 'Looks good. Approved', 'ok please do it'],
  ])('%j is no reason to reject', (said) => {
    expect(replyMeaning(said)).toEqual({ kind: 'yes' });
  });

  it('is a yes as long as every word says so', () => {
    const yes = fc.array(fc.constantFrom(...YES_WORDS), { minLength: 1 });
    fc.assert(
      fc.property(yes, fc.constantFrom(' ', ', ', '! ', '\n'), (words, between) => {
        expect(replyMeaning(words.join(between))).toEqual({ kind: 'yes' });
        expect(replyMeaning([...words, 'but'].join(between)).kind).toBe('reject');
      }),
    );
  });

  it.each(['/stop', ' /new'])('%j is a command', (said) => {
    expect(replyMeaning(said)).toEqual({ kind: 'command' });
  });

  it.each(['no', '👎', 'drop it', 'ok, but the title is wrong', 'yes and no', '.'])(
    '%j rejects, in those words',
    (said) => {
      expect(replyMeaning(said)).toEqual({ kind: 'reject', reason: said });
    },
  );

  it('loses nothing of a reason but the space around it', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', minLength: 1 }), (said) => {
        const meaning = replyMeaning(said);
        if (meaning.kind === 'reject') expect(meaning.reason).toBe(said.trim());
      }),
    );
  });
});

describe('what to do about a reply', () => {
  const shown = shownReview({
    messages: [
      { chatId: 1, messageId: 10 },
      { chatId: 2, messageId: null },
    ],
    questions: [{ chatId: 1, messageId: 12 }],
    outputs: [{ chatId: 1, messageId: 13 }],
  });
  const plan = (messageId: number, said = 'too long', about = shown, chatId = 1) =>
    planReply([shownReview({ token: OTHER }), about], chatId, { messageId, text: 'x' }, said);

  it('rejects the review that the message shows, asks about, or has the output of', () => {
    const reject = { kind: 'reject', token: TOKEN, reason: 'too long' };
    for (const id of [10, 12, 13]) expect(plan(id)).toEqual(reject);
    for (const id of [10, 11, 12, 13]) {
      expect(plan(id, 'too long', shown, 2)).toEqual({ kind: 'pass-on' });
    }
    expect(plan(11)).toEqual({ kind: 'pass-on' });
  });

  it('decides nothing after a yes, a command, or a decision', () => {
    expect(plan(10, 'ok')).toEqual({ kind: 'yes' });
    expect(plan(10, '/stop')).toEqual({ kind: 'pass-on' });
    const over = shownReview({ ...shown, state: decided('approved', null) });
    for (const said of ['too long', 'ok']) expect(plan(10, said, over)).toEqual({ kind: 'over' });
  });

  it('knows its own messages by their text when nothing is stored about them any more', () => {
    const { text } = reviewText(review(), 0, 'UTC');
    const ended = decidedText('❌ The run failed: one\n\ntwo', { text });
    const to = (its: string | undefined) => planReply([], 1, { messageId: 10, text: its }, 'late');
    for (const own of [text, ended, WHY_QUESTION]) expect(to(own)).toEqual({ kind: 'forgotten' });
    for (const other of ['Good morning', undefined]) expect(to(other)).toEqual({ kind: 'pass-on' });
    expect(planReply([], 1, { messageId: 10, text }, '/stop')).toEqual({ kind: 'pass-on' });
  });
});

describe('a stored review', () => {
  it('comes back as it was stored', () => {
    const messageId = fc.option(fc.nat());
    fc.assert(
      fc.property(
        fc.record({
          text: fc.string({ unit: 'grapheme', minLength: 1 }),
          state,
          whole: fc.boolean(),
          messages: fc.array(fc.record({ chatId: fc.integer(), messageId })),
          questions: fc.array(fc.record({ chatId: fc.integer(), messageId: fc.nat() })),
          outputs: fc.array(fc.record({ chatId: fc.integer(), messageId: fc.nat() })),
          alarmed: fc.array(fc.integer()),
        }),
        (over) => {
          const stored = shownReview(over);
          expect(parseShownReview(JSON.parse(serializeShownReview(stored)))).toEqual(stored);
        },
      ),
    );
  });

  it('is read when it was stored before a question was asked about one', () => {
    const { questions, outputs, ...before } = shownReview();
    expect(parseShownReview(before)).toEqual({ ...before, questions: [], outputs: [] });
  });

  it('is nothing when it is damaged', () => {
    const damaged = [null, {}, { token: 'x' }, { state: { phase: 'gone' } }].map((over) =>
      over === null || Object.keys(over).length === 0 ? over : { ...shownReview(), ...over },
    );
    expect(damaged.map(parseShownReview)).toEqual([null, null, null, null]);
    expect(parseShownReview({ ...shownReview(), state: { phase: 'approved' } })).toBeNull();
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

describe('what a round does', () => {
  const listed = (runId: string, opening: string): OpenReview => ({ runId, opening, openUntil: 0 });

  it('shows what is new, and leaves what is open alone', () => {
    const open = [listed('run-1', 'opening-1'), listed('run-2', 'opening-2')];
    expect(planRound(open, [shownReview()])).toEqual({ fresh: [open[1]], followed: [] });
  });

  it('asks once about a run whose review is over, and knows that it waits at another one', () => {
    const first = shownReview({ state: decided('approved') });
    const second = shownReview({ opening: 'opening-2' });
    const other = shownReview({ runId: 'run-2', opening: 'opening-9' });
    const plan = planRound([listed('run-1', 'opening-3')], [first, second, other]);
    expect(plan.followed).toEqual([
      { runId: 'run-1', reviews: [first, second], hasNewReview: true },
      { runId: 'run-2', reviews: [other], hasNewReview: false },
    ]);
  });
});

describe('what a review says next', () => {
  const next = (before: State, run: RunState, hasNewReview = false) =>
    progressOf({ state: before, dagId: 'newsletter', runId: 'run-1' }, run, hasNewReview);

  it('nothing, while the run still waits and nobody decided', () => {
    expect(next(WAITING, { kind: 'at-a-review' })).toBeUndefined();
    expect(next(WAITING, { kind: 'at-a-review' }, true)).toEqual({
      kind: 'goes-on',
      phase: 'decided',
      status: 'Decided. The run goes on.',
    });
  });

  it('says “Approved” or “Rejected” only about a decision that was made here', () => {
    fc.assert(
      fc.property(state, runState, fc.boolean(), (before, run, hasNewReview) => {
        const after = next(
          before,
          run.kind === 'failed' ? { ...run, message: '' } : run,
          hasNewReview,
        );
        if (after === undefined) return;
        expect(after.status.includes('Approved.')).toBe(before.phase === 'approved');
        expect(after.status.includes('Rejected.')).toBe(before.phase === 'rejected');
        if (after.kind === 'goes-on') {
          expect(after.phase).toBe(before.phase === 'waiting' ? 'decided' : before.phase);
        }
      }),
    );
  });

  it('says the same when it is asked again after it was stored', () => {
    fc.assert(
      fc.property(state, runState, fc.boolean(), (before, run, hasNewReview) => {
        const once = next(before, run, hasNewReview);
        if (once?.kind !== 'goes-on') return;
        expect(next(decided(once.phase), run, hasNewReview)).toEqual(once);
      }),
    );
  });

  it.each<[State['phase'], RunState['kind'], string]>([
    ['waiting', 'going', 'Decided. The run goes on.'],
    ['approved', 'going', '✅ Approved. The run goes on.'],
    [
      'approved',
      'needs-its-initiator',
      '✅ Approved. The run waits for whoever started it to sign in again.',
    ],
    ['waiting', 'completed', 'Decided. The run has finished.'],
    ['decided', 'completed', 'Decided. The run has finished.'],
    ['approved', 'completed', '✅ Approved. The run has finished.'],
    ['waiting', 'rejected', '❌ The run was rejected.'],
    ['decided', 'rejected', '❌ The run was rejected.'],
    ['rejected', 'rejected', '❌ Rejected. The run has ended.'],
    ['approved', 'rejected', '✅ Approved. The run was rejected at a later review.'],
    ['waiting', 'expired', '⌛ The run has ended: nobody decided in time.'],
    ['approved', 'expired', '✅ Approved. Nobody decided a later review in time.'],
    ['approved', 'failed', '⚠️ ✅ Approved. The run failed: why'],
    ['waiting', 'failed', '⚠️ The run failed: why'],
    ['waiting', 'unknown', 'Fugue no longer knows this run.'],
    ['approved', 'unknown', '✅ Approved. Fugue no longer knows this run.'],
  ])('%s and %s: %s', (phase, kind, status) => {
    const run: RunState = kind === 'failed' ? { kind, message: 'why' } : { kind };
    const progress = next(phase === 'waiting' ? WAITING : decided(phase), run);
    expect(progress?.status).toBe(status);
    expect(progress?.kind === 'ended' && progress.alarm !== undefined).toBe(kind === 'failed');
  });
});
