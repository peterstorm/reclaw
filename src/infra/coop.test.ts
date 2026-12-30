import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type CoopSession, formatCoopSession, parseCoopSession } from '../core/coop.js';
import { coopGateway, startCoopLogin } from './coop.js';

const TOKENS = 'https://auth.coopdk.lobyco.net/oauth2/token';
const RECEIPTS = 'https://api.coopdk.lobyco.net/receipt-integration/coopdk/mobile-app/v1/receipt';
const DAY = 86_400_000;
const NOW = new Date('2026-12-30T05:50:00Z');

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const INVALID_GRANT = () => json({ error: 'invalid_grant' }, 400);

const listed = (receiptId: string) => ({
  receiptId,
  localPurchaseTimestamp: '2026-12-28T17:30:00Z',
  totalAmount: { value: 20, currency: 'DKK' },
});
const PAGE = `<div id="newReceiptView"><b class="paid-total-price">20<i class="paid-total-price-coin">,00</i></b>
<table class="receipt-table"><tr><td>TESTBRØD</td><td>18,00</td></tr><tr><td>PANT</td><td>2,00</td></tr></table></div>`;

/** Coop's two services. `renewal` answers the token service, `pages` the list by its cursor. */
const coop = ({
  renewal = (): Response =>
    json({ access_token: 'access 2', refresh_token: 'refresh 2', expires_in: 604_799 }),
  accepts = (_token: string): boolean => true,
  pages = { '': { receipts: [listed('r-1')], nextCursor: null } } as Record<string, unknown>,
} = {}) => {
  const asked: string[] = [];
  const tokens = new Set<string>();
  const grants: Record<string, string>[] = [];
  const fetch = async (address: string, init?: RequestInit): Promise<Response> => {
    if (address === TOKENS) {
      grants.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
      return renewal();
    }
    asked.push(address.replace(RECEIPTS, ''));
    const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
    tokens.add(token);
    if (!accepts(token)) return new Response('', { status: 401 });
    const url = new URL(address);
    return url.pathname.endsWith('/list')
      ? json(pages[url.searchParams.get('cursor') ?? ''])
      : new Response(PAGE);
  };
  return { fetch, asked, tokens, grants };
};

const session = (daysLeft: number): CoopSession => ({
  accessToken: 'access 1',
  refreshToken: 'refresh 1',
  expiresAt: NOW.getTime() + daysLeft * DAY,
});

const open = (site: ReturnType<typeof coop>, stored: string) => {
  const sessions: (CoopSession | null)[] = [];
  let pauses = 0;
  const gateway = coopGateway(site.fetch, stored, (next) => sessions.push(parseCoopSession(next)), {
    now: () => NOW,
    pause: async () => {
      pauses += 1;
    },
  });
  return { gateway, sessions, pauses: () => pauses };
};
const openWith = (site: ReturnType<typeof coop>, daysLeft: number) =>
  open(site, formatCoopSession(session(daysLeft)));

const ENDED = { ok: false, error: { kind: 'login-ended' } };

describe('a visit', () => {
  it('renews the login once, hands it over, and reads with it', async () => {
    const site = coop();
    const { gateway, sessions } = openWith(site, 6);
    const list = await gateway.purchases();
    const purchase = list.ok ? list.value[0] : undefined;
    if (purchase === undefined) throw new Error('no receipt listed');
    expect(await gateway.receipt(purchase)).toEqual({
      ok: true,
      value: {
        store: 'coop',
        id: 'r-1',
        date: '2026-12-28',
        hundredths: 2000,
        lines: [
          {
            productId: 'TESTBRØD',
            name: 'TESTBRØD',
            description: '',
            group: 'Coop',
            quantity: 1,
            hundredths: 1800,
          },
        ],
      },
    });
    expect(site.asked).toEqual(['/list?limit=25', '/r-1']);
    expect([...site.tokens]).toEqual(['access 2']);
    expect(site.grants).toEqual([
      { grant_type: 'refresh_token', refresh_token: 'refresh 1', client_id: 'mobile-app' },
    ]);
    expect(sessions).toEqual([
      {
        accessToken: 'access 2',
        refreshToken: 'refresh 2',
        expiresAt: NOW.getTime() + 604_799_000,
      },
    ]);
  });

  it('keeps the refresh token when a renewal brings no other', async () => {
    const site = coop({ renewal: () => json({ access_token: 'access 2', expires_in: 60 }) });
    const { gateway, sessions } = openWith(site, 1);
    await gateway.purchases();
    expect(sessions).toEqual([expect.objectContaining({ refreshToken: 'refresh 1' })]);
  });

  it('does not renew a login of a moment ago', async () => {
    const site = coop();
    const { gateway, sessions } = openWith(site, 6.99);
    expect(await gateway.purchases()).toMatchObject({ ok: true });
    expect(site.grants).toEqual([]);
    expect([...site.tokens]).toEqual(['access 1']);
    expect(sessions).toEqual([]);
  });

  it.each([
    ['refuses', INVALID_GRANT],
    ['is down', () => json({}, 503)],
  ])('reads on with the old token when the renewal %s', async (_, renewal) => {
    const site = coop({ renewal });
    const { gateway, sessions } = openWith(site, 0.1);
    expect(await gateway.purchases()).toMatchObject({ ok: true });
    expect([...site.tokens]).toEqual(['access 1']);
    expect(sessions).toEqual([]);
  });

  it.each([
    ['invalid_grant', INVALID_GRANT],
    ['token_inactive', () => json({ error: 'token_inactive' }, 401)],
  ])('has ended when the week is over and the renewal is refused: %s', async (_, renewal) => {
    const site = coop({ renewal });
    expect(await openWith(site, 0).gateway.purchases()).toEqual(ENDED);
    expect(site.asked).toEqual([]);
  });

  it('has not ended when the week is over and the token service is down', async () => {
    const site = coop({ renewal: () => json({}, 503) });
    expect(await openWith(site, 0).gateway.purchases()).toEqual({
      ok: false,
      error: { kind: 'refused', status: 503 },
    });
  });

  it('does not call a login ended because Coop refuses a token that is still good', async () => {
    const site = coop({ accepts: () => false, renewal: INVALID_GRANT });
    expect(await openWith(site, 3).gateway.purchases()).toEqual({
      ok: false,
      error: { kind: 'refused', status: 401 },
    });
  });

  it('needs a login when what is stored is no session', async () => {
    const site = coop();
    expect(await open(site, 'nonsense').gateway.purchases()).toEqual(ENDED);
    expect(site.asked).toEqual([]);
  });
});

describe('the list', () => {
  const ids = async (pages: Record<string, unknown>) => {
    const site = coop({ pages });
    const visit = openWith(site, 6.99);
    const list = await visit.gateway.purchases();
    return { ids: list.ok && list.value.map(({ id }) => id), site, pauses: visit.pauses() };
  };

  it('goes on, with a pause, until a page has no cursor', async () => {
    const read = await ids({
      '': { receipts: [listed('c')], nextCursor: 'a+b' },
      'a+b': { receipts: [listed('b')], nextCursor: 'n2' },
      n2: { receipts: [listed('a')] },
    });
    expect(read.ids).toEqual(['c', 'b', 'a']);
    expect(read.site.asked).toEqual([
      '/list?limit=25',
      '/list?limit=25&cursor=a%2Bb',
      '/list?limit=25&cursor=n2',
    ]);
    expect(read.pauses).toBe(2);
  });

  it.each([
    ['repeats', [listed('b')]],
    ['is empty', []],
  ])('ends at a page that %s, whatever its cursor', async (_, receipts) => {
    const read = await ids({
      '': { receipts: [listed('b')], nextCursor: 'n1' },
      n1: { receipts, nextCursor: 'n1' },
    });
    expect(read.ids).toEqual(['b']);
    expect(read.site.asked).toHaveLength(2);
  });

  it('is an error when it is no list', async () => {
    const { gateway } = openWith(coop({ pages: { '': {} } }), 6.99);
    expect(await gateway.purchases()).toMatchObject({
      ok: false,
      error: { kind: 'unreadable', what: 'the receipt list' },
    });
  });
});

describe('the login', () => {
  const start = (site: ReturnType<typeof coop>) => {
    const login = startCoopLogin(site.fetch, () => NOW);
    const query = new URL(login.url).searchParams;
    const end = `https://mobile-app/auth-redirect?code=abc&state=${query.get('state')}`;
    return { login, query, end };
  };

  it('trades the code for a session, with the verifier behind the address it gave', async () => {
    const site = coop();
    const { login, query, end } = start(site);
    const done = await login.follow(end);
    if (!done.ok || done.value.kind !== 'done') throw new Error('not logged in');
    expect(parseCoopSession(done.value.session)).toMatchObject({ refreshToken: 'refresh 2' });
    const [grant] = site.grants;
    expect(grant).toMatchObject({
      grant_type: 'authorization_code',
      code: 'abc',
      redirect_uri: 'https://mobile-app/auth-redirect',
    });
    expect(
      createHash('sha256')
        .update(grant?.code_verifier ?? '')
        .digest('base64url'),
    ).toBe(query.get('code_challenge'));
  });

  it('asks nothing of Coop for an address it cannot use, and goes on after it', async () => {
    const site = coop();
    const { login, end } = start(site);
    expect(await login.follow('https://example.com')).toMatchObject({
      ok: true,
      value: { kind: 'unusable' },
    });
    expect(site.grants).toEqual([]);
    expect(await login.follow(end)).toMatchObject({ ok: true, value: { kind: 'done' } });
  });

  it('is wrong when the code is too old', async () => {
    const { login, end } = start(coop({ renewal: INVALID_GRANT }));
    expect(await login.follow(end)).toEqual({ ok: false, error: { kind: 'wrong-login' } });
  });

  it('is an error without a token to renew it with', async () => {
    const { login, end } = start(
      coop({ renewal: () => json({ access_token: 'access 2', expires_in: 60 }) }),
    );
    expect(await login.follow(end)).toMatchObject({ ok: false, error: { what: 'the login' } });
  });
});
