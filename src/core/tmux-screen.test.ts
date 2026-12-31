import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  agyLogin,
  claudeDone,
  claudeDraft,
  claudeFresh,
  claudeMenu,
  claudeQuestion,
  claudeQueued,
  piDraft,
  piFresh,
  piWorks,
} from './__fixtures__/tmux-screens.js';
import { readAgentScreen, screenText } from './tmux-screen.js';

const CLAUDE = { hasPrompt: true };
const PI = { hasPrompt: false };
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
  ])('is empty: %s', (_, screen, agent) => {
    expect(readAgentScreen(screen, agent).input).toEqual({ kind: 'empty' });
  });

  it('has the draft that somebody typed', () => {
    expect(readAgentScreen(claudeDraft, CLAUDE).input).toEqual({
      kind: 'draft',
      text: 'line one\n  line two',
    });
    expect(readAgentScreen(piDraft, PI).input).toEqual({ kind: 'draft', text: 'a draft\nsecond' });
  });

  it.each([
    ['a menu', claudeMenu],
    ['a question', claudeQuestion],
    ['a login', agyLogin],
    ['an empty screen', ''],
  ])('is closed under %s', (_, screen) => {
    expect(readAgentScreen(screen, CLAUDE).input).toEqual({ kind: 'closed' });
  });

  it('is closed when an old box stands above a menu', () => {
    const menu = '  ❯ 1. Yes\n    2. No\n  ↑/↓ to navigate · enter to select · esc to cancel';
    expect(readAgentScreen(claude('', '❯ ', menu), CLAUDE).input).toEqual({ kind: 'closed' });
  });

  it('is closed when what stands between the edges is no prompt of Claude', () => {
    expect(readAgentScreen(claude('', ''), CLAUDE).input).toEqual({ kind: 'closed' });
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
      .filter((text) => text.trim() !== '' && !/[\p{Cc}─]/u.test(text));
    fc.assert(
      fc.property(typed, fc.constantFrom(CLAUDE, PI), (text, agent) => {
        const inside = agent.hasPrompt ? `❯ ${text}` : `x${text}`;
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
      at: expect.stringMatching(/^\d+:\d\d [AP]M$/),
    });
    expect(readAgentScreen(piWorks, PI).activity).toEqual({ kind: 'working', time: null });
    expect(readAgentScreen(piFresh, PI).activity).toEqual({ kind: 'resting', at: null });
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
    expect(activity(line)).toEqual({ kind: 'resting', at });
  });
});

describe('what it did last', () => {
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
