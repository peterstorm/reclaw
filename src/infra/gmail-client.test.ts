import { describe, expect, it } from 'vitest';
import { defined } from '../core/__fixtures__/defined.js';
import { gmailId, gmailResponse, makePlan } from '../core/__fixtures__/mail.js';
import type { GmailLogin } from '../core/gmail-login.js';
import { toGmailQueries } from '../core/mail-search.js';
import type { Mailbox } from '../core/mailbox.js';
import { createGmailClient } from './gmail-client.js';

type Call = Readonly<{ url: URL; method: string; authorization: string | null }>;
type Reply = readonly [status: number, body: unknown];

const TOKEN: Reply = [200, { access_token: 'access', expires_in: 3600 }];
const LIMITED: Reply = [403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }];
const query = defined(toGmailQueries(makePlan())[0]);

/**
 * A client over a fake Google that answers token requests and Gmail requests separately. Gmail
 * gives the `busy` replies first.
 */
function setup(
  replies: { token?: Reply; gmail?: Reply; busy?: readonly Reply[] },
  login: GmailLogin | null = { refreshToken: 'r' },
) {
  const calls: Call[] = [];
  const clock = { now: 1_000_000 };
  const state = { login };
  const busy = [...(replies.busy ?? [])];
  const waits: number[] = [];
  const mailbox: Mailbox = createGmailClient({
    client: { clientId: 'id', clientSecret: 'secret' },
    readLogin: async () => state.login,
    now: () => clock.now,
    wait: async (ms) => {
      waits.push(ms);
    },
    fetchFn: async (address, init) => {
      const url = new URL(address);
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push({ url, method: init?.method ?? 'GET', authorization });
      const [status, body] =
        url.host === 'oauth2.googleapis.com'
          ? (replies.token ?? TOKEN)
          : (busy.shift() ?? replies.gmail ?? [200, {}]);
      return new Response(JSON.stringify(body), { status });
    },
  });
  const tokenCalls = () => calls.filter((call) => call.url.host === 'oauth2.googleapis.com').length;
  return { mailbox, calls, clock, state, tokenCalls, waits };
}

describe('createGmailClient', () => {
  it('searches with GET, the query and a limit', async () => {
    const { mailbox, calls } = setup({ gmail: [200, { messages: [{ id: 'a1' }, { id: 'b2' }] }] });
    expect(await mailbox.search(query, 5)).toEqual({ ok: true, value: ['a1', 'b2'] });
    const call = calls.at(-1);
    expect(call?.method).toBe('GET');
    expect(call?.authorization).toBe('Bearer access');
    expect(call?.url.pathname).toBe('/gmail/v1/users/me/messages');
    expect(call?.url.searchParams.get('q')).toBe(query);
    expect(call?.url.searchParams.get('maxResults')).toBe('5');
  });

  it('waits longer each time Gmail limits the rate or is busy, then goes on', async () => {
    const { mailbox, waits } = setup({
      busy: [LIMITED, [429, {}], [503, {}]],
      gmail: [200, { messages: [{ id: 'a1' }] }],
    });
    expect(await mailbox.search(query, 5)).toEqual({ ok: true, value: ['a1'] });
    expect(waits).toEqual([1_000, 2_000, 4_000]);
  });

  it('gives up after four more attempts', async () => {
    const { mailbox, waits } = setup({ gmail: LIMITED });
    expect(await mailbox.read(gmailId('a1'))).toEqual({
      ok: false,
      error: { kind: 'unavailable', detail: 'HTTP 403' },
    });
    expect(waits).toHaveLength(4);
  });

  it.each<[string, Reply]>([
    ['a 403 for another reason', [403, { error: { errors: [{ reason: 'accessNotConfigured' }] } }]],
    ['a missing email', [404, {}]],
    ['a refused token', [401, {}]],
  ])('does not repeat a request after %s', async (_name, gmail) => {
    const { mailbox, waits } = setup({ gmail });
    expect((await mailbox.read(gmailId('a1'))).ok).toBe(false);
    expect(waits).toEqual([]);
  });

  it('returns no ids when nothing matches', async () => {
    const { mailbox } = setup({ gmail: [200, { resultSizeEstimate: 0 }] });
    expect(await mailbox.search(query, 5)).toEqual({ ok: true, value: [] });
  });

  it('reads one message', async () => {
    const { mailbox, calls } = setup({ gmail: [200, gmailResponse({ plain: 'hej' })] });
    expect(await mailbox.read(gmailId('a1'))).toMatchObject({ ok: true, value: { body: 'hej' } });
    expect(calls.at(-1)?.url.pathname).toBe('/gmail/v1/users/me/messages/a1');
  });

  it('reuses the access token until it expires or the login changes', async () => {
    const { mailbox, clock, state, tokenCalls } = setup({});
    await mailbox.search(query, 1);
    await mailbox.search(query, 1);
    expect(tokenCalls()).toBe(1);
    clock.now += 3_600_000;
    await mailbox.search(query, 1);
    expect(tokenCalls()).toBe(2);
    state.login = { refreshToken: 'new' };
    await mailbox.search(query, 1);
    expect(tokenCalls()).toBe(3);
  });

  it('asks for a new access token after Gmail refused one', async () => {
    const { mailbox, tokenCalls } = setup({ busy: [[401, {}]] });
    expect((await mailbox.search(query, 1)).ok).toBe(false);
    expect((await mailbox.search(query, 1)).ok).toBe(true);
    expect(tokenCalls()).toBe(2);
  });

  it('asks for nothing without a login', async () => {
    const { mailbox, calls } = setup({}, null);
    expect(await mailbox.search(query, 1)).toEqual({ ok: false, error: { kind: 'not-logged-in' } });
    expect(calls).toEqual([]);
  });

  it.each<[string, { token?: Reply; gmail?: Reply }]>([
    ['the refresh token is refused', { token: [400, { error: 'invalid_grant' }] }],
    ['Gmail refuses the access token', { gmail: [401, {}] }],
  ])('reports an expired login when %s', async (_name, replies) => {
    const { mailbox } = setup(replies);
    expect(await mailbox.search(query, 1)).toEqual({ ok: false, error: { kind: 'login-expired' } });
  });

  it.each<[string, { token?: Reply; gmail?: Reply }, string]>([
    ['Gmail is down', { gmail: [503, { error: 'SECRET' }] }, 'HTTP 503'],
    ['renewal is down', { token: [500, 'SECRET'] }, 'login renewal gave HTTP 500'],
    [
      'the list has another shape',
      { gmail: [200, { messages: 'SECRET' }] },
      'unexpected search response',
    ],
  ])('names the problem and nothing else when %s', async (_name, replies, detail) => {
    const { mailbox } = setup(replies);
    expect(await mailbox.search(query, 1)).toEqual({
      ok: false,
      error: { kind: 'unavailable', detail },
    });
  });

  it('keeps the query out of a network error', async () => {
    const mailbox = createGmailClient({
      client: { clientId: 'id', clientSecret: 'secret' },
      readLogin: async () => ({ refreshToken: 'r' }),
      fetchFn: async (url) => {
        throw new TypeError(`cannot fetch ${url}`);
      },
    });
    expect(await mailbox.search(query, 1)).toEqual({
      ok: false,
      error: { kind: 'unavailable', detail: 'TypeError' },
    });
  });
});
