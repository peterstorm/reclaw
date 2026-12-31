// ─── tmux in the Chat ─────────────────────────────────────────────────────────
//
// The panes of this machine's tmux as the chat shows them, and the text a reply to one
// of them types into it (ADR 0033). Every message about a pane names it in its second
// line, and every button in its data, so nothing about them is stored.

import { match } from 'ts-pattern';
import { z } from 'zod';
import { cut, visibleLine } from './mail-text.js';
import {
  type Answer,
  type Menu,
  type MenuId,
  answersTo,
  isSeenWhole,
  lettersOf,
  menuIdSchema,
  rowForReply,
} from './tmux-menu.js';
import {
  type AgentScreen,
  type Doing,
  type Input,
  agentNamed,
  doingOf,
  readAgentScreen,
  screenText,
} from './tmux-screen.js';
import { type Result, err, ok } from './types.js';

// ─── Panes ────────────────────────────────────────────────────────────────────

/** tmux's own name for a pane, such as `%4`. A tmux server that starts again counts from 0 again. */
export type PaneId = string & { readonly __brand: 'PaneId' };

const paneIdSchema = z
  .string()
  .regex(/^%\d{1,9}$/)
  .transform((raw) => raw as PaneId);
const countSchema = z
  .string()
  .regex(/^\d{1,10}$/)
  .transform(Number);

/**
 * Names one pane for good, by its id and the process that tmux started in it: no later pane has both.
 * The program that runs in the pane can change. One that was started from a shell can end, and another be started there.
 */
export type PaneRef = { readonly id: PaneId; readonly pid: number };

export type Pane = PaneRef & {
  readonly session: string;
  readonly window: number;
  readonly index: number;
  /** The program that runs in it now, such as `claude` or `zsh`. */
  readonly command: string;
  readonly directory: string;
  readonly title: string;
};

/** A directory or a title with a tab or a line break in it would break the list for every pane. */
const withoutControls = (field: string): string => `#{s/[\u0001-\u001f]/ /:${field}}`;

/** What to ask tmux for each pane, on a line of its own, with tabs between. */
export const PANE_FORMAT = [
  '#{pane_id}',
  '#{pane_pid}',
  withoutControls('session_name'),
  '#{window_index}',
  '#{pane_index}',
  withoutControls('pane_current_command'),
  withoutControls('pane_current_path'),
  withoutControls('pane_title'),
].join('\t');

const paneSchema = z
  .tuple([
    paneIdSchema,
    countSchema,
    z.string(),
    countSchema,
    countSchema,
    z.string(),
    z.string(),
    z.string(),
  ])
  .transform(([id, pid, session, window, index, command, directory, title]): Pane => {
    return { id, pid, session, window, index, command, directory, title };
  });

/** The panes in tmux's answer to `PANE_FORMAT`; the error is a line that is none. */
export function parsePanes(answer: string): Result<readonly Pane[], string> {
  const lines = answer.split('\n').filter((line) => line !== '');
  const panes: Pane[] = [];
  for (const line of lines) {
    const pane = paneSchema.safeParse(line.split('\t'));
    if (!pane.success) return err(line);
    panes.push(pane.data);
  }
  return ok(panes);
}

export const findPane = (panes: readonly Pane[], ref: PaneRef): Pane | undefined =>
  panes.find(({ id, pid }) => id === ref.id && pid === ref.pid);

// ─── tmux ─────────────────────────────────────────────────────────────────────

export type TmuxFailure =
  | { readonly kind: 'not-running' }
  | { readonly kind: 'failed'; readonly detail: string };

export type Tmux = {
  readonly panes: () => Promise<Result<readonly Pane[], TmuxFailure>>;
  /** What the pane shows now, with its styles. */
  readonly capture: (id: PaneId) => Promise<Result<string, TmuxFailure>>;
  /**
   * Puts text into the pane as one paste, and leaves tmux's scroll mode. A program that asked for
   * pastes to be marked, as the agents do, does not take its line breaks for Enter.
   */
  readonly paste: (id: PaneId, text: TypedText) => Promise<Result<void, TmuxFailure>>;
  readonly pressEnter: (id: PaneId) => Promise<Result<void, TmuxFailure>>;
  /** Presses the arrow down that many times, or up when it is less than 0. */
  readonly pressArrows: (id: PaneId, down: number) => Promise<Result<void, TmuxFailure>>;
};

export const describeTmuxFailure = (failure: TmuxFailure): string =>
  match(failure)
    .with({ kind: 'not-running' }, () => 'No tmux is running on this machine.')
    .with(
      { kind: 'failed' },
      ({ detail }) => `tmux did not do it: ${cut(visibleLine(detail), 300)}`,
    )
    .exhaustive();

// ─── Seen panes ───────────────────────────────────────────────────────────────

export type SeenPane = {
  readonly pane: Pane;
  readonly shows:
    | ({ readonly kind: 'agent' } & AgentScreen)
    /** A shell, an editor: it is shown and never written to. */
    | { readonly kind: 'program'; readonly text: string }
    /** It was gone, or tmux failed, when its screen was asked for. */
    | { readonly kind: 'unseen' };
};

/** `captured`: what the pane shows, with styles; null when that is not known. */
export function seePane(pane: Pane, captured: string | null): SeenPane {
  if (captured === null) return { pane, shows: { kind: 'unseen' } };
  const agent = agentNamed(pane.command);
  return {
    pane,
    shows:
      agent === undefined
        ? { kind: 'program', text: screenText(captured) }
        : { kind: 'agent', ...readAgentScreen(captured, agent) },
  };
}

/** What stands in the agent's input; null when it is no agent, or was not seen. */
export const inputOf = ({ shows }: SeenPane): Input | null =>
  shows.kind === 'agent' ? shows.input : null;

/** The menu that the agent has open; null without one. */
export function menuOf(seen: SeenPane): Menu | null {
  const input = inputOf(seen);
  return input?.kind === 'closed' ? input.menu : null;
}

// ─── Buttons ──────────────────────────────────────────────────────────────────

export type TmuxPress =
  | { readonly kind: 'all' }
  | { readonly kind: 'look'; readonly ref: PaneRef }
  | { readonly kind: 'write'; readonly ref: PaneRef }
  /** An answer to the question that `menu` names, and to no other that comes after it. */
  | {
      readonly kind: 'answer';
      readonly ref: PaneRef;
      readonly number: number;
      readonly menu: MenuId;
    };

const pressSchema = z.union([
  z.tuple([z.literal('tmux'), z.literal('all')]).transform((): TmuxPress => ({ kind: 'all' })),
  z
    .tuple([z.literal('tmux'), z.enum(['look', 'write']), paneIdSchema, countSchema])
    .transform(([, kind, id, pid]): TmuxPress => ({ kind, ref: { id, pid } })),
  z
    .tuple([
      z.literal('tmux'),
      z.literal('answer'),
      paneIdSchema,
      countSchema,
      countSchema,
      menuIdSchema,
    ])
    .transform(
      ([, kind, id, pid, number, menu]): TmuxPress => ({
        kind,
        ref: { id, pid },
        number,
        menu,
      }),
    ),
]);

export function tmuxCallbackData(press: TmuxPress): string {
  if (press.kind === 'all') return 'tmux:all';
  const about = `tmux:${press.kind}:${press.ref.id}:${press.ref.pid}`;
  return press.kind === 'answer' ? `${about}:${press.number}:${press.menu}` : about;
}

/** The press of one of these buttons; null for any other button. */
export function parseTmuxPress(data: string): TmuxPress | null {
  const parsed = pressSchema.safeParse(data.split(':'));
  // unread-failure: other features have buttons too
  return parsed.success ? parsed.data : null;
}

// ─── Messages ─────────────────────────────────────────────────────────────────

const SIGN = '🖥 ';
const OVERVIEW_TITLE = `${SIGN}tmux`;
const MAX_NAME_LENGTH = 80;
const MAX_LAST_LENGTH = 200;
const MAX_SCREEN_LENGTH = 3_000;
const MAX_DRAFT_LENGTH = 200;
const MAX_PAGE_LENGTH = 3_500;

/**
 * For an agent, the name of its session, or its directory while that has none.
 * For any other program, the program.
 */
function nameOf({ title, directory, command }: Pane): string {
  const agent = agentNamed(command);
  if (agent === undefined) return cut(visibleLine(command), MAX_NAME_LENGTH);
  return cut(agent.nameIn(visibleLine(title)) || placeOf(directory), MAX_NAME_LENGTH);
}

/** The last part of a path, which is enough to tell projects apart. */
const placeOf = (directory: string): string =>
  cut(visibleLine(directory.split('/').findLast((part) => part !== '') ?? ''), MAX_NAME_LENGTH) ||
  '/';

const whereOf = ({ command, directory }: Pane): string =>
  `${cut(visibleLine(command), MAX_NAME_LENGTH)} in ${placeOf(directory)}`;

/** The first two lines of every message about a pane. A name has no line breaks, so the second is always the reference. */
const headOf = (pane: Pane): string =>
  `${SIGN}${nameOf(pane)}\n${pane.id} · ${pane.pid} · ${whereOf(pane)}`;

const REFERENCE = new RegExp(`^${SIGN}[^\\n]*\\n(%\\d+) · (\\d+) · `, 'u');

/** What a message that is replied to is about; null when it is not one about tmux. */
export function tmuxMessage(
  text: string | undefined,
): { readonly kind: 'pane'; readonly ref: PaneRef } | { readonly kind: 'overview' } | null {
  if (text === undefined) return null;
  const [, id, pid] = REFERENCE.exec(text) ?? [];
  const ref = z.tuple([paneIdSchema, countSchema]).safeParse([id, pid]);
  if (ref.success) return { kind: 'pane', ref: { id: ref.data[0], pid: ref.data[1] } };
  // unread-failure: the overview names no pane, and any other message is somebody else's
  return text.startsWith(OVERVIEW_TITLE) ? { kind: 'overview' } : null;
}

const asksOf = (menu: Menu | null): string =>
  match(menu?.kind)
    .with('question', 'several', () => '❓ asks you something')
    .with('permission', () => '🔐 asks for your permission')
    .with('choice', () => '📋 has a menu open')
    .with(undefined, () => '❓ asks you something, or has a menu open')
    .exhaustive();

/** Since when an agent rests, and what of its own still runs. */
const restOf = ({ at, stillRuns }: Omit<Doing & { kind: 'rests' }, 'kind'>): string =>
  `${at === null ? '' : `, done ${at}`}${stillRuns === null ? '' : ` · ${stillRuns}`}`;

/** What an agent is at. */
const stateOf = (screen: AgentScreen): string => {
  const state = match(doingOf(screen))
    .with({ kind: 'in-menu' }, ({ menu }) => asksOf(menu))
    .with({ kind: 'works' }, ({ time }) => `⏳ works${time === null ? '' : ` for ${time} now`}`)
    .with({ kind: 'goes-on' }, (rest) => `⏳ goes on by itself${restOf(rest)}`)
    .with({ kind: 'rests' }, (rest) => `💤 waits for you${restOf(rest)}`)
    .exhaustive();
  return match(screen.input)
    .with({ kind: 'empty' }, { kind: 'closed' }, () => state)
    .with({ kind: 'covered' }, () => `${state} · its input cannot be seen`)
    .with({ kind: 'draft' }, () => `${state} · ✏️ something stands in its input`)
    .with({ kind: 'shell' }, () => `${state} · ❗ its input is in shell mode`)
    .exhaustive();
};

const NOT_SEEN = 'Its screen could not be read.';

const lastLineOf = (text: string): string => text.trimEnd().split('\n').at(-1) ?? '';

/** The lines about one pane in the overview. */
function entryOf(number: number, { pane, shows }: SeenPane, isAlone: boolean): string {
  const place = `window ${pane.window}${isAlone ? '' : `, pane ${pane.index}`}`;
  const short = (line: string): string => cut(visibleLine(line), MAX_LAST_LENGTH);
  const says = match(shows)
    .with({ kind: 'agent' }, (screen) => [stateOf(screen), short(screen.last)])
    .with({ kind: 'program' }, ({ text }) => [short(lastLineOf(text))])
    .with({ kind: 'unseen' }, () => [NOT_SEEN])
    .exhaustive();
  return [`${number}. ${nameOf(pane)}`, `${place} · ${whereOf(pane)}`, ...says]
    .filter((line) => line !== '')
    .join('\n');
}

type OverviewPage = {
  readonly text: string;
  /** The panes on it, by the number they have there. */
  readonly numbered: readonly { readonly number: number; readonly ref: PaneRef }[];
};

/** Every pane of every session, in tmux's order, on as many messages as that takes. */
export function overviewPages(seen: readonly SeenPane[]): readonly OverviewPage[] {
  const pages: OverviewPage[] = [];
  let shown: string | null = null;
  for (const [i, one] of seen.entries()) {
    const { pane } = one;
    const number = i + 1;
    const isAlone = !seen.some(
      (other) =>
        other !== one && other.pane.session === pane.session && other.pane.window === pane.window,
    );
    const entry = entryOf(number, one, isAlone);
    const session = `Session ${cut(visibleLine(pane.session), MAX_NAME_LENGTH)}`;
    const numbered = { number, ref: { id: pane.id, pid: pane.pid } };
    const page = pages.at(-1);
    const text =
      page && `${page.text}\n\n${pane.session === shown ? '' : `${session}\n\n`}${entry}`;
    if (page !== undefined && text !== undefined && text.length <= MAX_PAGE_LENGTH) {
      pages[pages.length - 1] = { text, numbered: [...page.numbered, numbered] };
    } else {
      pages.push({ text: `${OVERVIEW_TITLE} · ${session}\n\n${entry}`, numbered: [numbered] });
    }
    shown = pane.session;
  }
  return pages;
}

/** The end of a text, from the start of a line where there is one. */
function endOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = text.slice(-max);
  // A cut in the first line leaves half of it, and perhaps half of a character.
  const start = end.indexOf('\n') + 1;
  return `…\n${start === 0 ? end.replace(/^[\uDC00-\uDFFF]/, '') : end.slice(start)}`;
}

/** The end of what the pane shows, as much as fits in a message. */
const shownOf = ({ shows }: SeenPane): string =>
  shows.kind === 'unseen' ? NOT_SEEN : endOf(shows.text, MAX_SCREEN_LENGTH);

/** The answers that the chat may give to what the pane asks. */
export function answersIn(seen: SeenPane): readonly Answer[] {
  const menu = menuOf(seen);
  return menu === null ? [] : answersTo(menu, shownOf(seen));
}

/** How to answer what the pane asks; null when the buttons say it all, or it asks nothing. */
function howToAnswer(seen: SeenPane): string | null {
  const menu = menuOf(seen);
  if (menu === null) return null;
  return match(menu)
    .with({ kind: 'question' }, ({ ownWords }) => {
      if (ownWords === null) return null;
      return rowForReply(menu, shownOf(seen)) === null
        ? 'Press an answer. Your own words can only be given at the computer now.'
        : 'Press an answer, or reply to this message in your own words.';
    })
    .with({ kind: 'several' }, () => 'It takes several answers. Those are given at the computer.')
    .with({ kind: 'choice' }, () => 'This menu is answered at the computer.')
    .with({ kind: 'permission' }, () => {
      if (!isSeenWhole(shownOf(seen), menu)) {
        return 'You may not see all of it here, so a yes is given at the computer.';
      }
      return answersIn(seen).length === menu.options.length
        ? null
        : 'An answer without a button can allow more than this once. It is given at the computer.';
    })
    .exhaustive();
}

/** One pane, with the end of what it shows. `note`: what is said above it. */
export function paneText(seen: SeenPane, note?: string): string {
  const { pane, shows } = seen;
  const body = match(shows)
    .with({ kind: 'agent' }, (screen) => [stateOf(screen), '', shownOf(seen)])
    .with({ kind: 'program' }, () => ['', shownOf(seen)])
    .with({ kind: 'unseen' }, () => [shownOf(seen)])
    .exhaustive();
  const above = note === undefined ? [] : [note, ''];
  const how = howToAnswer(seen);
  const below = how === null ? [] : ['', `☝️ ${how}`];
  return [headOf(pane), ...above, ...body, ...below].join('\n').trimEnd();
}

export const askWhatToSay = (pane: Pane): string =>
  `${headOf(pane)}\n\nWhat do you want to say? It is typed there and sent, as if you sat in front of it.`;

// ─── Writing to an agent ──────────────────────────────────────────────────────

/** Characters that a terminal takes for keys or orders. A tab would complete a word. */
const NOT_TEXT = /(?!\n)\p{Cc}/gu;

/** Text that can be typed into an agent as a message: without control characters, not empty, and no shell command. */
export type TypedText = string & { readonly __brand: 'TypedText' };

/** `shell`: agents run what comes after a `!` in front, without a thought about it. */
export type NotTyped = 'nothing' | 'shell';

export function parseTypedText(said: string): Result<TypedText, NotTyped> {
  const text = said.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(NOT_TEXT, '').trim();
  if (text === '') return err('nothing');
  return text.startsWith('!') ? err('shell') : ok(text as TypedText);
}

/** What an agent shows in place of a long paste. */
const PASTED = /^\[(?:pasted text|paste) #\d+\b[^\]]*\]$/i;

/** Whether what stands in the input box is this text, or the part of it that fits. Only then may Enter be pressed. */
export const holds = (input: Input | null, text: TypedText): boolean =>
  input?.kind === 'draft' && isTextOf(input.text, text);

/** Whether what is seen is this text, or the part of it that fits. */
export function isTextOf(shown: string, text: TypedText): boolean {
  if (PASTED.test(shown)) return true;
  const [seen, typed] = [lettersOf(shown), lettersOf(text)];
  return seen === '' ? typed === '' : typed.includes(seen);
}

export type Refusal =
  | { readonly kind: 'no-agent' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'covered' }
  | { readonly kind: 'shell' }
  | { readonly kind: 'draft'; readonly text: string }
  | { readonly kind: 'unseen' };

/** Why nothing may be typed into the pane now; null when it may. Enter in a menu would choose something. */
export const refusalOf = ({ shows }: SeenPane): Refusal | null =>
  match(shows)
    .returnType<Refusal | null>()
    .with({ kind: 'agent' }, ({ input }) => (input.kind === 'empty' ? null : input))
    .with({ kind: 'program' }, () => ({ kind: 'no-agent' }))
    .with({ kind: 'unseen' }, () => ({ kind: 'unseen' }))
    .exhaustive();

export type Told =
  | { readonly kind: 'sent' }
  | { readonly kind: 'refused'; readonly why: Refusal }
  /** It was pasted, and then not seen in the box. Enter was not pressed. */
  | { readonly kind: 'not-seen' }
  /** Enter was pressed, and since then the screen could not be read. */
  | { readonly kind: 'not-known' }
  /** Enter was pressed, and now something else stands in the box: a completed word, or a menu. */
  | { readonly kind: 'changed' }
  /** It stands in the box, and Enter did not send it. */
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'failed'; readonly failure: TmuxFailure };

const NOTHING_TYPED = 'Nothing was typed.';

const describeRefusal = (why: Refusal): string =>
  match(why)
    .with({ kind: 'no-agent' }, () => 'No agent runs there now, and only an agent is written to.')
    .with(
      { kind: 'closed' },
      () =>
        'It asks something or has a menu open, where Enter would choose. Here is what it shows now.',
    )
    .with(
      { kind: 'covered' },
      () => 'Something was printed over its input, so nobody can see what stands in it.',
    )
    .with(
      { kind: 'draft' },
      ({ text }) =>
        `Something stands in its input already: “${cut(visibleLine(text), MAX_DRAFT_LENGTH)}”.`,
    )
    .with(
      { kind: 'shell' },
      () => 'Its input is in shell mode, where a message would be run as a command.',
    )
    .with({ kind: 'unseen' }, () => NOT_SEEN)
    .exhaustive();

export type Answered =
  | { readonly kind: 'answered' }
  /** The pane asks something else by now, or nothing. */
  | { readonly kind: 'other-question' }
  /** The answer was not seen to be marked. Enter was not pressed. */
  | { readonly kind: 'not-marked' }
  /** The words were not seen in their row, where they can still turn up. Enter was not pressed. */
  | { readonly kind: 'not-written' }
  | { readonly kind: 'not-known' }
  /** Enter was pressed, and the question is still there. */
  | { readonly kind: 'still-asks' }
  | { readonly kind: 'failed'; readonly failure: TmuxFailure };

/** What the user is told about an answer, above what the pane shows after it. */
export const answeredNote = (answered: Answered, answer: string): string =>
  match(answered)
    .with({ kind: 'answered' }, () => `✅ Answered: ${cut(visibleLine(answer), MAX_LAST_LENGTH)}`)
    .with({ kind: 'other-question' }, () => '⚠️ Not answered. That question is not there any more.')
    .with(
      { kind: 'not-marked' },
      () => '⚠️ Not answered. The answer was not seen in its place, so Enter was not pressed.',
    )
    .with(
      { kind: 'not-known' },
      () => '⚠️ Enter was pressed, but then the screen could not be read.',
    )
    .with(
      { kind: 'not-written' },
      () =>
        '⚠️ Not answered. Your words were not seen in their row, so Enter was not pressed. Look if they stand there now: they have to be removed at the computer.',
    )
    .with({ kind: 'still-asks' }, () => '⚠️ Enter was pressed, and the question is still there.')
    .with({ kind: 'failed' }, ({ failure }) => `⚠️ ${describeTmuxFailure(failure)}`)
    .exhaustive();

const COMMAND = /^\/tmux(?:\s|$)/i;

/** Whether a message is reclaw's own command, `/tmux`. */
export const isTmuxCommand = (said: string): boolean => COMMAND.test(said.trim());

/** What became of a text for the pane. */
export const toldNote = (told: Told): string =>
  match(told)
    .with({ kind: 'sent' }, () => '✉️ Sent.')
    .with({ kind: 'refused' }, ({ why }) => `⚠️ ${NOTHING_TYPED} ${describeRefusal(why)}`)
    .with(
      { kind: 'not-seen' },
      () =>
        '⚠️ It was typed but not seen in the input, so Enter was not pressed. Look before you send it again.',
    )
    .with(
      { kind: 'not-known' },
      () =>
        '⚠️ Enter was pressed, but then the screen could not be read. Look before you send it again.',
    )
    .with(
      { kind: 'changed' },
      () =>
        '⚠️ Enter was pressed, and now something else stands in the input. Look whether it was sent.',
    )
    .with({ kind: 'not-sent' }, () => '⚠️ It stands in the input, and Enter did not send it.')
    .with(
      { kind: 'failed' },
      ({ failure }) => `⚠️ ${describeTmuxFailure(failure)} Look before you send it again.`,
    )
    .exhaustive();

/** What the user is told about it. */
export const toldText = (pane: Pane, told: Told): string => `${headOf(pane)}\n\n${toldNote(told)}`;
