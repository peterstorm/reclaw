import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JYSKE_BANK } from '../core/bank.js';
import { enableBankingGateway, loadEnableBankingApp } from './enable-banking.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const APP = {
  appId: '11111111-1111-4111-8111-111111111111',
  redirectUrl: 'https://bank.example/callback',
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const NOW = new Date('2026-12-30T12:00:00Z');

type Answer = { readonly status?: number; readonly body: unknown };
type Request = { readonly url: URL; readonly init: RequestInit | undefined };

/** A gateway whose API gives `answers` in turn, and the requests it received. */
const gatewayWith = (...answers: readonly Answer[]) => {
  const requests: Request[] = [];
  const gateway = enableBankingGateway(APP, {
    now: () => NOW,
    fetch: async (url, init) => {
      const answer = answers[requests.length];
      requests.push({ url: new URL(url), init });
      if (answer === undefined) throw new Error('connection refused');
      const { status = 200, body } = answer;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  });
  return { gateway, requests };
};

const claim = (part: string | undefined): unknown =>
  JSON.parse(Buffer.from(part ?? '', 'base64url').toString());

describe('the Enable Banking gateway', () => {
  it('signs each request with the key of the app', async () => {
    const { gateway, requests } = gatewayWith({ body: { balances: [] } });
    await gateway.balances('uid-1');
    const token = new Headers(requests[0]?.init?.headers).get('Authorization') ?? '';
    const [header, claims, signature] = token.replace('Bearer ', '').split('.');
    expect(claim(header)).toEqual({ typ: 'JWT', alg: 'RS256', kid: APP.appId });
    expect(claim(claims)).toMatchObject({ iss: 'enablebanking.com', iat: NOW.getTime() / 1000 });
    const verifier = createVerify('RSA-SHA256').update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, signature ?? '', 'base64url')).toBe(true);
  });

  it('asks for a personal consent and returns the address to approve it', async () => {
    const { gateway, requests } = gatewayWith({ body: { url: 'https://auth.example/start' } });
    const started = await gateway.startAuthorization(JYSKE_BANK, 'state-1', NOW);
    expect(started).toEqual({ ok: true, value: 'https://auth.example/start' });
    expect(JSON.parse(String(requests[0]?.init?.body))).toMatchObject({
      aspsp: { name: 'Jyske Bank', country: 'DK' },
      state: 'state-1',
      redirect_url: APP.redirectUrl,
      psu_type: 'personal',
      access: { valid_until: NOW.toISOString() },
    });
  });

  it('reads a consent and the accounts it covers', async () => {
    const { gateway } = gatewayWith({
      body: {
        session_id: 'session-1',
        aspsp: { name: 'Jyske Bank', country: 'DK' },
        access: { valid_until: '2027-06-28T11:00:00.000000+00:00' },
        accounts: [
          {
            identification_hash: 'hash-1',
            uid: 'uid-1',
            account_id: { iban: 'DK5000400440116243' },
            product: 'Budgetkonto',
            currency: 'DKK',
          },
          { identification_hash: 'hash-2', uid: null, account_id: null, currency: 'DKK' },
        ],
      },
    });
    expect(await gateway.openConsent('code-1')).toEqual({
      ok: true,
      value: {
        sessionId: 'session-1',
        bankName: 'Jyske Bank',
        validUntil: new Date('2027-06-28T11:00:00Z'),
        accounts: [
          {
            id: 'hash-1',
            uid: 'uid-1',
            label: 'Budgetkonto',
            number: 'DK5000400440116243',
            currency: 'DKK',
          },
          { id: 'hash-2', uid: null, label: 'Account', number: null, currency: 'DKK' },
        ],
      },
    });
  });

  it('follows the pages to the end, past an empty one, with the same query', async () => {
    const { gateway, requests } = gatewayWith(
      { body: { transactions: ['a'], continuation_key: 'k1' } },
      { body: { transactions: [], continuation_key: 'k2' } },
      { body: { transactions: ['b'], continuation_key: null } },
    );
    expect(await gateway.transactions('uid-1', { kind: 'history' })).toEqual({
      ok: true,
      value: ['a', 'b'],
    });
    expect(requests.map(({ url }) => url.search)).toEqual([
      '?strategy=longest',
      '?strategy=longest&continuation_key=k1',
      '?strategy=longest&continuation_key=k2',
    ]);
  });

  it('gives no transactions rather than some when a page fails or the paging loops', async () => {
    const page = { body: { transactions: ['a'], continuation_key: 'k1' } };
    const window = { kind: 'since', from: '2026-12-01' } as const;
    const failed = gatewayWith(page, { status: 500, body: '<html>oops</html>' });
    expect(await failed.gateway.transactions('uid-1', window)).toMatchObject({
      ok: false,
      error: { kind: 'refused', status: 500 },
    });
    expect(failed.requests[0]?.url.search).toBe('?date_from=2026-12-01');
    const looping = gatewayWith(page, page);
    expect(await looping.gateway.transactions('uid-1', window)).toMatchObject({
      ok: false,
      error: { kind: 'unreadable' },
    });
  });

  it('names a dead connection and an answer it does not understand', async () => {
    expect(await gatewayWith().gateway.balances('uid-1')).toMatchObject({
      ok: false,
      error: { kind: 'unreachable', message: 'connection refused' },
    });
    expect(await gatewayWith({ body: '<html>' }).gateway.balances('uid-1')).toMatchObject({
      ok: false,
      error: { kind: 'unreadable', what: 'the balances' },
    });
  });
});

describe('loadEnableBankingApp', () => {
  it('reads the app and its key from their directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'enable-banking-'));
    try {
      const { privateKeyPem, ...app } = APP;
      writeFileSync(join(dir, 'app.json'), JSON.stringify(app));
      writeFileSync(join(dir, 'private.pem'), privateKeyPem);
      expect(await loadEnableBankingApp(dir)).toEqual(APP);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
