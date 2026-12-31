import { describe, expect, it } from 'vitest';
import type { LedgerTransaction } from './bank.js';
import { type FoodWeekView, foodWeek } from './food-week.js';
import type { Receipt } from './groceries.js';
import { parseWatchlist } from './grocery-watchlist.js';
import { addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import type { ShopPrice } from './shop-prices.js';
import { parseCategoryNote } from './spending-categories.js';
import { err, ok } from './types.js';

const SUNDAY = isoDateSchema.parse('2027-01-31');
const daysAgo = (days: number) => addDays(SUNDAY, -days);

const payment = (
  days: number,
  kroner: number,
  counterparty = 'Corner Shop',
  fields: Partial<LedgerTransaction> = {},
): LedgerTransaction => ({
  key: `${days}${kroner}${counterparty}`,
  accountId: 'a',
  state: 'booked',
  date: daysAgo(days),
  hundredths: -kroner * 100,
  currency: 'DKK',
  counterparty,
  text: '',
  mcc: null,
  ...fields,
});

const parsedRules = parseCategoryNote(
  '## Groceries in shops\n- Corner Shop\n## Takeaway and cafés\n- Pizza\n## Housing\n- Landlord',
);
if (!parsedRules.ok) throw new Error('rules');
const rules = parsedRules.value;

const list = (more = '') => {
  const parsed = parseWatchlist(
    `## Shops\n- Netto\n- Spar\n## Products\n### Test Cola\n- Prej: 1\n- Coop: COLA\n### Test Bread\n- Coop: BREAD\n### Test Flour\n- Prej: 2\n${more}`,
  );
  if (!parsed.ok) throw new Error('list');
  return parsed.value;
};

const receipt = (days: number, name: string, quantity = 1): Receipt => ({
  store: 'coop',
  id: `${days}${name}`,
  date: daysAgo(days),
  hundredths: 1500 * quantity,
  lines: [
    { productId: name, name, description: '', group: '', quantity, hundredths: 1500 * quantity },
  ],
});
const price = (productId: number, shop: ShopPrice['shop'], hundredths: number): ShopPrice => ({
  productId,
  shop,
  hundredths,
  multiBuy: null,
  offer: null,
});

const view = (fields: Partial<FoodWeekView> = {}, transactions = [payment(3, 200)]) => ({
  bank: { transactions, readThrough: SUNDAY, lost: [] },
  rules,
  watchlist: list(),
  receipts: [],
  prices: ok([]),
  ...fields,
});

const weekly = (name: string) => [21, 14, 7].map((days) => receipt(days, name));

describe("the week's food", () => {
  it('is what was booked in seven days, beside the weeks before and the budget', () => {
    const transactions = [
      payment(0, 100),
      payment(6, 200),
      payment(5, 150, 'Pizza'),
      payment(4, 9000, 'Landlord'),
      payment(4, 77, 'Unknown'),
      payment(3, 50, 'Corner Shop', { state: 'pending' }),
      payment(3, 60, 'Corner Shop', { currency: 'EUR' }),
      payment(7, 1000),
      payment(20, 500),
      payment(30, 4000),
    ];
    const watchlist = list('## Weekly food budget\n- 400 kr\n## Weekly purchases in shops\n- 3');
    expect(foodWeek(SUNDAY, view({ watchlist }, transactions))).toBe(
      [
        '🍽️ Food booked 25 January to 31 January: 450 kr',
        '• Groceries in shops: 300 kr, 2 purchases, 150 kr each',
        '• Takeaway and cafés: 150 kr, 1 purchase',
        // The ledger starts in the fourth week back, so only three can be compared.
        '3 weeks before: 500 kr a week',
        'Budget 400 kr: 50 kr over',
        'Goal 3 purchases in shops: 2 made, 1 left',
      ].join('\n'),
    );
  });

  it('is compared with four weeks at most', () => {
    const transactions = [payment(3, 100), payment(10, 400), payment(35, 9000), payment(50, 1)];
    expect(foodWeek(SUNDAY, view({}, transactions))).toContain('4 weeks before: 100 kr a week');
  });

  it('says what is left of the budget', () => {
    const watchlist = list('## Weekly food budget\n- 200 kr');
    const transactions = [payment(3, 200), payment(9, 1)];
    expect(foodWeek(SUNDAY, view({ watchlist }, transactions))).toContain(
      'Budget 200 kr: 0 kr left',
    );
  });

  it.each([
    ['the bank was read today', SUNDAY, [], [payment(9, 1)], false],
    ['the bank was last read yesterday', daysAgo(1), [], [payment(9, 1)], true],
    ['the bank was never read', null, [], [payment(9, 1)], true],
    ['an account was lost this week', SUNDAY, [daysAgo(2)], [payment(9, 1)], true],
    ['the ledger starts this week', SUNDAY, [], [payment(3, 1)], true],
  ])('says when it may be more: %s', (_, readThrough, lost, transactions, incomplete) => {
    const watchlist = list('## Weekly food budget\n- 400 kr\n## Weekly purchases in shops\n- 3');
    const text = foodWeek(SUNDAY, view({ watchlist, bank: { transactions, readThrough, lost } }));
    expect(text.includes('Not complete')).toBe(incomplete);
    // A payment that was not read must not look like money that is left.
    expect(/Budget|Goal/.test(text)).toBe(!incomplete);
  });

  it('leaves out money moved between own accounts', () => {
    const moved = [
      payment(3, 500),
      payment(3, -500, 'Corner Shop', { accountId: 'b', key: 'other end' }),
    ];
    expect(foodWeek(SUNDAY, view({}, moved))).toContain('31 January: 0 kr');
  });
});

describe('the shopping', () => {
  const receipts = [...weekly('COLA'), ...weekly('BREAD')];

  it('says what is running low, where to buy it, and what else is cheap there', () => {
    const prices = ok([
      price(1, 'netto', 1000),
      price(1, 'spar', 400),
      price(2, 'spar', 500),
      price(2, 'netto', 1000),
    ]);
    const lines = foodWeek(SUNDAY, view({ receipts, prices })).split('\n');
    expect(lines.slice(lines.indexOf('🛒 Probably running low'))).toEqual([
      '🛒 Probably running low',
      'Spar, about 4 kr',
      '• Test Cola: 4 kr (usually 15 kr)',
      'No price known: Test Bread',
      '',
      '🏷️ Also cheap there',
      '• Test Flour: 5.00 kr at Spar. Normally about 7.50 kr.',
    ]);
  });

  it('names the shop where a thing costs less, and the one that has what is missing', () => {
    const watchlist = list('### Test Rice\n- Prej: 3\n- Coop: RICE\n');
    const all = [...receipts, ...weekly('RICE')];
    const cola = [price(1, 'netto', 1500), price(1, 'spar', 900)];
    const inNetto = foodWeek(
      SUNDAY,
      view({ receipts: all, watchlist, prices: ok([...cola, price(3, 'netto', 1500)]) }),
    );
    expect(inNetto).toContain('• Test Cola: 15 kr (as usual, 9 kr at Spar)');
  });

  it('names the shop that has what the chosen one has not', () => {
    const watchlist = list('### Test Rice\n- Prej: 3\n- Coop: RICE\n');
    const prices = ok([price(1, 'spar', 900), price(3, 'netto', 1500)]);
    const all = [...receipts, ...weekly('RICE')];
    expect(foodWeek(SUNDAY, view({ receipts: all, watchlist, prices }))).toContain(
      'Not there: Test Rice (15 kr at Netto)',
    );
  });

  it('counts the pieces of a week', () => {
    const many = [21, 14, 7].map((days) => receipt(days, 'COLA', 3));
    const prices = ok([price(1, 'netto', 1000)]);
    expect(foodWeek(SUNDAY, view({ receipts: many, prices }))).toContain(
      '• 3 × Test Cola: 30 kr (usually 45 kr)',
    );
  });

  it('names good prices in any shop of the note when nothing is running low', () => {
    const prices = ok([price(2, 'spar', 500), price(2, 'netto', 1000)]);
    const text = foodWeek(SUNDAY, view({ prices }));
    expect(text).not.toContain('running low');
    expect(text).toContain('🏷️ Good prices\n• Test Flour: 5.00 kr at Spar');
  });

  it('still says what is running low when there are no prices', () => {
    const prices = err({ kind: 'spent' as const });
    const failure = "No prices today: this week's free lookups at Prej are used up.";
    expect(foodWeek(SUNDAY, view({ receipts, prices }))).toContain(
      `🛒 Probably running low\nTest Cola, Test Bread\n${failure}`,
    );
    const nothingLow = foodWeek(SUNDAY, view({ prices }));
    expect(nothingLow).toContain(failure);
    expect(nothingLow).not.toContain('running low');
  });

  it('asks about what is bought often and not in the note, eight at most', () => {
    const others = Array.from({ length: 10 }, (_, i) => weekly(`THING ${i}`)).flat();
    const text = foodWeek(SUNDAY, view({ receipts: others }));
    expect(text).toContain('Coop: THING 7 (3×) and 2 more. Tell me which');
    expect(text).not.toContain('THING 8');
    expect(foodWeek(SUNDAY, view({ receipts }))).not.toContain('Tell me which');
  });
});
