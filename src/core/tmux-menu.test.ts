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
  isSameQuestion,
  isSeenWhole,
  menuIdSchema,
  readMenu,
  rowForReply,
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
    expect(menu).toMatchObject({ kind: 'permission', marked: 1, isWhole: true });
    expect(menu.options).toHaveLength(4);
    expect(menu).not.toHaveProperty('ownWords');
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
    expect(read(claudeSeveral)).toMatchObject({ kind: 'several' });
  });

  it('has no row for own words on the last page of a question', () => {
    const last = `${EDGE}\n  Ask  Drink ✔   Submit\n\n  ❯ 1. Submit answers\n    2. Cancel\n`;
    expect(read(last)).toMatchObject({ kind: 'question', ownWords: null });
    expect(labels(read(last))).toEqual(['1. Submit answers', '2. Cancel']);
  });

  it.each(['No, use the other one', 'cancel that', 'green tea', '2. Coffee'])(
    'knows the row for own words when “%s” stands in it',
    (written) => {
      const typed = claudeQuestion.replace('Type something else', written);
      expect(read(typed)).toMatchObject({
        ownWords: { number: 3, written },
        id: read(claudeQuestion).id,
      });
    },
  );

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

  it('needs the edge above, and nothing left out below', () => {
    const whole = permission(['echo a'], ['Yes', 'No']);
    const noEdge = read(whole.replace(EDGE, ''));
    const cutBelow = read(whole.replace(' tab to', ' ↑ 5 more lines\n tab to'));
    expect(read(whole).isWhole).toBe(true);
    for (const menu of [noEdge, cutBelow]) {
      expect(menu.isWhole).toBe(false);
      expect(labels(menu)).toEqual(['2. No']);
    }
  });

  it('takes no shorter line for the edge', () => {
    const lure = `${'─'.repeat(40)}\n Ask\n`;
    const menu = read(
      permission(['rm -rf x'], ['Yes', 'Yes, and always allow', 'No']).replace(
        ' Do you',
        `${lure} Do you`,
      ),
    );
    expect(menu.kind).toBe('permission');
    expect(menu.text).toContain('rm -rf x');
    expect(labels(menu)).toEqual(['1. Yes', '3. No']);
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
  it('stays the same when the mark moves and rows are ticked', () => {
    const rows = ['Yes', 'No'];
    const first = permission(['x'], rows);
    const next = first.replace('❯ 1.', '  1.').replace('  2.', '❯ 2.');
    expect(read(next).marked).toBe(2);
    expect(read(next).id).toBe(read(first).id);
    expect(read(claudeSeveral.replace('[✔]', '[ ]')).id).toBe(read(claudeSeveral).id);
    expect(read(claudeQuestion).id).toMatch(/^[0-9a-f]{14}$/);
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

  it('is another for a command that differs in signs, and for the same one asked again', () => {
    const idOf = (command: string, above = '') =>
      read(above + permission([command], ['Yes', 'No'])).id;
    expect(idOf('make > f')).not.toBe(idOf('make >> f'));
    expect(idOf('make > f')).not.toBe(idOf('make f'));
    expect(idOf('./build')).not.toBe(idOf('/build'));
    expect(idOf('make', '● Done.\n')).not.toBe(idOf('make'));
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
        // A yes is only offered when the question is read from its title on, with all of the command.
        if (offered.includes('1. Yes')) {
          expect(menu.text).toContain(' Bash command');
          expect(isSeenWhole(menu.text, menu)).toBe(true);
          const flat = (text: string) => text.replace(/[\s❯>]/g, '');
          expect(flat(menu.text)).toContain(flat(linesOf(command.join('\n')).join('')));
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe('isSameQuestion', () => {
  it('does not mind that the screen scrolled, but another command', () => {
    const one = read(permission(['make > f'], ['Yes', 'No']));
    expect(isSameQuestion(one, read(`more\n${permission(['make > f'], ['Yes', 'No'])}`))).toBe(
      true,
    );
    expect(isSameQuestion(one, read(permission(['make >> f'], ['Yes', 'No'])))).toBe(false);
  });
});

describe('rowForReply', () => {
  const shown = screenText(claudeQuestion);

  it('is the row for own words, under a message that shows the question', () => {
    expect(rowForReply(read(claudeQuestion), shown)).toBe(3);
    expect(rowForReply(read(claudeQuestion), 'the end of it')).toBeNull();
  });

  it('is none when something stands there, and in any other menu', () => {
    expect(rowForReply(read(claudeOwnWords), screenText(claudeOwnWords))).toBeNull();
    for (const screen of [claudePermission, claudeSeveral, claudeMenu]) {
      expect(rowForReply(read(screen), screenText(screen))).toBeNull();
    }
  });
});

describe('showsMenu', () => {
  it('compares what a message says, not how it is broken into lines', () => {
    const menu = read(claudeQuestion);
    expect(showsMenu(screenText(claudeQuestion).replace(/\s+/g, ' '), menu)).toBe(true);
    expect(showsMenu(screenText(claudePermission), menu)).toBe(false);
  });
});
