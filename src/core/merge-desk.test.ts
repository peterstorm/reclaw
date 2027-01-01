import { describe, expect, it } from 'vitest';
import { PRS_USAGE, formatPrsReply, isPrsCommand, parsePrsCommand } from './merge-desk.js';

describe('isPrsCommand', () => {
  it.each(['/prs', '/PRS', '  /prs  ', '/prs extra', '/prs\tlist'])('matches %j', (text) => {
    expect(isPrsCommand(text)).toBe(true);
  });

  it.each(['/pr', '/prss', '/prstatus', 'check /prs', ''])('does not match %j', (text) => {
    expect(isPrsCommand(text)).toBe(false);
  });
});

describe('parsePrsCommand', () => {
  it.each(['/prs', '/PRS', '  /prs  '])('parses %j as list', (text) => {
    expect(parsePrsCommand(text)).toEqual({ ok: true, value: { kind: 'list' } });
  });

  it.each(['/prs waiting', '/prs --all', '/other'])('rejects %j', (text) => {
    expect(parsePrsCommand(text)).toEqual({
      ok: false,
      error: { kind: 'unexpected-args' },
    });
  });

  it('exports a non-empty usage string', () => {
    expect(PRS_USAGE).toContain('/prs');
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

  it('formats a failure outcome and caps detail at 400 characters', () => {
    expect(formatPrsReply({ ok: false, detail: '  gh token expired  ' })).toBe(
      'Merge desk list failed: gh token expired',
    );
    expect(formatPrsReply({ ok: false, detail: '   ' })).toBe(
      'Merge desk list failed: no diagnostic output',
    );
    const longDetail = 'x'.repeat(500);
    const formatted = formatPrsReply({ ok: false, detail: longDetail });
    expect(formatted).toBe(`Merge desk list failed: ${'x'.repeat(400)}`);
  });
});
