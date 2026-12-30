import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WATCHLIST_NOTE } from '../core/grocery-watchlist.js';
import { readWatchlistNote } from './watchlist-note.js';

let vault = '';
beforeEach(() => {
  vault = mkdtempSync(join(tmpdir(), 'watchlist-note-'));
  mkdirSync(join(vault, 'personal/finance'), { recursive: true });
});
afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it('reads the list from the vault', async () => {
  writeFileSync(join(vault, WATCHLIST_NOTE), '## Shops\n- Netto\n');
  expect(await readWatchlistNote(vault)).toMatchObject({ ok: true, value: { shops: ['netto'] } });
});

it('says that the note is missing', async () => {
  expect(await readWatchlistNote(vault)).toEqual({ ok: false, error: { kind: 'missing' } });
});

it('throws when the note is there and cannot be read', async () => {
  mkdirSync(join(vault, WATCHLIST_NOTE));
  await expect(readWatchlistNote(vault)).rejects.toThrow('EISDIR');
});
