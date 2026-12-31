// ─── Fugue Reviews ────────────────────────────────────────────────────────────
//
// A Fugue run can stop at a gate until somebody approves its output. Reclaw shows
// such a review in the chat and sends the answer back (ADR 0027). This module is
// the pure part: what Fugue answers, what the message says, and what it says next.

import { match } from 'ts-pattern';
import { z } from 'zod';
import type { Result } from './types.js';

// ─── The host ─────────────────────────────────────────────────────────────────

const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** The origin of a Fugue host. The token goes with every request, so only loopback may be http. */
const fugueOriginSchema = z
  .string()
  .transform((raw, ctx) => {
    const url = URL.canParse(raw) ? new URL(raw) : undefined;
    const isSafe =
      url?.protocol === 'https:' ||
      (url?.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname));
    if (url !== undefined && isSafe && url.href === `${url.origin}/`) return url.origin;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'FUGUE_URL must be https://host or, on this machine, http://localhost:port, without a path',
    });
    return z.NEVER;
  })
  .brand<'FugueOrigin'>();

/** Where the Fugue host is, and the token of the team whose reviews are shown. */
export const fugueAccessSchema = z.object({ url: fugueOriginSchema, token: z.string().min(1) });
export type FugueAccess = Readonly<z.infer<typeof fugueAccessSchema>>;

// ─── What Fugue answers ───────────────────────────────────────────────────────

const text = z.string().min(1);

/** A review that waits, as Fugue lists it: without the output. */
export const openReviewSchema = z.object({
  runId: text,
  /** Names this review: a run that is sent back to its gate gets another one. */
  opening: text,
  openUntil: z.number(),
});
export type OpenReview = z.infer<typeof openReviewSchema>;

/** A review with the whole output it is about. */
export const reviewSchema = z.object({
  runId: text,
  dagId: text,
  nodeId: text,
  opening: text,
  prompt: text,
  /** Who the run's next step acts as, in words. */
  actsAs: text,
  output: z.unknown(),
});
export type Review = z.infer<typeof reviewSchema>;

export type RunState =
  | { readonly kind: 'going' }
  | { readonly kind: 'at-a-review' }
  | { readonly kind: 'needs-its-initiator' }
  | { readonly kind: 'completed' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'failed'; readonly message: string }
  /** Fugue does not know the run: it forgets one some time after it ended. */
  | { readonly kind: 'unknown' };

const runFailureSchema = z.object({ kind: text, message: z.string().optional() });

const failureState = ({ kind, message }: z.infer<typeof runFailureSchema>): RunState =>
  match(kind)
    .returnType<RunState>()
    .with('rejected', () => ({ kind: 'rejected' }))
    .with('review-expired', () => ({ kind: 'expired' }))
    .otherwise(() => ({ kind: 'failed', message: message || kind }));

/** A run's status. One that Fugue adds later counts as going on. */
export const runStateSchema = z
  .object({ status: text, error: runFailureSchema.optional() })
  .transform(({ status, error }) =>
    match(status)
      .returnType<RunState>()
      .with('completed', () => ({ kind: 'completed' }))
      .with('failed', () => failureState(error ?? { kind: 'failed' }))
      .with('suspended', () => ({ kind: 'at-a-review' }))
      .with('awaiting-reauthorization', () => ({ kind: 'needs-its-initiator' }))
      .otherwise(() => ({ kind: 'going' })),
  );

export type FugueFailure =
  | { readonly kind: 'unreachable'; readonly detail: string }
  | { readonly kind: 'refused'; readonly status: number; readonly detail: string };

export const describeFugueFailure = (failure: FugueFailure): string =>
  match(failure)
    .with({ kind: 'unreachable' }, ({ detail }) => `Fugue cannot be reached: ${detail}`)
    .with({ kind: 'refused' }, ({ status, detail }) => `Fugue answered ${status}: ${detail}`)
    .exhaustive();

export type Decision =
  | { readonly kind: 'approve' }
  /** `reason`: what the user wrote; null when they did not say. */
  | { readonly kind: 'reject'; readonly reason: string | null };

/** Fugue, as the holder of one team's token reaches it. */
export type Fugue = {
  readonly openReviews: () => Promise<Result<readonly OpenReview[], FugueFailure>>;
  /** The review the run waits at now; `null` when it waits at none. */
  readonly review: (runId: string) => Promise<Result<Review | null, FugueFailure>>;
  readonly run: (runId: string) => Promise<Result<RunState, FugueFailure>>;
  /** `over`: the review was decided or closed before, and nothing was decided now. */
  readonly decide: (
    review: Pick<Review, 'runId' | 'nodeId' | 'opening'>,
    decision: Decision,
  ) => Promise<Result<'taken' | 'over', FugueFailure>>;
};

// ─── Buttons ──────────────────────────────────────────────────────────────────

/** Names a shown review in its buttons. The run and opening would not fit in Telegram's 64 bytes. */
export type ReviewToken = string & { readonly __brand: 'ReviewToken' };

const TOKEN = /^[A-Za-z0-9_-]{16}$/;

const reviewTokenSchema = z
  .string()
  .regex(TOKEN)
  .transform((raw) => raw as ReviewToken);

/** A token from 12 random bytes in base64url; the caller supplies the randomness. */
export function reviewTokenFrom(random: string): ReviewToken {
  return reviewTokenSchema.parse(random);
}

const reviewActionSchema = z.enum([
  'approve',
  /** Asks why, and decides nothing. */
  'reject',
  /** Rejects without a reason. A button of its own, so that a second tap on Reject does not do it. */
  'just-reject',
  'show',
]);
export type ReviewAction = z.infer<typeof reviewActionSchema>;
export type ReviewPress = { readonly action: ReviewAction; readonly token: ReviewToken };

const pressSchema = z.tuple([z.literal('fugue'), reviewActionSchema, reviewTokenSchema]);

export const reviewCallbackData = (action: ReviewAction, token: ReviewToken): string =>
  `fugue:${action}:${token}`;

/** The press a review button sends; null for any other button. */
export function parseReviewPress(data: string): ReviewPress | null {
  const parsed = pressSchema.safeParse(data.split(':'));
  // unread-failure: other features have buttons too
  return parsed.success ? { action: parsed.data[1], token: parsed.data[2] } : null;
}

// ─── A reply ──────────────────────────────────────────────────────────────────

/** What the first press of Reject in a chat sends. */
export const WHY_QUESTION =
  'What has to change? Write it here: that rejects the review. Whoever can read the run in Fugue can read it.\n' +
  'To reject it without a reason, press ❌ Just reject on the review.';

type ReplyMeaning =
  /** A command to reclaw, whatever it replies to. */
  | { readonly kind: 'command' }
  /** Taken for a reason it would do the opposite of what was meant, and words never approve. */
  | { readonly kind: 'yes' }
  | { readonly kind: 'reject'; readonly reason: string };

/** A text of these words alone says yes. */
export const YES_WORDS: ReadonlySet<string> = new Set([
  ...['yes', 'y', 'yep', 'yeah', 'ja', 'ok', 'okay', 'sure', 'fine', 'go', 'ahead', 'do', 'it'],
  ...['approve', 'approved', 'merge', 'ship', 'lgtm', 'looks', 'good', 'please', '👍', '✅'],
]);

/** What a text means that replies to a review, or to the question why it is rejected. */
export function replyMeaning(said: string): ReplyMeaning {
  const reason = said.trim();
  if (reason.startsWith('/')) return { kind: 'command' };
  const words = reason
    .toLowerCase()
    // A skin tone, and the mark that asks for the coloured form of a sign.
    .replace(/\p{Emoji_Modifier}|\uFE0F/gu, '')
    .replace(/\p{Extended_Pictographic}/gu, ' $& ')
    .split(/[\s.,!]+/)
    .filter((word) => word !== '');
  const isYes = words.length > 0 && words.every((word) => YES_WORDS.has(word));
  return isYes ? { kind: 'yes' } : { kind: 'reject', reason };
}

// ─── The shown review ─────────────────────────────────────────────────────────

const placeSchema = z.object({ chatId: z.number().int(), messageId: z.number().int() }).readonly();

const decidedPhaseSchema = z.enum(['approved', 'rejected', 'decided']);
/** `approved` and `rejected`: with a button here. `decided`: somehow else, and reclaw does not know which way. */
type DecidedPhase = z.infer<typeof decidedPhaseSchema>;

const stateSchema = z.union([
  /** Nobody has decided, as far as reclaw knows. The messages have buttons. */
  z
    .object({ phase: z.literal('waiting') })
    .readonly(),
  /** `said`: what the messages say about it; null until they do. */
  z
    .object({ phase: decidedPhaseSchema, said: z.string().nullable() })
    .readonly(),
]);

const shownReviewSchema = z
  .object({
    token: reviewTokenSchema,
    runId: text,
    dagId: text,
    nodeId: text,
    opening: text,
    text,
    /** Whether the text has the whole output, so there is no more to show. */
    whole: z.boolean(),
    state: stateSchema,
    /** `messageId` is null for a chat that refused the message, such as one that blocked the bot. */
    messages: z
      .array(
        z.object({ chatId: z.number().int(), messageId: z.number().int().nullable() }).readonly(),
      )
      .readonly(),
    /** Where it was asked why the review is rejected. One stored before there were such questions has none. */
    questions: z.array(placeSchema).readonly().default([]),
    /** The messages that “Show all” sent. One stored before they were kept has none. */
    outputs: z.array(placeSchema).readonly().default([]),
    /** The chats that were already told that the run failed. */
    alarmed: z.array(z.number().int()).readonly(),
  })
  .readonly();

/** A review reclaw shows, from before its first message until its run has ended. */
export type ShownReview = z.infer<typeof shownReviewSchema>;

export const serializeShownReview = (review: ShownReview): string => JSON.stringify(review);

/** A stored review; null when it is not one this version wrote. */
export function parseShownReview(raw: unknown): ShownReview | null {
  const parsed = shownReviewSchema.safeParse(raw);
  // unread-failure: `all` of the store reports and drops it, and to `find` it is not there
  return parsed.success ? parsed.data : null;
}

/** Whether it was asked in this chat why the review is rejected. */
export const isAskedIn = ({ questions }: Pick<ShownReview, 'questions'>, chatId: number): boolean =>
  questions.some((question) => question.chatId === chatId);

/** Whether the message shows the review or its output, or asks why it is rejected. */
const isAbout = (
  { messages, questions, outputs }: ShownReview,
  chatId: number,
  messageId: number,
): boolean =>
  [...messages, ...questions, ...outputs].some(
    (one) => one.chatId === chatId && one.messageId === messageId,
  );

const REVIEW_TITLE = '📋 Review: ';

/** Whether the text is that of a review, with or without a status above it, or of the question about one. */
const isFromHere = (text: string | undefined): boolean =>
  text !== undefined &&
  (text === WHY_QUESTION || text.startsWith(REVIEW_TITLE) || text.includes(`\n\n${REVIEW_TITLE}`));

export type ReplyPlan =
  /** A command, or a reply to something else: for the agents. */
  | { readonly kind: 'pass-on' }
  /** It is about a review of which nothing is stored any more. */
  | { readonly kind: 'forgotten' }
  | { readonly kind: 'over' }
  | { readonly kind: 'yes' }
  | { readonly kind: 'reject'; readonly token: ReviewToken; readonly reason: string };

/** What to do about a text that replies to the message `to`. A late reason is not passed on: an agent would take it for an order. */
export function planReply(
  shown: readonly ShownReview[],
  chatId: number,
  to: { readonly messageId: number; readonly text: string | undefined },
  said: string,
): ReplyPlan {
  const meaning = replyMeaning(said);
  if (meaning.kind === 'command') return { kind: 'pass-on' };
  const review = shown.find((one) => isAbout(one, chatId, to.messageId));
  if (review === undefined) return { kind: isFromHere(to.text) ? 'forgotten' : 'pass-on' };
  if (review.state.phase !== 'waiting') return { kind: 'over' };
  return meaning.kind === 'yes' ? meaning : { ...meaning, token: review.token };
}

/** Where the shown reviews are kept, so a restart does not forget one. */
export type ShownReviews = {
  readonly all: () => Promise<readonly ShownReview[]>;
  readonly find: (token: ReviewToken) => Promise<ShownReview | null>;
  readonly save: (review: ShownReview) => Promise<void>;
  readonly remove: (token: ReviewToken) => Promise<void>;
};

// ─── The message ──────────────────────────────────────────────────────────────

const TELEGRAM_MAX_LENGTH = 4096;
const MAX_FAILURE_LENGTH = 500;
/** Kept free for what the message later says about the decision. */
const STATUS_ROOM = 700;
const MAX_TEXT_LENGTH = TELEGRAM_MAX_LENGTH - STATUS_ROOM;
const MAX_PROMPT_LENGTH = 1_000;
const MAX_NAME_LENGTH = 200;

/** At most `max` characters, never half of a surrogate pair. */
function cut(long: string, max: number): string {
  if (long.length <= max) return long;
  const start = long.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(start) ? start.slice(0, -1) : start;
}

export const outputText = (output: unknown): string =>
  typeof output === 'string' ? output : (JSON.stringify(output, null, 2) ?? '');

/**
 * What the message says. The output comes last, under everything reclaw says about
 * it: whatever it contains, it cannot pass for the prompt or hide that it was cut.
 */
export function reviewText(
  review: Review,
  openUntil: number,
  timeZone: string,
): Pick<ShownReview, 'text' | 'whole'> {
  const until = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(openUntil);
  const about = [
    `${REVIEW_TITLE}${cut(review.dagId, MAX_NAME_LENGTH)}`,
    cut(review.prompt, MAX_PROMPT_LENGTH),
    '',
    `The next step acts as: ${cut(review.actsAs, MAX_NAME_LENGTH)}`,
    `Open until: ${until}`,
    `Run: ${cut(review.runId, MAX_NAME_LENGTH)}`,
    '',
    '',
  ].join('\n');
  const output = outputText(review.output);
  const all = `${about}Output:\n${output}`;
  if (all.length <= MAX_TEXT_LENGTH) return { text: all, whole: true };
  const label = `⚠️ Only the start of the output (${output.length} characters). Press “Show all” for the rest.\n`;
  return {
    text: `${about}${label}${cut(output, MAX_TEXT_LENGTH - about.length - label.length)}`,
    whole: false,
  };
}

/** What the message says once it has a status, and with it no buttons. */
export const decidedText = (status: string, shown: Pick<ShownReview, 'text'>): string =>
  `${status}\n\n${shown.text}`;

// ─── What comes next ──────────────────────────────────────────────────────────

export type FollowedRun = {
  readonly runId: string;
  readonly reviews: readonly ShownReview[];
  /** The run waits at another review, so those that waited before were decided. */
  readonly hasNewReview: boolean;
};

/**
 * What a round does about the list it got: `fresh` reviews are to be shown, and
 * `followed` runs asked how they are. A list says nothing about a review that was
 * stored after it, so `shown` is what was stored before this round stored any.
 */
export function planRound(
  listed: readonly OpenReview[],
  shown: readonly ShownReview[],
): { readonly fresh: readonly OpenReview[]; readonly followed: readonly FollowedRun[] } {
  const isListed = (review: ShownReview): boolean =>
    listed.some(({ opening }) => opening === review.opening);
  const left = shown.filter((review) => review.state.phase !== 'waiting' || !isListed(review));
  return {
    fresh: listed.filter(({ opening }) => !shown.some((known) => known.opening === opening)),
    followed: [...Map.groupBy(left, ({ runId }) => runId)].map(([runId, reviews]) => ({
      runId,
      reviews,
      hasNewReview: listed.some((review) => review.runId === runId),
    })),
  };
}

export type Progress =
  | { readonly kind: 'goes-on'; readonly phase: DecidedPhase; readonly status: string }
  /** There is nothing left to follow. */
  | {
      readonly kind: 'ended';
      readonly status: string;
      /** Worth a message of its own: an edited one notifies nobody. */
      readonly alarm?: string;
    };

const SAID: Readonly<Record<DecidedPhase, string>> = {
  approved: '✅ Approved.',
  rejected: '❌ Rejected.',
  decided: 'Decided.',
};

/**
 * What the messages of a followed review say now. `undefined`: not known yet, ask
 * again. That is a run which still waits at a review while nobody decided this one:
 * its time is up, and Fugue is about to end it.
 *
 * Only a button pressed here says which way this review went. How the run ended does
 * not: it can have been sent back and decided again.
 */
export function progressOf(
  { state, dagId, runId }: Pick<ShownReview, 'state' | 'dagId' | 'runId'>,
  run: RunState,
  hasNewReview: boolean,
): Progress | undefined {
  const waits = state.phase === 'waiting';
  const phase = waits ? 'decided' : state.phase;
  const said = SAID[phase];
  const goesOn = (more: string): Progress => ({
    kind: 'goes-on',
    phase,
    status: `${said} ${more}`,
  });
  const ended = (status: string): Progress => ({ kind: 'ended', status });

  return match(run)
    .returnType<Progress | undefined>()
    .with({ kind: 'going' }, () => goesOn('The run goes on.'))
    .with({ kind: 'at-a-review' }, () =>
      waits && !hasNewReview ? undefined : goesOn('The run goes on.'),
    )
    .with({ kind: 'needs-its-initiator' }, () =>
      goesOn('The run waits for whoever started it to sign in again.'),
    )
    .with({ kind: 'completed' }, () => ended(`${said} The run has finished.`))
    .with({ kind: 'rejected' }, () =>
      ended(
        match(phase)
          .with('rejected', () => `${said} The run has ended.`)
          .with('approved', () => `${said} The run was rejected at a later review.`)
          .with('decided', () => '❌ The run was rejected.')
          .exhaustive(),
      ),
    )
    .with({ kind: 'expired' }, () =>
      ended(
        waits
          ? '⌛ The run has ended: nobody decided in time.'
          : `${said} Nobody decided a later review in time.`,
      ),
    )
    .with({ kind: 'failed' }, ({ message }) => {
      const why = cut(message, MAX_FAILURE_LENGTH);
      return {
        kind: 'ended',
        status: `⚠️ ${waits ? '' : `${said} `}The run failed: ${why}`,
        alarm: `⚠️ ${cut(dagId, MAX_NAME_LENGTH)} failed after its review: ${why}\nRun: ${cut(runId, MAX_NAME_LENGTH)}`,
      };
    })
    .with({ kind: 'unknown' }, () =>
      ended(`${waits ? '' : `${said} `}Fugue no longer knows this run.`),
    )
    .exhaustive();
}
