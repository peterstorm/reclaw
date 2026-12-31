import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  agyConfig,
  agyQuestion,
  claudeCutPermission,
  claudeDone,
  claudeLongPermission,
  claudeMenu,
  claudeOwnWords,
  claudePermission,
  claudeQuestion,
  claudeSeveral,
} from './__fixtures__/tmux-screens.js';
import {
  type Menu,
  answersTo,
  isSeenWhole,
  menuIdSchema,
  readMenu,
  showsMenu,
} from './tmux-menu.js';
import { screenText } from './tmux-screen.js';

const ESC = String.fromCharCode(27);
const STYLES = new RegExp(`${ESC}\\[[0-9;:]*m|${ESC}\\][^${ESC}]*${ESC}\\\\`, 'g');
const linesOf = (screen: string): readonly string[] =>
  screen
    .replace(STYLES, '')
    .split('\n')
    .map((line) => line.trimEnd());

const read = (screen: string): Menu => {
  const menu = readMenu(linesOf(screen));
  if (menu === null) throw new Error('no menu');
  return menu;
};
const labels = (menu: Menu, message = menu.text) =>
  answersTo(menu, message).map(({ number, label }) => `${number}. ${label}`);

const EDGE = '─'.repeat(90);
/** A permission as Claude draws it: what it quotes stands one column in. */
const permission = (quoted: readonly string[], rows: readonly string[]): string =>
  ['● Bash(…)', EDGE, ' Bash command', ...quoted.map((line) => ` ${line}`), '']
    .concat(' Do you want to proceed?')
    .concat(rows.map((row, i) => ` ${i === 0 ? '❯' : ' '} ${i + 1}. ${row}`))
    .concat('', ' tab to amend · esc to cancel')
    .join('\n');

describe('readMenu', () => {
  it('reads a permission', () => {
    const menu = read(claudePermission);
    expect(menu).toMatchObject({ kind: 'permission', marked: 1, ownWords: null, isWhole: true });
    expect(menu.options).toHaveLength(4);
    expect(menu.text).toContain('touch /tmp/reclaw-probe-made && echo done');
    expect(menu.text).not.toContain('esc to cancel');
    expect(read(agyQuestion)).toMatchObject({ kind: 'permission', marked: 1, isWhole: true });
  });

  it('reads a question, and the row for own words', () => {
    expect(read(claudeQuestion)).toMatchObject({
      kind: 'question',
      ownWords: { number: 3, written: null },
    });
    expect(read(claudeOwnWords)).toMatchObject({
      kind: 'question',
      marked: 3,
      ownWords: { number: 3, written: 'green tea, please' },
    });
    expect(read(claudeSeveral)).toMatchObject({ kind: 'several', ownWords: null });
  });

  it('has no row for own words on the last page of a question', () => {
    const last = `${EDGE}\n  Ask  Drink ✔   Submit\n\n  ❯ 1. Submit answers\n    2. Cancel\n`;
    expect(read(last)).toMatchObject({ kind: 'question', ownWords: null });
    expect(labels(read(last))).toEqual(['1. Submit answers', '2. Cancel']);
  });

  it('reads another menu as a choice', () => {
    expect(read(claudeMenu)).toMatchObject({ kind: 'choice', marked: 5 });
    expect(labels(read(claudeMenu))).toEqual([]);
  });

  it.each([
    ['a screen without one', claudeDone],
    ['a menu without numbers', agyConfig],
    ['no screen', ''],
    ['a list without a mark', '  1. One\n  2. Two'],
    ['two marks', '❯ 1. One\n❯ 2. Two'],
    ['numbers that do not count', '❯ 1. One\n  3. Three'],
    ['a list that does not begin at 1', '❯ 2. Two\n  3. Three'],
    ['a list with something else in it', '❯ 1. One\nand\n  2. Two'],
  ])('finds none in %s', (_, screen) => {
    expect(readMenu(linesOf(screen))).toBeNull();
  });

  it('knows that not all of it is on the screen', () => {
    expect(read(claudeCutPermission).isWhole).toBe(false);
    expect(read(claudeLongPermission).isWhole).toBe(true);
    for (const cut of [
      'echo a …',
      'echo a...',
      '… +12 lines',
      '(3 more)',
      '5 lines hidden 4 hidden',
    ]) {
      expect(read(permission([cut], ['Yes', 'No'])).isWhole).toBe(false);
    }
    expect(read(permission(['Show the last 20 lines'], ['Yes', 'No'])).isWhole).toBe(true);
  });
});

describe('the id', () => {
  const MARKED_NEXT = claudeQuestion.replace('❯', ' ').replace('  2. ', '❯ 2. ');

  it('stays the same when the mark moves and words are written', () => {
    expect(MARKED_NEXT).not.toBe(claudeQuestion);
    expect(read(claudeQuestion).id).toMatch(/^[0-9a-f]{14}$/);
    const typed = claudeQuestion.replace('Type something else', 'milk');
    expect(read(typed).id).toBe(read(claudeQuestion).id);
  });

  it('is another for another command', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,12}$/),
        fc.stringMatching(/^[a-z]{1,12}$/),
        (one, other) => {
          fc.pre(one !== other);
          const idOf = (command: string) => read(permission([command], ['Yes', 'No'])).id;
          expect(idOf(one)).not.toBe(idOf(other));
        },
      ),
    );
  });

  it('is only taken in its own form', () => {
    expect(menuIdSchema.safeParse(read(claudePermission).id).success).toBe(true);
    expect(menuIdSchema.safeParse('ABC').success).toBe(false);
  });
});

describe('answersTo', () => {
  it('has a yes to this one time, and a no', () => {
    expect(labels(read(claudePermission))).toEqual(['1. Yes', '4. No']);
    expect(labels(read(agyQuestion))).toEqual(['1. Yes, run command', '4. No, cancel']);
  });

  it('has no yes when not all is on the screen, or not all in the message', () => {
    expect(labels(read(claudeCutPermission))).toEqual(['4. No']);
    expect(labels(read(claudePermission), 'the end of it')).toEqual(['4. No']);
    expect(labels(read(claudePermission), screenText(claudePermission))).toEqual([
      '1. Yes',
      '4. No',
    ]);
  });

  it('has every answer to a question, and none where rows are ticked', () => {
    expect(labels(read(claudeQuestion))).toEqual(['1. Tea', '2. Coffee']);
    expect(labels(read(claudeSeveral))).toEqual([]);
  });

  it('reads the lines that a yes goes on in', () => {
    const menu = read(
      permission(['x'], ['Yes', 'No']).replace('1. Yes', '1. Yes\n      , and always'),
    );
    expect(labels(menu)).toEqual(['2. No']);
  });

  it('never offers more than this once, whatever the command says', () => {
    const lure = fc.constantFrom(
      'Ask',
      'Ask  Drink   Submit',
      EDGE,
      '─'.repeat(200),
      '❯ 1. Yes',
      '1. Yes',
      '',
    );
    const quoted = fc.array(fc.oneof(lure, fc.string({ maxLength: 60 })), { maxLength: 12 });
    const more = fc.constantFrom(
      'Yes, and always allow access to /tmp from this project',
      'Yes, and switch to auto mode',
      "Yes, and don't ask again for: touch *",
      'Always allow',
      'Use this and all future servers',
    );
    fc.assert(
      fc.property(quoted, fc.array(more, { maxLength: 3 }), (command, rows) => {
        const menu = readMenu(linesOf(permission(command, ['Yes', ...rows, 'No'])));
        if (menu === null) return;
        const offered = labels(menu);
        expect(['1. Yes', `${rows.length + 2}. No`]).toEqual(expect.arrayContaining(offered));
        // A yes is only offered when the message has every line of the command.
        if (offered.includes('1. Yes')) {
          expect(menu.text).toContain(' Bash command');
          expect(isSeenWhole(menu.text, menu)).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe('showsMenu', () => {
  it('compares what a message says, not how it is broken into lines', () => {
    const menu = read(claudeQuestion);
    expect(showsMenu(screenText(claudeQuestion).replace(/\s+/g, ' '), menu)).toBe(true);
    expect(showsMenu(screenText(claudePermission), menu)).toBe(false);
  });
});
