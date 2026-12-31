// ─── The spending notes (functional core) ─────────────────────────────────────
//
// The history the user follows in the vault: an overview with the trends, and a note per month with
// its days, payees and products. All of it is made anew from the ledgers at every run, so a purchase
// that is booked late, a refund or a corrected category ends up in the month it belongs to.

import type { AccountBalances } from './bank-ports.js';
import { type LedgerTransaction, ownTransfers, payeeName, transactionLabel } from './bank.js';
import { type Receipt, STORES, productsBought } from './groceries.js';
import { addDays } from './household-supply.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import { type MonthFigures, monthFigures } from './month-figures.js';
import {
  BILLS,
  CATEGORY_TITLES,
  type Category,
  type CategoryRules,
  FOOD,
} from './spending-categories.js';
import { monthName } from './spending-summary.js';
import {
  CURRENCY,
  type CategorySpending,
  type LedgerView,
  type Month,
  firstDayOf,
  foreignLine,
  inCategories,
  kroner,
  lostLine,
  monthBefore,
  monthOf,
  plural,
  shortDay,
  spentOn,
  standingOf,
  total,
  within,
} from './spending.js';
import type { VaultNote } from './vault-content.js';

const FOLDER = 'personal/spending';
const WEEKS_SHOWN = 26;
/** Side by side in one table: more do not fit on a screen. */
const MONTHS_COMPARED = 6;
const PRODUCTS_SHOWN = 25;
const PAYEES_PER_DAY = 3;
const NONE = '–';

export type SpendingHistory = {
  readonly today: IsoDate;
  readonly bank: LedgerView;
  /** Of the accounts the bank access covers: one it lost would stand still for ever. */
  readonly balances: readonly AccountBalances[];
  readonly rules: CategoryRules;
  readonly receipts: readonly Receipt[];
  /** Null: the user has set none. */
  readonly weeklyBudget: number | null;
};

// ─── Markdown ─────────────────────────────────────────────────────────────────

/** A payee or a product, as text and nothing else: a shop chose it, and `|` or `[[` would be markup. */
export const plainText = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\\`*_[\]<>|~=$#%^]/g, '\\$&')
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

const mondayOf = (day: IsoDate): IsoDate =>
  addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

const mondaysSince = (firstDay: IsoDate, today: IsoDate): readonly IsoDate[] => {
  const mondays: IsoDate[] = [];
  for (let monday = mondayOf(today); addDays(monday, 6) >= firstDay; monday = addDays(monday, -7))
    mondays.push(monday);
  return mondays;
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
 * without one of its balances, has no sum: it would look like money that is gone.
 */
export const moneyLeft = (balances: readonly AccountBalances[]): ReadonlyMap<string, number> => {
  const started = new Map<string, string>();
  for (const { accountId, date } of balances) {
    const first = started.get(accountId);
    if (first === undefined || date < first) started.set(accountId, date);
  }
  const days = [...Map.groupBy(balances, ({ date }) => date)].flatMap(([day, read]) => {
    const expected = [...started.values()].filter((first) => first <= day).length;
    const left = read.flatMap((account) => standingOf(account.balances)?.left ?? []);
    return left.length === expected
      ? [[day, left.reduce((sum, amount) => sum + amount, 0)] as const]
      : [];
  });
  return new Map(days);
};

const orNone = (amount: number | undefined): string =>
  amount === undefined ? NONE : kroner(amount);

/** The newest sum up to this day, and its day. */
const leftBy = (left: ReadonlyMap<string, number>, day: string) =>
  [...left].filter(([on]) => on <= day).sort(([a], [b]) => (a < b ? 1 : -1))[0];

// ─── The overview ─────────────────────────────────────────────────────────────

/** Bills the bank already knows of. They are not booked, so no other sum has them. */
const billsToCome = ({ bank, today }: SpendingHistory): readonly LedgerTransaction[] => {
  const pending = bank.transactions.filter((t) => t.state === 'pending' && isInKroner(t));
  const own = ownTransfers(pending);
  return pending
    .filter((t) => t.hundredths < 0 && !own.has(t) && t.date >= today)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
};

const nowLines = (
  history: SpendingHistory,
  left: ReadonlyMap<string, number>,
): readonly string[] => {
  const bills = billsToCome(history);
  const due = -total(bills);
  const newest = leftBy(left, history.today);
  const last = bills.at(-1);
  return [
    '## What is left',
    ...(newest === undefined
      ? ['- The bank has not given the balances of all accounts yet.']
      : [
          `- On the accounts on ${shortDay(newest[0])}, less what is reserved on the cards: **${kroner(newest[1])}**`,
        ]),
    ...(last === undefined
      ? ['- The bank knows of no bills to come.']
      : [
          `- ${plural(bills.length, 'bill', 'bills')} to come until ${shortDay(last.date)}: ${kroner(due)}`,
          ...(newest === undefined
            ? []
            : [`- After them, before anything comes in: **${kroner(newest[1] - due)}**`]),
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

const monthLabel = (figures: MonthFigures, today: IsoDate): string => {
  return [
    `[[${FOLDER}/${fileOf(figures.month)}\\|${monthName(figures.month)}]]`,
    ...(figures.month.to >= today ? ['so far'] : []),
    ...(figures.startsOn === null ? [] : [`from ${shortDay(figures.startsOn)}`]),
  ].join(', ');
};

const trendLines = (
  months: readonly MonthFigures[],
  today: IsoDate,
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
      const last = leftBy(left, figures.month.to);
      return [
        monthLabel(figures, today),
        ...[spent, bills, food, rest, figures.income, figures.saved].map(kroner),
        orNone(last !== undefined && last[0] >= figures.month.from ? last[1] : undefined),
      ];
    }),
  ),
];

const titleOf = (category: Category | null): string =>
  category === null ? 'Not in a category yet' : CATEGORY_TITLES[category];

const categoryTrend = (months: readonly MonthFigures[]): readonly string[] => {
  const shown = months.slice(0, MONTHS_COMPARED);
  const categories = [
    ...new Set(shown.flatMap(({ spent }) => spent.map(({ category }) => category))),
  ];
  return [
    '## By category',
    ...table(
      [{ title: 'Category' }, ...shown.map(({ month }) => money(monthName(month)))],
      categories.map((category) => [
        titleOf(category),
        ...shown.map(({ spent }) => kroner(spentIn(spent, category))),
      ]),
    ),
  ];
};

const weekLines = (
  { bank, rules, today, weeklyBudget }: SpendingHistory,
  firstDay: IsoDate,
): readonly string[] => {
  const booked = bookedInKroner(bank);
  const weeks = mondaysSince(firstDay, today).slice(0, WEEKS_SHOWN);
  return [
    '## Food week by week',
    weeklyBudget === null
      ? 'No weekly food budget is set in the watchlist.'
      : `Against today's budget of ${kroner(weeklyBudget)} a week. A card purchase is booked up to four days late.`,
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
      weeks.map((monday) => {
        const sunday = addDays(monday, 6);
        const spent = spentOn(
          booked.filter(({ date }) => date >= monday && date <= sunday),
          rules,
        );
        const { food } = parts(spent);
        const inPart = monday < firstDay;
        const partly = `${sunday >= today ? ', so far' : ''}${inPart ? ', in part' : ''}`;
        const trips = spent.find(({ category }) => category === 'groceries')?.count ?? 0;
        return [
          `${shortDay(monday)} to ${shortDay(sunday)}${partly}`,
          kroner(food),
          kroner(spentIn(spent, 'groceries')),
          kroner(spentIn(spent, 'delivered')),
          kroner(spentIn(spent, 'eating-out')),
          String(trips),
          // Days that are missing would look like money that was not spent.
          weeklyBudget === null || inPart ? NONE : kroner(weeklyBudget - food),
        ];
      }),
    ),
  ];
};

const readLines = (bank: LedgerView, today: IsoDate): readonly string[] => {
  if (bank.readThrough === null) return ['> Not up to date: an account was never read.', ''];
  return bank.readThrough < today
    ? [`> Not up to date: an account was last read on ${shortDay(bank.readThrough)}.`, '']
    : [];
};

// ─── A month ──────────────────────────────────────────────────────────────────

const gapLines = (figures: MonthFigures, { bank, today }: SpendingHistory): readonly string[] => {
  const running = figures.month.to >= today;
  const gaps = [
    ...(running ? ['The month is not over.'] : []),
    ...(figures.startsOn === null
      ? []
      : [`Not a full month: the ledger starts on ${shortDay(figures.startsOn)}.`]),
    ...(running || figures.finished
      ? []
      : ['Not complete: an account has not been read since the month ended.']),
    ...(figures.lostOn === null ? [] : [lostLine(figures.lostOn)]),
    ...foreignLine(figures.foreign),
  ];
  return [
    ...(running ? readLines(bank, today) : []),
    ...(gaps.length === 0 ? [] : [`> ${gaps.join(' ')}`, '']),
  ];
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
        .map(
          (l) =>
            `${plainText(l.payee)} ${kroner(l.hundredths)}${l.count > 1 ? ` (${l.count}×)` : ''}`,
        )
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
        .map((l) => `${plainText(l.payee)} ${kroner(l.hundredths)}`)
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
  const inMonth = receipts.filter(({ date }) => date >= month.from && date <= month.to);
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
  const { bank, rules, today, balances } = history;
  const booked = bank.transactions.filter((t) => t.state === 'booked');
  const start = firstDayOf(booked);
  if (start === undefined) return [];
  const firstDay = isoDateSchema.parse(start);
  const left = moneyLeft(balances);
  const months = monthsSince(firstDay, today).map((month) => monthFigures(month, bank, rules));
  const overview = note('overview', { title: 'Spending overview', date: firstDay }, [
    ...readLines(bank, today),
    ...nowLines(history, left),
    '',
    ...trendLines(months, today, left),
    '',
    ...categoryTrend(months),
    '',
    ...weekLines(history, firstDay),
  ]);
  return [overview, ...months.map((figures) => monthNote(figures, history, left))];
};
