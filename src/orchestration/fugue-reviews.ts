// ─── Fugue Reviews ────────────────────────────────────────────────────────────
//
// Shows the reviews Fugue has open in the chat, sends the decisions back, and keeps
// each message true until its run has ended (ADR 0027). Fugue calls nobody: every
// round asks it, so a round that failed is made up for by the next one.

import { match } from 'ts-pattern';
import { type AsyncMutex, createAsyncMutex } from '../core/async-mutex.js';
import { errorMessage } from '../core/error-message.js';
import {
  type Decision,
  type FollowedRun,
  type Fugue,
  type FugueFailure,
  type OpenReview,
  type Progress,
  type ReviewAction,
  type ReviewToken,
  type ShownReview,
  type ShownReviews,
  WHY_QUESTION,
  decidedText,
  describeFugueFailure,
  isAskedIn,
  outputText,
  parseReviewPress,
  planReply,
  planRound,
  progressOf,
  reviewCallbackData,
  reviewText,
} from '../core/fugue-review.js';
import { splitMessage } from '../core/message-splitter.js';
import type { ReplyHandler } from '../infra/telegram-ingress.js';
import {
  type InlineButton,
  type TelegramSender,
  isRefusedByTelegram,
} from '../infra/telegram-send.js';

export const REVIEW_OVER = 'This review is over. Nothing was decided now.';

/** How a decision is given, and so how to give it once more. */
type Way = 'press' | 'reply';
const AGAIN: Readonly<Record<Way, string>> = {
  press: 'Please press again: it counts once.',
  // Sent again as a message of its own, it would go to an agent.
  reply: 'Please reply to that message once more: it counts once.',
};
/** The decision may have arrived all the same. Fugue takes one for each review, so giving it again is safe. */
export const noAnswer = (way: Way): string => `No good answer from Fugue. ${AGAIN[way]}`;
export const refusedBy = (status: number, way: Way): string =>
  `Fugue refused it (${status}). Another ${way} will not help.`;
export const notWorked = (way: Way): string => `That did not work. ${AGAIN[way]}`;

export const SAY_WHY = 'Reply with what has to change.';
export const REJECTED_WITH_REASON = '❌ Rejected, with what you wrote as the reason.';
export const PRESS_APPROVE =
  'Nothing was decided: words cannot approve. Press ✅ Approve on the review.';
/** A stop between a send and its save leaves a message that nobody knows, about a review that still waits. */
export const NOT_KNOWN =
  'Nothing was decided now: the review is over, or this message of it was lost. If the review still has its buttons, press one.';

export const ALL_SHOWN = 'That is the whole output.';
export const NOT_ALL_SHOWN = 'That is not the whole output: it is too long for the chat.';
export const NOT_SHOWN = 'The output could not be shown. Please press again.';

/** An output that is longer still is not sent to the chat in full. */
const MAX_OUTPUT_MESSAGES = 20;

const DECIDED = {
  approve: { phase: 'approved', said: 'Approved.' },
  reject: { phase: 'rejected', said: 'Rejected.' },
} as const satisfies Readonly<Record<Decision['kind'], { phase: string; said: string }>>;

const WHY_PLACEHOLDER = 'What has to change';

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
  /**
   * Rejects a review for the reason in a text that replies to it, or to the question why;
   * a yes decides nothing. Answers what to tell the user, also about a review that is over;
   * undefined for a command and for a reply to any other message.
   */
  readonly reply: ReplyHandler;
};

const buttonsOf = (review: ShownReview, chatId: number): readonly InlineButton[] => {
  const button = (text: string, action: ReviewAction): InlineButton => ({
    text,
    callbackData: reviewCallbackData(action, review.token),
  });
  return [
    button('✅ Approve', 'approve'),
    isAskedIn(review, chatId)
      ? button('❌ Just reject', 'just-reject')
      : button('❌ Reject', 'reject'),
    ...(review.whole ? [] : [button('📄 Show all', 'show')]),
  ];
};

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
  /** Changes one stored review as it is now: a press and a round can meet at the same one. Undefined when it is not stored. */
  readonly changing: <T>(
    token: ReviewToken,
    change: (current: ShownReview) => Promise<T>,
  ) => Promise<T | undefined>;
  /** Forgets a review whose run has ended. */
  readonly close: (token: ReviewToken) => Promise<void>;
};

function openDesk(deps: FugueReviewsDeps): Desk {
  const locks = new Map<ReviewToken, AsyncMutex>();
  const lockOf = (token: ReviewToken): AsyncMutex => {
    const lock = locks.get(token) ?? createAsyncMutex();
    locks.set(token, lock);
    return lock;
  };
  return {
    ...deps,
    problems: createProblemLog(),
    changing: async (token, change) => {
      const release = await lockOf(token).acquire();
      try {
        const current = await deps.shown.find(token);
        return current === null ? undefined : await change(current);
      } finally {
        release();
      }
    },
    close: async (token) => {
      await deps.shown.remove(token);
      locks.delete(token);
    },
  };
}

// ─── The messages ─────────────────────────────────────────────────────────────

/** What Telegram refuses for good, such as an edit of a deleted message, is logged and null. */
async function unlessRefused<T>(send: () => Promise<T>): Promise<T | null> {
  try {
    return await send();
  } catch (err) {
    if (!isRefusedByTelegram(err)) throw err;
    console.warn(`[fugue-reviews] Telegram refused a message: ${errorMessage(err)}`);
    return null;
  }
}

/** One chat that fails must not hold up the others. Answers whether none did; the next round tries those again. */
async function inEachChat<T extends { readonly chatId: number }>(
  { problems }: Desk,
  chats: readonly T[],
  act: (chat: T) => Promise<void>,
): Promise<boolean> {
  let allDone = true;
  for (const chat of chats) {
    const subject = `chat ${chat.chatId}`;
    try {
      await act(chat);
      problems.clear(subject);
    } catch (err) {
      problems.report(subject, errorMessage(err));
      allDone = false;
    }
  }
  return allDone;
}

const chatsBut = ({ chatIds }: Desk, done: readonly number[]) =>
  chatIds.filter((chatId) => !done.includes(chatId)).map((chatId) => ({ chatId }));

/**
 * Sends a waiting review to each chat that has no message of it yet. A stop between a
 * send and its save sends that message again; the first copy is then never edited.
 */
const deliver = (desk: Desk, token: ReviewToken): Promise<void> =>
  desk.changing(token, async (current) => {
    if (current.state.phase !== 'waiting') return;
    let { messages } = current;
    const missing = chatsBut(
      desk,
      messages.map(({ chatId }) => chatId),
    );
    await inEachChat(desk, missing, async ({ chatId }) => {
      const options = { ...PLAIN, buttons: buttonsOf(current, chatId) };
      const messageId = await unlessRefused(() =>
        desk.telegram.sendMessage(chatId, current.text, options),
      );
      messages = [...messages, { chatId, messageId }];
      await desk.shown.save({ ...current, messages });
    });
  });

/** Rewrites the messages without buttons. Answers whether all of them say it now. */
const rewrite = (desk: Desk, review: ShownReview, status: string): Promise<boolean> =>
  inEachChat(desk, review.messages, async ({ chatId, messageId }) => {
    if (messageId === null) return;
    const said = decidedText(status, review);
    await unlessRefused(() => desk.telegram.editMessage(chatId, messageId, said, PLAIN));
  });

/**
 * Makes the messages say what is next. A decision is stored before they say it and
 * marked as said after, so the next round makes up for a failure in between. An end is
 * not stored: until all messages say it, the next round finds it again.
 */
const advance = (
  desk: Desk,
  token: ReviewToken,
  next: (current: ShownReview) => Progress | undefined,
): Promise<void> =>
  desk.changing(token, async (current) => {
    const progress = next(current);
    if (progress === undefined) return;
    if (progress.kind === 'ended') {
      if (await rewrite(desk, current, progress.status)) await desk.close(token);
      return;
    }
    const { phase, status } = progress;
    const { state } = current;
    if (state.phase !== phase) {
      await desk.shown.save({ ...current, state: { phase, said: null } });
    } else if (state.said === status) return;
    if (await rewrite(desk, current, status)) {
      await desk.shown.save({ ...current, state: { phase, said: status } });
    }
  });

/**
 * Tells each chat that a run failed, however many reviews it had. Answers whether all
 * were told. Only a stop between a send and its save tells a chat twice.
 */
const raise = (desk: Desk, alarm: string, reviews: readonly ShownReview[]): Promise<boolean> => {
  const missing = chatsBut(
    desk,
    reviews.flatMap(({ alarmed }) => alarmed),
  );
  return inEachChat(desk, missing, async ({ chatId }) => {
    await unlessRefused(() => desk.telegram.sendMessage(chatId, alarm, PLAIN));
    for (const { token } of reviews) {
      await desk.changing(token, (current) =>
        desk.shown.save({ ...current, alarmed: [...current.alarmed, chatId] }),
      );
    }
  });
};

// ─── A round ──────────────────────────────────────────────────────────────────

/** Stores a review that is to be shown. It is stored before it is sent, so a stop in between loses none. */
async function claim(
  { fugue, shown, problems, newToken, timeZone }: Desk,
  listed: OpenReview,
): Promise<void> {
  const subject = `the review of run ${listed.runId}`;
  const read = await fugue.review(listed.runId);
  if (!read.ok) return problems.report(subject, describeFugueFailure(read.error));
  problems.clear(subject);
  const review = read.value;
  // Another opening is newer than the list. The next round gets it, with its own deadline.
  if (review?.opening !== listed.opening) return;
  await shown.save({
    token: newToken(),
    runId: review.runId,
    dagId: review.dagId,
    nodeId: review.nodeId,
    opening: review.opening,
    ...reviewText(review, listed.openUntil, timeZone),
    state: { phase: 'waiting' },
    messages: [],
    questions: [],
    outputs: [],
    alarmed: [],
  });
}

/** Asks once for a run how it is, and says it on every message about it. */
async function follow(desk: Desk, { runId, reviews, hasNewReview }: FollowedRun): Promise<void> {
  const subject = `run ${runId}`;
  const run = await desk.fugue.run(runId);
  if (!run.ok) return desk.problems.report(subject, describeFugueFailure(run.error));
  desk.problems.clear(subject);
  const next = (review: ShownReview) => progressOf(review, run.value, hasNewReview);
  const alarms = reviews.flatMap((review) => {
    const progress = next(review);
    return progress?.kind === 'ended' && progress.alarm !== undefined ? [progress.alarm] : [];
  });
  const [alarm] = alarms;
  // The review is closed below, so whoever was not told yet has to be told first.
  if (alarm !== undefined && !(await raise(desk, alarm, reviews))) return;
  for (const { token } of reviews) await advance(desk, token, next);
}

/** One review or run that fails must not hold up the others. */
async function each<T extends { readonly runId: string }>(
  { problems }: Desk,
  what: string,
  items: readonly T[],
  act: (item: T) => Promise<void>,
): Promise<void> {
  for (const item of items) {
    const subject = `${what} run ${item.runId}`;
    try {
      await act(item);
      problems.clear(subject);
    } catch (err) {
      problems.report(subject, errorMessage(err));
    }
  }
}

async function round(desk: Desk): Promise<void> {
  const { fugue, shown, problems } = desk;
  const listed = await fugue.openReviews();
  if (!listed.ok) return problems.report('the list', describeFugueFailure(listed.error));
  problems.clear('the list');

  const { fresh, followed } = planRound(listed.value, await shown.all());
  await each(desk, 'following', followed, (run) => follow(desk, run));
  await each(desk, 'storing a review of', fresh, (review) => claim(desk, review));
  await each(desk, 'showing a review of', await shown.all(), ({ token }) => deliver(desk, token));
}

// ─── A press and a reply ──────────────────────────────────────────────────────

/** Logged each time, unlike a problem of a round: somebody was told to look. */
const logFailed = (what: string, problem: string): void =>
  console.warn(`[fugue-reviews] ${what} did not work: ${problem}`);

/** For what comes after a thing that was done: that is what the user is told, whether or not this works too. */
async function andThen(what: string, act: () => Promise<unknown>): Promise<void> {
  try {
    await act();
  } catch (err) {
    logFailed(what, errorMessage(err));
  }
}

/** A refusal is final. After a 429 or a failure of Fugue itself, another try can work. */
const failedText = (failure: FugueFailure, way: Way): string =>
  failure.kind === 'refused' &&
  failure.status >= 300 &&
  failure.status < 500 &&
  failure.status !== 429
    ? refusedBy(failure.status, way)
    : noAnswer(way);

/** Answers what to tell the user. */
async function decide(
  desk: Desk,
  token: ReviewToken,
  decision: Decision,
  way: Way,
): Promise<string> {
  const review = await desk.shown.find(token);
  if (review === null || review.state.phase !== 'waiting') return REVIEW_OVER;
  const answer = await desk.fugue.decide(review, decision);
  if (!answer.ok) {
    logFailed(`“${decision.kind}” for run ${review.runId}`, describeFugueFailure(answer.error));
    return failedText(answer.error, way);
  }
  if (answer.value === 'over') return REVIEW_OVER;
  const { phase, said } = DECIDED[decision.kind];
  await andThen(`The message about run ${review.runId}`, () =>
    advance(desk, token, (now) =>
      progressOf({ ...now, state: { phase, said: null } }, { kind: 'going' }, false),
    ),
  );
  return decision.kind === 'reject' && decision.reason !== null ? REJECTED_WITH_REASON : said;
}

/**
 * Asks once in a chat why the review is rejected, since Fugue takes no reason after the
 * decision, and puts “Just reject” in the place of Reject. Pressing Reject any number of
 * times decides nothing.
 */
async function askWhy(desk: Desk, chatId: number, token: ReviewToken): Promise<string> {
  const { shown, telegram } = desk;
  const answer = await desk.changing(token, async (current) => {
    if (current.state.phase !== 'waiting') return REVIEW_OVER;
    const about = current.messages.find((message) => message.chatId === chatId)?.messageId ?? null;
    const ask = async (): Promise<ShownReview> => {
      const asks = { about, placeholder: WHY_PLACEHOLDER };
      const messageId = await telegram.sendMessage(chatId, WHY_QUESTION, { ...PLAIN, asks });
      const next = { ...current, questions: [...current.questions, { chatId, messageId }] };
      await shown.save(next);
      return next;
    };
    const asked = isAskedIn(current, chatId) ? current : await ask();
    if (about !== null) {
      const options = { ...PLAIN, buttons: buttonsOf(asked, chatId) };
      await andThen(`The button “Just reject” for run ${current.runId}`, () =>
        telegram.editMessage(chatId, about, current.text, options),
      );
    }
    return SAY_WHY;
  });
  return answer ?? REVIEW_OVER;
}

async function showAll(desk: Desk, chatId: number, token: ReviewToken): Promise<string> {
  const { fugue, shown, telegram } = desk;
  const review = await shown.find(token);
  if (review === null) return REVIEW_OVER;
  const read = await fugue.review(review.runId);
  if (!read.ok) {
    logFailed(`“show” for run ${review.runId}`, describeFugueFailure(read.error));
    return NOT_SHOWN;
  }
  if (read.value?.opening !== review.opening) return REVIEW_OVER;
  const chunks = splitMessage(outputText(read.value.output));
  const isAll = chunks.length <= MAX_OUTPUT_MESSAGES;
  const more = `⚠️ There is more. Fugue has all of it: GET /runs/${review.runId}/review`;
  const sent = await telegram.sendChunkedMessage(
    chatId,
    [...chunks.slice(0, MAX_OUTPUT_MESSAGES), ...(isAll ? [] : [more])],
    PLAIN,
  );
  // A reply to one of them is one to the review.
  await andThen(`Keeping what was shown of run ${review.runId}`, () =>
    desk.changing(token, (current) => {
      const outputs = sent.map((messageId) => ({ chatId, messageId }));
      return shown.save({ ...current, outputs: [...current.outputs, ...outputs] });
    }),
  );
  return isAll ? ALL_SHOWN : NOT_ALL_SHOWN;
}

async function press(desk: Desk, chatId: number, data: string): Promise<string | undefined> {
  const pressed = parseReviewPress(data);
  if (pressed === null) return undefined;
  const { action, token } = pressed;
  try {
    return await match(action)
      .with('show', () => showAll(desk, chatId, token))
      .with('approve', (kind) => decide(desk, token, { kind }, 'press'))
      .with('reject', () => askWhy(desk, chatId, token))
      .with('just-reject', () => decide(desk, token, { kind: 'reject', reason: null }, 'press'))
      .exhaustive();
  } catch (err) {
    logFailed(`“${action}”`, errorMessage(err));
    return action === 'show' ? NOT_SHOWN : notWorked('press');
  }
}

async function rejectFor(desk: Desk, token: ReviewToken, reason: string): Promise<string> {
  try {
    return await decide(desk, token, { kind: 'reject', reason }, 'reply');
  } catch (err) {
    logFailed('A reply to a review', errorMessage(err));
    return notWorked('reply');
  }
}

/** Throws when the stored reviews cannot be read: then nobody knows whose reply it is. */
const replyTo =
  (desk: Desk): ReplyHandler =>
  async (chatId, to, said) =>
    match(planReply(await desk.shown.all(), chatId, to, said))
      .with({ kind: 'pass-on' }, () => undefined)
      .with({ kind: 'forgotten' }, () => NOT_KNOWN)
      .with({ kind: 'over' }, () => REVIEW_OVER)
      .with({ kind: 'yes' }, () => PRESS_APPROVE)
      .with({ kind: 'reject' }, ({ token, reason }) => rejectFor(desk, token, reason))
      .exhaustive();

export function createFugueReviews(deps: FugueReviewsDeps): FugueReviews {
  const desk = openDesk(deps);
  return {
    round: () => round(desk),
    press: (chatId, data) => press(desk, chatId, data),
    reply: replyTo(desk),
  };
}
