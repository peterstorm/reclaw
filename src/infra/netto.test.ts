import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { nettoGateway, startNettoLogin } from './netto.js';

const LIST = 'https://p-club.dsgapps.dk/api/cp/receipt';
const DETAIL = `${LIST}/details?receiptId=1-1-1-1774441701&type=full`;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const INVALID_GRANT = () => json({ error: 'invalid_grant' }, 400);

const receipts = {
  receiptsList: [{ receipts: [{ id: '1-1-1-1774441701', type: 'full', salesTotal: 12 }] }],
};
const detail = {
  lineItems: [{ articleDescription: 'TEST COLA', ean: 1, salesPrice: 9, itemType: '01' }],
};

/**
 * Netto's two services. As the real one, the token service takes a refresh token once. `accepts`
 * says whether an access token is still good.
 */
const netto = ({
  accepts = (_token: string, _call: number): boolean => true,
  refusal = () => json({ errorName: 'InvalidJwtError' }, 401),
  list = receipts as unknown,
} = {}) => {
  let round = 1;
  const asked: { readonly url: string; readonly headers: Headers }[] = [];
  const grants: Record<string, string>[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'https://idp.dsgapps.dk/token') {
      const grant = Object.fromEntries(new URLSearchParams(String(init?.body)));
      grants.push(grant);
      if (grant.refresh_token !== undefined && grant.refresh_token !== `refresh ${round}`) {
        return INVALID_GRANT();
      }
      round += 1;
      return json({
        access_token: `access ${round}`,
        id_token: `id ${round}`,
        refresh_token: `refresh ${round}`,
        expires_in: 3600,
      });
    }
    const headers = new Headers(init?.headers);
    asked.push({ url, headers });
    const token = headers.get('Authorization') ?? '';
    if (!accepts(token.replace('Bearer ', ''), asked.length)) return refusal();
    return json(url === LIST ? list : detail);
  };
  return { fetch, asked, grants };
};

const open = (site: ReturnType<typeof netto>, session = 'refresh 1') => {
  const sessions: string[] = [];
  return { sessions, gateway: nettoGateway(site.fetch, session, (next) => sessions.push(next)) };
};

const read = async ({ gateway }: ReturnType<typeof open>) => {
  const listed = await gateway.purchases();
  const purchase = listed.ok ? listed.value[0] : undefined;
  if (purchase === undefined) throw new Error('no receipt listed');
  return gateway.receipt(purchase);
};

describe('a visit', () => {
  it('renews the login once, hands it over, and reads with it', async () => {
    const site = netto();
    const visit = open(site);
    expect(await read(visit)).toEqual({
      ok: true,
      value: {
        store: 'netto',
        id: '1-1-1-1774441701',
        date: '2026-03-25',
        hundredths: 1200,
        lines: [
          {
            productId: '1',
            name: 'TEST COLA',
            description: '',
            group: 'Netto',
            quantity: 1,
            hundredths: 900,
          },
        ],
      },
    });
    expect(site.asked.map(({ url }) => url)).toEqual([LIST, DETAIL]);
    expect(site.asked[1]?.headers.get('Authorization')).toBe('Bearer access 2');
    expect(site.asked[1]?.headers.get('x-id_token')).toBe('Bearer id 2');
    expect(site.grants).toEqual([
      {
        grant_type: 'refresh_token',
        refresh_token: 'refresh 1',
        client_id: 'customer-program',
      },
    ]);
    expect(visit.sessions).toEqual(['refresh 2']);
  });

  it.each([
    ['401', undefined],
    ['an error that says so', () => json({ errorName: 'TokenExpiredError' }, 403)],
  ])('renews again when the access token runs out half way: %s', async (_, refusal) => {
    // The first token is good for the list only.
    const site = netto({ accepts: (token, call) => token !== 'access 2' || call === 1, refusal });
    const visit = open(site);
    expect(await read(visit)).toMatchObject({ ok: true });
    expect(visit.sessions).toEqual(['refresh 2', 'refresh 3']);
  });

  it('does not call a login ended that was renewed a moment ago', async () => {
    const site = netto({ accepts: () => false });
    const visit = open(site);
    expect(await visit.gateway.purchases()).toEqual({
      ok: false,
      error: { kind: 'refused', status: 401 },
    });
    expect(site.asked).toHaveLength(2);
    // The newest session is kept all the same.
    expect(visit.sessions).toEqual(['refresh 2', 'refresh 3']);
  });

  it('says that the login has ended when it can no longer be renewed', async () => {
    const site = netto();
    const visit = open(site, 'used before');
    expect(await visit.gateway.purchases()).toEqual({ ok: false, error: { kind: 'login-ended' } });
    expect(site.asked).toEqual([]);
    expect(visit.sessions).toEqual([]);
  });

  it('has not ended when the token service refuses for another reason', async () => {
    const refused = async () => json({ error: 'invalid_request' }, 400);
    expect(await nettoGateway(refused, 'refresh 1', () => {}).purchases()).toEqual({
      ok: false,
      error: { kind: 'refused', status: 400 },
    });
  });

  it('is no empty list when Netto answers as to a stranger', async () => {
    const { gateway } = open(netto({ list: {} }));
    expect(await gateway.purchases()).toEqual({
      ok: false,
      error: {
        kind: 'unreadable',
        what: 'the receipt list',
        issues: ['receiptsList invalid_type'],
      },
    });
  });

  it('reports a service that is down', async () => {
    const down = async () => json({}, 503);
    expect(await nettoGateway(down, 'refresh 1', () => {}).purchases()).toEqual({
      ok: false,
      error: { kind: 'refused', status: 503 },
    });
  });
});

describe('the login', () => {
  it('trades the code for a session, with the verifier behind the address it gave', async () => {
    const site = netto();
    const login = startNettoLogin(site.fetch, 'user@example.com');
    expect(await login.finish('http://localhost/#id_token=x&code=abc')).toEqual({
      ok: true,
      value: 'refresh 2',
    });
    const [grant] = site.grants;
    expect(grant).toMatchObject({ grant_type: 'authorization_code', code: 'abc' });
    expect(
      createHash('sha256')
        .update(grant?.code_verifier ?? '')
        .digest('base64url'),
    ).toBe(new URL(login.url).searchParams.get('code_challenge'));
  });

  it('asks nothing of Netto for an address without a code', async () => {
    const site = netto();
    const login = startNettoLogin(site.fetch, 'user@example.com');
    expect(await login.finish('http://localhost/')).toMatchObject({ ok: false });
    expect(site.grants).toEqual([]);
  });

  it('is wrong when the code is too old', async () => {
    const login = startNettoLogin(async () => INVALID_GRANT(), 'user@example.com');
    expect(await login.finish('http://localhost/#code=abc')).toEqual({
      ok: false,
      error: { kind: 'wrong-login' },
    });
  });
});
