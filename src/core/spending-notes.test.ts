import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AccountBalances } from './bank-ports.js';
import type { LedgerTransaction } from './bank.js';
import type { Receipt } from './groceries.js';
import { isoDateSchema } from './iso-date.js';
import { describeNoteError, parseCategoryNote } from './spending-categories.js';
import { type SpendingHistory, moneyLeft, plainText, spendingNotes } from './spending-notes.js';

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
  balances: [],
  rules: RULES,
  receipts: [],
  weeklyBudget: 1000_00,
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
      '3,500 kr',
    ]);
    expect(cells(text, '[[personal/spending/2027-01').slice(1)).toEqual([
      '5,400 kr',
      '5,000 kr',
      '400 kr',
      '0 kr',
      '20,000 kr',
      '1,000 kr',
      '8,500 kr',
    ]);
    expect(cells(text, 'Groceries in shops')).toEqual(['Groceries in shops', '300 kr', '400 kr']);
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

  it('holds the food of each week, Monday to Sunday, against the budget', () => {
    const text = read(history(TWO_MONTHS), 'overview');
    expect(cells(text, '8 February to 14 February')).toEqual([
      '8 February to 14 February, so far',
      '1,100 kr',
      '300 kr',
      '800 kr',
      '0 kr',
      '1',
      '-100 kr',
    ]);
    // 1 January is a Friday: the days before it are missing, so nothing can be left of the budget.
    const first = cells(text, '28 December');
    expect([first[0], first.at(-1)]).toEqual(['28 December to 3 January, in part', '–']);
    expect(read(history(TWO_MONTHS, { weeklyBudget: null }), 'overview')).toContain(
      'No weekly food budget is set',
    );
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
});

describe('what was left', () => {
  const sums = (balances: readonly AccountBalances[]) => [...moneyLeft(balances)];

  it('has no sum for a day on which an account was not read', () => {
    expect(
      sums([
        held('a', '2027-02-01', 100, 90),
        held('a', '2027-02-02', 100, 80),
        held('b', '2027-02-02', 50, 50),
        held('a', '2027-02-03', 100, 70),
      ]),
    ).toEqual([
      ['2027-02-01', 90_00],
      ['2027-02-02', 130_00],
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

  it('do not depend on the order in which the ledger gives equal days', () => {
    fc.assert(
      fc.property(payments, (made) => {
        const all = transactions(made);
        const spent = (rowsOf: readonly LedgerTransaction[]) =>
          cells(read(history(rowsOf), 'overview'), '[[personal/spending/2027-01');
        expect(spent([...all].reverse())).toEqual(spent(all));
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
