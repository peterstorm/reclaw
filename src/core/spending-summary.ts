// ─── The month in numbers (functional core) ───────────────────────────────────
//
// What came in, what was spent on what, and how the food was bought, as one message. The month is
// the one a payment was booked in: a card purchase is booked up to four days after it was made.

import {
  type LedgerTransaction,
  type SpendingLine,
  ownTransfers,
  spendingByPayee,
} from './bank.js';
import { MS_PER_DAY } from './credential-health.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import {
  BILLS,
  CATEGORY_TITLES,
  type Category,
  type CategoryRules,
  FOOD,
  categorise,
} from './spending-categories.js';

// ─── Months ───────────────────────────────────────────────────────────────────

/** The first and the last day of one calendar month, and no other period. */
export type Month = { readonly from: IsoDate; readonly to: IsoDate } & {
  readonly __brand: 'Month';
};

const isoDay = (time: number): IsoDate =>
  isoDateSchema.parse(new Date(time).toISOString().slice(0, 10));

const monthAt = (year: number, monthIndex: number): Month =>
  ({
    from: isoDay(Date.UTC(year, monthIndex, 1)),
    to: isoDay(Date.UTC(year, monthIndex + 1, 0)),
  }) as Month;

const yearAndMonth = (day: string): [year: number, monthIndex: number] => [
  Number(day.slice(0, 4)),
  Number(day.slice(5, 7)) - 1,
];

/** `2027-01`, or null when that is not a month. */
export const parseMonth = (raw: string): Month | null => {
  const first = isoDateSchema.safeParse(`${raw}-01`);
  // unread-failure: the caller names what was typed
  return first.success ? monthAt(...yearAndMonth(first.data)) : null;
};

export const monthOf = (day: IsoDate): Month => monthAt(...yearAndMonth(day));

/** The month before the one this day is in. */
export const monthBefore = (day: string): Month => {
  const [year, monthIndex] = yearAndMonth(day);
  return monthAt(year, monthIndex - 1);
};

const daysIn = (from: string, to: string): number =>
  (Date.parse(to) - Date.parse(from)) / MS_PER_DAY + 1;

// ─── Spending per category ────────────────────────────────────────────────────

export type CategorySpending = {
  /** Null: the note does not name these payees yet. */
  readonly category: Category | null;
  readonly currency: string;
  readonly hundredths: number;
  readonly count: number;
  readonly payees: readonly SpendingLine[];
};

/** The payees of `spendingByPayee`, grouped, largest first. Two currencies are never added up. */
export const spendingByCategory = (
  payees: readonly SpendingLine[],
  rules: CategoryRules,
): readonly CategorySpending[] => {
  const groups = new Map<string, CategorySpending>();
  for (const line of payees) {
    const category = categorise(line.payee, rules);
    const id = `${line.currency}|${category}`;
    const group = groups.get(id);
    groups.set(id, {
      category,
      currency: line.currency,
      hundredths: (group?.hundredths ?? 0) + line.hundredths,
      count: (group?.count ?? 0) + line.count,
      payees: [...(group?.payees ?? []), line],
    });
  }
  return [...groups.values()].sort((a, b) => b.hundredths - a.hundredths);
};

type Categorised = CategorySpending & { readonly category: Category };

const categorised = (groups: readonly CategorySpending[]): readonly Categorised[] =>
  groups.filter((group): group is Categorised => group.category !== null);

// ─── The summary ──────────────────────────────────────────────────────────────

/** The user's accounts are in kroner. Payments in another currency are named, not converted. */
export const CURRENCY = 'DKK';
/** A trip for a few things is the kind that can be planned away. */
const SMALL_PURCHASE = 100_00;
const LISTED = 8;

export const kroner = (hundredths: number): string =>
  `${Math.round(hundredths / 100).toLocaleString('en-US')} kr`;

export const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

export const total = (lines: readonly { readonly hundredths: number }[]): number =>
  lines.reduce((sum, line) => sum + line.hundredths, 0);

const change = (now: number, before: number | undefined): string => {
  if (before === undefined) return '';
  const difference = Math.round((now - before) / 100);
  if (difference === 0) return ' (as last month)';
  return ` (${kroner(Math.abs(difference) * 100)} ${difference > 0 ? 'more' : 'less'})`;
};

export type LedgerView = {
  /** All the ledger holds up to the end of the month: its first day says what can be compared. */
  readonly transactions: readonly LedgerTransaction[];
  /** The day by which every account that can be read was read. Null: one never was, or there is none. */
  readonly readThrough: IsoDate | null;
  /** The last read of each account that the bank access no longer covers. */
  readonly lost: readonly IsoDate[];
};

export const within = (transactions: readonly LedgerTransaction[], month: Month) =>
  transactions.filter((t) => t.date >= month.from && t.date <= month.to);

/** The first day in the period on which an account was read for the last time. */
export const firstLost = (
  lost: LedgerView['lost'],
  from: IsoDate,
  to: IsoDate,
): IsoDate | undefined => lost.filter((day) => day >= from && day <= to).sort()[0];

export const lostLine = (day: IsoDate): string =>
  `Not counted after ${shortDay(day)}: an account the bank access no longer covers.`;

export const foreignLine = (count: number): readonly string[] =>
  count === 0 ? [] : [`Not counted: ${plural(count, 'payment', 'payments')} in another currency.`];

const foodLines = (
  spent: readonly CategorySpending[],
  before: ReadonlyMap<Category | null, number> | null,
  small: number,
  /** Null: no day was read in every account, so there is no rate. */
  days: number | null,
): readonly string[] => {
  const food = categorised(spent).filter(({ category }) => FOOD.has(category));
  if (food.length === 0) return [];
  const previous =
    before === null ? undefined : [...FOOD].reduce((sum, c) => sum + (before.get(c) ?? 0), 0);
  const share = Math.round((100 * total(food)) / total(spent));
  const lines = food.map(({ category, hundredths, count, payees }) => {
    const head = `• ${CATEGORY_TITLES[category]}: ${kroner(hundredths)}`;
    if (category !== 'groceries') return `${head}, ${plural(count, 'purchase', 'purchases')}`;
    const rate = days === null ? '' : `, about ${Math.round((count / days) * 7)} a week`;
    const shops = [...payees]
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
      .map((shop) => `${shop.payee} ${shop.count}×`)
      .join(', ');
    return [
      `${head}, ${plural(count, 'purchase', 'purchases')}${rate}, ${kroner(hundredths / count)} each`,
      `   ${small} of them under ${kroner(SMALL_PURCHASE)}. Most often: ${shops}`,
    ].join('\n');
  });
  return [
    '',
    `🍽️ Food: ${kroner(total(food))}, ${share}% of what you spent${change(total(food), previous)}`,
    ...lines,
  ];
};

/** Bills that are new or have another amount than the month before. */
const billLines = (
  spent: readonly CategorySpending[],
  earlier: readonly CategorySpending[],
): readonly string[] => {
  const bills = (groups: readonly CategorySpending[]) =>
    categorised(groups).flatMap(({ category, payees }) => (BILLS.has(category) ? payees : []));
  const known = new Map(bills(earlier).map((l) => [l.payee.toLowerCase(), l.hundredths]));
  const changed = bills(spent).flatMap((line) => {
    const was = known.get(line.payee.toLowerCase());
    if (was === undefined)
      return [`• ${line.payee}: ${kroner(line.hundredths)}, not there last month`];
    return Math.abs(was - line.hundredths) < 100
      ? []
      : [`• ${line.payee}: ${kroner(was)} → ${kroner(line.hundredths)}`];
  });
  return changed.length === 0 ? [] : ['', 'Bills that changed', ...changed];
};

export const unsortedLines = (spent: readonly CategorySpending[]): readonly string[] => {
  const payees = spent.find(({ category }) => category === null)?.payees ?? [];
  if (payees.length === 0) return [];
  const listed = payees.slice(0, LISTED).map((l) => `${l.payee} (${kroner(l.hundredths)})`);
  const more = payees.length - listed.length;
  return [
    '',
    `Not in a category yet: ${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}. Ask me to look them up.`,
  ];
};

const monthName = (month: Month): string =>
  new Date(`${month.from}T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

export const shortDay = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });

/** How much of the month, and of the one before it, the ledger holds. */
const coverageOf = (
  month: Month,
  last: Month,
  { readThrough, lost }: LedgerView,
  booked: readonly LedgerTransaction[],
) => {
  const firstDay = booked.reduce((first, t) => (t.date < first ? t.date : first), String(month.to));
  const from = firstDay > month.from ? firstDay : month.from;
  // More can be booked on the day of a read, so a month is finished once a later day was read.
  const finished = readThrough !== null && readThrough > month.to;
  const to = finished || readThrough === null ? month.to : readThrough;
  // Its payments are in one of the two months and not in the other, or in half of one.
  const lostOn = firstLost(lost, last.from, month.to);
  return {
    startsOn: from > month.from ? from : null,
    days: to < from ? null : daysIn(from, to),
    comparable: finished && lostOn === undefined && firstDay <= last.from,
    missing: [
      ...(finished ? [] : ['Not complete: an account has not been read since the month ended.']),
      ...(lostOn === undefined ? [] : [lostLine(lostOn)]),
    ],
  };
};

/**
 * The message about one month. It compares with the month before only when the ledger has both from
 * their first day to their last: half a month always looks cheaper.
 */
export const monthlySummary = (month: Month, ledger: LedgerView, rules: CategoryRules): string => {
  // A pending row is not spent yet, and the next read replaces it.
  const booked = ledger.transactions.filter((t) => t.state === 'booked');
  const inKroner = booked.filter((t) => t.currency === CURRENCY);
  const inMonth = within(inKroner, month);
  const foreign = within(booked, month).length - inMonth.length;
  const title = `📊 ${monthName(month)}`;
  const last = monthBefore(month.from);
  const { startsOn, days, comparable, missing } = coverageOf(month, last, ledger, booked);
  const gaps = [...missing, ...foreignLine(foreign)];
  if (inMonth.length === 0)
    return [title, 'The ledger has no payments in kroner in this month.', ...gaps].join('\n');

  const all = spendingByCategory(spendingByPayee(inMonth), rules);
  const earlier = comparable
    ? spendingByCategory(spendingByPayee(within(inKroner, last)), rules)
    : null;
  const before = earlier && new Map(earlier.map((g) => [g.category, g.hundredths]));
  // Money put aside left the account and is still the user's.
  const spent = all.filter(({ category }) => category !== 'savings');
  const saved = total(all) - total(spent);

  const own = ownTransfers(inMonth);
  const income = total(inMonth.filter((t) => t.hundredths > 0 && !own.has(t)));
  // Sorted out as all spending is. Both ends of an own transfer are as small, so it stays a pair.
  const small = spendingByCategory(
    spendingByPayee(inMonth.filter((t) => Math.abs(t.hundredths) < SMALL_PURCHASE)),
    rules,
  ).find(({ category }) => category === 'groceries');

  const others = categorised(spent).filter(({ category }) => !FOOD.has(category));
  return [
    title,
    `In ${kroner(income)} · spent ${kroner(total(spent))}${saved > 0 ? ` · put aside ${kroner(saved)}` : ''}`,
    ...(startsOn === null ? [] : [`Not a full month: the ledger starts on ${shortDay(startsOn)}.`]),
    ...gaps,
    ...foodLines(spent, before, small?.count ?? 0, days),
    ...(others.length === 0 ? [] : ['', 'The rest']),
    ...others.map(
      ({ category, hundredths }) =>
        `• ${CATEGORY_TITLES[category]}: ${kroner(hundredths)}${change(hundredths, before === null ? undefined : (before.get(category) ?? 0))}`,
    ),
    ...(earlier === null ? [] : billLines(spent, earlier)),
    ...unsortedLines(spent),
  ].join('\n');
};
