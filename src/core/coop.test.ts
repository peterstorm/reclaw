import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  coopLoginUrl,
  coopReceiptsSchema,
  coopSessionState,
  formatCoopSession,
  parseCoopSession,
  readCoopAddress,
} from './coop.js';

const STATE = 'state12345';
const LOGIN = 'https://idp.coopdk.lobyco.net/ui/login/coopdk-login';
const MITID = 'https://idp.coopdk.lobyco.net/api/mitid?challenge=a%2Bb&x=1';

const authorize = coopLoginUrl({
  state: STATE,
  nonce: 'nonce',
  codeChallenge: 'challenge',
  installation: 'installation',
});
const verified = `${authorize}&login_verifier=v%2Bv`;
const wrap = (place: string, name: string, inner: string) =>
  `${place}?${new URLSearchParams({ [name]: inner })}`;

const toApp = wrap('https://app.coop.dk/mitid-authentication', 'url', MITID);
const mitIdPage = wrap(`${LOGIN}/mit-id`, 'redirect_url', toApp);
const back = (returnUrl: string) =>
  wrap('coop-member://callback/mitid-result', 'returnUrl', returnUrl);
const backPage = wrap(`${LOGIN}/deep-link-confirmation`, 'redirect_url', back(verified));
const end = (query: string) => `https://mobile-app/auth-redirect?${query}`;

describe('the login address', () => {
  it('asks for the receipts only, and for a login that can be renewed', () => {
    const query = new URL(authorize).searchParams;
    expect(query.get('audience')).toBe('https://api.coopdk.lobyco.net/receipts');
    expect(query.get('scope')).toBe('openid offline_access');
    expect(query.get('code_challenge_method')).toBe('S256');
  });
});

describe('readCoopAddress', () => {
  it.each([
    ['the page before MitID', mitIdPage, { kind: 'approve', url: MITID }],
    ['its handover to the app alone', toApp, { kind: 'approve', url: MITID }],
    ['the page after MitID', backPage, { kind: 'finish', url: verified }],
    ['its handover to the app alone', back(verified), { kind: 'finish', url: verified }],
    [
      'the last page',
      end(`code=c.d-e&scope=openid&state=${STATE}`),
      { kind: 'code', code: 'c.d-e' },
    ],
    [
      'one broken over lines',
      ` ${end(`code=ab\n  cd&state=${STATE}`)}\n`,
      { kind: 'code', code: 'abcd' },
    ],
  ])('knows %s', (_, address, step) => {
    expect(readCoopAddress(STATE, address)).toEqual(step);
  });

  it.each([
    ['no address', 'hello', 'it is not an address'],
    ['the login form', `${LOGIN}/email?login_challenge=x`, 'it is not one of the pages to copy'],
    ['another site', 'https://example.com/?code=a', 'it is not one of the pages to copy'],
    [
      'a MitID page elsewhere',
      wrap('https://app.coop.dk/mitid-authentication', 'url', 'https://idp.example.com/'),
      'the MitID page in it is not one of Coop',
    ],
    [
      'a MitID page without encryption',
      wrap('https://app.coop.dk/mitid-authentication', 'url', MITID.replace('https', 'http')),
      'the MitID page in it is not one of Coop',
    ],
    [
      'another login coming back',
      back(verified.replace(STATE, 'other')),
      'it belongs to an earlier login',
    ],
    ['a login that is not approved', back(authorize), 'it belongs to an earlier login'],
    [
      'a return to another site',
      back('https://example.com/oauth2/auth'),
      'it belongs to an earlier login',
    ],
    ['the end of another login', end('code=a&state=other'), 'it belongs to an earlier login'],
    ['a refusal', end(`error=access_denied&state=${STATE}`), 'Coop answered access_denied'],
    ['a strange refusal', end(`error=Opdigtet+Navn&state=${STATE}`), 'it has no code in it'],
    ['an end without a code', end(`state=${STATE}`), 'it has no code in it'],
  ])('refuses %s', (_, address, reason) => {
    expect(readCoopAddress(STATE, address)).toEqual({ kind: 'unusable', reason });
  });

  it('never sends the user to a page that is not of Coop', () => {
    const inner = fc.oneof(fc.webUrl({ withQueryParameters: true }), fc.string());
    fc.assert(
      fc.property(inner, fc.constantFrom(toApp, back(verified)), (url, sample) => {
        const address = sample.replace(/=.*/s, `=${encodeURIComponent(url)}`);
        expect(readCoopAddress(STATE, address).kind).toBe('unusable');
      }),
    );
  });
});

describe('the session', () => {
  it('comes back from the ledger as it went in', () => {
    const token = fc.string({ minLength: 1 });
    fc.assert(
      fc.property(token, token, fc.integer(), (accessToken, refreshToken, expiresAt) => {
        const session = { accessToken, refreshToken, expiresAt };
        expect(parseCoopSession(formatCoopSession(session))).toEqual(session);
      }),
    );
  });

  it.each(['', 'a token', 'null', '{"accessToken":"a"}'])('is not in %j', (stored) => {
    expect(parseCoopSession(stored)).toBeNull();
  });

  it.each([
    ['just made', '2026-12-30T06:50:00Z', 'fresh'],
    ['of half a day', '2026-12-30T18:50:00Z', 'renewable'],
    ['of yesterday', '2026-12-31T06:49:50Z', 'renewable'],
    ['of almost a week', '2027-01-06T06:49:59Z', 'renewable'],
    ['of a week', '2027-01-06T06:50:00Z', 'expired'],
  ])('%s is %s', (_, now, state) => {
    const expiresAt = Date.parse('2027-01-06T06:50:00Z');
    expect(
      coopSessionState({ accessToken: 'a', refreshToken: 'r', expiresAt }, new Date(now)),
    ).toBe(state);
  });
});

describe('the receipt list', () => {
  const receipt = {
    receiptId: 'abc_1-2',
    localPurchaseTimestamp: '2026-01-15T23:40:00Z',
    storeName: 'Opdigtet Butik',
    totalAmount: { value: 40.95, currency: 'DKK' },
  };

  it('has the Danish day, although the time ends in Z', () => {
    expect(coopReceiptsSchema.parse({ receipts: [receipt], nextCursor: null }).receipts).toEqual([
      { id: 'abc_1-2', date: '2026-01-15', hundredths: 4095, charged: true, linesAt: 'abc_1-2' },
    ]);
  });

  it.each([
    ['an id that would change the address', { receiptId: '../member' }],
    ['another currency', { totalAmount: { value: 1, currency: 'SEK' } }],
    ['no day', { localPurchaseTimestamp: '15.01.2026' }],
  ])('is refused with %s', (_, change) => {
    expect(coopReceiptsSchema.safeParse({ receipts: [{ ...receipt, ...change }] }).success).toBe(
      false,
    );
  });
});
