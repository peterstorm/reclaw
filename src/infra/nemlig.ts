// ─── nemlig.com adapter ───────────────────────────────────────────────────────
//
// Reads the user's own orders the way the website does (ADR 0022). It sends one request at a time
// and only ever reads; the login is the single POST.

import { z } from 'zod';
import { type ListedPurchase, type StoreError, parseAnswer } from '../core/groceries.js';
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
import type { HttpFetch } from './http-fetch.js';
import { requestStore } from './store-request.js';

/** Nothing of the login's answer is used: the cookie tells whether it worked. */
const loginAnswerSchema = z.unknown();

export const SITE = 'https://www.nemlig.com';
/**
 * Asked for, not promised. nemlig also rounds the offset down to a whole page, so the list has ended
 * when an answer brings no new order.
 */
const PAGE = 100;
/** Stops a list that never ends. That is at most 4,900 orders: the last answer has to bring nothing new. */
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
    const session = cookies.size === 0 ? {} : { Cookie: formatCookies(cookies) };
    const answer = await requestStore(
      fetch,
      `${SITE}${path}`,
      post === undefined
        ? { headers: session }
        : {
            method: 'POST',
            headers: { ...session, ...post.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify(post.body),
          },
    );
    if (!answer.ok) return answer;
    const { status, body, setCookies } = answer.value;
    if (status === 401) return err({ kind: 'login-ended' });
    if (status < 200 || status > 299) return err({ kind: 'refused', status });
    cookies = withSetCookies(cookies, setCookies);
    return parseAnswer(what, schema, body);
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

/**
 * A visit with the session of a login, which is the cookies as a request sends them. It stops when the login
 * has ended, and hands over the cookies each time an answer changes them.
 */
export const loggedInVisit = (
  fetch: HttpFetch,
  session: string,
  renewed: (session: string) => void,
) => {
  const visit = openVisit(fetch, parseCookies(session));
  let saved = session;
  const loggedIn = () => visit.cookies().has(LOGIN_COOKIE);
  const call: typeof visit.call = async (...request) => {
    const answer = loggedIn() ? await visit.call(...request) : null;
    // Also when an answer took the cookie away: an empty list after that would look like no orders.
    if (answer === null || !loggedIn()) return err({ kind: 'login-ended' });
    const now = formatCookies(visit.cookies());
    if (now !== saved) {
      saved = now;
      renewed(now);
    }
    return answer;
  };
  return call;
};

export const nemligGateway = (
  fetch: HttpFetch,
  session: string,
  renewed: (session: string) => void,
): StoreGateway => {
  const call = loggedInVisit(fetch, session, renewed);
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
    receipt: async ({ id, date, hundredths, linesAt }) => {
      const lines = await call(
        `order ${id}`,
        orderLinesSchema,
        `/webapi/v2/order/GetOrderHistory/${encodeURIComponent(linesAt)}`,
      );
      return lines.ok ? ok({ store: 'nemlig', id, date, hundredths, lines: lines.value }) : lines;
    },
  };
};
