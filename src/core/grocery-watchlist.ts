// ─── The grocery watchlist (functional core) ──────────────────────────────────
//
// Which products the user follows, in which shops, and what a week of food may cost and how many
// purchases it may take: a note in the private vault. What a household eats is private, so the note is the only place that names it.

import { match } from 'ts-pattern';
import { ALL_STORES, type ReceiptLine, STORES, type Store } from './groceries.js';
import { ALL_SHOPS, SHOPS, type Shop } from './shop-prices.js';
import { type Result, err, ok } from './types.js';

/** Where the note is in the vault. */
export const WATCHLIST_NOTE = 'personal/finance/grocery-watchlist.md';

/** A product as one store's receipts name it. */
export type ReceiptName = {
  readonly store: Store;
  /** The name on the receipt or the store's number, as `spelled` gives it. */
  readonly name: string;
};

export type FollowedProduct = {
  readonly name: string;
  /** Its numbers at the price service, which may list one product twice. Empty: no price is known. */
  readonly priceIds: readonly number[];
  /** Empty: never bought, or not from a store whose receipts are read. */
  readonly boughtAs: readonly ReceiptName[];
};

/** What the user wants a week to stay within. Null: the user has set none. */
export type WeeklyGoals = {
  readonly weeklyBudget: number | null;
  /** Purchases in shops: each one is a chance to buy more than was needed. */
  readonly weeklyPurchases: number | null;
};

export type Watchlist = WeeklyGoals & {
  readonly shops: readonly Shop[];
  readonly products: readonly FollowedProduct[];
  readonly notFollowed: readonly ReceiptName[];
};

const SECTIONS = {
  shops: 'Shops',
  products: 'Products',
  notFollowed: 'Not followed',
  budget: 'Weekly food budget',
  purchases: 'Weekly purchases in shops',
} as const;
type Section = keyof typeof SECTIONS;

type NoteProblem = { readonly line: number } & (
  | { readonly kind: 'unknown-section'; readonly title: string }
  | { readonly kind: 'unknown-shop'; readonly name: string }
  | { readonly kind: 'not-a-line'; readonly expected: string }
  | { readonly kind: 'taken'; readonly by: string }
  | { readonly kind: 'empty-product'; readonly name: string }
);

export type WatchlistError =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly problems: readonly NoteProblem[] };

const describeProblem = (problem: NoteProblem): string =>
  match(problem)
    .with(
      { kind: 'unknown-section' },
      ({ title }) => `"${title}" is not one of ${Object.values(SECTIONS).join(', ')}`,
    )
    .with(
      { kind: 'unknown-shop' },
      ({ name }) => `"${name}" is not one of ${Object.values(SHOPS).join(', ')}`,
    )
    .with({ kind: 'not-a-line' }, ({ expected }) => `expected ${expected}`)
    .with({ kind: 'taken' }, ({ by }) => `this is also under "${by}"`)
    .with({ kind: 'empty-product' }, ({ name }) => `"${name}" has no line under it`)
    .exhaustive();

/** What the user has to mend. */
export const describeWatchlistError = (error: WatchlistError): string =>
  error.kind === 'missing'
    ? `the vault has no note ${WATCHLIST_NOTE}`
    : `${WATCHLIST_NOTE}: ${error.problems.map((p) => `line ${p.line}: ${describeProblem(p)}`).join('; ')}`;

const spelled = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

const keyOf = <K extends string>(titles: Readonly<Record<K, string>>, title: string) =>
  (Object.keys(titles) as K[]).find((key) => spelled(titles[key]) === spelled(title));

const PRICE_SOURCE = 'prej';
const storeNames = ALL_STORES.map((store) => STORES[store]).join(', ');

type ProductLine =
  | { readonly kind: 'price-ids'; readonly ids: readonly number[] }
  | { readonly kind: 'bought-as'; readonly as: ReceiptName };

/** `Netto: SOME NAME`, where the store may be written as a receipt or the user would. */
const parseReceiptName = (item: string): ReceiptName | null => {
  const [, title = '', name = ''] = /^([^:]+):(.+)$/.exec(item) ?? [];
  const store = keyOf(STORES, title) ?? ALL_STORES.find((key) => key === spelled(title));
  return store === undefined || spelled(name) === '' ? null : { store, name: spelled(name) };
};

const parseProductLine = (item: string): ProductLine | null => {
  const [, source = '', rest = ''] = /^([^:]+):(.+)$/.exec(item) ?? [];
  if (spelled(source) === PRICE_SOURCE) {
    const ids = rest.split(',').map((id) => id.trim());
    return ids.every((id) => /^[1-9]\d{0,9}$/.test(id))
      ? { kind: 'price-ids', ids: ids.map(Number) }
      : null;
  }
  const as = parseReceiptName(item);
  return as === null ? null : { kind: 'bought-as', as };
};

/** `2,500 kr`, `2.500` or `2500`, in hundredths. */
const parseBudget = (item: string): number | null => {
  const digits = /^(\d{1,3}(?:[.,]\d{3})+|\d+)(?:\s*kr\.?)?$/i.exec(item)?.[1];
  const kroner = Number(digits?.replace(/[.,]/g, '') ?? 0);
  return kroner > 0 ? kroner * 100 : null;
};

/** `4` or `4 purchases`. */
const parsePurchases = (item: string): number | null => {
  const count = Number(/^(\d{1,2})(?:\s+purchases?)?$/i.exec(item)?.[1] ?? 0);
  return count > 0 ? count : null;
};

const receiptKey = ({ store, name }: ReceiptName): string => `${store}|${name}`;

/**
 * Read the note. What stands before the first `##` is its own text. Anything else that does not fit is an
 * error with its line: a product that is silently left out would look like one without offers.
 */
export const parseWatchlist = (markdown: string): Result<Watchlist, WatchlistError> => {
  const problems: NoteProblem[] = [];
  const shops = new Set<Shop>();
  const products: { name: string; line: number; ids: number[]; boughtAs: ReceiptName[] }[] = [];
  const notFollowed: ReceiptName[] = [];
  /** Who has a receipt name or a price number: one purchase must not count for two products. */
  const taken = new Map<string, string>();
  let weeklyBudget: number | null = null;
  let weeklyPurchases: number | null = null;
  let section: Section | null = null;

  const take = (key: string, by: string, line: number): boolean => {
    const other = taken.get(key);
    if (other !== undefined) problems.push({ line, kind: 'taken', by: other });
    else taken.set(key, by);
    return other === undefined;
  };
  const expected = (line: number, what: string): void => {
    problems.push({ line, kind: 'not-a-line', expected: what });
  };

  const readProductLine = (item: string, line: number): void => {
    const product = products.at(-1);
    const parsed = parseProductLine(item);
    if (product === undefined) expected(line, '"### product" first');
    else if (parsed === null)
      expected(line, `"- Prej: number, number" or "- store: name on the receipt" (${storeNames})`);
    else if (parsed.kind === 'price-ids')
      product.ids.push(...parsed.ids.filter((id) => take(`#${id}`, product.name, line)));
    else if (take(receiptKey(parsed.as), product.name, line)) product.boughtAs.push(parsed.as);
  };

  const readItem = (of: Section, item: string, line: number): void =>
    match(of)
      .with('shops', () => {
        const shop = keyOf(SHOPS, item);
        if (shop === undefined) problems.push({ line, kind: 'unknown-shop', name: item });
        else shops.add(shop);
      })
      .with('products', () => readProductLine(item, line))
      .with('notFollowed', () => {
        const name = parseReceiptName(item);
        if (name === null) expected(line, `"- store: name on the receipt" (${storeNames})`);
        else if (take(receiptKey(name), SECTIONS.notFollowed, line)) notFollowed.push(name);
      })
      .with('budget', () => {
        const budget = parseBudget(item);
        if (budget === null) expected(line, 'an amount such as "- 2,500 kr"');
        else if (weeklyBudget !== null) expected(line, 'one amount only');
        else weeklyBudget = budget;
      })
      .with('purchases', () => {
        const purchases = parsePurchases(item);
        if (purchases === null) expected(line, 'a number such as "- 4"');
        else if (weeklyPurchases !== null) expected(line, 'one number only');
        else weeklyPurchases = purchases;
      })
      .exhaustive();

  for (const [index, text] of markdown.split(/\r?\n/).entries()) {
    const line = index + 1;
    const [, marks = '', title = ''] = /^(#{2,3})\s+(.+)$/.exec(text) ?? [];
    if (marks === '##') {
      section = keyOf(SECTIONS, title) ?? null;
      if (section === null) problems.push({ line, kind: 'unknown-section', title: title.trim() });
      continue;
    }
    if (section === null || text.trim() === '') continue;
    if (marks === '###' && section === 'products') {
      const name = title.trim();
      take(`product ${spelled(name)}`, name, line);
      products.push({ name, line, ids: [], boughtAs: [] });
      continue;
    }
    const item = /^\s*[-*]\s+(.+)$/.exec(text)?.[1]?.trim();
    if (item === undefined) expected(line, 'a line that starts with "- "');
    else readItem(section, item, line);
  }
  if (problems.length === 0)
    for (const { name, line, ids, boughtAs } of products)
      if (ids.length === 0 && boughtAs.length === 0)
        problems.push({ line, kind: 'empty-product', name });
  if (problems.length > 0) return err({ kind: 'unreadable', problems });
  return ok({
    shops: ALL_SHOPS.filter((shop) => shops.has(shop)),
    products: products.map(({ name, ids, boughtAs }) => ({ name, priceIds: ids, boughtAs })),
    notFollowed,
    weeklyBudget,
    weeklyPurchases,
  });
};

/** Whether one of these names is the line of a receipt: by its number or by what it is called. */
export const isNamedIn = (
  names: readonly ReceiptName[],
  store: Store,
  line: Pick<ReceiptLine, 'productId' | 'name'>,
): boolean =>
  names.some(
    (n) =>
      n.store === store && (n.name === spelled(line.name) || n.name === spelled(line.productId)),
  );

export const priceIdsOf = ({ products }: Watchlist): readonly number[] =>
  products.flatMap(({ priceIds }) => priceIds);
