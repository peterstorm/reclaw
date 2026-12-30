// ─── Fugue Reviews ────────────────────────────────────────────────────────────
//
// Shows the reviews Fugue has open in the chat, sends the decisions back, and keeps
// each message true until its run has ended (ADR 0027). Fugue calls nobody: every
// round asks it, so a round that failed is made up for by the next one.

import { match } from 'ts-pattern';
import { createAsyncMutex } from '../core/async-mutex.js';
import { errorMessage } from '../core/error-message.js';
import {
  type Decision,
  type Fugue,
  type OpenReview,
  type Phase,
  type Progress,
  type ReviewToken,
  type ShownReview,
  type ShownReviews,
  decidedText,
  describeFugueFailure,
  outputText,
  parseReviewPress,
  progressOf,
  reviewCallbackData,
  reviewText,
} from '../core/fugue-review.js';
import { splitMessage } from '../core/message-splitter.js';
import {
  type InlineButton,
  type TelegramSender,
  isRefusedByTelegram,
} from '../infra/telegram-send.js';

export const REVIEW_OVER = 'This review is over. Nothing was decided now.';
/** The decision may have arrived all the same. Fugue takes one for each review, so another press is safe. */
export const NO_ANSWER = 'No answer from Fugue. Please press again: it counts once.';
export const ALL_SHOWN = 'That is the whole output.';
export const NOT_ALL_SHOWN = 'That is not the whole output: it is too long for the chat.';
export const NOT_SHOWN = 'The output could not be read. Please press again.';

/** An output that is longer still is not sent to the chat in full. */
const MAX_OUTPUT_MESSAGES = 20;

const DECIDED = {
  approve: { phase: 'approved', toast: 'Approved.' },
  reject: { phase: 'rejected', toast: 'Rejected.' },
} as const satisfies Readonly<Record<Decision, { phase: Phase; toast: string }>>;

/** Nothing in a review is markup, and no link in it is fetched for a preview. */
const PLAIN = { plain: true, noPreview: true } as const;

type FugueReviewsDeps = {
  readonly fugue: Fugue;
  readonly shown: ShownReviews;
  readonly telegram: TelegramSender;
  /** Every chat a review is shown in. */
  readonly chatIds: readonly number[];
  readonly newToken: () => ReviewToken;
  readonly timeZone: string;
};

export type FugueReviews = {
  /** Show what is new, and bring what is shown up to date. */
  readonly round: () => Promise<void>;
  /** Answer the press of a review button with a toast; undefined for any other button. */
  readonly press: (chatId: number, data: string) => Promise<string | undefined>;
};

const buttonsOf = ({ token, whole }: ShownReview): readonly InlineButton[] => [
  { text: '✅ Approve', callbackData: reviewCallbackData('approve', token) },
  { text: '❌ Reject', callbackData: reviewCallbackData('reject', token) },
  ...(whole ? [] : [{ text: '📄 Show all', callbackData: reviewCallbackData('show', token) }]),
];

type ProblemLog = {
  /** Logs a problem when it begins or changes: a round every few seconds would repeat it. */
  readonly report: (subject: string, problem: string) => void;
  /** Logs that the subject works again, if it had a problem. */
  readonly clear: (subject: string) => void;
};

function createProblemLog(): ProblemLog {
  const known = new Map<string, string>();
  return {
    report: (subject, problem) => {
      if (known.get(subject) === problem) return;
      known.set(subject, problem);
      console.warn(`[fugue-reviews] ${subject}: ${problem}`);
    },
    clear: (subject) => {
      if (known.delete(subject)) console.info(`[fugue-reviews] ${subject}: works again`);
    },
  };
}

/** What every function below works with. */
type Desk = FugueReviewsDeps & {
  readonly problems: ProblemLog;
  /** Changes one stored review as it is now: a press and a round can meet at the same one. */
  readonly changing: (
    token: ReviewToken,
    change: (current: ShownReview) => Promise<void>,
  ) => Promise<void>;
};

function openDesk(deps: FugueReviewsDeps): Desk {
  const mutex = createAsyncMutex();
  return {
    ...deps,
    problems: createProblemLog(),
    changing: async (token, change) => {
      const release = await mutex.acquire();
      try {
        const current = await deps.shown.find(token);
        if (current !== null) await change(current);
      } finally {
        release();
      }
    },
  };
}

const subjectOf = ({ runId }: { readonly runId: string }): string => `run ${runId}`;

// ─── The messages ─────────────────────────────────────────────────────────────

/** Sends a waiting review to each chat that has no message of it yet. */
const deliver = ({ changing, chatIds, telegram, shown }: Desk, token: ReviewToken): Promise<void> =>
  changing(token, async (current) => {
    if (current.phase !== 'waiting') return;
    let { messages } = current;
    for (const chatId of chatIds.filter((id) => !messages.some((m) => m.chatId === id))) {
      const options = { ...PLAIN, buttons: buttonsOf(current) };
      const messageId = await telegram.sendMessage(chatId, current.text, options);
      messages = [...messages, { chatId, messageId }];
      await shown.save({ ...current, messages });
    }
  });

/** What Telegram refuses for good, such as an edit of a deleted message, is logged and left. */
async function unlessRefused(send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (err) {
    if (!isRefusedByTelegram(err)) throw err;
    console.warn(`[fugue-reviews] Telegram refused a message: ${errorMessage(err)}`);
  }
}

/** Rewrites the messages without buttons. */
async function rewrite({ telegram }: Desk, review: ShownReview, status: string): Promise<void> {
  const said = decidedText(status, review);
  for (const { chatId, messageId } of review.messages) {
    await unlessRefused(() => telegram.editMessage(chatId, messageId, said, PLAIN));
  }
}

/** The phase is stored before the messages say it, the status after: a failure in between is made up for by the next round. */
const advance = (
  desk: Desk,
  token: ReviewToken,
  next: (current: ShownReview) => Progress | undefined,
): Promise<void> =>
  desk.changing(token, async (current) => {
    const progress = next(current);
    if (progress === undefined) return;
    const { phase, status, ended } = progress;
    const changed = { ...current, phase };
    if (phase !== current.phase) await desk.shown.save(changed);
    if (status !== current.status) await rewrite(desk, changed, status);
    if (ended) await desk.shown.remove(token);
    else if (status !== current.status) await desk.shown.save({ ...changed, status });
  });

/** Says once that a run failed, however many reviews it had and however often a round is repeated. */
async function raise(desk: Desk, alarm: string, reviews: readonly ShownReview[]): Promise<void> {
  if (reviews.some(({ alarmed }) => alarmed)) return;
  for (const chatId of desk.chatIds) {
    await unlessRefused(() => desk.telegram.sendMessage(chatId, alarm, PLAIN));
  }
  for (const { token } of reviews) {
    await desk.changing(token, (current) => desk.shown.save({ ...current, alarmed: true }));
  }
}

// ─── A round ──────────────────────────────────────────────────────────────────

/** Stored before it is sent: a stop in between sends it twice, never not at all, and both have working buttons. */
async function claim(
  { fugue, shown, problems, newToken, timeZone }: Desk,
  listed: OpenReview,
  known: readonly ShownReview[],
): Promise<void> {
  const read = await fugue.review(listed.runId);
  if (!read.ok) return problems.report(subjectOf(listed), describeFugueFailure(read.error));
  const review = read.value;
  if (review === null || known.some(({ opening }) => opening === review.opening)) return;
  await shown.save({
    token: newToken(),
    runId: review.runId,
    dagId: review.dagId,
    nodeId: review.nodeId,
    opening: review.opening,
    ...reviewText(review, listed.openUntil, timeZone),
    phase: 'waiting',
    status: null,
    alarmed: false,
    messages: [],
  });
  problems.clear(subjectOf(listed));
}

type FollowedRun = {
  readonly runId: string;
  readonly reviews: readonly ShownReview[];
  readonly hasNewReview: boolean;
};

/** Asks once for a run how it went, and says it on every message about it. */
async function follow(desk: Desk, followed: FollowedRun): Promise<void> {
  const { runId, reviews, hasNewReview } = followed;
  const run = await desk.fugue.run(runId);
  if (!run.ok) return desk.problems.report(subjectOf(followed), describeFugueFailure(run.error));
  const next = (review: ShownReview) => progressOf(review, run.value, hasNewReview);
  const alarm = reviews.map((review) => next(review)?.alarm).find((said) => said !== undefined);
  if (alarm !== undefined) await raise(desk, alarm, reviews);
  for (const { token } of reviews) await advance(desk, token, next);
  desk.problems.clear(subjectOf(followed));
}

/** One review or run that fails must not hold up the others. */
async function each<T extends { readonly runId: string }>(
  { problems }: Desk,
  items: readonly T[],
  act: (item: T) => Promise<void>,
): Promise<void> {
  for (const item of items) {
    try {
      await act(item);
    } catch (err) {
      problems.report(subjectOf(item), errorMessage(err));
    }
  }
}

async function round(desk: Desk): Promise<void> {
  const { fugue, shown, problems } = desk;
  const listed = await fugue.openReviews();
  if (!listed.ok) return problems.report('the list', describeFugueFailure(listed.error));
  problems.clear('the list');
  const open = listed.value;

  const before = await shown.all();
  const fresh = open.filter(({ opening }) => !before.some((known) => known.opening === opening));
  await each(desk, fresh, (review) => claim(desk, review, before));

  const now = await shown.all();
  await each(desk, now, ({ token }) => deliver(desk, token));

  const left = now.filter(
    ({ phase, opening }) =>
      phase !== 'waiting' || !open.some((review) => review.opening === opening),
  );
  const followed = [...Map.groupBy(left, ({ runId }) => runId)].map(([runId, reviews]) => ({
    runId,
    reviews,
    hasNewReview: open.some((review) => review.runId === runId),
  }));
  await each(desk, followed, (run) => follow(desk, run));
}

// ─── A press ──────────────────────────────────────────────────────────────────

async function decide(desk: Desk, token: ReviewToken, decision: Decision): Promise<string> {
  const review = await desk.shown.find(token);
  if (review === null || review.phase !== 'waiting') return REVIEW_OVER;
  const answer = await desk.fugue.decide(review, decision);
  if (!answer.ok) {
    desk.problems.report(subjectOf(review), describeFugueFailure(answer.error));
    return NO_ANSWER;
  }
  if (answer.value === 'over') return REVIEW_OVER;
  const { phase, toast } = DECIDED[decision];
  try {
    await advance(desk, token, (now) => progressOf({ ...now, phase }, { kind: 'going' }, false));
  } catch (err) {
    // Fugue has the decision, so that is what the press is answered; the next round mends the message.
    desk.problems.report(subjectOf(review), errorMessage(err));
  }
  return toast;
}

async function showAll(desk: Desk, chatId: number, token: ReviewToken): Promise<string> {
  const { fugue, shown, telegram, problems } = desk;
  const review = await shown.find(token);
  if (review === null) return REVIEW_OVER;
  const read = await fugue.review(review.runId);
  if (!read.ok) {
    problems.report(subjectOf(review), describeFugueFailure(read.error));
    return NOT_SHOWN;
  }
  if (read.value?.opening !== review.opening) return REVIEW_OVER;
  const chunks = splitMessage(outputText(read.value.output));
  await telegram.sendChunkedMessage(chatId, chunks.slice(0, MAX_OUTPUT_MESSAGES), PLAIN);
  if (chunks.length <= MAX_OUTPUT_MESSAGES) return ALL_SHOWN;
  const where = `GET /runs/${review.runId}/review`;
  await telegram.sendMessage(chatId, `⚠️ There is more. Fugue has all of it: ${where}`, PLAIN);
  return NOT_ALL_SHOWN;
}

async function press(desk: Desk, chatId: number, data: string): Promise<string | undefined> {
  const pressed = parseReviewPress(data);
  if (pressed === null) return undefined;
  const { action, token } = pressed;
  try {
    return await match(action)
      .with('show', () => showAll(desk, chatId, token))
      .with('approve', 'reject', (decision) => decide(desk, token, decision))
      .exhaustive();
  } catch (err) {
    desk.problems.report(`the button “${action}”`, errorMessage(err));
    return NO_ANSWER;
  }
}

export function createFugueReviews(deps: FugueReviewsDeps): FugueReviews {
  const desk = openDesk(deps);
  return {
    round: () => round(desk),
    press: (chatId, data) => press(desk, chatId, data),
  };
}
