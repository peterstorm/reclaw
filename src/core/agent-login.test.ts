import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RENEWAL_WINDOW_MS, agyAuthFile, claudeAccessToken, piAuthFile } from './agent-login.js';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const LATER = NOW + RENEWAL_WINDOW_MS + 1;
const SOON = NOW + RENEWAL_WINDOW_MS;

describe('claudeAccessToken', () => {
  const file = (expiresAt: number) => ({
    claudeAiOauth: { accessToken: 'access', refreshToken: 'refresh', expiresAt },
  });

  it('hands over the access token while it has life left', () => {
    expect(claudeAccessToken(file(LATER), NOW)).toEqual({ ok: true, value: 'access' });
  });

  it('asks for a renewal in the window in which the CLI would renew', () => {
    expect(claudeAccessToken(file(SOON), NOW)).toEqual({ ok: false, error: { kind: 'expiring' } });
  });

  it.each([undefined, {}, { claudeAiOauth: { accessToken: '', expiresAt: LATER } }])(
    'reports a missing login: %j',
    (raw) => {
      expect(claudeAccessToken(raw, NOW)).toMatchObject({ error: { kind: 'unusable' } });
    },
  );
});

describe('piAuthFile', () => {
  const file = {
    'github-copilot': { type: 'oauth', access: 'a', refresh: 'secret', expires: LATER, extra: [1] },
    'openai-codex': { type: 'oauth', access: 'b', refresh: 'other', expires: LATER },
    old: { type: 'oauth', access: 'c', refresh: 'r', expires: SOON },
    keyed: { type: 'api_key', key: 'k' },
  };

  it('keeps one provider and drops its refresh token', () => {
    expect(piAuthFile(file, 'github-copilot', NOW)).toEqual({
      ok: true,
      value: {
        'github-copilot': {
          type: 'oauth',
          access: 'a',
          refresh: '',
          expires: LATER,
          extra: [1],
        },
      },
    });
  });

  it('passes an API key as it is', () => {
    expect(piAuthFile(file, 'keyed', NOW)).toEqual({ ok: true, value: { keyed: file.keyed } });
  });

  it('asks for a renewal, and reports a provider with no login', () => {
    expect(piAuthFile(file, 'old', NOW)).toMatchObject({ error: { kind: 'expiring' } });
    expect(piAuthFile(file, 'absent', NOW)).toMatchObject({ error: { kind: 'unusable' } });
    expect(piAuthFile(undefined, 'old', NOW)).toMatchObject({ error: { kind: 'unusable' } });
  });
});

const NANO_LATER = new Date(LATER).toISOString().replace(/\.\d+Z$/, '.001999999Z');
const OFFSET_LATER = '2026-12-22T13:05:00.001999999+01:00';

const agyAuth = (refresh = 'refresh', expiry = NANO_LATER) => ({
  token: {
    access_token: 'access',
    token_type: 'Bearer',
    refresh_token: refresh,
    expiry,
  },
  auth_method: 'consumer',
  unified: true,
  id_token_email: 'user@example.test',
});

describe('agyAuthFile', () => {
  it('hands over the access token, keeps metadata and drops the refresh token', () => {
    const result = agyAuthFile(agyAuth(), NOW);
    expect(result).toEqual({
      ok: true,
      value: {
        token: {
          access_token: 'access',
          token_type: 'Bearer',
          expiry: NANO_LATER,
        },
        auth_method: 'consumer',
        unified: true,
        id_token_email: 'user@example.test',
      },
    });
    expect(JSON.stringify(result)).not.toContain('refresh_token');
  });

  it('reads nanosecond timestamps with a timezone offset', () => {
    expect(agyAuthFile(agyAuth('refresh', OFFSET_LATER), NOW)).toMatchObject({ ok: true });
  });

  it('truncates nanoseconds and applies the offset sign at the renewal boundary', () => {
    for (const expiry of [
      '2026-12-22T13:05:00.000999999+01:00',
      '2026-12-22T11:05:00.000999999-01:00',
    ]) {
      expect(agyAuthFile(agyAuth('refresh', expiry), NOW)).toEqual({
        ok: false,
        error: { kind: 'expiring' },
      });
    }
    expect(
      agyAuthFile(agyAuth('refresh', '2026-12-22T11:05:00.001999999-01:00'), NOW),
    ).toMatchObject({ ok: true });
  });

  it('asks for a renewal in the last minutes of a token', () => {
    const soon = new Date(SOON).toISOString();
    expect(agyAuthFile(agyAuth('refresh', soon), NOW)).toEqual({
      ok: false,
      error: { kind: 'expiring' },
    });
  });

  it.each([
    [undefined],
    [{}],
    [{ token: {} }],
    [agyAuth('refresh', '')],
    [agyAuth('refresh', 'not a timestamp')],
    [agyAuth('refresh', '2026-02-30T12:00:00Z')],
    [agyAuth('refresh', '2026-12-22T12:00:00+25:00')],
    [agyAuth('refresh', '2026-12-22T12:00:00')],
  ])('reports an unusable file: %j', (raw) => {
    expect(agyAuthFile(raw, NOW)).toMatchObject({ ok: false, error: { kind: 'unusable' } });
  });

  it('never keeps the refresh token, whatever it is, and sanitizing twice is idempotent', () => {
    const nonce = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'), {
        minLength: 8,
        maxLength: 40,
      })
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(nonce, (secret) => {
        const refresh = `REFRESH-${secret}`;
        const result = agyAuthFile(agyAuth(refresh), NOW);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value).not.toHaveProperty('token.refresh_token');
        expect(JSON.stringify(result.value)).not.toContain(refresh);
        expect(agyAuthFile(result.value, NOW)).toEqual(result);
      }),
    );
  });
});
