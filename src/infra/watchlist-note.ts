// The user's grocery watchlist: a note in the private vault, read fresh for each answer.

import { join } from 'node:path';
import {
  WATCHLIST_NOTE,
  type Watchlist,
  type WatchlistError,
  parseWatchlist,
} from '../core/grocery-watchlist.js';
import { type Result, err } from '../core/types.js';
import { readIfExists } from './learning-vault.js';

/** The list, or what the user has to mend. A vault that cannot be read throws. */
export const readWatchlistNote = async (
  vaultRoot: string,
): Promise<Result<Watchlist, WatchlistError>> => {
  const markdown = await readIfExists(join(vaultRoot, WATCHLIST_NOTE));
  return markdown === null ? err({ kind: 'missing' }) : parseWatchlist(markdown);
};
