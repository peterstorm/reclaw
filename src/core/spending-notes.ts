// ─── The spending notes (functional core) ─────────────────────────────────────
//
// The history the user follows in the vault: an overview with the trends, and a note per month with
// its days, payees and products. All of it is made anew from the ledgers at every run, so a purchase
// that is booked late or a corrected category ends up in the month it belongs to. Money that a shop
// pays back to the bank account came in on the day it was booked: it is not taken off the purchase.

import type { AccountBalances } from './bank-ports.js';
import {
  type LedgerTransaction,
  type SpendingLine,
  ownTransfers,
  payeeName,
  transactionLabel,
} from './bank.js';
import { type Receipt, STORES, productsBought } from './groceries.js';
import type { WeeklyGoals } from './grocery-watchlist.js';
import type { IsoDate } from './iso-date.js';
import { type MonthFigures, gapSentences, monthFigures } from './month-figures.js';
import {
  BILLS,
  CATEGORY_TITLES,
  type Category,
  type CategoryRules,
  FOOD,
} from './spending-categories.js';
import {
  CURRENCY,
  type CategorySpending,
  type LedgerView,
  type Month,
  behindLines,
  coverageMarks,
  coverageOf,
  firstDayOf,
  inCategories,
  kroner,
  lostLine,
  monthBefore,
  monthName,
  monthOf,
  plural,
  shortDay,
  spentOn,
  standingOf,
  total,
  within,
} from './spending.js';
import type { VaultNote } from './vault-content.js';
import { weekFigures, weeksSince } from './week-figures.js';

const FOLDER = 'personal/spending';
const WEEKS_SHOWN = 26;
/** Side by side in one table: more do not fit on a screen. */
const MONTHS_COMPARED = 6;
const PRODUCTS_SHOWN = 25;
const PAYEES_PER_DAY = 3;
const NONE = '–';

export type KnownAccount = {
  readonly id: string;
  /** The last read of an account the bank access no longer covers. Null: it is covered. */
  readonly lostOn: IsoDate | null;
};

export type SpendingHistory = {
  readonly today: IsoDate;
  readonly bank: LedgerView;
  readonly accounts: readonly KnownAccount[];
  readonly balances: readonly AccountBalances[];
  readonly rules: CategoryRules;
  readonly receipts: readonly Receipt[];
  readonly goals: WeeklyGoals;
};

// ─── Markdown ─────────────────────────────────────────────────────────────────

/**
 * A payee or a product, as text and nothing else: a shop chose it, and `|`, `[[` or a web address
 * would be markup. A viewer makes a link of `https:`, `www.` and `@`, unless they are escaped too.
 */
export const plainText = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\\`*_[\]<>|~=$#%^:@]/g, '\\$&')
    .replace(/www\./gi, (www) => `${www.slice(0, -1)}\\.`)
    .trim();

type Column = { readonly title: string; readonly money?: true };

const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

const table = (
  columns: readonly Column[],
  rows: readonly (readonly string[])[],
): readonly string[] => [
  row(columns.map(({ title }) => title)),
  row(columns.map(({ money }) => (money ? '---:' : '---'))),
  ...rows.map(row),
];

const money = (title: string): Column => ({ title, money: true });

const note = (
  file: string,
  { title, date }: { readonly title: string; readonly date: string },
  body: readonly string[],
): VaultNote => ({
  relativePath: `${FOLDER}/${file}.md`,
  content: [
    '---',
    `title: "${title}"`,
    `date: ${date}`,
    'tags: [finance, spending, reclaw]',
    `up: "[[${FOLDER}/MOC|Spending]]"`,
    '---',
    `# ${title}`,
    '',
    '_Written by reclaw every morning from the bank and the receipts. Edits here are overwritten._',
    '',
    ...body,
    '',
  ].join('\n'),
});

// ─── Periods ──────────────────────────────────────────────────────────────────

/** Newest first, from this month back to the one the ledger starts in. */
const monthsSince = (firstDay: string, today: IsoDate): readonly Month[] => {
  const months: Month[] = [];
  for (let month = monthOf(today); month.to >= firstDay; month = monthBefore(month.from))
    months.push(month);
  return months;
};

const fileOf = (month: Month): string => month.from.slice(0, 7);

// ─── Sums ─────────────────────────────────────────────────────────────────────

const isInKroner = ({ currency }: LedgerTransaction): boolean => currency === CURRENCY;

/** What was spent from. A pending row is not spent yet. */
const bookedInKroner = ({ transactions }: LedgerView): readonly LedgerTransaction[] =>
  transactions.filter((t) => t.state === 'booked' && isInKroner(t));

const parts = (spent: readonly CategorySpending[]) => {
  const bills = total(inCategories(spent, BILLS));
  const food = total(inCategories(spent, FOOD));
  return { spent: total(spent), bills, food, rest: total(spent) - bills - food };
};

const spentIn = (spent: readonly CategorySpending[], category: Category | null): number =>
  total(spent.filter((group) => group.category === category));

/**
 * What was left on the accounts together, per day. A day on which one of them was not read, or
 * without one of its balances, has no sum: it would look like money that is gone. An account belongs
 * to the days from its first stored balance to its last read, and one that the bank never gave a
 * balance of to all days. Before that first balance the sum is of the other accounts.
 */
export const moneyLeft = (
  accounts: readonly KnownAccount[],
  balances: readonly AccountBalances[],
): ReadonlyMap<string, number> => {
  const spans = accounts.map(({ id, lostOn }) => ({
    id,
    from: firstDayIn(balances.filter(({ accountId }) => accountId === id)),
    to: lostOn,
  }));
  const days = [...Map.groupBy(balances, ({ date }) => date)].flatMap(([day, read]) => {
    const expected = new Set(
      spans
        .filter(({ from, to }) => (from ?? day) <= day && (to === null || day <= to))
        .map(({ id }) => id),
    );
    const left = read
      .filter(({ accountId }) => expected.has(accountId))
      .flatMap(({ balances: sent }) => standingOf(sent)?.left ?? []);
    return left.length > 0 && left.length === expected.size
      ? [[day, left.reduce((sum, amount) => sum + amount, 0)] as const]
      : [];
  });
  return new Map(days);
};

const firstDayIn = (balances: readonly AccountBalances[]): string | undefined =>
  balances.map(({ date }) => date).sort()[0];

const orNone = (amount: number | null | undefined): string =>
  amount === null || amount === undefined ? NONE : kroner(amount);

/** The newest sum up to this day, and its day. */
const leftBy = (left: ReadonlyMap<string, number>, day: string) =>
  [...left].filter(([on]) => on <= day).sort(([a], [b]) => (a < b ? 1 : -1))[0];

// ─── The overview ─────────────────────────────────────────────────────────────

/** Bills the bank already knows of, due from this day on. They are not booked, so no other sum has them. */
const billsFrom = (day: string, { bank }: SpendingHistory): readonly LedgerTransaction[] => {
  const pending = bank.transactions.filter((t) => t.state === 'pending');
  const own = ownTransfers(pending);
  return pending
    .filter((t) => t.hundredths < 0 && !own.has(t) && t.date >= day)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
};

const nowLines = (
  history: SpendingHistory,
  left: ReadonlyMap<string, number>,
): readonly string[] => {
  const newest = leftBy(left, history.today);
  // Counted from the day of the balance: a bill that was due since is not taken off it yet.
  const all = billsFrom(newest?.[0] ?? history.today, history);
  const bills = all.filter(isInKroner);
  const foreign = all.length - bills.length;
  const due = -total(bills);
  const last = bills.at(-1);
  return [
    '## What is left',
    ...(newest === undefined
      ? ['- The bank has not given the balances of all accounts yet.']
      : [
          `- On the accounts on ${shortDay(newest[0])}, less what is reserved on the cards: **${kroner(newest[1])}**`,
        ]),
    ...(last === undefined
      ? [`- The bank knows of no bills to come${foreign > 0 ? ' in kroner' : ''}.`]
      : [
          `- ${plural(bills.length, 'bill', 'bills')} to come until ${shortDay(last.date)}: ${kroner(due)}`,
          ...(newest === undefined
            ? []
            : [`- After them, before anything comes in: **${kroner(newest[1] - due)}**`]),
        ]),
    ...(foreign === 0
      ? []
      : [`- Not counted: ${plural(foreign, 'bill', 'bills')} to come in another currency.`]),
    ...(last === undefined
      ? []
      : [
          '',
          ...table(
            [{ title: 'Due' }, { title: 'Bill' }, money('Amount')],
            bills.map((t) => [
              shortDay(t.date),
              plainText(payeeName(transactionLabel(t))),
              kroner(-t.hundredths),
            ]),
          ),
        ]),
  ];
};

/** A month in a table of months: its figures, and what its title has to say about them. */
type ShownMonth = MonthFigures & { readonly marks: readonly string[] };

/** What was left when the month ended. An older sum gets its day, so that it is not taken for that. */
const leftAtEnd = (left: ReadonlyMap<string, number>, { from, to }: Month): string => {
  const last = leftBy(left, to);
  if (last === undefined || last[0] < from) return NONE;
  return `${kroner(last[1])}${last[0] === to ? '' : ` (${shortDay(last[0])})`}`;
};

const trendLines = (
  months: readonly ShownMonth[],
  left: ReadonlyMap<string, number>,
): readonly string[] => [
  '## Month by month',
  ...table(
    [
      { title: 'Month' },
      money('Spent'),
      money('Bills'),
      money('Food'),
      money('The rest'),
      money('Came in'),
      money('Put aside'),
      money('Left at the end'),
    ],
    months.map((figures) => {
      const { spent, bills, food, rest } = parts(figures.spent);
      const link = `[[${FOLDER}/${fileOf(figures.month)}\\|${monthName(figures.month)}]]`;
      return [
        [link, ...figures.marks].join(', '),
        ...[spent, bills, food, rest, figures.income, figures.saved].map(kroner),
        leftAtEnd(left, figures.month),
      ];
    }),
  ),
];

const titleOf = (category: Category | null): string =>
  category === null ? 'Not in a category yet' : CATEGORY_TITLES[category];

const categoryTrend = (months: readonly ShownMonth[]): readonly string[] => {
  const shown = months.slice(0, MONTHS_COMPARED);
  const categories = [
    ...new Set(shown.flatMap(({ spent }) => spent.map(({ category }) => category))),
  ];
  return [
    '## By category',
    ...table(
      [
        { title: 'Category' },
        ...shown.map(({ month, marks }) => money([monthName(month), ...marks].join(', '))),
      ],
      categories.map((category) => [
        titleOf(category),
        ...shown.map(({ spent }) => kroner(spentIn(spent, category))),
      ]),
    ),
  ];
};

const weekLines = (history: SpendingHistory, firstDay: IsoDate): readonly string[] => {
  const { weeklyBudget, weeklyPurchases } = history.goals;
  const weeks = weeksSince(firstDay, history.today).slice(0, WEEKS_SHOWN);
  return [
    '## Food week by week',
    weeklyBudget === null
      ? 'No weekly food budget is set in the watchlist.'
      : `Against today's budget of ${kroner(weeklyBudget)} a week.`,
    ...(weeklyPurchases === null
      ? []
      : [`The goal is ${plural(weeklyPurchases, 'purchase', 'purchases')} in shops a week.`]),
    'A week is what was booked from its Tuesday to the Monday after it: the bank books a card purchase on the next working day, and a few later.',
    '',
    ...table(
      [
        { title: 'Week' },
        money('Food'),
        money('In shops'),
        money('Delivered'),
        money('Takeaway'),
        money('Purchases in shops'),
        money('Left of the budget'),
      ],
      weeks.map((week) => {
        const figures = weekFigures(week, { ...history, weeklyBudget, firstDay });
        return [
          [
            `${shortDay(week.from)} to ${shortDay(week.to)}`,
            ...coverageMarks(figures.coverage),
          ].join(', '),
          kroner(figures.food),
          kroner(figures.inShops),
          kroner(figures.delivered),
          kroner(figures.takeaway),
          String(figures.purchases),
          orNone(figures.leftOfBudget),
        ];
      }),
    ),
  ];
};

const quoted = (sentences: readonly string[]): readonly string[] =>
  sentences.length === 0 ? [] : [`> ${sentences.join(' ')}`, ''];

// ─── A month ──────────────────────────────────────────────────────────────────

const gapLines = (figures: MonthFigures, { bank, today }: SpendingHistory): readonly string[] => {
  const running = figures.month.to >= today;
  return quoted([
    ...(running ? [...behindLines(today, bank.readThrough), 'The month is not over.'] : []),
    ...(figures.startsOn === null
      ? []
      : [`Not a full month: the ledger starts on ${shortDay(figures.startsOn)}.`]),
    ...gapSentences({ ...figures, finished: running || figures.finished }),
  ]);
};

const totalLines = ({ spent, spentBefore, income, saved }: MonthFigures): readonly string[] => {
  const now = parts(spent);
  const before = spentBefore === null ? null : parts(spentBefore);
  const line = (title: string, key: keyof typeof now) => [
    title,
    kroner(now[key]),
    ...(before === null ? [] : [kroner(before[key])]),
  ];
  const only = (title: string, amount: number) => [
    title,
    kroner(amount),
    ...(before === null ? [] : [NONE]),
  ];
  return [
    '## In total',
    ...table(
      [{ title: '' }, money('This month'), ...(before === null ? [] : [money('Month before')])],
      [
        line('**Spent**', 'spent'),
        line('Bills', 'bills'),
        line('Food', 'food'),
        line('The rest', 'rest'),
        only('Came in', income),
        only('Put aside', saved),
      ],
    ),
  ];
};

const payeeAmount = ({ payee, hundredths }: SpendingLine): string =>
  `${plainText(payee)} ${kroner(hundredths)}`;

const categoryLines = ({ spent, spentBefore }: MonthFigures): readonly string[] => [
  '## By category',
  ...table(
    [
      { title: 'Category' },
      money('Spent'),
      money('Payments'),
      ...(spentBefore === null ? [] : [money('Month before')]),
      { title: 'Where' },
    ],
    spent.map(({ category, hundredths, count, payees }) => [
      titleOf(category),
      kroner(hundredths),
      String(count),
      ...(spentBefore === null ? [] : [kroner(spentIn(spentBefore, category))]),
      payees
        .map((line) => `${payeeAmount(line)}${line.count > 1 ? ` (${line.count}×)` : ''}`)
        .join(', '),
    ]),
  ),
];

const dayLines = (
  month: Month,
  { bank, rules }: SpendingHistory,
  left: ReadonlyMap<string, number>,
): readonly string[] => {
  const booked = within(bookedInKroner(bank), month);
  const byDay = Map.groupBy(booked, ({ date }) => date);
  const days = [
    ...new Set([
      ...byDay.keys(),
      ...[...left.keys()].filter((day) => day >= month.from && day <= month.to),
    ]),
  ].sort();
  const spentUpTo = (day: string): number =>
    total(
      spentOn(
        booked.filter(({ date }) => date <= day),
        rules,
      ),
    );
  const rows = days.map((day) => {
    const spent = spentOn(byDay.get(day) ?? [], rules);
    const { spent: all, food } = parts(spent);
    const payees = spent
      .flatMap((group) => group.payees)
      .sort((a, b) => b.hundredths - a.hundredths);
    const more = payees.length - PAYEES_PER_DAY;
    return [
      shortDay(day),
      kroner(all),
      kroner(food),
      kroner(spentUpTo(day)),
      orNone(left.get(day)),
      `${payees
        .slice(0, PAYEES_PER_DAY)
        .map(payeeAmount)
        .join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
    ];
  });
  return [
    '## Day by day',
    'By the day the bank booked it, up to four days after a card purchase.',
    '',
    ...table(
      [
        { title: 'Day' },
        money('Spent'),
        money('Of which food'),
        money('Month so far'),
        money('Left on the accounts'),
        { title: 'Largest' },
      ],
      rows,
    ),
  ];
};

const productLines = (month: Month, receipts: readonly Receipt[]): readonly string[] => {
  const inMonth = within(receipts, month);
  if (inMonth.length === 0) return [];
  const products = productsBought(inMonth)
    .flatMap((shelf) => shelf.products)
    .sort((a, b) => b.hundredths - a.hundredths);
  const more = products.length - PRODUCTS_SHOWN;
  return [
    '',
    '## What the receipts say',
    ...[...Map.groupBy(inMonth, ({ store }) => store)].map(
      ([store, same]) =>
        `- ${STORES[store]}: ${plural(same.length, 'receipt', 'receipts')}, ${kroner(total(same))}`,
    ),
    '',
    ...table(
      [{ title: 'Product' }, money('Receipts'), money('Pieces'), money('Paid')],
      products
        .slice(0, PRODUCTS_SHOWN)
        .map((p) => [
          plainText(p.name),
          String(p.times),
          String(Math.round(p.quantity * 100) / 100),
          kroner(p.hundredths),
        ]),
    ),
    ...(more > 0 ? ['', `And ${plural(more, 'product', 'products')} that cost less.`] : []),
  ];
};

const monthNote = (
  figures: MonthFigures,
  history: SpendingHistory,
  left: ReadonlyMap<string, number>,
): VaultNote =>
  note(
    fileOf(figures.month),
    { title: `Spending in ${monthName(figures.month)}`, date: figures.month.from },
    [
      ...gapLines(figures, history),
      ...totalLines(figures),
      '',
      ...categoryLines(figures),
      '',
      ...dayLines(figures.month, history, left),
      ...productLines(figures.month, history.receipts),
    ],
  );

/** The overview and a note per month. Empty before the bank was first read. */
export const spendingNotes = (history: SpendingHistory): readonly VaultNote[] => {
  const { bank, rules, today, accounts, balances } = history;
  const firstDay = firstDayOf(bank.transactions.filter((t) => t.state === 'booked'));
  if (firstDay === undefined) return [];
  const left = moneyLeft(accounts, balances);
  const months = monthsSince(firstDay, today).map((month) => ({
    ...monthFigures(month, bank, rules),
    marks: coverageMarks(coverageOf(month, today, bank, firstDay)),
  }));
  const overview = note('overview', { title: 'Spending overview', date: firstDay }, [
    // For ever: every sum after that day is without the account, and only the period it was lost in says so.
    ...quoted([...behindLines(today, bank.readThrough), ...bank.lost.map(lostLine)]),
    ...nowLines(history, left),
    '',
    ...trendLines(months, left),
    '',
    ...categoryTrend(months),
    '',
    ...weekLines(history, firstDay),
  ]);
  return [overview, ...months.map((figures) => monthNote(figures, history, left))];
};
