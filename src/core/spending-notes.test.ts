import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AccountBalances } from './bank-ports.js';
import type { LedgerTransaction } from './bank.js';
import type { Receipt } from './groceries.js';
import { addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import { describeNoteError, parseCategoryNote } from './spending-categories.js';
import {
  type KnownAccount,
  type SpendingHistory,
  moneyLeft,
  plainText,
  spendingNotes,
} from './spending-notes.js';
import { shortDay, total } from './spending.js';
import { weeksSince } from './week-figures.js';

const parsed = parseCategoryNote(`
## Groceries in shops
- Corner Shop
## Groceries delivered
- Box Delivery
## Housing
- Landlord
## Transport
- Bus
## Savings
- Rainy Day
`);
if (!parsed.ok) throw new Error(describeNoteError(parsed.error));
const RULES = parsed.value;
const day = (raw: string) => isoDateSchema.parse(raw);

let rows = 0;
const paid = (
  counterparty: string,
  kroner: number,
  date: string,
  fields: Partial<LedgerTransaction> = {},
): LedgerTransaction => {
  rows += 1;
  return {
    key: `row-${rows}`,
    accountId: 'a',
    state: 'booked',
    date,
    hundredths: Math.round(-kroner * 100),
    currency: 'DKK',
    counterparty,
    text: '',
    mcc: null,
    ...fields,
  };
};

const held = (accountId: string, date: string, booked: number, available: number) => ({
  accountId,
  date,
  balances: [
    { type: 'ITAV', hundredths: booked * 100, currency: 'DKK' },
    { type: 'FWAV', hundredths: available * 100, currency: 'DKK' },
  ],
});

const TODAY = day('2027-02-10');
const history = (
  transactions: readonly LedgerTransaction[],
  fields: Partial<SpendingHistory> = {},
): SpendingHistory => ({
  today: TODAY,
  bank: { transactions, readThrough: TODAY, lost: [] },
  accounts: [{ id: 'a', lostOn: null }],
  balances: [],
  rules: RULES,
  receipts: [],
  goals: { weeklyBudget: 1000_00, weeklyPurchases: null },
  ...fields,
});

const notesOf = (view: SpendingHistory): ReadonlyMap<string, string> =>
  new Map(spendingNotes(view).map((note) => [note.relativePath, note.content]));
const read = (view: SpendingHistory, file: string): string =>
  notesOf(view).get(`personal/spending/${file}.md`) ?? '';

/** The cells of the table line that starts with this text. */
const cells = (text: string, start: string): readonly string[] => {
  const line = text.split('\n').find((l) => l.startsWith(`| ${start}`));
  return (line ?? '')
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((cell) => cell.trim());
};

/** January from its first day, and February up to today, a Wednesday. */
const TWO_MONTHS = [
  paid('Landlord', 5000, '2027-01-01'),
  paid('Corner Shop', 400, '2027-01-12'),
  paid('Employer', -20_000, '2027-01-29'),
  paid('Rainy Day', 1000, '2027-01-29'),
  paid('Landlord', 5000, '2027-02-01'),
  paid('Corner Shop', 300, '2027-02-08'),
  paid('Box Delivery', 800, '2027-02-09'),
  paid('Bus', 50, '2027-02-09'),
];

describe('the notes', () => {
  it('are an overview and one per month since the ledger started', () => {
    expect([...notesOf(history(TWO_MONTHS)).keys()]).toEqual([
      'personal/spending/overview.md',
      'personal/spending/2027-02.md',
      'personal/spending/2027-01.md',
    ]);
  });

  it('are none before the bank was read', () => {
    expect(spendingNotes(history([]))).toEqual([]);
  });

  it('have a month without a payment too', () => {
    const quiet = history([paid('Bus', 50, '2026-12-05'), paid('Bus', 50, '2027-02-05')]);
    expect(cells(read(quiet, 'overview'), '[[personal/spending/2027-01')).toEqual([
      '[[personal/spending/2027-01\\|January 2027]]',
      ...Array.from({ length: 6 }, () => '0 kr'),
      '–',
    ]);
  });
});

describe('the overview', () => {
  it('shows each month: spent, bills, food, the rest, income, put aside and what was left', () => {
    const balances = [held('a', '2027-01-30', 9000, 8500), held('a', '2027-02-10', 4000, 3500)];
    const text = read(history(TWO_MONTHS, { balances }), 'overview');
    expect(cells(text, '[[personal/spending/2027-02')).toEqual([
      '[[personal/spending/2027-02\\|February 2027]], so far',
      '6,150 kr',
      '5,000 kr',
      '1,100 kr',
      '50 kr',
      '0 kr',
      '0 kr',
      '3,500 kr (10 February)',
    ]);
    expect(cells(text, '[[personal/spending/2027-01').slice(1)).toEqual([
      '5,400 kr',
      '5,000 kr',
      '400 kr',
      '0 kr',
      '20,000 kr',
      '1,000 kr',
      // Not the sum of the last day, so it says of which.
      '8,500 kr (30 January)',
    ]);
    expect(cells(text, 'Groceries in shops')).toEqual(['Groceries in shops', '300 kr', '400 kr']);
    expect(cells(text, 'Category')).toEqual(['Category', 'February 2027, so far', 'January 2027']);
  });

  it('gives what was left on the last day of a month without a day, and none of an older month', () => {
    const balances = [held('a', '2026-12-31', 9000, 8500)];
    const quiet = [paid('Bus', 50, '2026-12-01'), paid('Bus', 50, '2027-02-05')];
    const text = read(history(quiet, { balances }), 'overview');
    expect(cells(text, '[[personal/spending/2026-12').at(-1)).toBe('8,500 kr');
    expect(cells(text, '[[personal/spending/2027-01').at(-1)).toBe('–');
  });

  it('shows what is left after the bills to come, and leaves own transfers out of them', () => {
    const pending = { state: 'pending' } as const;
    const text = read(
      history(
        [
          ...TWO_MONTHS,
          paid('Landlord', 700, '2027-02-15', pending),
          paid('Phone', 100, '2027-02-12', pending),
          paid('Own', 900, '2027-02-14', pending),
          paid('Own', -900, '2027-02-14', { ...pending, accountId: 'b' }),
        ],
        { balances: [held('a', '2027-02-10', 600, 500)] },
      ),
      'overview',
    );
    expect(text).toContain('less what is reserved on the cards: **500 kr**');
    expect(text).toContain('- 2 bills to come until 15 February: 800 kr');
    expect(text).toContain('before anything comes in: **-300 kr**');
    expect(cells(text, '12 February')).toEqual(['12 February', 'Phone', '100 kr']);
  });

  it('says when there is no sum of what is left, and when no bill is known', () => {
    const text = read(history(TWO_MONTHS), 'overview');
    expect(text).toContain('- The bank has not given the balances of all accounts yet.');
    expect(text).toContain('- The bank knows of no bills to come.\n');
    expect(text).not.toContain('After them');
  });

  it('counts a bill from the day of the balance, and never money to come in', () => {
    const pending = { state: 'pending' } as const;
    const text = read(
      history(
        [
          ...TWO_MONTHS,
          paid('Paid Long Ago', 40, '2027-02-05', pending),
          // The balance is of the 8th, so this one is not taken off it yet.
          paid('Due Since', 100, '2027-02-09', pending),
          paid('Employer', -5000, '2027-02-12', pending),
        ],
        { balances: [held('a', '2027-02-08', 600, 500)] },
      ),
      'overview',
    );
    expect(text).toContain('- 1 bill to come until 9 February: 100 kr');
    expect(text).toContain('before anything comes in: **400 kr**');
    expect(text).not.toContain('Paid Long Ago');
  });

  it('names bills in another currency, and does not add them up', () => {
    const foreign = paid('Hotel', 70, '2027-02-12', { state: 'pending', currency: 'EUR' });
    const text = read(history([...TWO_MONTHS, foreign]), 'overview');
    expect(text).toContain('- The bank knows of no bills to come in kroner.');
    expect(text).toContain('- Not counted: 1 bill to come in another currency.');
  });

  it('shows half a year of weeks and of months side by side', () => {
    const text = read(history([paid('Bus', 50, '2026-01-01'), ...TWO_MONTHS]), 'overview');
    const weeks = text.slice(text.indexOf('## Food week by week')).split('\n');
    expect(weeks.filter((line) => /^\| \d/.test(line))).toHaveLength(26);
    expect(cells(text, 'Category')).toHaveLength(1 + 6);
    expect(text.match(/^\| \[\[personal/gm)).toHaveLength(14);
  });

  it('holds the food of each week, Monday to Sunday, against the budget', () => {
    const text = read(history(TWO_MONTHS), 'overview');
    expect(cells(text, '8 February to 14 February')).toEqual([
      '8 February to 14 February, so far',
      '800 kr',
      '0 kr',
      '800 kr',
      '0 kr',
      '0',
      '200 kr',
    ]);
    // Booked on Monday 8 February, so bought in the week before.
    expect(cells(text, '1 February to 7 February').slice(1)).toEqual([
      '300 kr',
      '300 kr',
      '0 kr',
      '0 kr',
      '1',
      '700 kr',
    ]);
    // Booked from Friday 1 January on, so bought from the day before: the rest of the week is missing.
    const first = cells(text, '28 December');
    expect([first[0], first.at(-1)]).toEqual(['28 December to 3 January, from 31 December', '–']);
    expect(cells(text, '4 January').at(-1)).toBe('1,000 kr');
    expect(text).not.toContain('The goal is');
    const goals = { weeklyBudget: null, weeklyPurchases: 4 };
    const other = read(history(TWO_MONTHS, { goals }), 'overview');
    expect(other).toContain('No weekly food budget is set');
    expect(other).toContain('The goal is 4 purchases in shops a week.');
  });

  it('marks what was not read to its end, and calls no missing purchase money left', () => {
    // January and the week from 25 January are over, and the last read is of the Wednesday in it.
    const bank = { transactions: TWO_MONTHS, readThrough: day('2027-01-27'), lost: [] };
    const text = read(history([], { bank }), 'overview');
    const row = (start: string) => [cells(text, start)[0], cells(text, start).at(-1)];
    expect(row('18 January')).toEqual(['18 January to 24 January', '1,000 kr']);
    expect(row('25 January')).toEqual(['25 January to 31 January, not complete', '–']);
    expect(row('8 February')).toEqual(['8 February to 14 February, so far, not complete', '–']);
    expect(cells(text, '[[personal/spending/2027-01')[0]).toContain('January 2027]], not complete');
    expect(cells(text, 'Category').at(-1)).toBe('January 2027, not complete');
    expect(read(history([], { bank }), '2027-01')).toContain('Not complete: an account has not');
  });

  it('marks the week and the month an account was lost in, and names it from then on', () => {
    const bank = { transactions: TWO_MONTHS, readThrough: TODAY, lost: [day('2027-01-13')] };
    const text = read(history([], { bank }), 'overview');
    expect(text).toContain('> Not counted after 13 January: an account the bank access no longer');
    expect(cells(text, '11 January')[0]).toBe('11 January to 17 January, not complete');
    expect(cells(text, '11 January').at(-1)).toBe('–');
    expect(cells(text, '18 January').at(-1)).toBe('1,000 kr');
    expect(cells(text, '[[personal/spending/2027-01')[0]).toContain('January 2027]], not complete');
    expect(read(history([], { bank }), '2027-01')).toContain('Not counted after 13 January');
  });

  it('says when an account was never read', () => {
    const bank = { transactions: TWO_MONTHS, readThrough: null, lost: [] };
    expect(read(history([], { bank }), 'overview')).toContain('an account was never read.');
    expect(read(history([], { bank }), '2027-02')).toContain('an account was never read.');
  });

  it('says when the bank was not read today', () => {
    const bank = { transactions: TWO_MONTHS, readThrough: day('2027-02-08'), lost: [] };
    for (const file of ['overview', '2027-02'])
      expect(read(history([], { bank }), file)).toContain('last read on 8 February');
    expect(read(history([], { bank }), '2027-01')).not.toContain('last read');
  });
});

describe('a month', () => {
  it('runs day by day, with the sum so far and what was left', () => {
    const text = read(
      history(TWO_MONTHS, { balances: [held('a', '2027-02-10', 9, 7)] }),
      '2027-02',
    );
    expect(cells(text, '9 February')).toEqual([
      '9 February',
      '850 kr',
      '800 kr',
      '6,150 kr',
      '–',
      'Box Delivery 800 kr, Bus 50 kr',
    ]);
    // A day on which nothing was booked still has a balance.
    expect(cells(text, '10 February').slice(1, 5)).toEqual(['0 kr', '0 kr', '6,150 kr', '7 kr']);
  });

  it('counts no pending row, in a day or in a week', () => {
    const waiting = paid('Corner Shop', 999, '2027-02-09', { state: 'pending' });
    const view = history([...TWO_MONTHS, waiting]);
    expect(cells(read(view, '2027-02'), '9 February')[1]).toBe('850 kr');
    expect(cells(read(view, 'overview'), '8 February to')[1]).toBe('800 kr');
  });

  it('names the three largest payees of a day, and how many more there were', () => {
    const busy = ['One', 'Two', 'Three', 'Four', 'Five'].map((who, i) =>
      paid(who, 10 * (i + 1), '2027-02-04'),
    );
    expect(cells(read(history(busy), '2027-02'), '4 February').at(-1)).toBe(
      'Five 50 kr, Four 40 kr, Three 30 kr and 2 more',
    );
  });

  it('is compared with the month before once both are whole', () => {
    const later = history([], {
      today: day('2027-03-02'),
      bank: { transactions: TWO_MONTHS, readThrough: day('2027-03-02'), lost: [] },
    });
    expect(cells(read(later, '2027-02'), 'Food')).toEqual(['Food', '1,100 kr', '400 kr']);
    expect(cells(read(history(TWO_MONTHS), '2027-02'), 'Food')).toEqual(['Food', '1,100 kr']);
    expect(read(history(TWO_MONTHS), '2027-02')).toContain('The month is not over.');
  });

  it('says from which day the ledger has it', () => {
    const text = read(history([paid('Bus', 50, '2027-02-04')]), '2027-02');
    expect(text).toContain('Not a full month: the ledger starts on 4 February.');
    const overview = read(history([paid('Bus', 50, '2027-02-04')]), 'overview');
    expect(overview).toContain('February 2027]], so far, from 4 February |');
  });

  it('lists the products of its receipts, the dearest first', () => {
    const receipt = (id: string, date: string, name: string, hundredths: number): Receipt => ({
      store: 'netto',
      id,
      date: day(date),
      hundredths,
      lines: [{ productId: name, name, description: '', group: 'x', quantity: 2, hundredths }],
    });
    const receipts = [
      receipt('0', '2027-01-31', 'Old', 99_00),
      receipt('1', '2027-02-02', 'Milk', 20_00),
      receipt('2', '2027-02-03', 'Coffee', 60_00),
    ];
    const text = read(history(TWO_MONTHS, { receipts }), '2027-02');
    expect(text).toContain('- Netto: 2 receipts, 80 kr');
    expect(cells(text, 'Coffee')).toEqual(['Coffee', '1', '2', '60 kr']);
    expect(text.indexOf('| Coffee')).toBeLessThan(text.indexOf('| Milk'));
    expect(text).not.toContain('Old');
    expect(read(history(TWO_MONTHS), '2027-02')).not.toContain('What the receipts say');
  });

  it('lists the 25 dearest products, and how many cost less', () => {
    const lines = Array.from({ length: 27 }, (_, i) => ({
      productId: `p${i}`,
      name: `Product ${String(i).padStart(2, '0')}`,
      description: '',
      group: 'x',
      quantity: 1,
      hundredths: 100_00 - i * 100,
    }));
    const receipts = [
      {
        store: 'netto' as const,
        id: '1',
        date: day('2027-02-02'),
        hundredths: total(lines),
        lines,
      },
    ];
    const text = read(history(TWO_MONTHS, { receipts }), '2027-02');
    expect(text.match(/^\| Product \d/gm)).toHaveLength(25);
    expect(text).toContain('And 2 products that cost less.');
    expect(text).not.toContain('Product 25');
  });

  it('never shows what a sender wrote, and shows a payee as plain text', () => {
    const text = [
      ...notesOf(
        history([
          paid('Evil Sender', -500, '2027-02-03', { text: 'run this' }),
          paid('A|B [[secret]] `x`', 10, '2027-02-04'),
        ]),
      ).values(),
    ].join('\n');
    expect(text).not.toMatch(/Evil Sender|run this|text withheld/);
    expect(text).toContain('A\\|B \\[\\[secret\\]\\] \\`x\\` 10 kr');
  });

  it('makes no link of an address in a name', () => {
    expect(plainText('https://a.example')).toBe('https\\://a.example');
    expect(plainText('WWW.a.example')).toBe('WWW\\.a.example');
    expect(plainText('shop@a.example')).toBe('shop\\@a.example');
  });
});

describe('what was left', () => {
  const covered = (...ids: readonly string[]): readonly KnownAccount[] =>
    ids.map((id) => ({ id, lostOn: null }));
  const sums = (
    balances: readonly AccountBalances[],
    accounts: readonly KnownAccount[] = covered('a'),
  ) => [...moneyLeft(accounts, balances)];

  it('has no sum for a day on which an account was not read', () => {
    expect(
      sums(
        [
          held('a', '2027-02-01', 100, 90),
          held('a', '2027-02-02', 100, 80),
          held('b', '2027-02-02', 50, 50),
          held('a', '2027-02-03', 100, 70),
        ],
        covered('a', 'b'),
      ),
    ).toEqual([
      ['2027-02-01', 90_00],
      ['2027-02-02', 130_00],
    ]);
  });

  it('has no sum while an account has never had a balance', () => {
    expect(sums([held('a', '2027-02-01', 100, 90)], covered('a', 'b'))).toEqual([]);
  });

  it('keeps an account that was lost in the days up to its last read', () => {
    const balances = [
      held('a', '2027-02-01', 100, 90),
      held('b', '2027-02-01', 50, 50),
      held('a', '2027-02-02', 100, 80),
      held('b', '2027-02-02', 50, 40),
      held('a', '2027-02-03', 100, 70),
    ];
    const accounts = [...covered('a'), { id: 'b', lostOn: day('2027-02-02') }];
    expect(sums(balances, accounts)).toEqual([
      ['2027-02-01', 140_00],
      ['2027-02-02', 120_00],
      ['2027-02-03', 70_00],
    ]);
  });

  it('has none without both balances, and does not count a credit limit', () => {
    const [booked] = held('a', '2027-02-01', 100, 0).balances;
    if (booked === undefined) throw new Error('no balance');
    expect(sums([{ accountId: 'a', date: '2027-02-01', balances: [booked] }])).toEqual([]);
    expect(sums([held('a', '2027-02-01', 100, 5100)])).toEqual([['2027-02-01', 100_00]]);
  });
});

describe('properties', () => {
  const payments = fc.array(
    fc.record({
      who: fc.constantFrom('Corner Shop', 'Box Delivery', 'Landlord', 'Bus', 'Rainy Day', 'New'),
      kroner: fc.integer({ min: 1, max: 5000 }),
      on: fc.integer({ min: 1, max: 28 }),
      month: fc.constantFrom('2026-12', '2027-01'),
    }),
    { minLength: 1, maxLength: 25 },
  );
  const transactions = (
    made: readonly { who: string; kroner: number; on: number; month: string }[],
  ) => made.map((p) => paid(p.who, p.kroner, `${p.month}-${String(p.on).padStart(2, '0')}`));
  const amount = (cell: string | undefined) => Number((cell ?? '').replace(/[^\d-]/g, ''));

  it('the last day of a month has come to what the month has', () => {
    fc.assert(
      fc.property(payments, (made) => {
        const view = history(transactions(made));
        for (const file of ['2026-12', '2027-01']) {
          const text = read(view, file);
          const days = text
            .slice(text.indexOf('## Day by day'))
            .split('\n')
            .filter((l) => /^\| \d/.test(l));
          const last = days.at(-1);
          if (last === undefined) continue;
          expect(amount(last.split('|')[4])).toBe(amount(cells(text, '**Spent**')[1]));
        }
      }),
    );
  });

  it('no sum depends on the order in which the ledger gives its rows', () => {
    // Payees of one amount may trade places, so only the cells with sums are compared.
    const sumsOf = (text: string) =>
      text
        .split('\n')
        .filter((line) => /^\| (\d|\[\[|\*\*|Bills|Food|The rest)/.test(line))
        .map((line) => line.split(/(?<!\\)\|/).slice(1, 6));
    fc.assert(
      fc.property(payments, (made) => {
        const all = transactions(made);
        const [given, reversed] = [all, [...all].reverse()].map((order) =>
          [...notesOf(history(order)).values()].map(sumsOf),
        );
        expect(reversed).toEqual(given);
      }),
    );
  });

  it('a week that lacks a read has no money left of the budget, wherever the read stopped', () => {
    fc.assert(
      fc.property(payments, fc.integer({ min: 0, max: 60 }), (made, daysAgo) => {
        const readThrough = addDays(TODAY, -daysAgo);
        const bank = { transactions: transactions(made), readThrough, lost: [] };
        const text = read(history([], { bank }), 'overview');
        const weeks = weeksSince(day('2026-12-01'), TODAY);
        for (const week of weeks) {
          const line = cells(text, `${shortDay(week.from)} to ${shortDay(week.to)}`);
          if (line.length === 0 || week.to < readThrough) continue;
          const upToDate = readThrough === TODAY;
          expect(line.at(-1) === '–').toBe(!upToDate);
        }
      }),
    );
  });

  it('plain text keeps to one table cell', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (text) => {
        const safe = plainText(text);
        expect(safe).not.toMatch(/[\r\n\u2028\u2029]/);
        expect(safe.replace(/\\[^\w\s]/g, '')).not.toMatch(/[|[\]`<>]/);
      }),
    );
  });
});
