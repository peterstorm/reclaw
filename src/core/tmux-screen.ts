// ─── The Screen of an Agent ───────────────────────────────────────────────────
//
// Reads what a coding agent shows in its tmux pane: whether it works, what it did
// last, and whether its input box can be typed into (ADR 0033). An agent draws its
// box between two lines across the pane, and draws none under a menu or a question.

/** What stands in the input box of an agent. */
export type Input =
  | { readonly kind: 'empty' }
  /** Somebody typed this and did not send it. */
  | { readonly kind: 'draft'; readonly text: string }
  /** There is no box: a menu or a question takes the keys, or the screen is not known. */
  | { readonly kind: 'closed' };

export type Activity =
  /** `time`: how long, in the agent's words; null when it does not say. */
  | { readonly kind: 'working'; readonly time: string | null }
  /** `at`: when it was done, in the agent's words; null when it does not say. */
  | { readonly kind: 'resting'; readonly at: string | null };

export type AgentScreen = {
  readonly input: Input;
  readonly activity: Activity;
  /** What it said or did last, on one line. Empty on an empty screen. */
  readonly last: string;
  /** What stands above the input box, or everything when there is none. */
  readonly text: string;
};

// ─── Styles ───────────────────────────────────────────────────────────────────

type Line = {
  readonly text: string;
  /** The text without its faint parts: an agent's hints in an empty box are faint. */
  readonly solid: string;
};

const ESC = '\u001b';
const LINK = new RegExp(`${ESC}\\][^${ESC}\u0007]*(?:${ESC}\\\\|\u0007)`, 'g');
const STYLE = new RegExp(`${ESC}\\[([\\d;:]*)m`);

/** Whether text is faint after a style sequence with these codes. */
function faintAfter(codes: string, before: boolean): boolean {
  let faint = before;
  const parts = codes.split(';');
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    // A colour brings its own numbers, and a 2 among them does not mean faint.
    if (code === '38' || code === '48' || code === '58') i += parts[i + 1] === '2' ? 4 : 2;
    else if (code === '2') faint = true;
    else if (code === '' || code === '0' || code === '22') faint = false;
  }
  return faint;
}

/** The lines of a screen that tmux captured with its styles. A style goes on into the next line. */
function linesOf(captured: string): readonly Line[] {
  let faint = false;
  return captured
    .replace(LINK, '')
    .split('\n')
    .map((raw) => {
      let text = '';
      let solid = '';
      // Every second part is the codes of a style.
      for (const [i, part] of raw.split(STYLE).entries()) {
        if (i % 2 === 1) faint = faintAfter(part, faint);
        else {
          text += part;
          if (!faint) solid += part;
        }
      }
      return { text: text.trimEnd(), solid: solid.trimEnd() };
    });
}

// ─── The input box ────────────────────────────────────────────────────────────

const LOWER_EDGE = /^─{10,}$/;
/** Claude writes the name of the session into it, and pi what it is at. */
const UPPER_EDGE = /^──.*─$/;
const PROMPT = /^[❯>!](?:\s|$)/;
/** What stands under a menu or a question. */
const MENU_KEYS =
  /\b(?:enter|return) to (?!interrupt)|\besc to (?:cancel|go back|exit|close)|↑\/↓/i;

type Box = { readonly top: number; readonly input: Input };

function boxOf(lines: readonly Line[], hasPrompt: boolean): Box | null {
  const bottom = lines.findLastIndex(({ text }) => LOWER_EDGE.test(text));
  const top = lines
    .slice(0, Math.max(bottom, 0))
    .findLastIndex(({ text }) => UPPER_EDGE.test(text));
  if (top === -1 || bottom - top < 2) return null;
  if (lines.slice(bottom + 1).some(({ text }) => MENU_KEYS.test(text))) return null;
  const inside = lines.slice(top + 1, bottom).map(({ solid }) => solid);
  if (hasPrompt && !PROMPT.test(inside[0] ?? '')) return null;
  const typed = inside.join('\n').replace(PROMPT, '').trim();
  return { top, input: typed === '' ? { kind: 'empty' } : { kind: 'draft', text: typed } };
}

// ─── What it does ─────────────────────────────────────────────────────────────

const SIGN = '[^\\s\\w●⎿❯─]';
/** "✶ Grooving… (2h 24m 36s · ↓ 89 tokens)", and in its first moment "✶ Grooving…". */
const CLAUDE_WORKS = new RegExp(
  `^${SIGN} \\S.*…(?:$| \\((?:.*? )??((?:\\d+h )?(?:\\d+m )?\\d+s)\\b.*\\)$)`,
);
/** "── ⠹ Working ─────", the upper edge of its box. */
const PI_WORKS = /^── [\u2800-\u28FF] \S/;
/** "✻ Cogitated for 16s · done 3:22 PM" */
const CLAUDE_DONE = new RegExp(`^${SIGN} \\S+ for (?:\\d+[hms] ?)+(?: · done (.+))?$`);

/** "2h 24m 36s" is read better as "2h 24m". */
const roughly = (time: string): string => time.replace(/(?<=[hm]) \d+s$/, '');

const activityIn = (line: string): Activity | null => {
  const works = CLAUDE_WORKS.exec(line);
  if (works !== null) {
    return { kind: 'working', time: works[1] === undefined ? null : roughly(works[1]) };
  }
  if (PI_WORKS.test(line)) return { kind: 'working', time: null };
  const done = CLAUDE_DONE.exec(line);
  return done === null ? null : { kind: 'resting', at: done[1] ?? null };
};

/** The lowest line that says it counts. One that says "done" stays when the next turn begins. */
function activityOf(lines: readonly string[]): Activity {
  for (const line of lines.toReversed()) {
    const activity = activityIn(line);
    if (activity !== null) return activity;
  }
  return { kind: 'resting', at: null };
}

const BULLET = '● ';
/** "45489 tokens", at the right under everything. */
const COUNTER = /^\s*[\d,.]+k? tokens$/;

/** The last thing Claude marks with a bullet, with the lines it goes on in; else the last two lines. */
function lastOf(lines: readonly string[]): string {
  const start = lines.findLastIndex((line) => line.startsWith(BULLET));
  if (start === -1) {
    const said = lines.filter(
      (line) => line.trim() !== '' && !COUNTER.test(line) && activityIn(line) === null,
    );
    return said
      .slice(-2)
      .map((line) => line.trim())
      .join(' ');
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !/^ {2}[^\s⎿]/.test(line));
  const more = end === -1 ? rest : rest.slice(0, end);
  return [lines[start]?.slice(BULLET.length) ?? '', ...more].map((line) => line.trim()).join(' ');
}

// ─── The text ─────────────────────────────────────────────────────────────────

/** For a narrow phone: no wide lines, no wide margins, and one empty line at most. */
const tidy = (lines: readonly string[]): string =>
  lines
    .map((line) => line.replace(/[─━╌▔═]{8,}/g, '────────').replace(/^ {5,}/, '    '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');

/** What a captured screen says, without its styles. */
export const screenText = (captured: string): string =>
  tidy(linesOf(captured).map(({ text }) => text));

/** `hasPrompt`: the agent begins its input with a sign, as Claude does. pi leaves the box bare. */
export function readAgentScreen(
  captured: string,
  { hasPrompt }: { readonly hasPrompt: boolean },
): AgentScreen {
  const lines = linesOf(captured);
  const box = boxOf(lines, hasPrompt);
  const texts = lines.map(({ text }) => text);
  const above = texts.slice(0, box?.top);
  return {
    input: box?.input ?? { kind: 'closed' },
    activity: activityOf(box === null ? texts : texts.slice(0, box.top + 1)),
    last: lastOf(above),
    text: tidy(above),
  };
}
