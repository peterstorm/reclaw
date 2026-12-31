import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  agyFresh,
  agyQuestion,
  agyWorks,
  claudeCutPermission,
  claudeDraft,
  claudeMenu,
  claudeOwnWords,
  claudePermission,
  claudeQuestion,
  claudeQueued,
  claudeSeveral,
  claudeShell,
  piDraft,
  piFresh,
  piOverwritten,
  piSettings,
} from './__fixtures__/tmux-screens.js';
import {
  type Answered,
  PANE_FORMAT,
  type Pane,
  type PaneRef,
  type SeenPane,
  type TmuxPress,
  type TypedText,
  answeredNote,
  answersIn,
  askWhatToSay,
  describeTmuxFailure,
  findPane,
  holds,
  isTmuxCommand,
  overviewPages,
  paneText,
  parsePanes,
  parseTmuxPress,
  parseTypedText,
  refusalOf,
  seePane,
  tmuxCallbackData,
  tmuxMessage,
  toldText,
} from './tmux-pane.js';
import { err, ok } from './types.js';

const paneOf = (fields: readonly (string | number)[]): Pane => {
  const panes = parsePanes(`${fields.join('\t')}\n`);
  const [pane] = panes.ok ? panes.value : [];
  if (pane === undefined) throw new Error('no pane');
  return pane;
};
const LOOM = ['%1', 87147, '0', 1, 0, 'claude', '/home/user/dev/loom', '✳ Loom roadmap'] as const;
const loom = paneOf(LOOM);
const shell = paneOf(['%7', 4321, 'work', 0, 1, 'zsh', '/', 'homelab']);
const RESTING = `● Done.\n${'─'.repeat(20)}\n❯ \n${'─'.repeat(20)}\n`;

describe('parsePanes', () => {
  it('reads what the format asks for', () => {
    expect(PANE_FORMAT.split('\t')).toHaveLength(LOOM.length);
    expect(loom).toEqual({
      id: '%1',
      pid: 87147,
      session: '0',
      window: 1,
      index: 0,
      command: 'claude',
      directory: '/home/user/dev/loom',
      title: '✳ Loom roadmap',
    });
  });

  it('reads no lines as no panes', () => {
    expect(parsePanes('')).toEqual({ ok: true, value: [] });
  });

  it('names a line that is no pane', () => {
    const bad = ['1', ...LOOM.slice(1)].join('\t');
    expect(parsePanes(`${LOOM.join('\t')}\n${bad}`)).toEqual({ ok: false, error: bad });
    expect(parsePanes('%1\t2').ok).toBe(false);
  });
});

describe('findPane', () => {
  it('wants the id and the process', () => {
    expect(findPane([shell, loom], loom)).toBe(loom);
    expect(findPane([loom], { id: loom.id, pid: 1 })).toBeUndefined();
    expect(findPane([loom], { id: shell.id, pid: loom.pid })).toBeUndefined();
  });
});

describe('the buttons', () => {
  const ref = fc
    .tuple(fc.nat(999_999_999), fc.nat(4_194_304))
    .map(([id, pid]): PaneRef => paneOf([`%${id}`, pid, '0', 0, 0, 'zsh', '/', '']))
    .map(({ id, pid }) => ({ id, pid }));

  it('come back as they were sent, and fit in 64 bytes', () => {
    const press = fc.oneof(
      fc.constant<TmuxPress>({ kind: 'all' }),
      fc.record({ kind: fc.constantFrom('look' as const, 'write' as const), ref }),
    );
    fc.assert(
      fc.property(press, (sent) => {
        const data = tmuxCallbackData(sent);
        expect(parseTmuxPress(data)).toEqual(sent);
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      }),
    );
  });

  it.each(['stop:1', 'fugue:show:x', 'tmux', 'tmux:all:1', 'tmux:look:1:2', 'tmux:kill:%1:2', ''])(
    'are not %j',
    (data) => {
      expect(parseTmuxPress(data)).toBeNull();
    },
  );
});

describe('the overview', () => {
  const second = paneOf(['%2', 5, '0', 1, 1, 'nvim', '/home/user/notes', 'x']);

  it('has every pane with its number, its place and what it is at', () => {
    const [page, ...more] = overviewPages([
      seePane(loom, claudeQueued),
      seePane(second, 'one\ntwo\n\n'),
      seePane(shell, null),
    ]);
    expect(more).toEqual([]);
    expect(page?.text).toBe(
      [
        '🖥 tmux · Session 0',
        '',
        '1. Loom roadmap',
        'window 1, pane 0 · claude in loom',
        '⏳ works for 6s now',
        'Bash(sleep 6; echo hi)',
        '',
        '2. nvim',
        'window 1, pane 1 · nvim in notes',
        'two',
        '',
        'Session work',
        '',
        '3. zsh',
        'window 0 · zsh in /',
        'Its screen could not be read.',
      ].join('\n'),
    );
    expect(page?.numbered).toEqual([
      { number: 1, ref: { id: '%1', pid: 87147 } },
      { number: 2, ref: { id: '%2', pid: 5 } },
      { number: 3, ref: { id: '%7', pid: 4321 } },
    ]);
  });

  it('says that an agent asks, waits, or has a draft', () => {
    const says = (screen: string) => overviewPages([seePane(loom, screen)])[0]?.text;
    expect(says(claudeQuestion)).toContain('❓ asks you something');
    expect(says(RESTING)).toContain('💤 waits for you\nDone.');
    const waits = RESTING.replace(
      '● Done.',
      '● Done.\n\n✻ Worked for 9s · done 1:42 PM · 1 monitor still running\n',
    );
    expect(says(waits)).toContain('⏳ goes on by itself, done 1:42 PM · 1 monitor still running');
    expect(says(waits.replace('Done.', 'Shall I go on?'))).toContain(
      '💤 waits for you, done 1:42 PM · 1 monitor still running',
    );
    const pi = paneOf(['%1', 11, '0', 0, 0, 'pi', '/dev/loom', 'pi']);
    const covered = paneText(seePane(pi, piOverwritten));
    expect(covered).toContain('⏳ works · its input cannot be seen');
    expect(refusalOf(seePane(pi, piOverwritten))).toEqual({ kind: 'covered' });
    expect(says(claudeDraft)).toMatch(
      /💤 waits for you, done \d+:\d\d PM · ✏️ something stands in its input/,
    );
  });

  it('calls a pane after its directory while the agent has no name for it', () => {
    const name = (title: string, command = 'claude') =>
      overviewPages([seePane({ ...loom, title, command }, null)])[0]?.text.split('\n')[2];
    expect(name('✳ Claude Code')).toBe('1. loom');
    expect(name('')).toBe('1. loom');
    expect(name('π - loom', 'pi')).toBe('1. loom');
    expect(name('Über uns')).toBe('1. Über uns');
    // agy leaves the machine's name there until its first message.
    expect(name('homelab', 'agy')).toBe('1. loom');
    expect(name('Antigravity CLI · A greeting', 'agy')).toBe('1. A greeting');
    expect(name('⚑ 1 needs you · Antigravity CLI · A greeting', 'agy')).toBe('1. A greeting');
  });

  it('shows all panes, each once, on pages that Telegram takes', () => {
    const panes = fc.array(
      fc.record({ title: fc.string({ maxLength: 300 }), session: fc.constantFrom('a', 'b') }),
      { maxLength: 60 },
    );
    fc.assert(
      fc.property(panes, (some) => {
        const seen: readonly SeenPane[] = some.map((fields, i) =>
          seePane({ ...loom, ...fields, pid: i }, `● ${'long '.repeat(80)}`),
        );
        const pages = overviewPages(seen);
        expect(pages.flatMap(({ numbered }) => numbered.map(({ ref }) => ref.pid))).toEqual(
          some.map((_, i) => i),
        );
        for (const { text } of pages) {
          expect(text.length).toBeLessThanOrEqual(4096);
          expect(tmuxMessage(text)).toEqual({ kind: 'overview' });
        }
      }),
      { numRuns: 30 },
    );
  });
});

describe('a message about a pane', () => {
  it('names it, says what it is at, and ends with its screen', () => {
    expect(paneText(seePane(loom, RESTING))).toBe(
      '🖥 Loom roadmap\n%1 · 87147 · claude in loom\n💤 waits for you\n\n● Done.',
    );
    expect(paneText(seePane(shell, '$ ls\n'))).toBe('🖥 zsh\n%7 · 4321 · zsh in /\n\n$ ls');
    expect(paneText(seePane(shell, null))).toContain('could not be read');
  });

  it('has the end of a long screen, from the start of a line', () => {
    const lines = Array.from({ length: 900 }, (_, i) => `line ${i}`);
    const text = paneText(seePane(shell, lines.join('\n')));
    expect(text).toMatch(/\n…\nline \d+\n/);
    expect(text.endsWith('line 899')).toBe(true);
    expect(text.length).toBeLessThan(3_300);
    const one = paneText(seePane(shell, `${'👍'.repeat(3_000)}x`));
    expect(one.isWellFormed()).toBe(true);
  });

  it('is known again by its text, whatever the pane is called and shows', () => {
    const any = fc.string({ unit: 'binary', maxLength: 120 });
    fc.assert(
      fc.property(any, any, any, any, (title, directory, command, screen) => {
        const pane = { ...loom, title, directory, command };
        const ref = { kind: 'pane', ref: { id: loom.id, pid: loom.pid } };
        expect(tmuxMessage(paneText(seePane(pane, screen)))).toEqual(ref);
        expect(tmuxMessage(askWhatToSay(pane))).toEqual(ref);
        expect(tmuxMessage(toldText(pane, { kind: 'sent' }))).toEqual(ref);
      }),
    );
  });

  it.each([undefined, '', 'hello', '🖥 a\nb', 'x\n%1 · 2 · zsh in /', 'no 🖥 a\n%1 · 2 · zsh in /'])(
    'is not %j',
    (text) => {
      expect(tmuxMessage(text)).toBeNull();
    },
  );
});

describe('parseTypedText', () => {
  it('keeps lines, and nothing that a terminal takes for a key', () => {
    expect(parseTypedText('  one\r\ntwo\tthree \u001b[201~\u0003\n')).toEqual(
      ok('one\ntwo three [201~'),
    );
    expect(parseTypedText('/compact')).toEqual(ok('/compact'));
    expect(parseTypedText('\u0007 \n')).toEqual(err('nothing'));
  });

  it('is never a command for the shell of an agent', () => {
    expect(parseTypedText('!ls')).toEqual(err('shell'));
    expect(parseTypedText(' \u001b\n! ls')).toEqual(err('shell'));
    expect(parseTypedText('go on!').ok).toBe(true);
  });

  it('is the same when it is done again', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (said) => {
        const typed = parseTypedText(said);
        if (!typed.ok) return;
        expect(parseTypedText(typed.value)).toEqual(typed);
        expect(typed.value).not.toMatch(/(?!\n)\p{Cc}/u);
      }),
    );
  });
});

describe('holds', () => {
  const text = (said: string): TypedText => {
    const typed = parseTypedText(said);
    if (!typed.ok) throw new Error(typed.error);
    return typed.value;
  };
  const draft = (seen: string) => ({ kind: 'draft', text: seen }) as const;

  it.each([
    ['the text', 'go on', 'go on'],
    ['a text that the box broke', 'one two three', 'one two\n  three'],
    ['the end of a text that is too long for the box', 'one two three', 'two three'],
    ['what Claude shows for a long paste', 'one\ntwo', '[Pasted text #1 +40 lines]'],
    ['what pi shows for one', 'one\ntwo', '[paste #1 +40 lines]'],
    ['signs that the terminal draws differently', '👍🏽 ok', '👍 ok'],
    ['nothing but signs', '👍🏽', '👍'],
  ])('knows %s', (_, said, seen) => {
    expect(holds(draft(seen), text(said))).toBe(true);
  });

  it.each([
    ['another text', 'go on', 'stop'],
    ['a completed word', 'see @sr', 'see @src'],
    ['signs in place of words', 'go on', '→ …'],
    ['words in place of signs', '👍', 'yes'],
  ])('does not take %s for it', (_, said, seen) => {
    expect(holds(draft(seen), text(said))).toBe(false);
  });

  it('is only true for a box with something in it', () => {
    const others = [
      { kind: 'empty' },
      { kind: 'shell' },
      { kind: 'closed', menu: null },
      null,
    ] as const;
    for (const input of others) expect(holds(input, text('go on'))).toBe(false);
  });
});

describe('isTmuxCommand', () => {
  it('knows the command in any case, and no longer word', () => {
    expect([' /TMUX ', '/tmux now'].every(isTmuxCommand)).toBe(true);
    expect(['/tmuxes', 'see /tmux', '/compact'].some(isTmuxCommand)).toBe(false);
  });
});

describe('what a pane asks', () => {
  const answers = (screen: string) => answersIn(seePane(loom, screen)).map(({ label }) => label);

  it.each([
    ['a permission', claudePermission, '🔐 asks for your permission', 'allow more than this once'],
    ['one that does not fit', claudeCutPermission, '🔐 asks', 'You may not see all of it here'],
    [
      'a question',
      claudeQuestion,
      '❓ asks you something',
      'reply to this message in your own words',
    ],
    [
      'one with several answers',
      claudeSeveral,
      '❓ asks you something',
      'It takes several answers',
    ],
    ['one with words in it', claudeOwnWords, '❓ asks', 'can only be given at the computer now'],
    ['another menu', claudeMenu, '📋 has a menu open', 'answered at the computer'],
  ])('is said of %s, with how to answer', (_, screen, state, how) => {
    const said = paneText(seePane(loom, screen), '🔔 A note.');
    expect(said).toContain(`\n🔔 A note.\n\n${state}`);
    expect(said.split('\n').at(-1)).toMatch(/^☝️/);
    expect(said.split('\n').at(-1)).toContain(how);
  });

  it('has no yes under a message that shows only the end of it', () => {
    const long = claudePermission.replace(' && echo done', ` && echo ${'x'.repeat(3_000)}`);
    expect(answers(claudePermission)).toEqual(['Yes', 'No']);
    expect(answers(long)).toEqual(['No']);
    expect(paneText(seePane(loom, long))).toContain('You may not see all of it here');
  });

  it('is nothing in an input box, a shell or a pane that was not seen', () => {
    expect(answers(RESTING)).toEqual([]);
    expect(answersIn(seePane(shell, claudePermission))).toEqual([]);
    expect(answersIn(seePane(loom, null))).toEqual([]);
    expect(paneText(seePane(loom, RESTING))).not.toContain('☝️');
  });
});

describe('answeredNote', () => {
  it('says what became of the answer', () => {
    const said = (answered: Answered) => answeredNote(answered, 'Yes');
    expect(said({ kind: 'answered' })).toBe('✅ Answered: Yes');
    expect(said({ kind: 'other-question' })).toContain('Not answered. That question is not there');
    expect(said({ kind: 'not-marked' })).toContain('Enter was not pressed');
    expect(said({ kind: 'not-written' })).toContain('have to be removed at the computer');
    expect(said({ kind: 'not-known' })).toContain('Enter was pressed, but');
    expect(said({ kind: 'still-asks' })).toContain('the question is still there');
    expect(said({ kind: 'failed', failure: { kind: 'not-running' } })).toContain('No tmux');
  });
});

describe('refusalOf', () => {
  it('lets only an empty input box be typed into', () => {
    expect(refusalOf(seePane(loom, RESTING))).toBeNull();
    expect(refusalOf(seePane(loom, claudeQueued))).toBeNull();
    expect(refusalOf(seePane(loom, claudeQuestion))).toMatchObject({ kind: 'closed' });
    expect(refusalOf(seePane(loom, claudeDraft))).toMatchObject({ kind: 'draft' });
    expect(refusalOf(seePane(loom, null))).toEqual({ kind: 'unseen' });
    expect(refusalOf(seePane(loom, claudeShell))).toEqual({ kind: 'shell' });
    expect(refusalOf(seePane(shell, RESTING))).toEqual({ kind: 'no-agent' });
  });

  it('knows how each agent draws its box', () => {
    const pi = { ...loom, command: 'pi' };
    expect(refusalOf(seePane(pi, piFresh))).toBeNull();
    expect(refusalOf(seePane(pi, piDraft))).toMatchObject({ kind: 'draft' });
    expect(refusalOf(seePane(pi, piSettings))).toMatchObject({ kind: 'draft' });
    const agy = { ...loom, command: 'agy' };
    expect(refusalOf(seePane(agy, agyFresh))).toBeNull();
    expect(refusalOf(seePane(agy, agyWorks))).toBeNull();
    expect(refusalOf(seePane(agy, agyQuestion))).toMatchObject({ kind: 'closed' });
  });
});

describe('toldText', () => {
  it('says what became of the text', () => {
    const said = (told: Parameters<typeof toldText>[1]) => toldText(loom, told).split('\n').at(-1);
    expect(said({ kind: 'sent' })).toBe('✉️ Sent.');
    expect(said({ kind: 'not-seen' })).toContain('Enter was not pressed');
    expect(said({ kind: 'not-known' })).toContain('Enter was pressed, but');
    expect(said({ kind: 'changed' })).toContain('something else stands in the input');
    expect(said({ kind: 'refused', why: { kind: 'shell' } })).toContain('shell mode');
    expect(said({ kind: 'not-sent' })).toContain('Enter did not send it');
    expect(said({ kind: 'failed', failure: { kind: 'not-running' } })).toContain('No tmux');
    expect(said({ kind: 'refused', why: { kind: 'closed' } })).toMatch(/^⚠️ Nothing was typed\./);
    expect(said({ kind: 'refused', why: { kind: 'covered' } })).toContain('printed over its input');
    expect(said({ kind: 'refused', why: { kind: 'no-agent' } })).toContain('No agent');
    expect(said({ kind: 'refused', why: { kind: 'unseen' } })).toContain('could not be read');
    const draft = said({ kind: 'refused', why: { kind: 'draft', text: `a\nb${'c'.repeat(900)}` } });
    expect(draft).toContain('“a bccc');
    expect(draft?.length).toBeLessThan(300);
  });

  it('has the reason of tmux', () => {
    expect(describeTmuxFailure({ kind: 'failed', detail: "can't\nfind pane" })).toBe(
      "tmux did not do it: can't find pane",
    );
  });
});
