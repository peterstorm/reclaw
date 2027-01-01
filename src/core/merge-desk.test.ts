import { describe, expect, it } from 'vitest';
import { PRS_USAGE, formatPrsReply, isPrsCommand, parsePrsCommand } from './merge-desk.js';

describe('isPrsCommand', () => {
  it.each([
    '/pr',
    '/PR',
    '  /pr  ',
    '/pr extra',
    '/prs',
    '/PRS',
    '  /prs  ',
    '/prs extra',
    '/prs\tlist',
  ])('matches %j', (text) => {
    expect(isPrsCommand(text)).toBe(true);
  });

  it.each(['/p', '/pr2', '/prss', '/prstatus', '/prompt', 'check /pr', 'check /prs', ''])(
    'does not match %j',
    (text) => {
      expect(isPrsCommand(text)).toBe(false);
    },
  );
});

describe('parsePrsCommand', () => {
  it.each(['/pr', '/PR', '  /pr  ', '/prs', '/PRS', '  /prs  '])('parses %j as list', (text) => {
    expect(parsePrsCommand(text)).toEqual({ ok: true, value: { kind: 'list' } });
  });

  it.each(['/pr waiting', '/prs waiting', '/prs --all'])('rejects extra args in %j', (text) => {
    expect(parsePrsCommand(text)).toEqual({
      ok: false,
      error: { kind: 'unexpected-args' },
    });
  });

  it.each(['/other', '/prss', 'hello'])('rejects non-prs command %j', (text) => {
    expect(parsePrsCommand(text)).toEqual({
      ok: false,
      error: { kind: 'not-prs-command' },
    });
  });

  it('exports a usage string naming both /prs and /pr', () => {
    expect(PRS_USAGE).toContain('/prs');
    expect(PRS_USAGE).toContain('/pr');
  });
});

describe('formatPrsReply', () => {
  it('reports no open pull requests when stdout is empty or whitespace', () => {
    expect(formatPrsReply({ ok: true, stdout: '' })).toBe('No open pull requests.');
    expect(formatPrsReply({ ok: true, stdout: '  \n\r\n  ' })).toBe('No open pull requests.');
  });

  it('formats a single open pull request with singular heading', () => {
    const line = 'reclaw#65 (0d) feat(prs): waits for your answer';
    expect(formatPrsReply({ ok: true, stdout: `${line}\n` })).toBe(
      `1 open pull request:\n\n${line}`,
    );
  });

  it('formats multiple open pull requests, stripping blank lines and trimming', () => {
    const stdout = [
      '  loom#610 (2d) fix(gate): checks are still running  ',
      '',
      'reclaw#65 (0d) feat(prs): waits for your answer',
      '',
    ].join('\r\n');
    expect(formatPrsReply({ ok: true, stdout })).toBe(
      [
        '2 open pull requests:',
        '',
        'loom#610 (2d) fix(gate): checks are still running',
        'reclaw#65 (0d) feat(prs): waits for your answer',
      ].join('\n'),
    );
  });

  it('formats a failure outcome and marks truncation over 400 characters', () => {
    expect(formatPrsReply({ ok: false, detail: '  gh token expired  ' })).toBe(
      'Merge desk list failed: gh token expired',
    );
    expect(formatPrsReply({ ok: false, detail: '   ' })).toBe(
      'Merge desk list failed: no diagnostic output',
    );
    const exactDetail = 'x'.repeat(400);
    expect(formatPrsReply({ ok: false, detail: exactDetail })).toBe(
      `Merge desk list failed: ${exactDetail}`,
    );
    const longDetail = 'x'.repeat(500);
    expect(formatPrsReply({ ok: false, detail: longDetail })).toBe(
      `Merge desk list failed: ${'x'.repeat(400)}…`,
    );
  });
});
