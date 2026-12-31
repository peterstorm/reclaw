import { mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveNotesIn } from './generated-notes.js';

let vault: string;
beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'generated-notes-'));
});
afterEach(() => rm(vault, { recursive: true, force: true }));

const note = (content: string, relativePath = 'personal/spending/2027-02.md') => ({
  relativePath,
  content,
});

describe('saving generated notes', () => {
  it('writes a new note and leaves nothing else behind', async () => {
    expect(await saveNotesIn(vault)([note('one')])).toEqual(['personal/spending/2027-02.md']);
    expect(await readdir(join(vault, 'personal/spending'))).toEqual(['2027-02.md']);
  });

  it('touches only a note that says something else', async () => {
    const save = saveNotesIn(vault);
    await save([note('one'), note('same', 'personal/spending/overview.md')]);
    const before = await stat(join(vault, 'personal/spending/overview.md'));
    expect(await save([note('two'), note('same', 'personal/spending/overview.md')])).toEqual([
      'personal/spending/2027-02.md',
    ]);
    expect(await readFile(join(vault, 'personal/spending/2027-02.md'), 'utf8')).toBe('two');
    expect((await stat(join(vault, 'personal/spending/overview.md'))).ino).toBe(before.ino);
  });

  it('refuses a path out of the vault', async () => {
    await expect(saveNotesIn(vault)([note('x', '../out.md')])).rejects.toThrow('../out.md');
    await symlink(tmpdir(), join(vault, 'link'));
    await expect(saveNotesIn(vault)([note('x', 'link/out.md')])).rejects.toThrow();
  });

  it('throws without a vault, so that the scheduler tries again', async () => {
    await expect(saveNotesIn(join(vault, 'gone'))([note('x')])).rejects.toThrow();
  });
});
