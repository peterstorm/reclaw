// The user's food plan settings: a note in the private vault, read fresh for each answer.

import { join } from 'node:path';
import {
  FOOD_PLAN_NOTE,
  type FoodPlanError,
  type FoodPlanSettings,
  parseFoodPlanNote,
} from '../core/food-plan-note.js';
import { BOOKMARKS_NOTE } from '../core/recipe-sites.js';
import { type Result, err } from '../core/types.js';
import { readIfExists } from './learning-vault.js';

/** The user's recipe bookmarks, or null when the vault has no such note. */
export const readBookmarksNote = (vaultRoot: string): Promise<string | null> =>
  readIfExists(join(vaultRoot, BOOKMARKS_NOTE));

/** The settings, or what the user has to mend. A vault that cannot be read throws. */
export const readFoodPlanNote = async (
  vaultRoot: string,
): Promise<Result<FoodPlanSettings, FoodPlanError>> => {
  const markdown = await readIfExists(join(vaultRoot, FOOD_PLAN_NOTE));
  return markdown === null ? err({ kind: 'missing' }) : parseFoodPlanNote(markdown);
};
