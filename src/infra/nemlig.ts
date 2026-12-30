// ─── nemlig.com adapter ───────────────────────────────────────────────────────
//
// Reads the user's own orders the way the website does (ADR 0022). It sends one request at a time
// and only ever reads; the login is the single POST.

import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { errorMessage } from '../core/error-message.js';
import type { ListedPurchase, StoreError } from '../core/groceries.js';
import type { StoreGateway } from '../core/grocery-ports.js';
import {
  type Cookies,
  LOGIN_COOKIE,
  antiForgerySchema,
  formatCookies,
  orderHistorySchema,
  orderLinesSchema,
  parseCookies,
  tokenSchema,
  withSetCookies,
} from '../core/nemlig.js';
import { type Result, err, ok } from '../core/types.js';
import { type HttpFetch, readJson } from './http-fetch.js';

/** Nothing of the login's answer is used: the cookie tells whether it worked. */
const loginAnswerSchema = z.unknown();

const SITE = 'https://www.nemlig.com';
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Asked for, not promised. nemlig also rounds the offset down to a whole page, so the list has ended
 * when an answer brings no new order.
 */
const PAGE = 100;
/** Stops a list that never ends: 5,000 orders. */
const MAX_PAGES = 50;

type Post = { readonly body: unknown; readonly headers: Readonly<Record<string, string>> };

/** A visit to the site: every answer may change its cookies. */
const openVisit = (fetch: HttpFetch, initial: Cookies) => {
  let cookies = initial;
  const call = async <S extends z.ZodTypeAny>(
    what: string,
    schema: S,
    path: string,
    post?: Post,
  ): Promise<Result<z.output<S>, StoreError>> => {
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'personal-order-reader/1.0',
      ...(cookies.size === 0 ? {} : { Cookie: formatCookies(cookies) }),
    };
    try {
      const response = await fetch(`${SITE}${path}`, {
        // A redirect is the login page or a queue, never an answer.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(post === undefined
          ? { headers }
          : {
              method: 'POST',
              headers: { ...headers, ...post.headers, 'Content-Type': 'application/json' },
              body: JSON.stringify(post.body),
            }),
      });
      if (response.status === 401) return err({ kind: 'login-ended' });
      if (!response.ok) return err({ kind: 'refused', status: response.status });
      cookies = withSetCookies(cookies, response.headers.getSetCookie());
      const parsed = schema.safeParse(await readJson(response));
      return parsed.success
        ? ok(parsed.data)
        : err({
            kind: 'unreadable',
            what,
            // Fields only: a value could be the user's address.
            issues: parsed.error.issues.map((i) => `${i.path.join('.')} ${i.code}`),
          });
    } catch (thrown) {
      return err({ kind: 'unreachable', message: errorMessage(thrown) });
    }
  };
  return { call, cookies: () => cookies };
};

/** Log in as the website does. Returns the cookies; the password is used here and kept nowhere. */
export const logInToNemlig = async (
  fetch: HttpFetch,
  login: { readonly email: string; readonly password: string },
): Promise<Result<string, StoreError>> => {
  const { call, cookies } = openVisit(fetch, new Map());
  const antiForgery = await call('the form token', antiForgerySchema, '/webapi/AntiForgery');
  if (!antiForgery.ok) return antiForgery;
  const token = await call('the access token', tokenSchema, '/webapi/Token');
  if (!token.ok) return token;
  const answer = await call('the login', loginAnswerSchema, '/webapi/login', {
    headers: {
      'X-XSRF-TOKEN': antiForgery.value.Value,
      Authorization: `Bearer ${token.value.access_token}`,
      Referer: `${SITE}/login`,
    },
    body: {
      Username: login.email,
      Password: login.password,
      CheckForExistingProducts: true,
      DoMerge: true,
      AppInstalled: false,
      SaveExistingBasket: false,
    },
  });
  if (!answer.ok) {
    const { error } = answer;
    const wrong =
      error.kind === 'login-ended' || (error.kind === 'refused' && error.status === 400);
    return err(wrong ? { kind: 'wrong-login' } : error);
  }
  return cookies().has(LOGIN_COOKIE) ? ok(formatCookies(cookies())) : err({ kind: 'wrong-login' });
};

/** One order a second at most. */
export const nemligPause = (): Promise<void> => sleep(1000);

export const nemligGateway = (fetch: HttpFetch, savedCookies: string): StoreGateway => {
  const { call, cookies } = openVisit(fetch, parseCookies(savedCookies));
  return {
    purchases: async () => {
      const orders = new Map<string, ListedPurchase>();
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const read = await call(
          'the order list',
          orderHistorySchema,
          `/webapi/order/GetBasicOrderHistory?skip=${orders.size}&take=${PAGE}`,
        );
        if (!read.ok) return read;
        const before = orders.size;
        for (const order of read.value.Orders) orders.set(order.id, order);
        if (orders.size === before) return ok([...orders.values()]);
      }
      return err({
        kind: 'unreadable',
        what: 'the order list',
        issues: [`over ${MAX_PAGES} pages`],
      });
    },
    receipt: async ({ id, date, hundredths }) => {
      const lines = await call(
        `order ${id}`,
        orderLinesSchema,
        `/webapi/v2/order/GetOrderHistory/${encodeURIComponent(id)}`,
      );
      return lines.ok ? ok({ store: 'nemlig', id, date, hundredths, lines: lines.value }) : lines;
    },
    cookies: () => formatCookies(cookies()),
  };
};
