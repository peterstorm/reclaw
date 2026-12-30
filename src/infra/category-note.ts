// The user's spending categories: a note in the private vault, read fresh for each answer.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CATEGORY_NOTE,
  type CategoryRules,
  type NoteError,
  parseCategoryNote,
} from '../core/spending-categories.js';
import { type Result, err } from '../core/types.js';

/** The rules, or what the user has to mend. A vault that cannot be read throws. */
export const readCategoryNote = async (
  vaultRoot: string,
): Promise<Result<CategoryRules, NoteError>> => {
  let markdown: string;
  try {
    markdown = await readFile(join(vaultRoot, CATEGORY_NOTE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return err({ kind: 'missing' });
  }
  return parseCategoryNote(markdown);
};
