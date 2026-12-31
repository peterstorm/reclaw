// ─── Spending (functional core) ───────────────────────────────────────────────
//
// What the messages and the spending notes share: months, money out per category, what is left on the
// accounts, how far the ledger can be trusted, and the words for all of it.

import {
  type Balance,
  type LedgerTransaction,
  type SpendingLine,
  spendingByPayee,
} from './bank.js';
import { MS_PER_DAY } from './credential-health.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import { type Category, type CategoryRules, categorise } from './spending-categories.js';

// ─── Months ───────────────────────────────────────────────────────────────────

/** Both days included. */
export type Period = { readonly from: IsoDate; readonly to: IsoDate };

/** The first and the last day of one calendar month, and no other period. */
export type Month = Period & { readonly __brand: 'Month' };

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

export const dayAfter = (day: IsoDate): IsoDate => isoDay(Date.parse(day) + MS_PER_DAY);

export const daysIn = (from: string, to: string): number =>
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

export const categorised = (groups: readonly CategorySpending[]): readonly Categorised[] =>
  groups.filter((group): group is Categorised => group.category !== null);

/** Money put aside left the account and is still the user's. */
export const withoutSavings = (groups: readonly CategorySpending[]): readonly CategorySpending[] =>
  groups.filter(({ category }) => category !== 'savings');

/** What was spent per category. Savings are not spent. */
export const spentOn = (
  transactions: readonly LedgerTransaction[],
  rules: CategoryRules,
): readonly CategorySpending[] =>
  withoutSavings(spendingByCategory(spendingByPayee(transactions), rules));

export const inCategories = (
  spent: readonly CategorySpending[],
  categories: ReadonlySet<Category>,
): readonly CategorySpending[] =>
  spent.filter(({ category }) => category !== null && categories.has(category));

/** How many times something was bought in a shop. */
export const purchasesInShops = (spent: readonly CategorySpending[]): number =>
  inCategories(spent, new Set(['groceries'])).reduce((sum, { count }) => sum + count, 0);

// ─── What an account holds ────────────────────────────────────────────────────

/**
 * Jyske names no card purchase before it is booked, only two balances: the booked one, and what is
 * left of it after the purchases it has reserved money for. More left than booked is a credit limit,
 * which is not the user's money. Null: the bank did not send both.
 */
export const standingOf = (
  balances: readonly Balance[],
): { readonly left: number; readonly reserved: number } | null => {
  const inKroner = (type: string) =>
    balances.find((b) => b.type === type && b.currency === CURRENCY)?.hundredths;
  const booked = inKroner('ITAV');
  const available = inKroner('FWAV');
  if (booked === undefined || available === undefined) return null;
  const left = Math.min(booked, available);
  return { left, reserved: booked - left };
};

// ─── What the ledger covers ───────────────────────────────────────────────────

export type LedgerView = {
  /** From the first the ledger holds: that day says what can be compared. */
  readonly transactions: readonly LedgerTransaction[];
  /** The day by which every account that can be read was read. Null: one never was, or there is none. */
  readonly readThrough: IsoDate | null;
  /** The last read of each account that the bank access no longer covers. */
  readonly lost: readonly IsoDate[];
};

export const within = <T extends { readonly date: string }>(
  dated: readonly T[],
  { from, to }: Period,
): readonly T[] => dated.filter(({ date }) => date >= from && date <= to);

/** The first day in the period on which an account was read for the last time. */
export const firstLost = (
  lost: LedgerView['lost'],
  from: IsoDate,
  to: IsoDate,
): IsoDate | undefined => lost.filter((day) => day >= from && day <= to).sort()[0];

/** The day the ledger starts on. */
export const firstDayOf = (transactions: readonly LedgerTransaction[]): IsoDate | undefined => {
  const first = transactions.map((t) => t.date).sort()[0];
  return first === undefined ? undefined : isoDateSchema.parse(first);
};

/**
 * Whether the ledger has every payment of these days, in every account. Only then can they be
 * compared: days that are missing always look cheaper. The last of them is whole once every account
 * was read on `readBy`.
 */
export const covers = (
  { from, to, readBy }: Period & { readonly readBy: IsoDate },
  { readThrough, lost }: Omit<LedgerView, 'transactions'>,
  firstDay: string | undefined,
): boolean =>
  firstDay !== undefined &&
  firstDay <= from &&
  readThrough !== null &&
  readThrough >= readBy &&
  firstLost(lost, from, to) === undefined;

/** How much of a period the ledger holds. */
export type Coverage = {
  /** The period is not over. */
  readonly running: boolean;
  /** Null: the ledger has it from its first day. */
  readonly startsOn: IsoDate | null;
  /** From there on it has every payment up to today, in every account. */
  readonly complete: boolean;
};

/** The one answer to "can the sums of this week or month be believed", for every table that shows one. */
export const coverageOf = (
  period: Period,
  today: IsoDate,
  ledger: Omit<LedgerView, 'transactions'>,
  firstDay: IsoDate,
): Coverage => {
  const running = period.to >= today;
  const startsLate = firstDay > period.from;
  const from = startsLate ? firstDay : period.from;
  // More can be booked on the day of a read, so days that are over need a read on a later one.
  const readBy = running ? today : dayAfter(period.to);
  return {
    running,
    startsOn: startsLate ? firstDay : null,
    complete: covers({ from, to: period.to, readBy }, ledger, firstDay),
  };
};

/** What the ledger lacks of the period, in the words of a table: empty when it is over and whole. */
export const coverageMarks = ({ running, startsOn, complete }: Coverage): readonly string[] => [
  ...(running ? ['so far'] : []),
  ...(startsOn === null ? [] : [`from ${shortDay(startsOn)}`]),
  ...(complete ? [] : ['not complete']),
];

/** Why today's sums may lack a payment: an account that was not read today. */
export const behindLines = (
  today: IsoDate,
  readThrough: LedgerView['readThrough'],
): readonly string[] => {
  if (readThrough === null) return ['Not up to date: an account was never read.'];
  return readThrough < today
    ? [`Not up to date: an account was last read on ${shortDay(readThrough)}.`]
    : [];
};

export const lostLine = (day: IsoDate): string =>
  `Not counted after ${shortDay(day)}: an account the bank access no longer covers.`;

export const foreignLine = (count: number): readonly string[] =>
  count === 0 ? [] : [`Not counted: ${plural(count, 'payment', 'payments')} in another currency.`];

// ─── Words ────────────────────────────────────────────────────────────────────

/** The user's accounts are in kroner. Payments in another currency are named, not converted. */
export const CURRENCY = 'DKK';

const LISTED = 8;

export const kroner = (hundredths: number): string =>
  `${Math.round(hundredths / 100).toLocaleString('en-US')} kr`;

export const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

export const total = (lines: readonly { readonly hundredths: number }[]): number =>
  lines.reduce((sum, line) => sum + line.hundredths, 0);

export const shortDay = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });

export const monthName = (month: Month): string =>
  new Date(`${month.from}T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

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
