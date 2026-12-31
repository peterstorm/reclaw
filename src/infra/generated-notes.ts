// Notes that code writes whole, into the vault. A note that already says the same is left alone: the
// vault is synced and committed every few minutes, and an empty change would be a change every day.

import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SaveNotes } from '../core/generated-notes-port.js';
import { parseVaultRelativePath } from '../core/vault-path.js';
import { readIfExists } from './learning-vault.js';
import { createVaultWorkspace, formatVaultPathError } from './vault-workspace.js';

/** Write what changed, each note whole or not at all. A vault that cannot be written throws. */
export const saveNotesIn =
  (vaultRoot: string): SaveNotes =>
  async (notes) => {
    const workspace = await createVaultWorkspace(vaultRoot);
    if (!workspace.ok) throw new Error(formatVaultPathError(workspace.error));
    const written: string[] = [];
    for (const { relativePath, content } of notes) {
      const parsed = parseVaultRelativePath(relativePath);
      if (!parsed.ok) throw new Error(`${relativePath}: ${parsed.error}`);
      const path = await workspace.value.resolveFileForWrite(parsed.value);
      if (!path.ok) throw new Error(formatVaultPathError(path.error));
      if ((await readIfExists(path.value)) === content) continue;
      await mkdir(dirname(path.value), { recursive: true });
      const temp = `${path.value}.tmp-${process.pid}`;
      try {
        await writeFile(temp, content, 'utf8');
        await rename(temp, path.value);
      } catch (error) {
        // The vault is synced and committed: half a note must not go along.
        await rm(temp, { force: true });
        throw error;
      }
      written.push(relativePath);
    }
    return written;
  };
