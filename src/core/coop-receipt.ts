// ─── A Coop receipt's page (functional core) ──────────────────────────────────
//
// Coop sends a receipt as the HTML page its app shows, not as data. Only the total and the table of
// items are read. The page also names the member, the card and the shop's address: those are not
// read, and no error repeats what stood there.

import { type ReceiptLine, STORES, type StoreError } from './groceries.js';
import { type HtmlElement, findElements, readHtml, textOf } from './html.js';
import { type Result, err, ok } from './types.js';

export type CoopReceipt = {
  /** What was paid. */
  readonly hundredths: number;
  /** The products, after discounts and without deposits. */
  readonly lines: readonly ReceiptLine[];
};

/** `1.234,56`, `-5,90` or `−5,90`. Null for anything else. */
export const parseDanishAmount = (text: string): number | null => {
  const [, minus, kroner = '', hundredths] =
    /^([-−]?)\s?(\d{1,3}(?:\.\d{3})+|\d+),(\d{2})$/.exec(text.trim()) ?? [];
  if (hundredths === undefined) return null;
  const amount = Number(kroner.replaceAll('.', '')) * 100 + Number(hundredths);
  return minus ? -amount : amount;
};

type Row =
  | { readonly kind: 'item'; readonly line: ReceiptLine }
  /** Belongs to the item above it. */
  | { readonly kind: 'discount'; readonly hundredths: number }
  /** Nothing, or the price of one piece of the item above. */
  | { readonly kind: 'no-amount' }
  | { readonly kind: 'unknown' };

const withClass = (name: string) => (element: HtmlElement) => element.classes.includes(name);

const readRow = (row: HtmlElement): Row => {
  const [text = '', amount, ...more] = findElements(row, ({ name }) =>
    ['td', 'th'].includes(name),
  ).map(textOf);
  const isDiscount = withClass('receipt-table-subitem')(row);
  if (!isDiscount) {
    if ([text, amount, ...more].every((cell) => !cell)) return { kind: 'no-amount' };
    if (!amount && text.startsWith('á')) return { kind: 'no-amount' };
  }
  const hundredths = parseDanishAmount(amount ?? '');
  if (hundredths === null || text === '' || more.length > 0) return { kind: 'unknown' };
  if (isDiscount) return { kind: 'discount', hundredths };
  const [, count = '1', name = text] = /^(\d+)\s*x\s+(\S.*)$/i.exec(text) ?? [];
  return {
    kind: 'item',
    line: {
      // The page has no product number.
      productId: name,
      name,
      description: '',
      group: STORES.coop,
      quantity: Number(count),
      hundredths,
    },
  };
};

/** The kroner, with the øre in an element of their own inside. */
const readTotal = (view: HtmlElement): number | null => {
  const [price] = findElements(view, withClass('paid-total-price'));
  if (price === undefined) return null;
  const digits = textOf(price).replace(/[\s.,]/g, '');
  const [, minus, amount] = /^([-−]?)(\d{3,})$/.exec(digits) ?? [];
  if (amount === undefined || findElements(price, withClass('paid-total-price-coin')).length !== 1)
    return null;
  return minus ? -Number(amount) : Number(amount);
};

/** Bottles and cans. */
const isDeposit = ({ name }: ReceiptLine): boolean => /^\+?\s*pant(?!\p{L})/iu.test(name);

/** Coop's page shows discounts of an øre that the till never gave. More than this is a misreading. */
const MAX_DRIFT = 100;

/** Read a receipt's page. Nothing is guessed: a page with anything unknown in it is an error. */
export const parseCoopReceipt = (id: string, page: string): Result<CoopReceipt, StoreError> => {
  const unreadable = (issue: string) =>
    err({ kind: 'unreadable', what: `receipt ${id}`, issues: [issue] } as const);
  // The page holds the receipt twice: as the app shows it, and as the till printed it.
  const [view] = findElements(readHtml(page), (element) => element.id === 'newReceiptView');
  if (view === undefined) return unreadable('no receipt on the page');
  const hundredths = readTotal(view);
  if (hundredths === null) return unreadable('no total');
  const tables = findElements(view, withClass('receipt-table'));
  const rows = tables
    .flatMap((table) => findElements(table, ({ name }) => name === 'tr'))
    .map(readRow);
  const items: ReceiptLine[] = [];
  for (const row of rows) {
    if (row.kind === 'unknown') return unreadable('an unknown kind of row');
    if (row.kind === 'item') items.push(row.line);
    if (row.kind === 'discount') {
      const item = items.pop();
      if (item === undefined) return unreadable('a discount without a product');
      items.push({ ...item, hundredths: item.hundredths + row.hundredths });
    }
  }
  if (items.length === 0) return unreadable('no products');
  const sum = items.reduce((all, line) => all + line.hundredths, 0);
  if (Math.abs(sum - hundredths) > MAX_DRIFT)
    return unreadable('the products do not fit the total');
  return ok({ hundredths, lines: items.filter((line) => !isDeposit(line)) });
};
