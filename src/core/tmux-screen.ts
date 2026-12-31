// ─── The Screen of an Agent ───────────────────────────────────────────────────
//
// Reads what a coding agent shows in its tmux pane: whether it works, what it did
// last, and whether its input box can be typed into (ADR 0033). An agent draws its
// box between two lines across the pane, and draws none under a menu or a question.

import { type Menu, readMenu } from './tmux-menu.js';

/** What stands in the input box of an agent. */
export type Input =
  | { readonly kind: 'empty' }
  /** Something stands in it: what somebody typed and did not send, or a menu that pi draws in its place. */
  | { readonly kind: 'draft'; readonly text: string }
  /** What is typed now is a command for the shell: the user put a `!` in front. */
  | { readonly kind: 'shell' }
  /** It is there, and something was printed over it, so nobody can see what stands in it. */
  | { readonly kind: 'covered' }
  /** There is no box: a menu or a question takes the keys, or the screen is not known. */
  | { readonly kind: 'closed'; readonly menu: Menu | null };

export type Activity =
  /** `time`: how long, in the agent's words; null when it does not say. */
  | { readonly kind: 'working'; readonly time: string | null }
  /** `at`: when it was done, in the agent's words; null when it does not say. */
  | {
      readonly kind: 'resting';
      readonly at: string | null;
      /** What it started and still runs, in its words, such as "1 monitor still running"; null for nothing. */
      readonly stillRuns: string | null;
    };

/** The last paragraph of an agent's answer, on one line, once its turn is over. */
export type Ending =
  | { readonly kind: 'said'; readonly text: string }
  /** It is at work, waits in a menu, or its screen does not show where its answer ends. */
  | { readonly kind: 'unknown' };

/** What an agent is at, and so whether it needs the user. */
export type Doing =
  | { readonly kind: 'works'; readonly time: string | null }
  /** Its turn is over, and it goes on by itself once something that it started ends. */
  | { readonly kind: 'goes-on'; readonly at: string | null; readonly stillRuns: string }
  | { readonly kind: 'in-menu'; readonly menu: Menu | null }
  | { readonly kind: 'rests'; readonly at: string | null; readonly stillRuns: string | null };

export type AgentScreen = {
  readonly input: Input;
  readonly activity: Activity;
  /** What it said or did last, on one line. Empty on an empty screen. */
  readonly last: string;
  readonly ending: Ending;
  /** What stands above the input box, or everything when there is none. */
  readonly text: string;
};

// ─── Styles ───────────────────────────────────────────────────────────────────

type Style = {
  readonly isFaint: boolean;
  /** The codes of its colour, such as `5;103`; null for the terminal's own. */
  readonly colour: string | null;
};
const PLAIN: Style = { isFaint: false, colour: null };

type Line = {
  readonly text: string;
  /** The text without the hints that an agent shows where nothing is typed. */
  readonly solid: string;
};

const ESC = '\u001b';
const LINK = new RegExp(`${ESC}\\][^${ESC}\u0007]*(?:${ESC}\\\\|\u0007)`, 'g');
const STYLE = new RegExp(`${ESC}\\[([\\d;:]*)m`);

/** The style after a sequence with these codes. */
function styleAfter(codes: string, before: Style): Style {
  let style = before;
  const parts = codes.split(';');
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    // A colour brings its own numbers, and a 2 among them does not mean faint.
    if (code === '38' || code === '48' || code === '58') {
      const start = i + 1;
      i += parts[start] === '2' ? 4 : 2;
      if (code === '38') style = { ...style, colour: parts.slice(start, i + 1).join(';') };
    } else if (code === '2') style = { ...style, isFaint: true };
    else if (code === '22') style = { ...style, isFaint: false };
    else if (code === '39') style = { ...style, colour: null };
    else if (code === '' || code === '0') style = PLAIN;
  }
  return style;
}

/** The lines of a screen that tmux captured with its styles. A style goes on into the next line. */
function linesOf(captured: string, isHint: Agent['isHint']): readonly Line[] {
  let style = PLAIN;
  return captured
    .replace(LINK, '')
    .split('\n')
    .map((raw) => {
      let text = '';
      let solid = '';
      // Every second part is the codes of a style.
      for (const [i, part] of raw.split(STYLE).entries()) {
        if (i % 2 === 1) style = styleAfter(part, style);
        else {
          text += part;
          if (!isHint(style)) solid += part;
        }
      }
      return { text: text.trimEnd(), solid: solid.trimEnd() };
    });
}

const isFaint = (style: Style): boolean => style.isFaint;

// ─── The input box ────────────────────────────────────────────────────────────

const LOWER_EDGE = /^─{10,}$/;
/** Claude writes the name of the session into it, and pi what it is at. */
const UPPER_EDGE = /^──.*─$/;
/** What stands under a menu or a question. */
const MENU_KEYS =
  /\b(?:enter|return) to (?!interrupt)|\besc to (?:cancel|go back|exit|close)|↑\/↓/i;
const hasMenuKeys = (line: string): boolean => MENU_KEYS.test(line);

/** agy says "esc to cancel" while it works too, and names the keys of the completions for what is typed. */
const hasAgyMenuKeys = (line: string): boolean =>
  /↑\/↓/.test(line) && !/\btab Complete\b/.test(line);

type Box = { readonly top: number; readonly input: Input };

function boxOf(lines: readonly Line[], { readInput, hasMenuKeys }: Agent): Box | null {
  const bottom = lines.findLastIndex(({ text }) => LOWER_EDGE.test(text));
  const top = lines
    .slice(0, Math.max(bottom, 0))
    .findLastIndex(({ text }) => UPPER_EDGE.test(text));
  if (top === -1 || bottom - top < 2) return null;
  if (lines.slice(bottom + 1).some(({ text }) => hasMenuKeys(text))) return null;
  const inside = lines.slice(top + 1, bottom).map(({ solid }) => solid);
  return { top, input: readInput(inside.join('\n')) };
}

const typedInput = (typed: string): Input =>
  typed.trim() === '' ? { kind: 'empty' } : { kind: 'draft', text: typed.trim() };

/** Claude and agy begin their input with a sign, and what was sent keeps it. */
const SIGNED = /^[❯>](?:\s|$)/;

/** In shell mode the sign is another one. */
function readSignedInput(inside: string): Input {
  if (/^!(?:\s|$)/.test(inside)) return { kind: 'shell' };
  return SIGNED.test(inside) ? typedInput(inside.slice(1)) : { kind: 'closed', menu: null };
}

/** pi has no sign: a `!` is typed text like any other until it is sent. */
const readBareInput = (inside: string): Input =>
  inside.trimStart().startsWith('!') ? { kind: 'shell' } : typedInput(inside);

// ─── What it does ─────────────────────────────────────────────────────────────

const SIGN = '[^\\s\\w●⎿❯─]';
/** "✶ Grooving… (2h 24m 36s · ↓ 89 tokens)", and in its first moment "✶ Grooving…". */
const CLAUDE_WORKS = new RegExp(
  `^${SIGN} \\S.*…(?:$| \\((?:.*? )??((?:\\d+h )?(?:\\d+m )?\\d+s)\\b.*\\)$)`,
);
/** "⢿  Running command... 1s" */
const AGY_WORKS = /^[\u2800-\u28FF] +\S.*?(?: ((?:\d+h )?(?:\d+m )?\d+s))?$/;
/** "── ⠹ Working ─────", the upper edge of its box. */
const PI_WORKS = /^── [\u2800-\u28FF] \S/;
/** "✻ Cogitated for 16s · done 3:22 PM" */
const CLAUDE_DONE = new RegExp(
  `^${SIGN} \\S+ for (?:\\d+[hms] ?)+(?: · done ([^·]+?))?(?: · (.+))?$`,
);

/**
 * Claude goes on when one of these ends. It does after a shell too, but a shell can be a server that
 * never ends, so one alone does not count.
 */
const WAITED_FOR = /\b(?:agent|workflow|monitor|task)s?\b.* still running$/;

/** "2h 24m 36s" is read better as "2h 24m". */
const roughly = (time: string): string => time.replace(/(?<=[hm]) \d+s$/, '');

/** `pattern` has the time as its only group. */
function workIn(line: string, pattern: RegExp): Activity | null {
  const works = pattern.exec(line);
  if (works === null) return null;
  return { kind: 'working', time: works[1] === undefined ? null : roughly(works[1]) };
}

function claudeActivity(line: string): Activity | null {
  const works = workIn(line, CLAUDE_WORKS);
  if (works !== null) return works;
  const done = CLAUDE_DONE.exec(line);
  return done === null
    ? null
    : { kind: 'resting', at: done[1] ?? null, stillRuns: done[2] ?? null };
}

/** The lowest line that tells an activity wins: one that says "done" stays on the screen when the next turn begins. */
function activityOf(lines: readonly string[], activityIn: Agent['activityIn']): Activity {
  for (const line of lines.toReversed()) {
    const activity = activityIn(line);
    if (activity !== null) return activity;
  }
  return { kind: 'resting', at: null, stillRuns: null };
}

const BULLET = '● ';
/** "45489 tokens", at the right under everything, and what agy shows while one waits. */
const NOT_SAID = /^\s*[\d,.]+k? tokens$|^└ Tip: /;

const onOneLine = (lines: readonly string[]): string => lines.map((line) => line.trim()).join(' ');

/** What an agent that marks it did last: the last bullet, with the lines it goes on in. Null without one. */
function lastMarked(lines: readonly string[]): string | null {
  const start = lines.findLastIndex((line) => line.startsWith(BULLET));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !/^ {2}[^\s⎿]/.test(line));
  const more = end === -1 ? rest : rest.slice(0, end);
  return onOneLine([lines[start]?.slice(BULLET.length) ?? '', ...more]);
}

/** The last two lines that say something. */
function lastSaid(lines: readonly string[], activityIn: Agent['activityIn']): string {
  const isSaid = (line: string): boolean =>
    /[\p{L}\p{N}]/u.test(line) && !NOT_SAID.test(line) && activityIn(line) === null;
  return onOneLine(lines.filter(isSaid).slice(-2));
}

/** What agy asks for. Its bullets mark commands alone, and what it says has none. */
const agyAsked = (lines: readonly string[]): string | null => {
  if (!lines.some(hasAgyMenuKeys)) return null;
  return lines.findLast((line) => line.trimEnd().endsWith('?'))?.trim() ?? null;
};

// ─── How its answer ends ──────────────────────────────────────────────────────

/**
 * What Claude said in a turn stands above the line that tells how long it took. What stands below that
 * line is not its answer, though some of it has a question mark: a hint, or how it is doing. Without
 * the line, or with another message of the user below it, the turn was broken off or goes on.
 */
function claudeAnswer(lines: readonly string[]): readonly string[] {
  const end = lines.findLastIndex((line) => CLAUDE_DONE.test(line));
  if (end === -1 || lines.slice(end + 1).some((line) => SIGNED.test(line))) return [];
  return lines.slice(0, end);
}

const LIST_ITEM = /^\s*(?:● )?(?:[-•*]|\d+[.)])\s/;
/** A message of the user, or what a tool gave. */
const isNotAnswer = (line: string): boolean =>
  SIGNED.test(line.trimStart()) || line.trimStart().startsWith('⎿');

const indentOf = (paragraph: string): number => paragraph.search(/\S/);

/** Whether this paragraph is an item of a list, or goes on in the item above it. */
function isInList(paragraphs: readonly string[], at: number): boolean {
  const paragraph = paragraphs[at] ?? '';
  if (LIST_ITEM.test(paragraph)) return true;
  const item = paragraphs.slice(0, at).findLast((above) => LIST_ITEM.test(above));
  return item !== undefined && indentOf(paragraph) > indentOf(item);
}

/** The last paragraph of an answer. A list belongs to the paragraph above it, which can ask to choose from it. */
function endingOf(answer: readonly string[], activityIn: Agent['activityIn']): Ending {
  const paragraphs = answer
    .filter((line) => !NOT_SAID.test(line) && activityIn(line) === null)
    .join('\n')
    .split(/\n\s*\n/)
    .filter((paragraph) => /[\p{L}\p{N}]/u.test(paragraph));
  const start = paragraphs.findLastIndex((_, at) => !isInList(paragraphs, at));
  const lines = paragraphs.slice(Math.max(start, 0)).flatMap((paragraph) => paragraph.split('\n'));
  return lines.length === 0 || lines.some(isNotAnswer)
    ? { kind: 'unknown' }
    : { kind: 'said', text: onOneLine(lines).trim().replace(BULLET, '') };
}

/** What is there when no box is found. pi says in the upper edge of its box that it works, so where that stands, the box is. */
function withoutBox(lines: readonly string[], { activityIn }: Agent): Input {
  const menu = readMenu(lines);
  const isCovered = lines.some(
    (line) => UPPER_EDGE.test(line) && activityIn(line)?.kind === 'working',
  );
  return menu === null && isCovered ? { kind: 'covered' } : { kind: 'closed', menu };
}

/**
 * What an agent is at. What still runs counts only under an answer that can be seen: the line that
 * names it stays on the screen when a later turn is broken off.
 */
export function doingOf({ input, activity, ending }: AgentScreen): Doing {
  if (input.kind === 'closed') return { kind: 'in-menu', menu: input.menu };
  if (activity.kind === 'working') return { kind: 'works', time: activity.time };
  const { at, stillRuns } = activity;
  const isWaiting = stillRuns !== null && WAITED_FOR.test(stillRuns);
  return isWaiting && ending.kind === 'said' && !asksInWords(ending)
    ? { kind: 'goes-on', at, stillRuns }
    : { kind: 'rests', at, stillRuns };
}

/** Whether an ending asks something. A question mark inside a word is one of an address or of code. */
export const asksInWords = (ending: Ending): boolean =>
  ending.kind === 'said' && /\?(?=[\s)\]"'”’*_]|$)/.test(ending.text);

/** A pane that changes its size breaks the lines elsewhere, and can leave only the end in sight. */
export function isSameEnding(one: Ending, other: Ending): boolean {
  if (one.kind === 'unknown' || other.kind === 'unknown') return one.kind === other.kind;
  const [a, b] = [one, other].map(({ text }) => text.replace(/\s+/g, '')) as [string, string];
  return a.endsWith(b) || b.endsWith(a);
}

// ─── The agents ───────────────────────────────────────────────────────────────

/** How one agent draws its screen. */
export type Agent = {
  /** The session's name in the title of its pane. Empty while it has none. */
  readonly nameIn: (title: string) => string;
  /** Whether text in this style is a hint, and not typed. */
  readonly isHint: (style: Style) => boolean;
  /** `inside`: what stands between the edges of its box, without faint hints. */
  readonly readInput: (inside: string) => Input;
  /** Whether a line under its box has the keys of a menu, which then takes what is typed. */
  readonly hasMenuKeys: (line: string) => boolean;
  /** What a line of its screen tells about what it is at; null for most lines. */
  readonly activityIn: (line: string) => Activity | null;
  /** What it did last, when its screen marks that. Null for the last lines. */
  readonly lastIn: (lines: readonly string[]) => string | null;
  /** The lines above its box up to where its answer ends. */
  readonly answerIn: (lines: readonly string[]) => readonly string[];
};

const allOf = (lines: readonly string[]): readonly string[] => lines;

const withoutSign = (title: string): string => title.replace(/^[^\s\p{L}\p{N}] /u, '');
const unless = (untitled: string, name: string): string => (name === untitled ? '' : name);

const CLAUDE: Agent = {
  nameIn: (title) => unless('Claude Code', withoutSign(title)),
  isHint: isFaint,
  readInput: readSignedInput,
  hasMenuKeys,
  activityIn: claudeActivity,
  lastIn: lastMarked,
  answerIn: claudeAnswer,
};

const PI: Agent = {
  nameIn: (title) => unless('pi', title.replace(/^π - /, '')),
  isHint: isFaint,
  readInput: readBareInput,
  hasMenuKeys,
  activityIn: (line) => workIn(line, PI_WORKS),
  lastIn: () => null,
  answerIn: allOf,
};

const AGY: Agent = {
  // "⚑ 1 needs you · Antigravity CLI · A name". Until the first message it leaves the title alone.
  nameIn: (title) => /(?:^|· )Antigravity CLI · (.+)$/.exec(title)?.[1] ?? '',
  isHint: ({ colour }) => colour === '5;103',
  readInput: readSignedInput,
  hasMenuKeys: hasAgyMenuKeys,
  activityIn: (line) => workIn(line, AGY_WORKS),
  lastIn: agyAsked,
  answerIn: allOf,
};

const AGENTS: ReadonlyMap<string, Agent> = new Map([
  ['claude', CLAUDE],
  ['pi', PI],
  ['agy', AGY],
]);

/** The agent that this program is; undefined for any other program. */
export const agentNamed = (command: string): Agent | undefined => AGENTS.get(command);

// ─── The text ─────────────────────────────────────────────────────────────────

/** For a narrow phone: long rules shortened, wide left margins capped, and one empty line at most. */
const tidy = (lines: readonly string[]): string =>
  lines
    .map((line) => line.replace(/[─━╌▔═]{8,}/g, '────────').replace(/^ {5,}/, '    '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');

/** What a captured screen says, without its styles. */
export const screenText = (captured: string): string =>
  tidy(linesOf(captured, isFaint).map(({ text }) => text));

export function readAgentScreen(captured: string, agent: Agent): AgentScreen {
  const lines = linesOf(captured, agent.isHint);
  const box = boxOf(lines, agent);
  const texts = lines.map(({ text }) => text);
  const above = texts.slice(0, box?.top);
  const activity = activityOf(box === null ? texts : texts.slice(0, box.top + 1), agent.activityIn);
  const isOver = box !== null && activity.kind === 'resting';
  return {
    input: box?.input ?? withoutBox(texts, agent),
    activity,
    last: agent.lastIn(above) ?? lastSaid(above, agent.activityIn),
    ending: isOver ? endingOf(agent.answerIn(above), agent.activityIn) : { kind: 'unknown' },
    text: tidy(above),
  };
}
