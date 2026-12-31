import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { isoDateSchema } from '../core/iso-date.js';
import { openDishHistory } from './dish-history.js';

const day = (text: string) => isoDateSchema.parse(text);

it('gives the dishes of the days before, each once', () => {
  const history = openDishHistory(':memory:');
  const stew = { id: 'stew-1', day: day('2026-12-24'), kind: 'suggested' } as const;
  history.remember(stew);
  history.remember(stew);
  history.remember({ ...stew, kind: 'bought' });
  history.remember({ ...stew, day: day('2026-12-31') });
  expect(history.before(day('2026-12-31'))).toEqual([{ ...stew, kind: 'bought' }, stew]);
  history.close();
});

it('keeps them in a file that only the owner can read', () => {
  const folder = mkdtempSync(join(tmpdir(), 'dishes-'));
  const path = join(folder, 'state', 'dishes.sqlite');
  try {
    const first = openDishHistory(path);
    first.remember({ id: 'stew-1', day: day('2026-12-24'), kind: 'bought' });
    first.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const second = openDishHistory(path);
    expect(second.before(day('2026-12-25'))).toHaveLength(1);
    second.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});
