// ─── Dish history (SQLite) ────────────────────────────────────────────────────

import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DishHistory } from '../core/dish-history.js';
import { isoDateSchema } from '../core/iso-date.js';

export const DISH_HISTORY_PATH = join(homedir(), '.local/state/reclaw/groceries/dishes.sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dish (
  id TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('suggested', 'bought')),
  PRIMARY KEY (id, day, kind)
) STRICT;
`;

const dishRow = z.object({
  id: z.string(),
  day: isoDateSchema,
  kind: z.enum(['suggested', 'bought']),
});

/** Open the history at `path` (`:memory:` in tests). Only the owner can read the file. */
export const openDishHistory = (path: string): DishHistory => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return {
    remember: ({ id, day, kind }) => {
      db.prepare('INSERT OR IGNORE INTO dish (id, day, kind) VALUES (?, ?, ?)').run(id, day, kind);
    },
    before: (day) =>
      z
        .array(dishRow)
        .parse(
          db
            .prepare('SELECT id, day, kind FROM dish WHERE day < ? ORDER BY day, id, kind')
            .all(day),
        ),
    close: () => db.close(),
  };
};
