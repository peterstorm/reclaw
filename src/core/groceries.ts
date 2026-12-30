// ─── Groceries (functional core) ──────────────────────────────────────────────
//
// What was bought, line by line, as the store itself lists it. The bank only knows a shop and an
// amount (`bank.ts`); a store account knows the products.

import { match } from 'ts-pattern';
import { z } from 'zod';
import { issuesOf } from './bank.js';
import { MS_PER_DAY } from './credential-health.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import { type Result, err, ok } from './types.js';

/** The stores whose account can be read, and their names. */
export const STORES = { nemlig: 'nemlig.com', netto: 'Netto', coop: 'Coop' } as const;
export type Store = keyof typeof STORES;
export const ALL_STORES = Object.keys(STORES) as readonly Store[];

export const parseStore = (raw: string | undefined): Store | null =>
  ALL_STORES.find((store) => store === raw) ?? null;

export type ReceiptLine = {
  /**
   * The store's own number, which a renamed product keeps. Where there is none (Coop, and a line of
   * Netto without `ean`) it is the name, so a renamed product counts as a new one.
   */
  readonly productId: string;
  readonly name: string;
  readonly description: string;
  /** The store's own shelf, such as `Køl`. A store that names none is one shelf. */
  readonly group: string;
  /** Pieces, or a fraction for what is sold by weight. */
  readonly quantity: number;
  /** What the line cost, after discounts and refunds. */
  readonly hundredths: number;
};

export type Receipt = {
  readonly store: Store;
  readonly id: string;
  /** The day it was delivered or bought. */
  readonly date: IsoDate;
  /** What was paid, with delivery, packaging and deposits. */
  readonly hundredths: number;
  readonly lines: readonly ReceiptLine[];
};

/** A purchase as the store's list shows it, before its lines are read. */
export type ListedPurchase = Pick<Receipt, 'id' | 'date' | 'hundredths'> & {
  /** False for an order that was never charged, such as a cancelled one. */
  readonly charged: boolean;
  /** Where the store keeps its lines, in the store's own terms. */
  readonly linesAt: string;
};

// ─── Sync ─────────────────────────────────────────────────────────────────────

/** How long a receipt may still change: nemlig refunds a missing or bad item after the delivery. */
const REFUND_DAYS: Readonly<Record<Store, number>> = { nemlig: 14, netto: 0, coop: 0 };

/**
 * The purchases whose lines must be read. One of today may still change, an order at the door, so it
 * waits for tomorrow; one that may have been refunded since is read again.
 */
export const purchasesToRead = (
  store: Store,
  listed: readonly ListedPurchase[],
  stored: ReadonlySet<string>,
  today: IsoDate,
): readonly ListedPurchase[] => {
  const settled = new Date(Date.parse(today) - REFUND_DAYS[store] * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
  return listed.filter(
    ({ id, date, charged }) => charged && date < today && (!stored.has(id) || date >= settled),
  );
};

export type StoreError =
  | { readonly kind: 'login-ended' }
  | { readonly kind: 'wrong-login' }
  /** Another sync is running. Two could use up the same single-use session. */
  | { readonly kind: 'busy' }
  | { readonly kind: 'refused'; readonly status: number }
  | { readonly kind: 'unreachable'; readonly message: string }
  | { readonly kind: 'unreadable'; readonly what: string; readonly issues: readonly string[] };

const loginHelp = (store: Store): string =>
  `Log in yourself, in a terminal on the homelab: cd ~/dev/claude-plugins/reclaw && bun scripts/groceries.ts login ${store}`;

export const describeStoreError = (store: Store, error: StoreError): string => {
  const name = STORES[store];
  return match(error)
    .with({ kind: 'login-ended' }, () => `${name} needs a login. ${loginHelp(store)}`)
    .with({ kind: 'wrong-login' }, () => `${name} did not accept that login. ${loginHelp(store)}`)
    .with({ kind: 'busy' }, () => `${name}: another sync is running. Try again when it is done.`)
    .with({ kind: 'refused' }, ({ status }) => `${name} answered HTTP ${status}`)
    .with({ kind: 'unreachable' }, ({ message }) => `${name} could not be reached: ${message}`)
    .with(
      { kind: 'unreadable' },
      ({ what, issues }) => `${name}: ${what} was not in the expected format: ${issues.join('; ')}`,
    )
    .exhaustive();
};

/** What the store sent, parsed. The issues name fields only: a value could be the user's address. */
export const parseAnswer = <S extends z.ZodTypeAny>(
  what: string,
  schema: S,
  answer: unknown,
): Result<z.output<S>, StoreError> => {
  const parsed = schema.safeParse(answer);
  return parsed.success
    ? ok(parsed.data)
    : err({
        kind: 'unreadable',
        what,
        issues: issuesOf(parsed.error),
      });
};

/** Stores send kroner as a JSON number: 79.95. */
export const kronerSchema = z
  .number()
  .finite()
  .transform((amount) => Math.round(amount * 100));

/** The day of a time that is local already, whatever zone it claims: its first ten characters. */
export const localDaySchema = z
  .string()
  .transform((at) => at.slice(0, 10))
  .pipe(isoDateSchema);

/**
 * Whether the store can be read. The session stands in for the password, which is never kept; only
 * the store's adapter knows what is in it.
 */
export type StoreLogin =
  | { readonly kind: 'none' }
  | { readonly kind: 'active'; readonly session: string }
  | { readonly kind: 'ended'; readonly at: string };

// ─── What was bought ──────────────────────────────────────────────────────────

type ProductBought = {
  readonly name: string;
  readonly description: string;
  /** On how many receipts it is. */
  readonly times: number;
  readonly quantity: number;
  readonly hundredths: number;
};

export type GroupBought = {
  readonly group: string;
  readonly hundredths: number;
  readonly products: readonly ProductBought[];
};

const bySpending = (a: { readonly hundredths: number }, b: { readonly hundredths: number }) =>
  b.hundredths - a.hundredths;

const sum = <T>(items: readonly T[], of: (item: T) => number): number =>
  items.reduce((all, item) => all + of(item), 0);

/** The lines of several receipts per product, under the store's shelves, the dearest first. */
export const productsBought = (receipts: readonly Receipt[]): readonly GroupBought[] => {
  const bought = receipts.flatMap((receipt) =>
    receipt.lines.map((line) => ({
      ...line,
      receipt: `${receipt.store}|${receipt.id}`,
      store: receipt.store,
    })),
  );
  return [...Map.groupBy(bought, (line) => line.group)]
    .map(([group, lines]) => ({
      group,
      hundredths: sum(lines, (line) => line.hundredths),
      products: [...Map.groupBy(lines, (line) => `${line.store}|${line.productId}`).values()]
        .map((same) => ({
          // The newest name: receipts come oldest first.
          name: same.at(-1)?.name ?? '',
          description: same.at(-1)?.description ?? '',
          times: new Set(same.map((line) => line.receipt)).size,
          quantity: sum(same, (line) => line.quantity),
          hundredths: sum(same, (line) => line.hundredths),
        }))
        .sort(bySpending),
    }))
    .sort(bySpending);
};

/** What of a receipt was no product: delivery, packaging, deposits, less any bonus. */
export const feesOf = (receipt: Receipt): number =>
  receipt.hundredths - sum(receipt.lines, (line) => line.hundredths);
