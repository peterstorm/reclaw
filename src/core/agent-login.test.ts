import { describe, expect, it } from 'vitest';
import { RENEWAL_WINDOW_MS, claudeAccessToken, piAuthFile } from './agent-login.js';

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
