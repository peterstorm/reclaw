// ─── Gmail (read-only HTTP adapter) ───────────────────────────────────────────
//
// The only code that talks to Gmail. It can search and read; no other call exists. Failures carry
// a status or an error name, never a response body, a query or a token.

import { z } from 'zod';
import type { GmailLogin, GmailOAuthClient } from '../core/gmail-login.js';
import { parseGmailMessage } from '../core/mail-message.js';
import { type Mailbox, type MailboxFailure, gmailIdSchema } from '../core/mailbox.js';
import { type Result, err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const REQUEST_TIMEOUT_MS = 20_000;
/** Renew this long before Google's own expiry. */
const EXPIRY_MARGIN_MS = 60_000;
/** Waits before each new attempt when Gmail is busy or limits the request rate. */
const RETRY_WAITS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000];

type HttpReply = Readonly<{ status: number; body: unknown }>;

const unavailable = (detail: string): Result<never, MailboxFailure> =>
  err({ kind: 'unavailable', detail });

async function request(
  fetchFn: HttpFetch,
  url: string,
  init: RequestInit,
): Promise<Result<HttpReply, MailboxFailure>> {
  try {
    const response = await fetchFn(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body: unknown = await response.json().catch(() => null);
    return ok({ status: response.status, body });
  } catch (thrown) {
    return unavailable(thrown instanceof Error ? thrown.name : 'network error');
  }
}

/** POST to Google's token endpoint: a login code or a refresh token in, tokens out. */
export function requestGmailToken(
  fetchFn: HttpFetch,
  client: GmailOAuthClient,
  grant: Readonly<Record<string, string>>,
): Promise<Result<HttpReply, MailboxFailure>> {
  return request(fetchFn, TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...grant,
    }).toString(),
  });
}

const accessTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const refusalSchema = z.object({ error: z.string() });
const rateLimitSchema = z.object({
  error: z.object({
    errors: z
      .array(z.object({ reason: z.string() }))
      .refine((errors) =>
        errors.some(({ reason }) => /^(?:user)?rateLimitExceeded$/i.test(reason)),
      ),
  }),
});

/** Whether the same request may work in a moment. Gmail also reports its rate limit as a 403. */
const isTemporary = ({ status, body }: HttpReply): boolean =>
  status === 429 || status >= 500 || (status === 403 && rateLimitSchema.safeParse(body).success);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const listSchema = z.object({ messages: z.array(z.object({ id: gmailIdSchema })).optional() });

type AccessToken = Readonly<{ value: string; expiresAt: number; refreshToken: string }>;

type GmailClientDeps = Readonly<{
  client: GmailOAuthClient;
  /** Read on every use, so a new login works without a restart. */
  readLogin: () => Promise<GmailLogin | null>;
  fetchFn?: HttpFetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}>;

type AccessTokens = Readonly<{
  current: () => Promise<Result<string, MailboxFailure>>;
  /** Drop the kept token: Gmail refused it. */
  forget: () => void;
}>;

/** Access tokens for the stored login, each kept until shortly before it expires. */
function createAccessTokens({
  client,
  readLogin,
  fetchFn,
  now,
}: Required<Omit<GmailClientDeps, 'wait'>>): AccessTokens {
  let cached: AccessToken | null = null;

  async function current(): Promise<Result<string, MailboxFailure>> {
    const login = await readLogin();
    if (login === null) return err({ kind: 'not-logged-in' });
    const { refreshToken } = login;
    if (cached?.refreshToken === refreshToken && cached.expiresAt > now()) return ok(cached.value);

    const reply = await requestGmailToken(fetchFn, client, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    if (!reply.ok) return reply;
    const { status, body } = reply.value;
    if (refusalSchema.safeParse(body).data?.error === 'invalid_grant') {
      return err({ kind: 'login-expired' });
    }
    const token = accessTokenSchema.safeParse(body);
    if (status !== 200 || !token.success) return unavailable(`login renewal gave HTTP ${status}`);
    cached = {
      value: token.data.access_token,
      expiresAt: now() + token.data.expires_in * 1000 - EXPIRY_MARGIN_MS,
      refreshToken,
    };
    return ok(cached.value);
  }

  return {
    current,
    forget: () => {
      cached = null;
    },
  };
}

export function createGmailClient({
  client,
  readLogin,
  fetchFn = fetch,
  now = Date.now,
  wait = sleep,
}: GmailClientDeps): Mailbox {
  const accessTokens = createAccessTokens({ client, readLogin, fetchFn, now });

  /** GET, tried again while the failure is temporary. Reading changes nothing, so that is safe. */
  async function requestGmail(
    path: string,
    token: string,
  ): Promise<Result<HttpReply, MailboxFailure>> {
    const attempt = () =>
      request(fetchFn, `${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    let reply = await attempt();
    for (const ms of RETRY_WAITS_MS) {
      if (!reply.ok || !isTemporary(reply.value)) return reply;
      await wait(ms);
      reply = await attempt();
    }
    return reply;
  }

  async function get(path: string): Promise<Result<unknown, MailboxFailure>> {
    const token = await accessTokens.current();
    if (!token.ok) return token;
    const reply = await requestGmail(path, token.value);
    if (!reply.ok) return reply;
    if (reply.value.status === 401) {
      accessTokens.forget();
      return err({ kind: 'login-expired' });
    }
    return reply.value.status === 200
      ? ok(reply.value.body)
      : unavailable(`HTTP ${reply.value.status}`);
  }

  return {
    search: async (query, limit) => {
      const params = new URLSearchParams({ q: query, maxResults: String(limit) });
      const reply = await get(`?${params}`);
      if (!reply.ok) return reply;
      const list = listSchema.safeParse(reply.value);
      return list.success
        ? ok((list.data.messages ?? []).map(({ id }) => id).slice(0, limit))
        : unavailable('unexpected search response');
    },
    read: async (id) => {
      const reply = await get(`/${id}?format=full`);
      if (!reply.ok) return reply;
      const message = parseGmailMessage(reply.value);
      return message.ok ? message : unavailable(message.error);
    },
  };
}
