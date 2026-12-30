// ─── Netto+ adapter ───────────────────────────────────────────────────────────
//
// Reads the user's own receipts from the service behind the Netto+ app (ADR 0023). It only ever
// reads; the POSTs are the login and its renewal.

import { createHash, randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { type StoreError, parseAnswer } from '../core/groceries.js';
import type { StoreGateway } from '../core/grocery-ports.js';
import {
  NETTO_CLIENT,
  type NettoTokens,
  expiredSchema,
  invalidGrantSchema,
  nettoLinesSchema,
  nettoLoginUrl,
  nettoReceiptsSchema,
  nettoTokensSchema,
  parseNettoReturn,
} from '../core/netto.js';
import { type Result, err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';
import { requestStore } from './store-request.js';

const TOKEN_SERVICE = 'https://idp.dsgapps.dk/token';
const RECEIPT_SERVICE = 'https://p-club.dsgapps.dk/api/cp/receipt';
/** Netto, among the chains that share the service. */
const TENANT = 'TID-2Y7JRG';

const requestTokens = async (
  fetch: HttpFetch,
  grant: Readonly<Record<string, string>>,
): Promise<Result<NettoTokens, StoreError>> => {
  const answer = await requestStore(fetch, TOKEN_SERVICE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...grant, client_id: NETTO_CLIENT }).toString(),
  });
  if (!answer.ok) return answer;
  const { status, body } = answer.value;
  if (status === 400 && invalidGrantSchema.safeParse(body).success) {
    return err({ kind: 'login-ended' });
  }
  if (status !== 200) return err({ kind: 'refused', status });
  return parseAnswer('the login', nettoTokensSchema, body);
};

/**
 * A login in the user's own browser. `finish` takes the address that it ended on and gives the
 * session. Nobody else can use the code in it: that takes the verifier, which stays in here.
 */
export const startNettoLogin = (fetch: HttpFetch, email: string) => {
  const verifier = randomBytes(48).toString('base64url');
  return {
    url: nettoLoginUrl({
      email,
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      nonce: randomBytes(16).toString('base64url'),
    }),
    finish: async (address: string): Promise<Result<string, StoreError>> => {
      const code = parseNettoReturn(address);
      if (!code.ok) return code;
      const tokens = await requestTokens(fetch, {
        grant_type: 'authorization_code',
        code: code.value,
        code_verifier: verifier,
      });
      if (tokens.ok) return ok(tokens.value.refresh_token);
      return tokens.error.kind === 'login-ended' ? err({ kind: 'wrong-login' }) : tokens;
    },
  };
};

/** The session is the refresh token alone: a visit starts with a renewal. */
export const nettoGateway = (
  fetch: HttpFetch,
  session: string,
  renewed: (session: string) => void,
): StoreGateway => {
  let refreshToken = session;
  let current: NettoTokens | null = null;

  const renew = async (): Promise<Result<NettoTokens, StoreError>> => {
    const tokens = await requestTokens(fetch, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    if (tokens.ok) {
      current = tokens.value;
      refreshToken = tokens.value.refresh_token;
      renewed(refreshToken);
    }
    return tokens;
  };

  const ask = (path: string, tokens: NettoTokens) =>
    requestStore(fetch, `${RECEIPT_SERVICE}${path}`, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'x-id_token': `Bearer ${tokens.id_token}`,
        'X-tenantAlias': TENANT,
      },
    });

  const call = async <S extends z.ZodTypeAny>(
    what: string,
    schema: S,
    path: string,
  ): Promise<Result<z.output<S>, StoreError>> => {
    const tokens = current === null ? await renew() : ok(current);
    if (!tokens.ok) return tokens;
    let answer = await ask(path, tokens.value);
    if (!answer.ok) return answer;
    // A first sync of years can outlast an access token.
    if (answer.value.status === 401 || expiredSchema.safeParse(answer.value.body).success) {
      const again = await renew();
      if (!again.ok) return again;
      answer = await ask(path, again.value);
      if (!answer.ok) return answer;
    }
    const { status, body } = answer.value;
    // Also a second 401: the login was good a moment ago, so a new one would not help.
    return status === 200 ? parseAnswer(what, schema, body) : err({ kind: 'refused', status });
  };

  return {
    purchases: () => call('the receipt list', nettoReceiptsSchema, ''),
    receipt: async ({ id, date, hundredths, linesAt }) => {
      const lines = await call(`receipt ${id}`, nettoLinesSchema, `/details?${linesAt}`);
      return lines.ok ? ok({ store: 'netto', id, date, hundredths, lines: lines.value }) : lines;
    },
  };
};
