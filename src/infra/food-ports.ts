// Everything the food plan reads and writes, opened for one piece of work: the login, the dish history, the notes in
// the vault, nemlig.com and the recipe sites.

import { DISH_HISTORY_PATH, openDishHistory } from './dish-history.js';
import { readBookmarksNote, readFoodPlanNote } from './food-plan-note.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from './grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from './learning-vault.js';
import { readRecipeSites } from './recipe-sites.js';
import { connectMeals } from './stores.js';
import { readWatchlistNote } from './watchlist-note.js';

const open = (now: () => Date) => ({
  ledger: openGroceryLedger(GROCERY_LEDGER_PATH),
  history: openDishHistory(DISH_HISTORY_PATH),
  connect: connectMeals,
  readPage: readRecipeSites(),
  readSettings: () => readFoodPlanNote(DEFAULT_VAULT_ROOT),
  readBookmarks: () => readBookmarksNote(DEFAULT_VAULT_ROOT),
  readWatchlist: () => readWatchlistNote(DEFAULT_VAULT_ROOT),
  now,
});

export const withFoodPorts = async <T>(
  work: (ports: ReturnType<typeof open>) => Promise<T>,
  now: () => Date = () => new Date(),
): Promise<T> => {
  const ports = open(now);
  try {
    return await work(ports);
  } finally {
    ports.history.close();
    ports.ledger.close();
  }
};
