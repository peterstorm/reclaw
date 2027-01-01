import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeCommandDashes } from './command-dashes.js';

describe('normalizeCommandDashes', () => {
  it.each([
    ['/power off at 06:00 —force', '/power off at 06:00 --force'],
    ['/power off –force', '/power off --force'],
    ['/power off in 2h ―force', '/power off in 2h --force'],
    ['/research topic —limit 5 —video', '/research topic --limit 5 --video'],
    ['/power off --force', '/power off --force'],
    ['/remind 5m call — mum', '/remind 5m call — mum'],
    ['/remind 5m well—done', '/remind 5m well—done'],
    ['plain chat —force', 'plain chat —force'],
  ])('%j → %j', (input, expected) => {
    expect(normalizeCommandDashes(input)).toBe(expected);
  });

  it('is idempotent and leaves ASCII-only text unchanged (property)', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const once = normalizeCommandDashes(text);
        expect(normalizeCommandDashes(once)).toBe(once);
        if (!/[\u2010-\u2015\u2212]/.test(text)) expect(once).toBe(text);
      }),
    );
  });
});
