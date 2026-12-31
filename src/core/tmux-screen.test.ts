import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  agyCommand,
  agyConfig,
  agyDraft,
  agyFresh,
  agyLogin,
  agyQuestion,
  agyRests,
  agySays,
  agyShell,
  agyTrust,
  agyWorks,
  claudeAsksInWords,
  claudeDone,
  claudeDraft,
  claudeFresh,
  claudeMenu,
  claudePermission,
  claudeQuestion,
  claudeQueued,
  claudeShell,
  claudeShellTyped,
  piAsksInWords,
  piDraft,
  piFresh,
  piOverwritten,
  piSettings,
  piShell,
  piWorks,
} from './__fixtures__/tmux-screens.js';
import {
  type Agent,
  type Ending,
  agentNamed,
  asksInWords,
  doingOf,
  isSameEnding,
  readAgentScreen,
  screenText,
} from './tmux-screen.js';

const agentOf = (command: string): Agent => {
  const agent = agentNamed(command);
  if (agent === undefined) throw new Error(`${command} is no agent`);
  return agent;
};
const CLAUDE = agentOf('claude');
const PI = agentOf('pi');
const AGY = agentOf('agy');
const EDGE = '─'.repeat(40);
const DIM = '\u001b[2m';
const PLAIN = '\u001b[0m';

const claude = (above: string, inside: string, under = '  -- INSERT --'): string =>
  [above, EDGE, inside, EDGE, under, ''].join('\n');

describe('the input box', () => {
  it.each([
    ['Claude with its grey suggestion', claudeFresh, CLAUDE],
    ['Claude after a turn', claudeDone, CLAUDE],
    ['Claude at work, with a message that waits', claudeQueued, CLAUDE],
    ['pi', piFresh, PI],
    ['pi at work', piWorks, PI],
    ['agy with its hint, which is grey and not faint', agyFresh, AGY],
    ['agy after a turn', agyRests, AGY],
    ['agy at work, which “esc” would cancel', agyWorks, AGY],
  ])('is empty: %s', (_, screen, agent) => {
    expect(readAgentScreen(screen, agent).input).toEqual({ kind: 'empty' });
  });

  it('has the draft that somebody typed', () => {
    expect(readAgentScreen(claudeDraft, CLAUDE).input).toEqual({
      kind: 'draft',
      text: 'line one\n  line two',
    });
    expect(readAgentScreen(piDraft, PI).input).toEqual({ kind: 'draft', text: 'a draft\nsecond' });
    expect(readAgentScreen(agyDraft, AGY).input).toEqual({ kind: 'draft', text: 'my draft' });
  });

  it('has a command of agy, under which it lists completions', () => {
    expect(readAgentScreen(agyCommand, AGY).input).toEqual({ kind: 'draft', text: '/config' });
  });

  it.each([
    ['Claude', claudeShell, CLAUDE],
    ['Claude, with a command', claudeShellTyped, CLAUDE],
    ['pi', piShell, PI],
    ['agy', agyShell, AGY],
  ])('is in shell mode, and not empty, after a “!”: %s', (_, screen, agent) => {
    expect(readAgentScreen(screen, agent).input).toEqual({ kind: 'shell' });
  });

  it('is not empty when pi draws a menu in its place', () => {
    expect(readAgentScreen(piSettings, PI).input.kind).toBe('draft');
  });

  it.each([
    ['a menu', claudeMenu, CLAUDE],
    ['a question', claudeQuestion, CLAUDE],
    ['an empty screen', '', CLAUDE],
    ['a menu of agy', agyConfig, AGY],
    ['a permission that agy asks for', agyQuestion, AGY],
    ['its question about a folder', agyTrust, AGY],
    ['its login', agyLogin, AGY],
  ])('is closed under %s', (_, screen, agent) => {
    expect(readAgentScreen(screen, agent).input).toMatchObject({ kind: 'closed' });
  });

  it('is closed when an old box stands above a menu', () => {
    const menu = '  ❯ 1. Yes\n    2. No\n  ↑/↓ to navigate · enter to select · esc to cancel';
    expect(readAgentScreen(claude('', '❯ ', menu), CLAUDE).input).toMatchObject({
      kind: 'closed',
      menu: { options: [{ label: 'Yes' }, { label: 'No' }] },
    });
  });

  it('is closed when what stands between the edges is no prompt of Claude', () => {
    expect(readAgentScreen(claude('', ''), CLAUDE).input).toEqual({ kind: 'closed', menu: null });
    expect(readAgentScreen(claude('', '  Do you want this?'), CLAUDE).input.kind).toBe('closed');
  });

  it('is closed when it has only one edge, or nothing between two', () => {
    expect(readAgentScreen(`${EDGE}\n❯ \n`, CLAUDE).input.kind).toBe('closed');
    expect(readAgentScreen(`${EDGE}\n${EDGE}\n`, PI).input.kind).toBe('closed');
  });

  it('may be interrupted: that is no menu', () => {
    const under = '  ⏵⏵ auto mode on · esc to interrupt · ← 10 agents';
    expect(readAgentScreen(claude('', '❯ ', under), CLAUDE).input.kind).toBe('empty');
  });

  it('takes a 2 inside a colour for a colour', () => {
    const typed = (style: string) =>
      readAgentScreen(claude('', `❯ \u001b[${style}mtyped${PLAIN}`), CLAUDE).input.kind;
    expect(typed('38;5;2')).toBe('draft');
    expect(typed('38;2;2;2;2')).toBe('draft');
    expect(typed('48;5;2')).toBe('draft');
    expect(typed('38;5;2;2')).toBe('empty');
    expect(typed('2;22')).toBe('draft');
    expect(typed('2;0')).toBe('draft');
    expect(typed('2;')).toBe('draft');
  });

  it('knows that a style goes on in the next line', () => {
    expect(
      readAgentScreen(claude('', `❯ ${DIM}a hint\n  in two lines${PLAIN}`), CLAUDE).input.kind,
    ).toBe('empty');
  });

  it('never calls a box empty that has something typed in it', () => {
    const typed = fc
      .string({ unit: 'grapheme', minLength: 1, maxLength: 60 })
      .filter((text) => /^[^!\s]/.test(text) && !/[\p{Cc}─]/u.test(text));
    fc.assert(
      fc.property(typed, fc.constantFrom(CLAUDE, PI, AGY), (text, agent) => {
        const inside = agent === PI ? text : `> ${text}`;
        expect(readAgentScreen(claude('', inside), agent).input.kind).toBe('draft');
      }),
    );
  });
});

describe('what it does', () => {
  const activity = (line: string) => readAgentScreen(claude(line, '❯ '), CLAUDE).activity;

  it('reads real screens', () => {
    expect(readAgentScreen(claudeQueued, CLAUDE).activity).toEqual({ kind: 'working', time: '6s' });
    expect(readAgentScreen(claudeDone, CLAUDE).activity).toEqual({
      kind: 'resting',
      stillRuns: null,
      at: expect.stringMatching(/^\d+:\d\d [AP]M$/),
    });
    expect(readAgentScreen(piWorks, PI).activity).toEqual({ kind: 'working', time: null });
    expect(readAgentScreen(piFresh, PI).activity).toEqual({
      kind: 'resting',
      at: null,
      stillRuns: null,
    });
    expect(readAgentScreen(agyWorks, AGY).activity).toEqual({ kind: 'working', time: null });
    expect(readAgentScreen(agyRests, AGY).activity).toEqual({
      kind: 'resting',
      at: null,
      stillRuns: null,
    });
  });

  it.each([
    ['· Lollygagging… (2h 24m 36s · ↓ 23.1k tokens)', '2h 24m'],
    ['✻ Orchestrating… (11m 58s · ↓ 9.0k tokens)', '11m'],
    ['✶ Grooving… (running UserPromptSubmit hooks… 2/3 · 6s · ↓ 89 tokens)', '6s'],
    ['✶ Fixing the time… (1m 0s · thought for 5s)', '1m'],
    ['✶ Architecting…', null],
  ])('works: %s', (line, time) => {
    expect(activity(line)).toEqual({ kind: 'working', time });
  });

  it.each([
    ['⡿  Running command... 1s', '1s'],
    ['⢿  Attempting to bypass t... 2m 14s', '2m'],
    ['⢿  Generating...', null],
  ])('works, in the words of agy: %s', (line, time) => {
    const { activity } = readAgentScreen(claude(line, '> ', '? for shortcuts'), AGY);
    expect(activity).toEqual({ kind: 'working', time });
  });

  it('works again after a turn that was done', () => {
    expect(activity('✻ Worked for 20s · done 1:42 PM\n❯ go on\n✶ Grooving… (3s)')).toEqual({
      kind: 'working',
      time: '3s',
    });
  });

  it.each([
    ['✻ Worked for 20s · done 1:42 PM', '1:42 PM'],
    ['✻ Cogitated for 1h 2m 3s · done 9:05 AM', '9:05 AM'],
    ['✻ Worked for 20s', null],
    ['● Reading… (3s)', null],
    ['  Working… (3s)', null],
    ['Loading… (3s)', null],
  ])('rests: %s', (line, at) => {
    expect(activity(line)).toEqual({ kind: 'resting', at, stillRuns: null });
  });

  it.each([
    [' · done 6:40 PM · 1 monitor still running', '6:40 PM', '1 monitor still running'],
    [' · 1 background agent still running', null, '1 background agent still running'],
    [' · done 6:40 PM', '6:40 PM', null],
    ['', null, null],
  ])('reads when it was done and what still runs from “%s”', (more, at, stillRuns) => {
    expect(activity(`✻ Cooked for 1m 3s${more}`)).toEqual({ kind: 'resting', at, stillRuns });
  });
});

describe('what it did last', () => {
  it('is what agy asks, or what it said last', () => {
    expect(readAgentScreen(agyQuestion, AGY).last).toBe('Run this command?');
    expect(readAgentScreen(agyTrust, AGY).last).toBe('Do you trust the contents of this project?');
    const above =
      '● Ran (ls)\n  There are\n  two files.\n\n⢿  Generating...\n└ Tip: To disable tips, …';
    expect(readAgentScreen(claude(above, '> ', 'esc to cancel'), AGY).last).toBe(
      'There are two files.',
    );
  });

  it('is no line without a word', () => {
    expect(readAgentScreen(claude(`Done.\n${EDGE}x\n═══`, 'x'), PI).last).toContain('Done.');
  });

  const last = (above: string): string => readAgentScreen(claude(above, '❯ '), CLAUDE).last;

  it('is the last bullet with the lines it goes on in', () => {
    expect(last('● Before\n● All is done\n  and it works.\n\n  More.\n✻ Worked for 2s')).toBe(
      'All is done and it works.',
    );
    expect(last('● Bash(ls)\n  ⎿  a file')).toBe('Bash(ls)');
  });

  it('is the end of the text when the bullet is no longer on the screen', () => {
    expect(last('  one\n  two\n\n  three\n✶ Grooving… (3s)\n        45489 tokens')).toBe(
      'two three',
    );
  });

  it('is empty when nothing is there', () => {
    expect(last('')).toBe('');
  });
});

const said = (text: string): Ending => ({ kind: 'said', text });
const UNKNOWN: Ending = { kind: 'unknown' };

describe('how its answer ends', () => {
  const DONE = '✻ Worked for 20s · done 1:42 PM';
  /** What it said last; null when that is not known. */
  const endingOn = (screen: string, agent: Agent): string | null => {
    const { ending } = readAgentScreen(screen, agent);
    return ending.kind === 'said' ? ending.text : null;
  };
  const ending = (above: string) => endingOn(claude(above, '❯ '), CLAUDE);
  const plain = (above: string, agent = PI) =>
    endingOn(claude(above, agent === PI ? '' : '> '), agent);

  it('is the last paragraph, on one line', () => {
    expect(ending(`● Is it?\n\n  All is\n  done.\n\n${DONE}`)).toBe('All is done.');
    expect(ending(`● Shall I go on?\n\n${DONE}`)).toBe('Shall I go on?');
    expect(plain(' Say it\n\n Done.\n\n Shall I go on?\n')).toBe('Shall I go on?');
    expect(plain('> Say it\n\n  Done.\n\n  Shall I go on?\n└ Tip: Ask?', AGY)).toBe(
      'Shall I go on?',
    );
  });

  it('is read from the screens of real agents', () => {
    expect(endingOn(claudeAsksInWords, CLAUDE)).toBe('Shall I also update the docs?');
    expect(endingOn(piAsksInWords, PI)).toBe('Shall I also update the docs?');
    // The answer before it ended with a question.
    expect(agySays).toContain('Shall I also update the docs?');
    expect(endingOn(agySays, AGY)).toBe('All is well.');
  });

  it.each([
    ['numbers', '  1. The first\n\n  2. The second'],
    ['numbers in brackets', '  1) The first\n\n  2) The second'],
    ['dashes', '  - The first\n\n  - The second'],
    ['dots', '  • The first\n\n  • The second'],
    ['stars', '  * The first\n\n  * The second'],
    ['items of two paragraphs', '  1. The first\n\n     It is quick.\n\n  2. The second'],
  ])('has the paragraph above a list with it, with %s', (_, list) => {
    const said = ending(`● Done.\n\n  Which one?\n\n${list}\n\n${DONE}`);
    expect(said).toMatch(/^Which one\? .*The first .*The second$/);
  });

  it('is the paragraph below a list when that is no part of it', () => {
    expect(ending(`● Why?\n\n  - One\n\n  - Two\n\n  All is done.\n\n${DONE}`)).toBe(
      'All is done.',
    );
    expect(ending(`● - One?\n\n${DONE}`)).toBe('- One?');
  });

  it('is read when something still runs in the background', () => {
    for (const more of [' · 1 shell still running', ' · done 6:40 PM · 1 monitor still running']) {
      expect(ending(`● Hi.\n\n  Shall I go on?\n\n✻ Cooked for 1m 3s${more}`)).toBe(
        'Shall I go on?',
      );
    }
  });

  it.each([
    ['a hint', '    new task? /clear to save 228k tokens'],
    ['how it is doing', '● How is Claude doing this session? (optional)'],
    ['its tokens', '        45489 tokens'],
  ])('leaves out %s under it', (_, below) => {
    expect(ending(`● All is done.\n\n${DONE}\n\n${below}`)).toBe('All is done.');
  });

  it.each([
    [
      'the turn was broken off',
      `● Why?\n${DONE}\n\n❯ go on\n  ⎿  Interrupted · What should Claude do instead?`,
    ],
    ['no turn was seen to end', '● Shall I go on?'],
    ['it works', '● Shall I go on?\n\n✶ Grooving… (3s)'],
    ['the last is what a tool gave', `● Bash(cat x)\n  ⎿  Really?\n\n${DONE}`],
    ['nothing is there', ''],
  ])('is unknown when %s', (_, above) => {
    expect(ending(above)).toBeNull();
  });

  it('is unknown under a menu, at work, and when only the user said something', () => {
    const menu = '❯ 1. Yes\n  2. No\n  esc to cancel';
    expect(endingOn(`● Shall I?\n\n${DONE}\n\n${menu}`, CLAUDE)).toBeNull();
    expect(endingOn(piWorks, PI)).toBeNull();
    expect(plain('> what is this?', AGY)).toBeNull();
  });
});

describe('what it is at', () => {
  const doing = (screen: string, agent = CLAUDE) => doingOf(readAgentScreen(screen, agent));
  const waits = (what: string, said = 'All is well.', below = '') =>
    doing(
      claude(`● ${said}\n\n✻ Worked for 9s · done 6:40 PM · ${what} still running${below}`, '❯ '),
    );

  it.each([
    '1 monitor',
    '2 background agents',
    '1 background dynamic workflow',
    '1 MCP task',
    '1 shell, 1 monitor',
  ])('goes on by itself while there is %s', (what) => {
    expect(waits(what)).toEqual({
      kind: 'goes-on',
      at: '6:40 PM',
      stillRuns: `${what} still running`,
    });
  });

  it.each([
    ['only a shell runs', () => waits('3 shells')],
    ['it asks something', () => waits('1 monitor', 'Shall I go on?')],
    [
      'a later turn was broken off',
      () => waits('1 monitor', 'Well.', '\n\n❯ go on\n  ⎿  Interrupted'),
    ],
  ])('rests when %s', (_, look) => {
    expect(look().kind).toBe('rests');
  });

  it('works when something was printed over the box in which pi says so', () => {
    expect(readAgentScreen(piOverwritten, PI).input).toEqual({ kind: 'covered' });
    expect(doing(piOverwritten, PI)).toEqual({ kind: 'works', time: null });
  });

  it('is in a menu wherever there is no box, also when a line above says that it works', () => {
    expect(doing(`✶ Grooving… (3s)\n${claudePermission}`)).toMatchObject({
      kind: 'in-menu',
      menu: { kind: 'permission' },
    });
    expect(doing('✶ Grooving… (3s)\n\nWhich?\n  a\n  b\n')).toEqual({
      kind: 'in-menu',
      menu: null,
    });
  });
});

describe('asksInWords', () => {
  it.each([
    'Shall I do that?',
    'Shall I do that, or do you want all? To see them, send /tmux.',
    'Is it “done?” or not',
    'Which one? 1. The first 2. The second',
  ])('is true of “%s”', (text) => {
    expect(asksInWords(said(text))).toBe(true);
  });

  it.each(['All is done.', '', 'See https://example.com/?page=2 for it.', 'It reads a?.b now.'])(
    'is false of “%s”',
    (text) => {
      expect(asksInWords(said(text))).toBe(false);
    },
  );

  it('is false of an ending that is not known', () => {
    expect(asksInWords(UNKNOWN)).toBe(false);
  });
});

describe('isSameEnding', () => {
  const words = fc.array(fc.stringMatching(/^[a-z?.]{1,8}$/), { minLength: 1, maxLength: 12 });

  it('is true wherever the lines are broken, and when only the end is in sight', () => {
    fc.assert(
      fc.property(words, fc.nat(), (all, cut) => {
        const whole = said(all.join(' '));
        const end = said(all.slice(cut % all.length).join('\n  '));
        expect(isSameEnding(whole, end)).toBe(true);
        expect(isSameEnding(end, whole)).toBe(true);
      }),
    );
  });

  it('is false of other words, and of one that is not known', () => {
    expect(isSameEnding(said('Shall I go on?'), said('Shall I push it?'))).toBe(false);
    expect(isSameEnding(said('Shall I go on?'), UNKNOWN)).toBe(false);
    expect(isSameEnding(UNKNOWN, said('Shall I go on?'))).toBe(false);
    expect(isSameEnding(UNKNOWN, UNKNOWN)).toBe(true);
  });
});

describe('the text', () => {
  it('ends above the input box, and has everything when there is none', () => {
    expect(readAgentScreen(claude('● Hello', '❯ typed'), CLAUDE).text).toBe('● Hello');
    expect(readAgentScreen(claudeQuestion, CLAUDE).text).toContain('Tea or coffee?');
  });

  it('is fit for a phone', () => {
    const wide = `\u001b]8;;https://a.example\u001b\\link\u001b]8;;\u001b\\\n\n\n\n${EDGE}\n${' '.repeat(60)}right  \n\n`;
    expect(screenText(wide)).toBe('link\n\n────────\n    right');
  });
});
