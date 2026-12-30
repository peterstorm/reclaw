import { describe, expect, it } from 'vitest';
import { parseWatchlist } from '../core/grocery-watchlist.js';
import { isoDateSchema } from '../core/iso-date.js';
import type { PriceError, ShopPrice } from '../core/shop-prices.js';
import { parseCategoryNote } from '../core/spending-categories.js';
import { type Result, err, ok } from '../core/types.js';
import { openPriceHistory } from '../infra/price-history.js';
import {
  type FoodWeekPorts,
  type PricePorts,
  productsToday,
  runFoodWeek,
  runPriceAlert,
} from './food-shopping.js';

const NOTE = '## Shops\n- Spar\n- Netto\n## Products\n### Test Cola\n- Prej: 1, 2\n- Coop: COLA\n';

const price = (hundredths: number, shop: ShopPrice['shop'] = 'spar'): ShopPrice => ({
  productId: 1,
  shop,
  hundredths,
  multiBuy: null,
  offer: null,
});

const setUp = (note = NOTE) => {
  const world = {
    today: '2027-01-31',
    prices: ok([price(1000)]) as Result<readonly ShopPrice[], PriceError>,
    asked: [] as (readonly number[])[],
  };
  const ports: PricePorts = {
    receipts: {
      receipts: () =>
        ['2027-01-10', '2027-01-17', '2027-01-24'].map((date) => ({
          store: 'coop',
          id: date,
          date: isoDateSchema.parse(date),
          hundredths: 1500,
          lines: [
            {
              productId: 'COLA',
              name: 'COLA',
              description: '',
              group: '',
              quantity: 1,
              hundredths: 1500,
            },
          ],
        })),
    },
    readWatchlist: async () => parseWatchlist(note),
    service: {
      prices: async (ids) => {
        world.asked.push(ids);
        return world.prices;
      },
    },
    now: () => new Date(`${world.today}T11:00:00Z`),
  };
  return { world, ports };
};

describe('the scheduled price check', () => {
  // The history is the real one, in memory: its SQL is half of what "once" means.
  const alerting = (note?: string) => {
    const { world, ports } = setUp(note);
    const history = openPriceHistory(':memory:');
    return { world, history, run: () => runPriceAlert({ ...ports, history }) };
  };
  const cheap = { kind: 'message', text: expect.stringContaining('Test Cola: 10.00 kr at Spar') };

  it('tells an offer once, and again when it is new again', async () => {
    const { world, run } = alerting();
    expect(await run()).toEqual(cheap);
    expect(world.asked).toEqual([[1, 2]]);
    world.today = '2027-02-01';
    expect(await run()).toEqual({ kind: 'silent' });
    world.today = '2027-02-02';
    world.prices = ok([price(1500)]);
    expect(await run()).toEqual({ kind: 'silent' });
    world.today = '2027-02-03';
    world.prices = ok([price(1000)]);
    expect(await run()).toEqual(cheap);
  });

  it('says the same at a retry on the same day', async () => {
    const { run } = alerting();
    expect(await run()).toEqual(await run());
  });

  it('compares with the last day that was read, when a day failed', async () => {
    const { world, run } = alerting();
    await run();
    world.today = '2027-02-01';
    world.prices = err({ kind: 'unreachable', message: 'timed out' });
    await expect(run()).rejects.toThrow('timed out');
    world.today = '2027-02-02';
    world.prices = ok([price(1000)]);
    expect(await run()).toEqual({ kind: 'silent' });
  });

  it('tells the user what only the user can mend', async () => {
    const { world, run } = alerting();
    world.prices = err({ kind: 'refused', status: 401 });
    expect(await run()).toEqual({
      kind: 'message',
      text: '🏷️ No price check: Prej answered HTTP 401',
    });
    expect(await alerting('## Sweets').run()).toEqual({
      kind: 'message',
      text: expect.stringContaining(
        'No price check: personal/finance/grocery-watchlist.md: line 1',
      ),
    });
  });
});

describe('the weekly message', () => {
  const weekly = (categories: string, note?: string) => {
    const { world, ports } = setUp(note);
    const all: FoodWeekPorts = {
      ...ports,
      bank: {
        readRules: async () => parseCategoryNote(categories),
        ledger: {
          accounts: () => [
            {
              id: 'a',
              uid: 'a',
              bankName: 'Bank',
              label: 'a',
              number: null,
              history: { kind: 'read', syncedAt: new Date('2027-01-31T05:40:00Z') },
            },
          ],
          transactions: () => [
            {
              key: 'row',
              accountId: 'a',
              state: 'booked',
              date: '2027-01-25',
              hundredths: -5000,
              currency: 'DKK',
              counterparty: 'Corner Shop',
              text: '',
              mcc: null,
              firstSeenAt: new Date('2027-01-26T05:40:00Z'),
            },
          ],
        },
      },
    };
    return { world, run: () => runFoodWeek(all) };
  };
  const CATEGORIES = '## Groceries in shops\n- Corner Shop';

  it('brings the bank, the receipts and the prices together', async () => {
    expect(await weekly(CATEGORIES).run()).toEqual({
      kind: 'message',
      text: [
        '🍽️ Food booked 25 January to 31 January: 50 kr',
        '• Groceries in shops: 50 kr, 1 purchase',
        '',
        '🛒 Probably running low',
        'Spar, about 10 kr',
        '• Test Cola: 10 kr (usually 15 kr)',
      ].join('\n'),
    });
  });

  it('comes without prices when they cannot be read', async () => {
    const { world, run } = weekly(CATEGORIES);
    world.prices = err({ kind: 'unreachable', message: 'timed out' });
    expect(await run()).toMatchObject({
      text: expect.stringMatching(/50 kr.*Test Cola\nNo prices today: .*timed out/s),
    });
  });

  it.each([
    ['## Sweets', undefined, 'spending-categories.md: line 1'],
    [CATEGORIES, '## Sweets', 'grocery-watchlist.md: line 1'],
  ])('says which note to mend', async (categories, note, words) => {
    expect(await weekly(categories, note).run()).toEqual({
      kind: 'message',
      text: expect.stringMatching(new RegExp(`^🍽️ No weekly food message: .*${words}`)),
    });
  });
});

describe("today's prices of the followed products", () => {
  it('has the usual price and the shops of the note, the cheapest first', async () => {
    const { world, ports } = setUp();
    world.prices = ok([price(1700, 'netto'), price(1000), price(100, 'bilka')]);
    const list = parseWatchlist(NOTE);
    if (!list.ok) throw new Error('list');
    expect(await productsToday(ports, list.value)).toMatchObject({
      ok: true,
      value: [
        {
          product: { name: 'Test Cola' },
          supply: { usuallyPaid: 1500 },
          prices: [{ shop: 'spar' }, { shop: 'netto' }],
        },
      ],
    });
    world.prices = err({ kind: 'spent' });
    expect(await productsToday(ports, list.value)).toEqual(err({ kind: 'spent' }));
  });
});
