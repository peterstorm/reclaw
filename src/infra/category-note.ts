// The user's spending categories: a note in the private vault, read fresh for each answer.

import { join } from 'node:path';
import {
  CATEGORY_NOTE,
  type CategoryRules,
  type NoteError,
  parseCategoryNote,
} from '../core/spending-categories.js';
import { type Result, err } from '../core/types.js';
import { readIfExists } from './learning-vault.js';

/** The rules, or what the user has to mend. A vault that cannot be read throws. */
export const readCategoryNote = async (
  vaultRoot: string,
): Promise<Result<CategoryRules, NoteError>> => {
  const markdown = await readIfExists(join(vaultRoot, CATEGORY_NOTE));
  return markdown === null ? err({ kind: 'missing' }) : parseCategoryNote(markdown);
};
