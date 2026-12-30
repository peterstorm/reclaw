import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CATEGORY_NOTE } from '../core/spending-categories.js';
import { readCategoryNote } from './category-note.js';

let vault = '';
beforeEach(() => {
  vault = mkdtempSync(join(tmpdir(), 'category-note-'));
  mkdirSync(join(vault, 'personal/finance'), { recursive: true });
});
afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it('reads the rules from the vault', async () => {
  writeFileSync(join(vault, CATEGORY_NOTE), '## Transport\n- Bus\n');
  expect(await readCategoryNote(vault)).toEqual({ ok: true, value: [['bus', 'transport']] });
});

it('names the note and every line to mend', async () => {
  writeFileSync(join(vault, CATEGORY_NOTE), '## Transport\nBus\n## Sweets\n');
  expect(await readCategoryNote(vault)).toEqual({
    ok: false,
    error: {
      kind: 'unreadable',
      problems: [
        { line: 2, kind: 'not-a-payee' },
        { line: 3, kind: 'unknown-category', title: 'Sweets' },
      ],
    },
  });
});

it('says that the note is missing', async () => {
  expect(await readCategoryNote(vault)).toEqual({
    ok: false,
    error: { kind: 'missing' },
  });
});

it('throws when the note is there and cannot be read', async () => {
  mkdirSync(join(vault, CATEGORY_NOTE));
  await expect(readCategoryNote(vault)).rejects.toThrow('EISDIR');
});
