import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isoDateSchema } from '../src/core/iso-date.js';
import { openGroceryLedger } from '../src/infra/grocery-ledger.js';

const hasBun = spawnSync('bun', ['--version']).status === 0;

/** An empty home: the command makes its own ledger there and never meets the real one. */
let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'groceries-cli-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const groceries = (...args: string[]) => {
  const run = spawnSync('bun', ['scripts/groceries.ts', ...args], {
    encoding: 'utf8',
    // No key: a test never uses one of the week's requests.
    env: { ...process.env, HOME: home, PREJ_API_KEY: '' },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
};

const fill = (): void => {
  const ledger = openGroceryLedger(join(home, '.local/state/reclaw/groceries/groceries.sqlite'));
  const coffee = {
    productId: '100',
    name: 'Test Coffee',
    description: '450 g',
    group: 'Drinks',
    quantity: 2,
    hundredths: 15_800,
  };
  const date = isoDateSchema.parse('2026-12-10');
  ledger.saveReceipt({ store: 'nemlig', id: '1', date, hundredths: 18_700, lines: [coffee] });
  ledger.close();
};

const followCoffee = (): void => {
  const finance = join(home, 'dev/notes/remotevault/personal/finance');
  mkdirSync(finance, { recursive: true });
  writeFileSync(join(finance, 'spending-categories.md'), '## Groceries in shops\n- Corner Shop\n');
  writeFileSync(
    join(finance, 'grocery-watchlist.md'),
    '## Shops\n- Netto\n## Products\n### Coffee\n- Prej: 1\n- nemlig.com: 100\n',
  );
};

// Each test starts Bun, which takes seconds on a loaded machine.
describe.skipIf(!hasBun)('groceries command', { timeout: 30_000 }, () => {
  it.each([
    [
      ['receipts', '--from', '2026-12-01', '--to', '2026-12-31'],
      [
        {
          store: 'nemlig.com',
          date: '2026-12-10',
          paid: '187.00 DKK',
          products: 1,
          fees: '29.00 DKK',
        },
      ],
    ],
    [['receipts', '--from', '2026-12-11', '--to', '2026-12-31'], []],
    [
      ['products', '--from', '2026-12-01', '--to', '2026-12-31'],
      [
        {
          group: 'Drinks',
          spent: '158.00 DKK',
          products: [
            {
              name: 'Test Coffee',
              description: '450 g',
              times: 1,
              quantity: 2,
              spent: '158.00 DKK',
            },
          ],
        },
      ],
    ],
    [
      ['status'],
      [
        {
          store: 'nemlig.com',
          login: 'none',
          receipts: 1,
          first: '2026-12-10',
          last: '2026-12-10',
        },
        { store: 'Netto', login: 'none', receipts: 0, first: null, last: null },
        { store: 'Coop', login: 'none', receipts: 0, first: null, last: null },
      ],
    ],
  ])('answers %j', (args, answer) => {
    fill();
    const run = groceries(...args);
    expect(run).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(run.stdout)).toEqual(answer);
  });

  it.each([
    // No terminal here, as in chat: a password must never come from there.
    [['login', 'nemlig'], 'log in yourself, in a terminal'],
    [['login', 'netto'], 'log in yourself, in a terminal'],
    [['login', 'coop'], 'log in yourself, in a terminal'],
    [['sync', 'nemlig'], 'groceries.ts login nemlig'],
    [['sync', 'netto'], 'groceries.ts login netto'],
    [['sync', 'coop'], 'groceries.ts login coop'],
    [['sync', 'corner-shop'], 'usage: groceries.ts'],
    [['products'], '--from YYYY-MM-DD is required'],
    [['watchlist'], 'no note personal/finance/grocery-watchlist.md'],
    [['prices'], 'no note personal/finance/grocery-watchlist.md'],
    [['week'], 'no note personal/finance/grocery-watchlist.md'],
    [['find'], 'usage: groceries.ts'],
    [['find', 'cola'], 'no key for Prej'],
    [[], 'usage: groceries.ts'],
  ])('refuses %j with the reason and prints nothing', (args, reason) => {
    expect(groceries(...args)).toEqual({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining(reason),
    });
  });

  it('answers about the followed products', () => {
    fill();
    followCoffee();
    const run = groceries('watchlist');
    expect(run).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(run.stdout)).toMatchObject({
      shops: ['Netto'],
      weeklyBudget: null,
      weeklyPurchases: null,
      products: [{ name: 'Coffee', hasPrices: true }],
      notListed: [],
    });
  });

  it('has the weekly message without prices, and no prices without a key', () => {
    followCoffee();
    expect(groceries('week')).toMatchObject({
      status: 0,
      stdout: expect.stringContaining('No prices today: there is no key for Prej'),
    });
    expect(groceries('prices')).toEqual({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining('no key for Prej'),
    });
  });
});
