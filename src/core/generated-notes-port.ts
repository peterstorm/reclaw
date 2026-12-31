// Where notes that code writes whole are kept. Adapter: src/infra/generated-notes.ts.

import type { VaultNote } from './vault-content.js';

/** Save the notes that are new or say something else than before. Gives their paths. */
export type SaveNotes = (notes: readonly VaultNote[]) => Promise<readonly string[]>;
