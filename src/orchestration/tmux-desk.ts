// ─── tmux Desk ────────────────────────────────────────────────────────────────
//
// Shows the chat what runs in this machine's tmux, and types what the user writes into
// an agent there (ADR 0033). It types only into an input box it sees and sees empty,
// and says what it saw afterwards.

import { match } from 'ts-pattern';
import { createAsyncMutex } from '../core/async-mutex.js';
import { errorMessage } from '../core/error-message.js';
import {
  type Pane,
  type PaneRef,
  type SeenPane,
  type Tmux,
  type Told,
  askWhatToSay,
  describeTmuxFailure,
  findPane,
  overviewPages,
  paneText,
  parseTmuxPress,
  refusalOf,
  seePane,
  tmuxCallbackData,
  tmuxMessage,
  toldText,
  typedText,
} from '../core/tmux-pane.js';
import type { Input } from '../core/tmux-screen.js';
import { type Result, err, ok } from '../core/types.js';
import type { ReplyHandler } from '../infra/telegram-ingress.js';
import type { InlineButton, MessageOptions, TelegramSender } from '../infra/telegram-send.js';
import type { ButtonPressHandler } from '../infra/telegram.js';

export const ONLY_IN_PRIVATE = 'tmux is shown only in your own chat with me.';
export const NO_PANES = 'tmux has no panes.';
export const PANE_GONE =
  'That pane is gone, or another program was started in its place. /tmux shows what runs now.';
export const WHICH_PANE = 'To whom? Press the number of a pane, and reply to what comes.';
export const NOTHING_TO_TYPE = 'There is nothing in that message that can be typed.';
export const DID_NOT_WORK = 'That did not work. Look with /tmux before you send it again.';
export const SHOWN = 'Here it is.';
export const WRITE_NOW = 'Write it as a reply.';

const PLACEHOLDER = 'What to say';

/** Nothing on a screen is markup, and no link on it is fetched for a preview. */
const PLAIN = { plain: true, noPreview: true } as const;

/** How often, and how long apart, the screen is looked at after a paste and after Enter. */
const LOOKS = 25;
const LOOK_MS = 120;
/** The first Enter can close a list of completions instead. */
const ENTERS = 2;

type TmuxDeskDeps = {
  readonly tmux: Tmux;
  readonly telegram: Pick<TelegramSender, 'sendMessage'>;
  /** The private chats of the authorized users. A screen is shown in no other. */
  readonly chatIds: readonly number[];
  readonly pause: (ms: number) => Promise<void>;
};

export type TmuxDesk = {
  /** Sends the overview of all panes. */
  readonly overview: (chatId: number) => Promise<void>;
  readonly press: ButtonPressHandler;
  /** Types a reply to a message about a pane into that pane; undefined for a reply to any other message. */
  readonly reply: ReplyHandler;
};

// ─── Looking ──────────────────────────────────────────────────────────────────

async function see(tmux: Tmux, pane: Pane): Promise<SeenPane> {
  const captured = await tmux.capture(pane.id);
  if (captured.ok) return seePane(pane, captured.value);
  console.warn(`[tmux] Pane ${pane.id} was not read: ${describeTmuxFailure(captured.error)}`);
  return seePane(pane, null);
}

/** The pane as tmux has it now; the error is what to tell the user. */
async function paneNow(tmux: Tmux, ref: PaneRef): Promise<Result<Pane, string>> {
  const panes = await tmux.panes();
  if (!panes.ok) return err(describeTmuxFailure(panes.error));
  const pane = findPane(panes.value, ref);
  return pane === undefined ? err(PANE_GONE) : ok(pane);
}

const buttonsOf = (ref: PaneRef): readonly InlineButton[] => [
  { text: '✏️ Write', callbackData: tmuxCallbackData({ kind: 'write', ref }) },
  { text: '🔄 Look again', callbackData: tmuxCallbackData({ kind: 'look', ref }) },
  { text: '🖥 All', callbackData: tmuxCallbackData({ kind: 'all' }) },
];

async function showAll({ tmux, telegram }: TmuxDeskDeps, chatId: number): Promise<void> {
  const panes = await tmux.panes();
  const say = async (text: string, options?: MessageOptions): Promise<void> => {
    await telegram.sendMessage(chatId, text, { ...PLAIN, ...options });
  };
  if (!panes.ok) return say(describeTmuxFailure(panes.error));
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

async function look(
  { tmux, telegram }: TmuxDeskDeps,
  chatId: number,
  ref: PaneRef,
): Promise<string> {
  const pane = await paneNow(tmux, ref);
  if (!pane.ok) return pane.error;
  const text = paneText(await see(tmux, pane.value));
  await telegram.sendMessage(chatId, text, { ...PLAIN, buttons: buttonsOf(ref) });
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

/** Looks until the input box is as `isSo` wants it. Answers whether it came to that. */
async function inputBecomes(
  { tmux, pause }: TmuxDeskDeps,
  pane: Pane,
  isSo: (input: Input) => boolean,
): Promise<boolean> {
  for (let i = 0; i < LOOKS; i++) {
    const { shows } = await see(tmux, pane);
    if (shows.kind === 'agent' && isSo(shows.input)) return true;
    await pause(LOOK_MS);
  }
  return false;
}

/** Types a text and sends it. Enter is pressed only while the text is seen in the input box. */
async function tell(deps: TmuxDeskDeps, pane: Pane, text: string): Promise<Told> {
  const { tmux } = deps;
  const why = refusalOf(await see(tmux, pane));
  if (why !== null) return { kind: 'refused', why };
  const pasted = await tmux.paste(pane.id, text);
  if (!pasted.ok) return { kind: 'failed', failure: pasted.error };
  if (!(await inputBecomes(deps, pane, ({ kind }) => kind === 'draft')))
    return { kind: 'not-seen' };
  for (let i = 0; i < ENTERS; i++) {
    const pressed = await tmux.pressEnter(pane.id);
    if (!pressed.ok) return { kind: 'failed', failure: pressed.error };
    // A command such as /model opens a menu, and then there is no box any more.
    if (await inputBecomes(deps, pane, ({ kind }) => kind !== 'draft')) return { kind: 'sent' };
  }
  return { kind: 'not-sent' };
}

/** Answers what to tell the user. */
async function pass(deps: TmuxDeskDeps, ref: PaneRef, said: string): Promise<string> {
  const text = typedText(said);
  if (text === '') return NOTHING_TO_TYPE;
  const pane = await paneNow(deps.tmux, ref);
  if (!pane.ok) return pane.error;
  const told = await tell(deps, pane.value, text);
  console.info(`[tmux] A message for pane ${ref.id}: ${told.kind}`);
  return toldText(pane.value, told);
}

// ─── The desk ─────────────────────────────────────────────────────────────────

/** Reclaw's own command, also as a reply. Every other one is the agent's, such as /compact. */
const isOwnCommand = (said: string): boolean => /^\/tmux(?:\s|$)/i.test(said.trim());

export function createTmuxDesk(deps: TmuxDeskDeps): TmuxDesk {
  const typing = createAsyncMutex();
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
      return match(pressed)
        .with({ kind: 'all' }, async () => {
          await showAll(deps, chatId);
          return SHOWN;
        })
        .with({ kind: 'look' }, ({ ref }) => look(deps, chatId, ref))
        .with({ kind: 'write' }, ({ ref }) => askForText(deps, chatId, ref))
        .exhaustive();
    },
    reply: async (chatId, to, said) => {
      const about = tmuxMessage(to.text);
      if (about === null || isOwnCommand(said)) return undefined;
      if (!isPrivate(chatId)) return ONLY_IN_PRIVATE;
      if (about.kind === 'overview') return WHICH_PANE;
      const release = await typing.acquire();
      try {
        return await pass(deps, about.ref, said);
      } catch (thrown) {
        // Thrown on, the update would come again, and the text could be typed twice.
        console.error(`[tmux] A message was not passed on: ${errorMessage(thrown)}`);
        return DID_NOT_WORK;
      } finally {
        release();
      }
    },
  };
}
