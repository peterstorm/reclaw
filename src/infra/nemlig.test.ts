import { describe, expect, it } from 'vitest';
import type { ListedPurchase } from '../core/groceries.js';
import { isoDateSchema } from '../core/iso-date.js';
import { logInToNemlig, nemligGateway } from './nemlig.js';

// The shapes are those of real answers, with invented products.

const order = (Id: number, fields: Record<string, unknown> = {}) => ({
  Id,
  Status: 3,
  OrderNumber: 'secret-number',
  Total: 496.2,
  SubTotal: 504.97,
  DeliveryTime: { Start: '2026-09-21T10:00:00', End: '2026-09-21T15:00:00' },
  HasInvoice: true,
  ...fields,
});

const orderLine = (fields: Record<string, unknown> = {}) => ({
  GroupName: 'Drikke',
  MainGroupName: 'Drikke',
  ProductNumber: '100',
  ProductName: 'Test Coffee',
  Description: '450 g',
  Quantity: 2,
  AverageItemPrice: 79,
  Amount: 158,
  IsProductLine: true,
  IsDepositLine: false,
  ...fields,
});

type Asked = { readonly path: string; readonly init: RequestInit | undefined };

/** The site, answering each path with a function of the query. */
const site = (answers: Readonly<Record<string, (query: URLSearchParams) => Response>>) => {
  const asked: Asked[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams, search } = new URL(url);
    asked.push({ path: `${pathname}${search}`, init });
    return answers[pathname]?.(searchParams) ?? new Response('', { status: 404 });
  };
  return { asked, fetch };
};

const json = (body: unknown, setCookies: readonly string[] = [], status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: setCookies.map((cookie): [string, string] => ['Set-Cookie', cookie]),
  });

const ignore = () => {};
const LOGGED_IN = '.ASPXAUTH=abc';
const HISTORY = '/webapi/order/GetBasicOrderHistory';
const headersOf = (asked: Asked | undefined) => new Headers(asked?.init?.headers);

describe('the order list', () => {
  it('is read to its end when nemlig gives fewer than asked and rounds the offset down', async () => {
    const all = Array.from({ length: 7 }, (_, i) => order(i));
    const { asked, fetch } = site({
      [HISTORY]: (query) => {
        const start = Math.floor(Number(query.get('skip')) / 3) * 3;
        return json({ Orders: all.slice(start, start + 3), NumberOfPages: 3 });
      },
    });
    const purchases = await nemligGateway(fetch, '.ASPXAUTH=abc', ignore).purchases();
    expect(purchases.ok && purchases.value.map(({ id }) => id)).toEqual('0123456'.split(''));
    expect(asked).toHaveLength(4);
    expect(headersOf(asked[0]).get('Cookie')).toBe('.ASPXAUTH=abc');
  });

  it('gives the delivery day, what was paid, and whether it was charged', async () => {
    const { fetch } = site({
      [HISTORY]: () =>
        json({ Orders: [order(1), order(2, { HasInvoice: false, Total: 0.1 + 0.2 })] }),
    });
    expect(await nemligGateway(fetch, LOGGED_IN, ignore).purchases()).toEqual({
      ok: true,
      value: [
        { id: '1', date: '2026-09-21', hundredths: 49_620, charged: true, linesAt: '1' },
        { id: '2', date: '2026-09-21', hundredths: 30, charged: false, linesAt: '2' },
      ],
    });
  });

  it.each([
    ['an ended login', () => json({}, [], 401), { kind: 'login-ended' }],
    ['a refusal', () => json({}, [], 403), { kind: 'refused', status: 403 }],
    [
      'a redirect to a queue',
      () => new Response(null, { status: 302, headers: { Location: 'https://queue.example' } }),
      { kind: 'refused', status: 302 },
    ],
    [
      'a page instead of JSON',
      () => new Response('<html>'),
      { kind: 'unreadable', what: 'the order list', issues: [' invalid_type'] },
    ],
    [
      'an order in another shape',
      () => json({ Orders: [order(1, { DeliveryTime: { Start: 'soon' } })] }),
      {
        kind: 'unreadable',
        what: 'the order list',
        issues: ['Orders.0.DeliveryTime.Start custom'],
      },
    ],
  ])('reports %s', async (_, answer, error) => {
    const { fetch } = site({ [HISTORY]: answer });
    expect(await nemligGateway(fetch, LOGGED_IN, ignore).purchases()).toEqual({ ok: false, error });
  });

  it('reports a site that cannot be reached', async () => {
    const down = () => Promise.reject(new Error('no route'));
    expect(await nemligGateway(down, LOGGED_IN, ignore).purchases()).toEqual({
      ok: false,
      error: { kind: 'unreachable', message: 'no route' },
    });
  });
});

describe('the lines of an order', () => {
  const purchase: ListedPurchase = {
    id: '1',
    date: isoDateSchema.parse('2026-09-21'),
    hundredths: 49_620,
    charged: true,
    linesAt: '1',
  };
  const linesOf = (Lines: readonly unknown[]) => {
    const { fetch } = site({ '/webapi/v2/order/GetOrderHistory/1': () => json({ Lines }) });
    return nemligGateway(fetch, LOGGED_IN, ignore).receipt(purchase);
  };

  it('are the products, less refunds, without deposits and what was sold out', async () => {
    const receipt = await linesOf([
      orderLine(),
      orderLine({
        ProductNumber: '200',
        ProductName: 'Test Cheese',
        MainGroupName: 'Køl',
        Quantity: 0.45,
        Amount: 60,
        RefundedAmount: 15.5,
        Description: null,
      }),
      orderLine({ IsProductLine: false, IsDepositLine: true, ProductNumber: null, Amount: 1.5 }),
      orderLine({ Quantity: 0, Amount: 0, SoldOut: 1 }),
    ]);
    expect(receipt).toEqual({
      ok: true,
      value: {
        store: 'nemlig',
        id: '1',
        date: '2026-09-21',
        hundredths: 49_620,
        lines: [
          {
            productId: '100',
            name: 'Test Coffee',
            description: '450 g',
            group: 'Drikke',
            quantity: 2,
            hundredths: 15_800,
          },
          {
            productId: '200',
            name: 'Test Cheese',
            description: '',
            group: 'Køl',
            quantity: 0.45,
            hundredths: 4450,
          },
        ],
      },
    });
  });

  it('are refused when a product has no name: leaving it out would hide what it cost', async () => {
    expect(await linesOf([orderLine({ ProductName: null })])).toEqual({
      ok: false,
      error: { kind: 'unreadable', what: 'order 1', issues: ['Lines.0 custom'] },
    });
  });
});

it('hands over the cookies when the site has renewed or removed some, and only then', async () => {
  const { fetch } = site({
    [HISTORY]: () =>
      json({ Orders: [] }, ['.ASPXAUTH=new; path=/; HttpOnly', 'old=; expires=Thu, 01 Jan 1970']),
  });
  const sessions: string[] = [];
  const session = '.ASPXAUTH=abc; old=1; basket=x=y';
  const gateway = nemligGateway(fetch, session, (renewed) => sessions.push(renewed));
  await gateway.purchases();
  await gateway.purchases();
  expect(sessions).toEqual(['.ASPXAUTH=new; basket=x=y']);
});

it('has ended when an answer takes the login cookie away, even with an empty list', async () => {
  const { asked, fetch } = site({
    [HISTORY]: () => json({ Orders: [] }, ['.ASPXAUTH=; expires=Thu, 01 Jan 1970']),
  });
  const sessions: string[] = [];
  const gateway = nemligGateway(fetch, LOGGED_IN, (renewed) => sessions.push(renewed));
  const ended = { ok: false, error: { kind: 'login-ended' } };
  expect(await gateway.purchases()).toEqual(ended);
  expect(sessions).toEqual([]);
  // And nothing more is asked as a stranger.
  expect(await gateway.purchases()).toEqual(ended);
  expect(asked).toHaveLength(1);
});

describe('the login', () => {
  const steps = (login: () => Response) =>
    site({
      '/webapi/AntiForgery': () =>
        json({ Header: 'X-XSRF-TOKEN', Value: 'form' }, ['XSRF=1; path=/']),
      '/webapi/Token': () => json({ access_token: 'bearer', expires_in: 300 }),
      '/webapi/login': login,
    });
  const user = { email: 'user@example.com', password: 'secret' };

  it('gives the cookies of the session, and nothing of the password', async () => {
    const { asked, fetch } = steps(() => json({ RedirectUrl: '/' }, ['.ASPXAUTH=abc; HttpOnly']));
    expect(await logInToNemlig(fetch, user)).toEqual({ ok: true, value: 'XSRF=1; .ASPXAUTH=abc' });

    const post = asked[2];
    expect(post?.init?.method).toBe('POST');
    // Followed, a redirect would carry the password along.
    expect(asked.map(({ init }) => init?.redirect)).toEqual(['manual', 'manual', 'manual']);
    expect(headersOf(post).get('X-XSRF-TOKEN')).toBe('form');
    expect(headersOf(post).get('Authorization')).toBe('Bearer bearer');
    expect(headersOf(post).get('Cookie')).toBe('XSRF=1');
    expect(JSON.parse(String(post?.init?.body))).toMatchObject({
      Username: user.email,
      Password: user.password,
    });
  });

  it.each([
    ['refuses them', () => json({ ErrorCode: 4 }, [], 400), { kind: 'wrong-login' }],
    ['answers without a session', () => json({}), { kind: 'wrong-login' }],
    // A block is not a wrong password: typing it again would not help.
    ['blocks the request', () => json({}, [], 403), { kind: 'refused', status: 403 }],
  ])('tells what is wrong when nemlig %s', async (_, login, error) => {
    expect(await logInToNemlig(steps(login).fetch, user)).toEqual({ ok: false, error });
  });

  it('stops at the first step that fails', async () => {
    const { asked, fetch } = site({ '/webapi/AntiForgery': () => json({}, [], 500) });
    expect(await logInToNemlig(fetch, user)).toEqual({
      ok: false,
      error: { kind: 'refused', status: 500 },
    });
    expect(asked).toHaveLength(1);
  });
});
