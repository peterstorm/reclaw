// ─── The Menu of an Agent ─────────────────────────────────────────────────────
//
// Reads the question that an agent asks in its pane, with the answers it numbers, and
// decides which of them the chat may give (ADR 0036). A menu is the lowest rows on the
// screen that count from 1, with one of them marked. What stands below them is not checked.

import { match } from 'ts-pattern';
import { z } from 'zod';
import { hash53Hex } from './short-hash.js';

export type Option = {
  readonly number: number;
  /** Its row. In a permission, with the lines it goes on in, which can say how much it allows. */
  readonly label: string;
};

/** An option that the chat may give. Only `answersTo` makes one. */
export type Answer = Option & { readonly __brand: 'Answer' };

type MenuOfAnyKind = {
  readonly options: readonly Option[];
  /** The number of the marked row, which Enter chooses, except where rows are ticked. */
  readonly marked: number;
  /** Everything that is asked about is on the screen. */
  readonly isWhole: boolean;
  /** What is asked and the answers to it, as they stand on the screen, without the mark. */
  readonly text: string;
  /**
   * Names this question where it stands: a hash of the screen down to the last answer, without spaces.
   * The marked row makes no difference. The same question asked again has more above it, so another id.
   */
  readonly id: MenuId;
};

/**
 * `question`: the agent wants to know something, and one answer is chosen. `several`: the same,
 * but rows are ticked and Enter does not choose. `permission`: it asks whether it may do something.
 * `choice`: a menu without a yes or a no, such as the one of a command that the user gave.
 */
export type Menu = MenuOfAnyKind &
  (
    | {
        readonly kind: 'question';
        /** The row that takes an answer in the user's own words, with what stands in it already; null without one. */
        readonly ownWords: { readonly number: number; readonly written: string | null } | null;
      }
    | { readonly kind: 'several' | 'permission' | 'choice' }
  );
type MenuKind = Menu['kind'];

/** Short, so that it fits in a button. */
export type MenuId = string & { readonly __brand: 'MenuId' };
export const menuIdSchema = z
  .string()
  .regex(/^[0-9a-f]{14}$/)
  .transform((id) => id as MenuId);

// ─── Reading ──────────────────────────────────────────────────────────────────

const ROW = /^(\s*)([❯>]?)(\s*)(\d{1,2})\. (.*)$/;
const TICK = /^\[.\]\s/;
const OWN_WORDS = /^type something/i;
/** Claude's title of a question. In a permission, the line in its place names the tool. */
const QUESTION = /^ {1,3}Ask(?:\s|$)/;
const GRANTS =
  /^(?:yes|allow|always|approve|accept|agree|trust|enable|continue|proceed|don.t ask)\b/i;
const DENIES = /^(?:no|deny|reject|decline|cancel)\b/i;
/** An agent says so when not all of what it asks about fits. */
const CUT = /…|\.\.\.\s*$|\+ ?\d+ (?:more )?lines?|\d+ (?:more|hidden)\b/;
/** The same, among the keys under the rows, where an ellipsis is about something else. */
const CUT_BELOW = /\d+ more\b/;

type Row = {
  readonly line: number;
  readonly column: number;
  readonly isMarked: boolean;
  readonly number: number;
  readonly label: string;
};

function rowIn(line: string, index: number): Row | null {
  const [, before = '', mark = '', after = '', number, label = ''] = ROW.exec(line) ?? [];
  if (number === undefined) return null;
  const column = before.length + mark.length + after.length;
  return { line: index, column, isMarked: mark !== '', number: Number(number), label };
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The rows of the lowest menu, from 1 on; null when they do not count, or something else stands between them. */
function rowsOf(lines: readonly string[]): readonly [Row, ...Row[]] | null {
  const rows: Row[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    const below = rows[0];
    const row = rowIn(line, i);
    if (below === undefined) {
      if (row !== null) rows.unshift(row);
      continue;
    }
    if (row !== null && row.column === below.column) {
      if (row.number !== below.number - 1) return null;
      if (row.number === 1) return [row, ...rows];
      rows.unshift(row);
      // A line that explains a row stands further to the right than its number.
    } else if (line.trim() !== '' && indentOf(line) <= below.column) return null;
  }
  return null;
}

/** What stays the same when a terminal breaks a text into lines, or draws a sign differently. */
export const lettersOf = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, '');

const withoutSpaces = (text: string): string => text.replace(/\s+/g, '');

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The last line that goes across the whole pane. What an agent quotes stands further to the right, so it cannot draw one. */
function edgeOf(lines: readonly string[], end: number): number {
  const width = Math.max(...lines.map((line) => line.length));
  return lines
    .slice(0, end)
    .findLastIndex((line) => /^─{10,}$/.test(line) && line.length === width);
}

function kindOf(asked: readonly string[], rows: readonly Row[]): MenuKind {
  if (QUESTION.test(asked.find((line) => line.trim() !== '') ?? '')) {
    return rows.some(({ label }) => TICK.test(label)) ? 'several' : 'question';
  }
  const isAsked = rows.some(({ label }) => GRANTS.test(label) || DENIES.test(label));
  return isAsked ? 'permission' : 'choice';
}

/**
 * In a question the last row is for the user's own words. They take the place of its label, so it is
 * known by its place: below two answers at least. The last page has two rows, to submit or cancel.
 */
const ownWordsOf = (kind: MenuKind, rows: readonly Row[]): Row | null =>
  kind === 'question' && rows.length > 2 ? (rows.at(-1) ?? null) : null;

/** The menu at the end of a screen, given as its lines without styles; null when none is certain. */
export function readMenu(lines: readonly string[]): Menu | null {
  const rows = rowsOf(lines);
  if (rows === null) return null;
  const [first] = rows;
  const [mark, ...others] = rows.filter(({ isMarked }) => isMarked);
  if (mark === undefined || others.length > 0) return null;

  const edge = edgeOf(lines, first.line);
  const kind = kindOf(edge === -1 ? [] : lines.slice(edge + 1, first.line), rows);
  const own = ownWordsOf(kind, rows);
  const offered = rows.filter((row) => row !== own);
  // The keys under the rows change with the marked one, and so does what the user writes.
  const last = offered.at(-1) ?? first;
  const until = last.line + 1 + explainedBy(lines.slice(last.line + 1, own?.line), last.column);
  const unmarked = lines
    .slice(0, until)
    .map((line, i) => (rows.some((row) => row.line === i) ? plain(line) : line));
  const asks = unmarked.slice(edge + 1);
  const isCut =
    asks.some((line) => CUT.test(line)) || lines.slice(until).some((line) => CUT_BELOW.test(line));

  const menu: MenuOfAnyKind = {
    options: offered.map((row) => ({
      number: row.number,
      label: oneLine(kind === 'permission' ? writtenIn(lines, row) : row.label),
    })),
    marked: mark.number,
    isWhole: edge !== -1 && !isCut,
    text: asks.join('\n'),
    id: hash53Hex(withoutSpaces(unmarked.join(''))) as MenuId,
  };
  if (kind !== 'question') return { ...menu, kind };
  const ownWords = own && {
    number: own.number,
    written: OWN_WORDS.test(own.label) ? null : writtenIn(lines, own),
  };
  return { ...menu, kind, ownWords };
}

/** How many of these lines explain the row above them: they stand further to the right than its number. */
function explainedBy(lines: readonly string[], column: number): number {
  const end = lines.findIndex((line) => indentOf(line) <= column);
  return end === -1 ? lines.length : end;
}

/** A row without its mark and its tick. */
const plain = (row: string): string => row.replace(/[❯>]/, ' ').replace(/\[.\] /, '[ ] ');

/** What stands in a row, with the lines it goes on in. */
function writtenIn(lines: readonly string[], row: Row): string {
  const rest = lines.slice(row.line + 1);
  return [row.label, ...rest.slice(0, explainedBy(rest, row.column))].join('\n');
}

// ─── Answering ────────────────────────────────────────────────────────────────

/** Whether two looks at a pane saw the same question, wherever on the screen. A long answer can scroll it. */
export const isSameQuestion = (one: Menu, other: Menu): boolean =>
  withoutSpaces(one.text) === withoutSpaces(other.text);

/** Whether a message shows all of the question that the screen shows. */
export const showsMenu = (message: string, menu: Menu): boolean =>
  lettersOf(message).includes(lettersOf(menu.text));

/** Whether the user sees all that a yes would be to. */
export const isSeenWhole = (message: string, menu: Menu): boolean =>
  menu.isWhole && showsMenu(message, menu);

/** A yes to this one time, in the words that Claude and agy use. */
const YES_ONCE = /^yes(?:, run command)?$/i;

/**
 * The answers that the chat may give under `message`. For a permission those are a no, and a yes
 * to this one time when all of it is shown. Every other yes grants more, or is one that nobody
 * has read yet, and is given at the computer. So is a choice in a menu that is not known.
 */
export const answersTo = (menu: Menu, message: string): readonly Answer[] =>
  optionsFor(menu, message).map((option) => option as Answer);

const optionsFor = (menu: Menu, message: string): readonly Option[] =>
  match(menu.kind)
    .with('question', () => menu.options)
    .with('permission', () =>
      menu.options.filter(
        ({ label }) => DENIES.test(label) || (YES_ONCE.test(label) && isSeenWhole(message, menu)),
      ),
    )
    .with('several', 'choice', () => [])
    .exhaustive();

/**
 * The row that a reply to `message` is written into as an answer. Null when there is none, when
 * something stands in it already, and when the message does not show the question.
 */
export const rowForReply = (menu: Menu, message: string): number | null =>
  menu.kind === 'question' && menu.ownWords?.written === null && showsMenu(message, menu)
    ? menu.ownWords.number
    : null;
