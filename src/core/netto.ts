// ─── Netto+'s own answers (functional core) ───────────────────────────────────
//
// The receipts the Netto+ app shows, as JSON. There is no public API: these shapes were seen by the
// authors of open-source clients (ADR 0023) and can change any day, so what does not fit is an error.

import { z } from 'zod';
import { BANK_TIME_ZONE } from './bank.js';
import { localDate } from './clock.js';
import {
  type ListedPurchase,
  type ReceiptLine,
  STORES,
  type StoreError,
  kronerSchema,
} from './groceries.js';
import { isoDateSchema } from './iso-date.js';
import { type Result, err, ok } from './types.js';

// ─── Login ────────────────────────────────────────────────────────────────────

/** Salling Group's name for the Netto+ app at its login. It is public and has no secret. */
export const NETTO_CLIENT = 'customer-program';

/**
 * Salling's own login page, where the user types the password. `email` fills in the form, and decides
 * whether it asks to log in or to make an account.
 */
export const nettoLoginUrl = (login: {
  readonly email: string;
  /** SHA-256 of the PKCE verifier, base64url. */
  readonly codeChallenge: string;
  readonly nonce: string;
}): string =>
  `https://p-idp.dsgapps.dk/apps?${new URLSearchParams({
    clientId: NETTO_CLIENT,
    // Netto. 2 is Bilka and 3 is Føtex.
    tenantId: '4',
    channel: 'CustomerProgram',
    clientFlow: 'gigya',
    clientTraceId: login.nonce,
    nonce: login.nonce,
    emailOrPhone: login.email,
    code_challenge: login.codeChallenge,
    code_challenge_method: 'S256',
  })}`;

/** The one-time code in the address the login ends on: `http://localhost/#…&code=…`. */
export const parseNettoReturn = (address: string): Result<string, StoreError> => {
  const unreadable = (issue: string) =>
    err({ kind: 'unreadable', what: 'the address', issues: [issue] } as const);
  if (!URL.canParse(address.trim())) return unreadable('not an address');
  const { hash, searchParams } = new URL(address.trim());
  const fragment = new URLSearchParams(hash.slice(1));
  const find = (name: string) => fragment.get(name) ?? searchParams.get(name);
  const code = find('code');
  return code ? ok(code) : unreadable(find('error') ?? 'no code in it');
};

export const nettoTokensSchema = z.object({
  access_token: z.string().min(1),
  id_token: z.string().min(1),
  /** Good for one renewal, whose answer brings the next. */
  refresh_token: z.string().min(1),
});
export type NettoTokens = z.output<typeof nettoTokensSchema>;

/** What the token service says of a code or refresh token that is used, revoked or too old. */
export const invalidGrantSchema = z.object({ error: z.literal('invalid_grant') });

/** What the receipt service says of an access token that has run out, when not with a 401. */
export const expiredSchema = z.object({ errorName: z.string().regex(/expired/i) });

// ─── Receipts ─────────────────────────────────────────────────────────────────

/** As seconds this is the year 5138, as milliseconds 1973. */
const FIRST_MILLISECONDS = 100_000_000_000;

/** When it was paid, in seconds or milliseconds. The receipt's id ends on it too. */
const postingTime = (postingDate: number | null | undefined, id: string): Date | null => {
  const posted = postingDate || Number(/-(\d{10,13})$/.exec(id)?.[1] ?? 0);
  return posted > 0 ? new Date(posted < FIRST_MILLISECONDS ? posted * 1000 : posted) : null;
};

const listedSchema = z
  .object({
    id: z.string().min(1),
    /** `merged` or `full`. It does not tell Scan&Go from the till: a till receipt is `merged` too. */
    type: z.string().nullish(),
    salesTotal: kronerSchema,
    // `createdAt` is not the purchase: Netto fills in the moment of the request.
    postingDate: z.number().finite().nullish(),
  })
  .transform(({ id, type, salesTotal, postingDate }, ctx): ListedPurchase => {
    const at = postingTime(postingDate, id);
    const date = isoDateSchema.safeParse(at === null ? null : localDate(at, BANK_TIME_ZONE));
    // unread-failure: the issue below says what is missing, in the words of the receipt
    if (!date.success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a receipt without a day' });
      return z.NEVER;
    }
    const linesAt = new URLSearchParams({ receiptId: id, ...(type ? { type } : {}) }).toString();
    return { id, date: date.data, hundredths: salesTotal, charged: true, linesAt };
  });

/** Grouped by month. Without a login the answer is a 200 that has no `receiptsList` at all. */
export const nettoReceiptsSchema = z
  .object({ receiptsList: z.array(z.object({ receipts: z.array(listedSchema) })) })
  .transform(({ receiptsList }) => receiptsList.flatMap(({ receipts }) => receipts));

const DEPOSIT = '02';

const lineSchema = z
  .object({
    articleDescription: z.string().trim().min(1),
    ean: z.union([z.number(), z.string()]).nullish(),
    itemType: z.string().nullish(),
    qtyInSalesUnit: z.number().finite().nullish(),
    /**
     * The whole line. `salesPrice` can be the price of one piece, so it is taken only when this is
     * missing. Both are after discounts.
     */
    salesTotal: kronerSchema.nullish(),
    salesPrice: kronerSchema.nullish(),
  })
  .transform((line, ctx): ReceiptLine | null => {
    if (line.itemType === DEPOSIT) return null;
    const hundredths = line.salesTotal ?? line.salesPrice;
    if (hundredths === null || hundredths === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a product without a price' });
      return z.NEVER;
    }
    return {
      productId: line.ean ? String(line.ean) : line.articleDescription,
      name: line.articleDescription,
      description: '',
      group: STORES.netto,
      quantity: line.qtyInSalesUnit ?? 1,
      hundredths,
    };
  });

/** A receipt without any line is not ready or not whole. It must not be stored: it is read only once. */
const detailSchema = z.object({ lineItems: z.array(lineSchema).min(1) });

/** The product lines, without deposits. The receipt was seen both alone and in a list of one. */
export const nettoLinesSchema = z
  .preprocess(
    (answer): unknown => (Array.isArray(answer) ? answer : [answer]),
    z.array(detailSchema).length(1),
  )
  .transform((details) =>
    details.flatMap(({ lineItems }) => lineItems.filter((line) => line !== null)),
  );
