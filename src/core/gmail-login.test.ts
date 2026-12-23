import { describe, expect, it } from 'vitest';
import { GMAIL_SCOPE, consentUrl, parseLoginGrant, parseLoginRedirect } from './gmail-login.js';

describe('consentUrl', () => {
  it('asks for read-only Gmail and nothing more', () => {
    const url = new URL(
      consentUrl({
        clientId: 'id',
        redirectUri: 'http://127.0.0.1:1',
        state: 's',
        codeChallenge: 'c',
      }),
    );
    expect(url.origin).toBe('https://accounts.google.com');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
      access_type: 'offline',
      prompt: 'consent',
      response_type: 'code',
      client_id: 'id',
      redirect_uri: 'http://127.0.0.1:1',
      state: 's',
      code_challenge: 'c',
      code_challenge_method: 'S256',
    });
  });
});

describe('parseLoginRedirect', () => {
  it.each(['/?state=s&code=4%2Fabc&scope=x', ' http://127.0.0.1:8085/?code=4/abc&state=s \n'])(
    'reads the code from %s',
    (address) => {
      expect(parseLoginRedirect(address, 's')).toEqual({ ok: true, value: '4/abc' });
    },
  );

  it.each([
    ['another attempt', '/?state=other&code=x'],
    ['no state', '/?code=x'],
    ['no code', '/?state=s'],
    ['a favicon request', '/favicon.ico'],
    ['something that is no address', 'http://['],
  ])('rejects %s', (_name, address) => {
    expect(parseLoginRedirect(address, 's').ok).toBe(false);
  });

  it('names a refusal, without its markup, even beside a code', () => {
    expect(parseLoginRedirect('/?state=s&code=x&error=%3Cb%3Eaccess_denied', 's')).toEqual({
      ok: false,
      error: 'Google refused: baccess_denied',
    });
  });
});

describe('parseLoginGrant', () => {
  it('names the reason when Google refuses the code', () => {
    expect(parseLoginGrant({ error: 'invalid_client', error_description: 'x' })).toEqual({
      ok: false,
      error: 'Google refused: invalid_client',
    });
  });

  it('returns the login when it is read-only', () => {
    expect(parseLoginGrant({ refresh_token: 'r', scope: GMAIL_SCOPE })).toEqual({
      ok: true,
      value: { refreshToken: 'r' },
    });
  });

  it.each([
    [
      'a broader permission',
      { refresh_token: 'r', scope: `${GMAIL_SCOPE} https://mail.google.com/` },
    ],
    ['another permission', { refresh_token: 'r', scope: 'openid' }],
    ['no refresh token', { access_token: 'a', scope: GMAIL_SCOPE }],
  ])('refuses %s', (_name, raw) => {
    expect(parseLoginGrant(raw).ok).toBe(false);
  });
});
