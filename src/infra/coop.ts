// ─── Coop adapter ─────────────────────────────────────────────────────────────
//
// Reads the user's own receipts from the service behind the Coop app (ADR 0024). It only ever
// reads; the POSTs are the login and its renewal.

import { createHash, randomBytes } from 'node:crypto';
import { parseCoopReceipt } from '../core/coop-receipt.js';
import {
  COOP_CLIENT,
  COOP_RETURN,
  type CoopSession,
  type CoopStep,
  coopLoginUrl,
  coopReceiptsSchema,
  coopRefusalSchema,
  coopSessionState,
  coopTokensSchema,
  formatCoopSession,
  parseCoopSession,
  readCoopAddress,
} from '../core/coop.js';
import { type ListedPurchase, type StoreError, parseAnswer } from '../core/groceries.js';
import type { StoreGateway } from '../core/grocery-ports.js';
import { type Result, err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';
import { requestStore, storePause } from './store-request.js';

const TOKEN_SERVICE = 'https://auth.coopdk.lobyco.net/oauth2/token';
const RECEIPT_SERVICE =
  'https://api.coopdk.lobyco.net/receipt-integration/coopdk/mobile-app/v1/receipt';

type Clock = () => Date;
const systemClock: Clock = () => new Date();

const requestSession = async (
  fetch: HttpFetch,
  now: Clock,
  grant: Readonly<Record<string, string>>,
): Promise<Result<CoopSession, StoreError>> => {
  // Counted from before the request: better a little short than too long.
  const asked = now().getTime();
  const answer = await requestStore(fetch, TOKEN_SERVICE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...grant, client_id: COOP_CLIENT }).toString(),
  });
  if (!answer.ok) return answer;
  const { status, body } = answer.value;
  if ([400, 401].includes(status) && coopRefusalSchema.safeParse(body).success) {
    return err({ kind: 'login-ended' });
  }
  if (status !== 200) return err({ kind: 'refused', status });
  const tokens = parseAnswer('the login', coopTokensSchema, body);
  if (!tokens.ok) return tokens;
  const { access_token, expires_in, refresh_token } = tokens.value;
  const refreshToken = refresh_token ?? grant.refresh_token;
  return refreshToken === undefined
    ? err({ kind: 'unreadable', what: 'the login', issues: ['no refresh_token'] })
    : ok({ accessToken: access_token, refreshToken, expiresAt: asked + expires_in * 1000 });
};

export type CoopLoginStep =
  | Exclude<CoopStep, { readonly kind: 'code' }>
  | { readonly kind: 'done'; readonly session: string };

/**
 * A login in the user's own browser, which Coop spreads over a few pages. `follow` takes the address
 * of the page the browser is at and says what to open next, until it gives the session. Nobody else
 * can use the code in the last address: that takes the verifier, which stays in here.
 */
export const startCoopLogin = (fetch: HttpFetch, now: Clock = systemClock) => {
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(12).toString('hex');
  return {
    url: coopLoginUrl({
      state,
      nonce: randomBytes(16).toString('hex'),
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      installation: randomBytes(11).toString('hex'),
    }),
    follow: async (address: string): Promise<Result<CoopLoginStep, StoreError>> => {
      const step = readCoopAddress(state, address);
      if (step.kind !== 'code') return ok(step);
      const session = await requestSession(fetch, now, {
        grant_type: 'authorization_code',
        code: step.code,
        code_verifier: verifier,
        redirect_uri: COOP_RETURN,
      });
      if (session.ok) return ok({ kind: 'done', session: formatCoopSession(session.value) });
      return session.error.kind === 'login-ended' ? err({ kind: 'wrong-login' }) : session;
    },
  };
};

export const coopGateway = (
  fetch: HttpFetch,
  stored: string,
  renewed: (session: string) => void,
  { now, pause }: { readonly now: Clock; readonly pause: () => Promise<void> } = {
    now: systemClock,
    pause: storePause,
  },
): StoreGateway => {
  /**
   * The login has ended only when its week is over and no new one is given. Until then a refused
   * renewal is tried again at the next visit: Coop is known to refuse a good token now and then.
   */
  const openSession = async (): Promise<Result<CoopSession, StoreError>> => {
    const session = parseCoopSession(stored);
    if (session === null) return err({ kind: 'login-ended' });
    const state = coopSessionState(session, now());
    if (state === 'fresh') return ok(session);
    const next = await requestSession(fetch, now, {
      grant_type: 'refresh_token',
      refresh_token: session.refreshToken,
    });
    if (next.ok) renewed(formatCoopSession(next.value));
    return next.ok || state === 'expired' ? next : ok(session);
  };

  let visit: ReturnType<typeof openSession> | null = null;
  const read = async (path: string, accept: string) => {
    visit ??= openSession();
    const session = await visit;
    if (!session.ok) return session;
    const answer = await requestStore(fetch, `${RECEIPT_SERVICE}/${path}`, {
      headers: { Accept: accept, Authorization: `Bearer ${session.value.accessToken}` },
    });
    if (!answer.ok || answer.value.status === 200) return answer;
    return err({ kind: 'refused', status: answer.value.status } as const);
  };

  return {
    purchases: async () => {
      const found = new Map<string, ListedPurchase>();
      let cursor: string | null = null;
      for (;;) {
        const query: URLSearchParams = new URLSearchParams({
          limit: '25',
          ...(cursor === null ? {} : { cursor }),
        });
        const answer = await read(`list?${query}`, 'application/json');
        if (!answer.ok) return answer;
        const page = parseAnswer('the receipt list', coopReceiptsSchema, answer.value.body);
        if (!page.ok) return page;
        const before = found.size;
        for (const purchase of page.value.receipts) found.set(purchase.id, purchase);
        cursor = page.value.nextCursor || null;
        // A page with nothing new would go on for ever.
        if (cursor === null || found.size === before) return ok([...found.values()]);
        await pause();
      }
    },
    receipt: async ({ id, date, linesAt }) => {
      const answer = await read(linesAt, 'text/html,*/*;q=0.8');
      if (!answer.ok) return answer;
      const receipt = parseCoopReceipt(id, answer.value.text);
      return receipt.ok ? ok({ store: 'coop', id, date, ...receipt.value }) : receipt;
    },
  };
};
