import { describe, expect, it } from 'vitest';
import { PRS_USAGE, formatPrsReplies, formatPrsReply, parsePrsCommand } from './merge-desk.js';

describe('parsePrsCommand', () => {
  it.each(['/pr', '/PR', '  /pr  ', '/prs', '/PRS', '  /prs  '])('parses %j as list', (text) => {
    expect(parsePrsCommand(text)).toEqual({ ok: true, value: { kind: 'list' } });
  });

  it.each(['/pr waiting', '/prs waiting', '/prs --all', '/prs\tlist'])(
    'rejects extra args in %j',
    (text) => {
      expect(parsePrsCommand(text)).toEqual({
        ok: false,
        error: { kind: 'unexpected-args' },
      });
    },
  );

  it.each([
    '/p',
    '/pr2',
    '/prss',
    '/prstatus',
    '/prompt',
    'check /pr',
    'check /prs',
    '',
    '/other',
    'hello',
  ])('returns null for non-prs command %j', (text) => {
    expect(parsePrsCommand(text)).toBeNull();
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

describe('formatPrsReplies', () => {
  it('keeps a reply that fits in one message as one chunk', () => {
    expect(formatPrsReplies({ ok: true, stdout: 'reclaw#65 (0d) waits\n' })).toEqual([
      '1 open pull request:\n\nreclaw#65 (0d) waits',
    ]);
    expect(formatPrsReplies({ ok: true, stdout: '' })).toEqual(['No open pull requests.']);
    expect(formatPrsReplies({ ok: false, detail: 'no oauth token' })).toEqual([
      'Merge desk list failed: no oauth token',
    ]);
  });

  it('paginates long lists between PR lines and keeps the heading with the first lines', () => {
    const prLines = Array.from(
      { length: 80 },
      (_, i) => `reclaw#${i + 1} (${i}d) ${'a'.repeat(60)}: waits for your answer`,
    );
    const stdout = prLines.join('\n');
    const chunks = formatPrsReplies({ ok: true, stdout });
    const full = formatPrsReply({ ok: true, stdout });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(full);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
    expect(chunks[0]).toContain('80 open pull requests:');
    expect(chunks[0]).toContain('reclaw#1 ');
    for (const line of prLines) expect(chunks.some((chunk) => chunk.includes(line))).toBe(true);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.endsWith('\n')).toBe(true);
  });

  it('still splits an individual line longer than Telegram allows without losing text', () => {
    const stdout = `reclaw#1 ${'x'.repeat(5000)}`;
    const chunks = formatPrsReplies({ ok: true, stdout });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(formatPrsReply({ ok: true, stdout }));
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
  });
});
