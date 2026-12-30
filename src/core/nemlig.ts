// ─── nemlig.com's own answers (functional core) ───────────────────────────────
//
// The website's order pages, as JSON. There is no public API: these shapes were seen by the authors
// of open-source clients (ADR 0022) and can change any day, so what does not fit is an error.

import { z } from 'zod';
import type { ListedPurchase, ReceiptLine } from './groceries.js';
import { isoDateSchema } from './iso-date.js';

/** nemlig sends kroner as a JSON number: 79.95. */
const kroner = z
  .number()
  .finite()
  .transform((amount) => Math.round(amount * 100));

export const antiForgerySchema = z.object({ Value: z.string().min(1) });
export const tokenSchema = z.object({ access_token: z.string().min(1) });

const orderSchema = z
  .object({
    Id: z.number().int(),
    Total: kroner,
    // Danish local time without a zone, so its first ten characters are the day.
    DeliveryTime: z.object({
      Start: z
        .string()
        .transform((at) => at.slice(0, 10))
        .pipe(isoDateSchema),
    }),
    HasInvoice: z.boolean(),
  })
  .transform(
    (order): ListedPurchase => ({
      id: String(order.Id),
      date: order.DeliveryTime.Start,
      hundredths: order.Total,
      // The status number does not tell: clients saw 3 on an order that was still to come.
      charged: order.HasInvoice,
    }),
  );

export const orderHistorySchema = z.object({ Orders: z.array(orderSchema) });

const lineSchema = z
  .object({
    ProductNumber: z.string().nullish(),
    ProductName: z.string().nullish(),
    Description: z.string().nullish(),
    MainGroupName: z.string().nullish(),
    Quantity: z.number().finite(),
    Amount: kroner,
    RefundedAmount: kroner.nullish(),
    IsProductLine: z.boolean(),
  })
  .transform((line, ctx): ReceiptLine | null => {
    // Deposits, recipe headings and what was sold out.
    if (!line.IsProductLine || line.Quantity <= 0) return null;
    if (!line.ProductNumber || !line.ProductName) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a product without number or name' });
      return z.NEVER;
    }
    return {
      productId: line.ProductNumber,
      name: line.ProductName,
      description: line.Description ?? '',
      group: line.MainGroupName ?? 'Andet',
      quantity: line.Quantity,
      hundredths: line.Amount - (line.RefundedAmount ?? 0),
    };
  });

export const orderLinesSchema = z
  .object({ Lines: z.array(lineSchema) })
  .transform(({ Lines }) => Lines.filter((line) => line !== null));

// ─── Cookies ──────────────────────────────────────────────────────────────────

/** The cookie that is the login. It lasts about a year. */
export const LOGIN_COOKIE = '.ASPXAUTH';

export type Cookies = ReadonlyMap<string, string>;

/** `a=1; b=2`, as a request sends them. */
export const formatCookies = (cookies: Cookies): string =>
  [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');

const parsePair = (pair: string): readonly [string, string] => {
  const at = pair.indexOf('=');
  return [pair.slice(0, at).trim(), pair.slice(at + 1).trim()];
};

export const parseCookies = (header: string): Cookies =>
  new Map(
    header
      .split(';')
      .filter((pair) => pair.includes('='))
      .map(parsePair),
  );

/** The cookies after an answer with these `Set-Cookie` headers. An emptied cookie is gone. */
export const withSetCookies = (cookies: Cookies, headers: readonly string[]): Cookies => {
  const next = new Map(cookies);
  for (const header of headers) {
    const [name, value] = parsePair(header.split(';')[0] ?? '');
    if (value === '') next.delete(name);
    else if (name !== '') next.set(name, value);
  }
  return next;
};
