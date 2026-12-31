// ─── tmux Desk ────────────────────────────────────────────────────────────────
//
// Shows the chat what runs in this machine's tmux, types what the user writes into an
// agent there (ADR 0033), and gives the user's answer to what one asks (ADR 0036). It
// presses Enter only after it saw what Enter will send or choose, and says what it saw
// afterwards.

import { match } from 'ts-pattern';
import { createAsyncMutex } from '../core/async-mutex.js';
import { errorMessage } from '../core/error-message.js';
import { cut } from '../core/mail-text.js';
import {
  type Answer,
  type Menu,
  type MenuId,
  isSameQuestion,
  rowForReply,
} from '../core/tmux-menu.js';
import {
  type Answered,
  type Pane,
  type PaneRef,
  type SeenPane,
  type Tmux,
  type TmuxFailure,
  type TmuxPress,
  type Told,
  type TypedText,
  answeredNote,
  answersIn,
  askWhatToSay,
  describeTmuxFailure,
  findPane,
  holds,
  inputOf,
  isTextOf,
  isTmuxCommand,
  menuOf,
  overviewPages,
  paneText,
  parseTmuxPress,
  parseTypedText,
  refusalOf,
  seePane,
  tmuxCallbackData,
  tmuxMessage,
  toldNote,
  toldText,
} from '../core/tmux-pane.js';
import {
  NOTHING_WATCHED,
  type Notice,
  type Watch,
  noticeNote,
  told,
  watch,
} from '../core/tmux-watch.js';
import { type Result, err, ok } from '../core/types.js';
import type { ReplyHandler } from '../infra/telegram-ingress.js';
import {
  type InlineButton,
  type MessageOptions,
  type TelegramSender,
  isRefusedByTelegram,
} from '../infra/telegram-send.js';
import type { ButtonPressHandler } from '../infra/telegram.js';

export const ONLY_IN_PRIVATE = 'tmux is shown only in your own chat with me.';
export const NO_PANES = 'tmux has no panes.';
export const PANE_GONE =
  'That pane is gone, or another program was started in its place. /tmux shows what runs now.';
export const WHICH_PANE = 'To whom? Press the number of a pane, and reply to what comes.';
export const NOTHING_TO_TYPE = 'There is nothing in that message that can be typed.';
export const NO_SHELL =
  'Nothing was typed. An agent runs what begins with a ! as a command, without a thought about it.';
export const DID_NOT_WORK = 'That did not work. Look with /tmux before you send it again.';
export const NOT_SHOWN = 'That did not work. Please press again.';
export const SHOWN = 'Here it is.';
export const ANSWERED = 'Answered.';
export const SEE_BELOW = 'See the message.';
export const LOOK_FIRST =
  'What came of it could not be shown. Look with /tmux before you answer again.';
export const WRITE_NOW = 'Write it as a reply.';

const PLACEHOLDER = 'What to say';
const MAX_BUTTON_LENGTH = 40;

/** Nothing on a screen is markup, and no link on it is fetched for a preview. */
const PLAIN = { plain: true, noPreview: true } as const;

/** How often, and how long apart, the screen is looked at after the arrows, a paste and Enter. */
const LOOKS = 25;
const LOOK_MS = 120;
/** The first Enter can choose from a list of completions instead. */
const ENTERS = 2;

type TmuxDeskDeps = {
  readonly tmux: Tmux;
  readonly telegram: Pick<TelegramSender, 'sendMessage'>;
  /** The private chats of the authorized users. A screen is shown in no other. */
  readonly chatIds: readonly number[];
  readonly pause: (ms: number) => Promise<void>;
  readonly now: () => number;
};

export type TmuxDesk = {
  /** Sends the overview of all panes. */
  readonly overview: (chatId: number) => Promise<void>;
  readonly press: ButtonPressHandler;
  /** Types a reply to a message about a pane into that pane; undefined for a reply to any other message. */
  readonly reply: ReplyHandler;
  /** Looks at every agent, and tells the users of one that waits for them. */
  readonly round: () => Promise<void>;
};

/** The log has what failed and where, and never what is on a screen or what the user wrote. */
const logFailed = (what: string, failure: TmuxFailure): void =>
  console.warn(`[tmux] ${what} did not work: ${describeTmuxFailure(failure)}`);

// ─── Looking ──────────────────────────────────────────────────────────────────

async function see(tmux: Tmux, pane: Pane): Promise<SeenPane> {
  const captured = await tmux.capture(pane.id);
  if (captured.ok) return seePane(pane, captured.value);
  logFailed(`Reading pane ${pane.id}`, captured.error);
  return seePane(pane, null);
}

/** The panes there are now; the error is what to tell the user. */
async function panesNow(tmux: Tmux): Promise<Result<readonly Pane[], string>> {
  const panes = await tmux.panes();
  if (panes.ok) return panes;
  logFailed('Listing the panes', panes.error);
  return err(describeTmuxFailure(panes.error));
}

async function paneNow(tmux: Tmux, ref: PaneRef): Promise<Result<Pane, string>> {
  const panes = await panesNow(tmux);
  if (!panes.ok) return panes;
  const pane = findPane(panes.value, ref);
  return pane === undefined ? err(PANE_GONE) : ok(pane);
}

const lookButtons = (ref: PaneRef): readonly InlineButton[] => [
  { text: '🔄 Look again', callbackData: tmuxCallbackData({ kind: 'look', ref }) },
  { text: '🖥 All', callbackData: tmuxCallbackData({ kind: 'all' }) },
];

const buttonsOf = (ref: PaneRef): readonly InlineButton[] => [
  { text: '✏️ Write', callbackData: tmuxCallbackData({ kind: 'write', ref }) },
  ...lookButtons(ref),
];

/** The answers to what the pane asks, or else a button to write to it. */
function buttonsUnder(seen: SeenPane): readonly InlineButton[] {
  const ref: PaneRef = { id: seen.pane.id, pid: seen.pane.pid };
  const menu = menuOf(seen);
  if (menu === null) return buttonsOf(ref);
  const answers = answersIn(seen).map(({ number, label }) => ({
    text: cut(`${number}. ${label}`, MAX_BUTTON_LENGTH),
    callbackData: tmuxCallbackData({ kind: 'answer', ref, number, menu: menu.id }),
  }));
  return [...answers, ...lookButtons(ref)];
}

/** Sends what the pane shows, with `note` above it. */
async function show(
  { telegram }: TmuxDeskDeps,
  chatId: number,
  seen: SeenPane,
  note?: string,
): Promise<void> {
  const options = { ...PLAIN, buttons: buttonsUnder(seen) };
  await telegram.sendMessage(chatId, paneText(seen, note), options);
}

async function showAll({ tmux, telegram }: TmuxDeskDeps, chatId: number): Promise<void> {
  const panes = await panesNow(tmux);
  const say = async (text: string, options?: MessageOptions): Promise<void> => {
    await telegram.sendMessage(chatId, text, { ...PLAIN, ...options });
  };
  if (!panes.ok) return say(panes.error);
  if (panes.value.length === 0) return say(NO_PANES);
  const seen = await Promise.all(panes.value.map((pane) => see(tmux, pane)));
  for (const { text, numbered } of overviewPages(seen)) {
    const buttons = numbered.map(({ number, ref }) => ({
      text: String(number),
      callbackData: tmuxCallbackData({ kind: 'look', ref }),
    }));
    await say(text, { buttons });
  }
}

async function look(deps: TmuxDeskDeps, chatId: number, ref: PaneRef): Promise<string> {
  const pane = await paneNow(deps.tmux, ref);
  if (!pane.ok) return pane.error;
  await show(deps, chatId, await see(deps.tmux, pane.value));
  return SHOWN;
}

async function askForText(
  { tmux, telegram }: TmuxDeskDeps,
  chatId: number,
  ref: PaneRef,
): Promise<string> {
  const pane = await paneNow(tmux, ref);
  if (!pane.ok) return pane.error;
  await telegram.sendMessage(chatId, askWhatToSay(pane.value), {
    ...PLAIN,
    asks: { about: null, placeholder: PLACEHOLDER },
  });
  return WRITE_NOW;
}

// ─── Typing ───────────────────────────────────────────────────────────────────

/** Looks until the pane is as `isSo` wants it, or time is up. Answers the last look, which can have failed. */
async function lookUntil(
  { tmux, pause }: TmuxDeskDeps,
  pane: Pane,
  isSo: (seen: SeenPane) => boolean,
): Promise<SeenPane> {
  let seen = await see(tmux, pane);
  for (let i = 1; i < LOOKS && !isSo(seen); i++) {
    await pause(LOOK_MS);
    seen = await see(tmux, pane);
  }
  return seen;
}

/** Types a text and sends it. Enter is pressed only while the box is seen to hold that text. */
async function tell(deps: TmuxDeskDeps, seen: SeenPane, text: TypedText): Promise<Told> {
  const { tmux } = deps;
  const { pane } = seen;
  const why = refusalOf(seen);
  if (why !== null) return { kind: 'refused', why };
  const pasted = await tmux.paste(pane.id, text);
  if (!pasted.ok) return { kind: 'failed', failure: pasted.error };
  const hasText = (now: SeenPane): boolean => holds(inputOf(now), text);
  if (!hasText(await lookUntil(deps, pane, hasText))) return { kind: 'not-seen' };
  for (let i = 0; i < ENTERS; i++) {
    const pressed = await tmux.pressEnter(pane.id);
    if (!pressed.ok) return { kind: 'failed', failure: pressed.error };
    const after = await lookUntil(deps, pane, (now) => {
      const input = inputOf(now);
      return input !== null && input.kind !== 'draft';
    });
    const left = inputOf(after);
    if (left === null) return { kind: 'not-known' };
    if (left.kind !== 'draft') return { kind: 'sent' };
    if (!hasText(after)) return { kind: 'changed' };
  }
  return { kind: 'not-sent' };
}

// ─── Answering ────────────────────────────────────────────────────────────────

/** An answer that the chat may give, or the user's own words for the row that takes them. */
type Given =
  | { readonly kind: 'offered'; readonly answer: Answer }
  | { readonly kind: 'words'; readonly row: number; readonly text: TypedText };

/**
 * Marks the row of an answer and presses Enter once. Own words are written into the row first. Enter
 * is pressed only while the mark, and the words, are seen there under the same question.
 */
async function answerMenu(
  deps: TmuxDeskDeps,
  pane: Pane,
  menu: Menu,
  given: Given,
): Promise<Answered> {
  const { tmux } = deps;
  const row = given.kind === 'words' ? given.row : given.answer.number;
  const isMarked = (seen: SeenPane): boolean => {
    const now = menuOf(seen);
    return now !== null && isSameQuestion(now, menu) && now.marked === row;
  };
  const moved = await tmux.pressArrows(pane.id, row - menu.marked);
  if (!moved.ok) return { kind: 'failed', failure: moved.error };
  let ready = await lookUntil(deps, pane, isMarked);
  if (!isMarked(ready)) return { kind: 'not-marked' };

  if (given.kind === 'words') {
    const isWritten = (seen: SeenPane): boolean => {
      const now = menuOf(seen);
      const written = now?.kind === 'question' ? (now.ownWords?.written ?? null) : null;
      return isMarked(seen) && written !== null && isTextOf(written, given.text);
    };
    const pasted = await tmux.paste(pane.id, given.text);
    if (!pasted.ok) return { kind: 'failed', failure: pasted.error };
    ready = await lookUntil(deps, pane, isWritten);
    if (!isWritten(ready)) return { kind: 'not-written' };
  }

  const pressed = await tmux.pressEnter(pane.id);
  if (!pressed.ok) return { kind: 'failed', failure: pressed.error };
  const asked = menuOf(ready)?.id;
  const after = await lookUntil(deps, pane, (seen) => isPast(seen, asked) === true);
  const isAnswered = isPast(after, asked);
  if (isAnswered === null) return { kind: 'not-known' };
  return { kind: isAnswered ? 'answered' : 'still-asks' };
}

/** Whether the pane shows something else than that question; null when that cannot be read, as while it is drawn. */
function isPast(seen: SeenPane, asked: MenuId | undefined): boolean | null {
  const input = inputOf(seen);
  if (input === null) return null;
  if (input.kind !== 'closed') return true;
  return input.menu === null ? null : input.menu.id !== asked;
}

/** Tells the user what came of an answer, above what the agent shows after it. */
async function reportAnswer(
  deps: TmuxDeskDeps,
  chatId: number,
  pane: Pane,
  answered: Answered,
  answer: string,
): Promise<void> {
  console.info(`[tmux] An answer for pane ${pane.id}: ${answered.kind}`);
  if (answered.kind === 'failed') logFailed(`Answering in pane ${pane.id}`, answered.failure);
  await show(deps, chatId, await see(deps.tmux, pane), answeredNote(answered, answer));
}

/** Gives the answer of a button, when the pane still asks what the button is about. */
async function giveAnswer(
  deps: TmuxDeskDeps,
  chatId: number,
  ref: PaneRef,
  number: number,
  about: MenuId,
): Promise<string> {
  const pane = await paneNow(deps.tmux, ref);
  if (!pane.ok) return pane.error;
  const seen = await see(deps.tmux, pane.value);
  const menu = menuOf(seen);
  const answer = answersIn(seen).find((one) => one.number === number);
  const answered: Answered =
    menu === null || menu.id !== about || answer === undefined
      ? { kind: 'other-question' }
      : await answerMenu(deps, pane.value, menu, { kind: 'offered', answer });
  await reportAnswer(deps, chatId, pane.value, answered, answer?.label ?? '');
  return answered.kind === 'answered' ? ANSWERED : SEE_BELOW;
}

// ─── Replies ──────────────────────────────────────────────────────────────────

/**
 * Types a reply into the pane, and tells the user what came of it. Under a question, it is the
 * answer in the user's own words, but only when the message that is replied to shows that question.
 */
async function pass(
  deps: TmuxDeskDeps,
  chatId: number,
  ref: PaneRef,
  to: string | undefined,
  said: string,
): Promise<string | null> {
  const text = parseTypedText(said);
  if (!text.ok) return text.error === 'shell' ? NO_SHELL : NOTHING_TO_TYPE;
  const pane = await paneNow(deps.tmux, ref);
  if (!pane.ok) return pane.error;
  const seen = await see(deps.tmux, pane.value);
  const menu = menuOf(seen);
  const row = menu === null || to === undefined ? null : rowForReply(menu, to);
  if (menu !== null && row !== null) {
    const given = { kind: 'words', row, text: text.value } as const;
    const answered = await answerMenu(deps, pane.value, menu, given);
    await reportAnswer(deps, chatId, pane.value, answered, text.value);
    return null;
  }
  const became = await tell(deps, seen, text.value);
  console.info(`[tmux] A message for pane ${ref.id}: ${became.kind}`);
  if (became.kind === 'failed') logFailed(`Typing into pane ${ref.id}`, became.failure);
  if (became.kind === 'refused' && became.why.kind === 'closed') {
    await show(deps, chatId, seen, toldNote(became));
  } else {
    const options = { ...PLAIN, buttons: buttonsOf(ref) };
    await deps.telegram.sendMessage(chatId, toldText(pane.value, became), options);
  }
  return null;
}

// ─── Watching ─────────────────────────────────────────────────────────────────

/** Looks at every agent each time it is called, and tells the users of one that waits for them. */
function createRound(deps: TmuxDeskDeps): TmuxDesk['round'] {
  /** By chat: one that cannot be sent to must not make the others hear of something twice. */
  const watchedFor = new Map<number, Watch>();
  let failedAs = '';
  return async () => {
    const panes = await deps.tmux.panes();
    if (!panes.ok) {
      // Once for each reason: a machine without tmux would fill the log.
      const why = describeTmuxFailure(panes.error);
      if (why !== failedAs) console.warn(`[tmux] The agents are not watched: ${why}`);
      failedAs = why;
      return;
    }
    failedAs = '';
    const seen = await Promise.all(panes.value.map((pane) => see(deps.tmux, pane)));
    const now = deps.now();
    for (const chatId of deps.chatIds) {
      const { watched, notices } = watch(watchedFor.get(chatId) ?? NOTHING_WATCHED, seen, now);
      watchedFor.set(chatId, watched);
      for (const notice of notices) {
        if (!(await notify(deps, chatId, notice))) continue;
        watchedFor.set(chatId, told(watchedFor.get(chatId) ?? watched, notice));
      }
    }
  };
}

/** Sends a notice. Answers whether that is dealt with: one that Telegram refuses would be refused again. */
async function notify(deps: TmuxDeskDeps, chatId: number, notice: Notice): Promise<boolean> {
  const what = `that pane ${notice.seen.pane.id} ${notice.about.kind}`;
  try {
    await show(deps, chatId, notice.seen, noticeNote(notice));
    console.info(`[tmux] Told ${what}`);
    return true;
  } catch (thrown) {
    const isFinal = isRefusedByTelegram(thrown);
    const next = isFinal ? 'It is not tried again' : 'It is tried again';
    console.error(`[tmux] Chat ${chatId} was not told ${what}. ${next}: ${errorMessage(thrown)}`);
    return isFinal;
  }
}

// ─── The desk ─────────────────────────────────────────────────────────────────

type Alone = <T>(type: () => Promise<T>) => Promise<T>;

/** Does what a button says, and gives the answer to the press. */
const act = (
  deps: TmuxDeskDeps,
  chatId: number,
  pressed: TmuxPress,
  alone: Alone,
): Promise<string> =>
  match(pressed)
    .with({ kind: 'all' }, async () => {
      await showAll(deps, chatId);
      return SHOWN;
    })
    .with({ kind: 'look' }, ({ ref }) => look(deps, chatId, ref))
    .with({ kind: 'write' }, ({ ref }) => askForText(deps, chatId, ref))
    .with({ kind: 'answer' }, ({ ref, number, menu }) =>
      alone(() => giveAnswer(deps, chatId, ref, number, menu)),
    )
    .exhaustive();

export function createTmuxDesk(deps: TmuxDeskDeps): TmuxDesk {
  const typing = createAsyncMutex();
  /** Two at once would type into each other's text, or move the mark under each other. */
  const alone: Alone = async (type) => {
    const release = await typing.acquire();
    try {
      return await type();
    } finally {
      release();
    }
  };
  const isPrivate = (chatId: number): boolean => deps.chatIds.includes(chatId);

  return {
    overview: async (chatId) => {
      if (isPrivate(chatId)) return showAll(deps, chatId);
      await deps.telegram.sendMessage(chatId, ONLY_IN_PRIVATE, PLAIN);
    },
    press: async (chatId, data) => {
      const pressed = parseTmuxPress(data);
      if (pressed === null) return undefined;
      if (!isPrivate(chatId)) return ONLY_IN_PRIVATE;
      try {
        return await act(deps, chatId, pressed, alone);
      } catch (thrown) {
        console.error(`[tmux] “${pressed.kind}” did not work: ${errorMessage(thrown)}`);
        // Enter can have been pressed before it broke.
        return pressed.kind === 'answer' ? LOOK_FIRST : NOT_SHOWN;
      }
    },
    reply: async (chatId, to, said) => {
      const about = tmuxMessage(to.text);
      // Every other command is the agent's, such as /compact.
      if (about === null || isTmuxCommand(said)) return undefined;
      if (!isPrivate(chatId)) return ONLY_IN_PRIVATE;
      if (about.kind === 'overview') return WHICH_PANE;
      const { ref } = about;
      try {
        return await alone(() => pass(deps, chatId, ref, to.text, said));
      } catch (thrown) {
        // Thrown on, the update would come again, and the text could be typed twice.
        console.error(`[tmux] A message was not passed on: ${errorMessage(thrown)}`);
        return DID_NOT_WORK;
      }
    },
    round: createRound(deps),
  };
}
