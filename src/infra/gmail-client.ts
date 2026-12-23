// ─── Gmail (read-only HTTP adapter) ───────────────────────────────────────────
//
// The only code that talks to Gmail. It can search and read; no other call exists. Failures carry
// a status or an error name, never a response body, a query or a token.

import { z } from 'zod';
import type { GmailLogin, GmailOAuthClient } from '../core/gmail-login.js';
import { gmailIdSchema, parseGmailMessage } from '../core/mail-message.js';
import type { Mailbox, MailboxFailure } from '../core/mailbox.js';
import { type Result, err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const REQUEST_TIMEOUT_MS = 20_000;
/** Renew this long before Google's own expiry. */
const EXPIRY_MARGIN_MS = 60_000;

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
const listSchema = z.object({ messages: z.array(z.object({ id: gmailIdSchema })).optional() });

type AccessToken = Readonly<{ value: string; expiresAt: number; refreshToken: string }>;

type GmailClientDeps = Readonly<{
  client: GmailOAuthClient;
  /** Read on every use, so a new login works without a restart. */
  readLogin: () => Promise<GmailLogin | null>;
  fetchFn?: HttpFetch;
  now?: () => number;
}>;

export function createGmailClient({
  client,
  readLogin,
  fetchFn = fetch,
  now = Date.now,
}: GmailClientDeps): Mailbox {
  let cached: AccessToken | null = null;

  async function accessToken(): Promise<Result<string, MailboxFailure>> {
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

  async function get(path: string): Promise<Result<unknown, MailboxFailure>> {
    const token = await accessToken();
    if (!token.ok) return token;
    const reply = await request(fetchFn, `${API}${path}`, {
      headers: { Authorization: `Bearer ${token.value}` },
    });
    if (!reply.ok) return reply;
    if (reply.value.status === 401) {
      cached = null;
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
