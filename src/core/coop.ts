// ─── Coop's own answers (functional core) ─────────────────────────────────────
//
// The login, session and receipt list of the Coop app: Kvickly, SuperBrugsen, Brugsen, 365discount.
// There is no public API: these shapes were seen by the author of an open-source client (ADR 0024)
// and can change any day, so what does not fit is an error. A receipt's page is `coop-receipt.ts`.

import { z } from 'zod';
import { MS_PER_DAY } from './credential-health.js';
import { type ListedPurchase, kronerSchema, localDaySchema } from './groceries.js';

// ─── Login ────────────────────────────────────────────────────────────────────

/** Coop's name for its app at the login. It is public and has no secret. */
export const COOP_CLIENT = 'mobile-app';
/** Where a login ends. No such host exists: the app catches it, and a browser shows an error. */
export const COOP_RETURN = 'https://mobile-app/auth-redirect';
const AUTHORIZE = 'https://auth.coopdk.lobyco.net/oauth2/auth';
const LOGIN_HOST = 'idp.coopdk.lobyco.net';

/** Coop's own login page. It asks for the receipts and nothing else that the app may read. */
export const coopLoginUrl = (login: {
  readonly state: string;
  readonly nonce: string;
  /** SHA-256 of the PKCE verifier, base64url. */
  readonly codeChallenge: string;
  /** What the app makes up when it is installed. */
  readonly installation: string;
}): string =>
  `${AUTHORIZE}?${new URLSearchParams({
    response_type: 'code',
    client_id: COOP_CLIENT,
    redirect_uri: COOP_RETURN,
    scope: 'openid offline_access',
    audience: 'https://api.coopdk.lobyco.net/receipts',
    state: login.state,
    nonce: login.nonce,
    code_challenge: login.codeChallenge,
    code_challenge_method: 'S256',
    app_installation_id: login.installation,
    hideHeader: 'true',
  })}`;

/**
 * What an address from the user's browser is good for. Coop's pages hand over to the app twice, for
 * MitID and back, and a browser cannot follow: the next page is named inside the address.
 */
export type CoopStep =
  /** Open this to approve in MitID. */
  | { readonly kind: 'approve'; readonly url: string }
  /** Approved: open this to end the login. */
  | { readonly kind: 'finish'; readonly url: string }
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'unusable'; readonly reason: string };

const unusable = (reason: string): CoopStep => ({ kind: 'unusable', reason });

const readUrl = (raw: string | null): URL | null =>
  raw !== null && URL.canParse(raw) ? new URL(raw) : null;

const isAt = (url: URL, place: string): boolean =>
  `${url.protocol}//${url.host}${url.pathname}` === place;

const readReturn = (state: string, params: URLSearchParams): CoopStep => {
  if (params.get('state') !== state) return unusable('it belongs to an earlier login');
  const code = params.get('code');
  if (code) return { kind: 'code', code };
  // Only a plain error name is repeated: the rest of the address is not for the screen.
  const error = /^[a-z_]{1,40}$/.exec(params.get('error') ?? '')?.[0];
  return unusable(error === undefined ? 'it has no code in it' : `Coop answered ${error}`);
};

const isOwnAuthorize = (state: string, url: URL): boolean =>
  isAt(url, AUTHORIZE) &&
  url.searchParams.get('client_id') === COOP_CLIENT &&
  url.searchParams.get('redirect_uri') === COOP_RETURN &&
  url.searchParams.get('state') === state &&
  url.searchParams.has('login_verifier');

/**
 * Read an address the user copied, in the login of `state`. Only pages of Coop's own login come out
 * as a next page to open. A step may be missing: a browser that is still logged in skips some.
 */
export const readCoopAddress = (state: string, pasted: string): CoopStep => {
  // An address copied from a terminal or a mail may carry line breaks.
  const address = readUrl(pasted.replace(/\s/g, ''));
  if (address === null) return unusable('it is not an address');
  if (isAt(address, COOP_RETURN)) return readReturn(state, address.searchParams);

  const handover =
    address.host === LOGIN_HOST ? readUrl(address.searchParams.get('redirect_url')) : address;
  if (handover !== null && isAt(handover, 'https://app.coop.dk/mitid-authentication')) {
    const next = readUrl(handover.searchParams.get('url'));
    return next?.protocol === 'https:' && next.host === LOGIN_HOST
      ? { kind: 'approve', url: next.href }
      : unusable('the MitID page in it is not one of Coop');
  }
  if (handover !== null && isAt(handover, 'coop-member://callback/mitid-result')) {
    const next = readUrl(handover.searchParams.get('returnUrl'));
    return next !== null && isOwnAuthorize(state, next)
      ? { kind: 'finish', url: next.href }
      : unusable('it belongs to an earlier login');
  }
  return unusable('it is not one of the pages to copy');
};

// ─── Session ──────────────────────────────────────────────────────────────────

export const coopTokensSchema = z.object({
  access_token: z.string().min(1),
  /** Seconds. A week, for both tokens. */
  expires_in: z.number().positive().finite(),
  /** A renewal may leave it out, and then the old one stays. */
  refresh_token: z.string().min(1).nullish(),
});

/** What the token service says of a code or refresh token that is used, revoked or too old. */
export const coopRefusalSchema = z.object({ error: z.enum(['invalid_grant', 'token_inactive']) });

const sessionSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** When the access token ends, in milliseconds. */
  expiresAt: z.number().finite(),
});
/**
 * Both tokens, unlike Netto's session: the access token is good for a week, so a renewal that is
 * refused today costs nothing yet.
 */
export type CoopSession = Readonly<z.output<typeof sessionSchema>>;

export const formatCoopSession = (session: CoopSession): string => JSON.stringify(session);

/** Null when the text holds no session. */
export const parseCoopSession = (stored: string): CoopSession | null => {
  try {
    const parsed = sessionSchema.safeParse(JSON.parse(stored));
    // unread-failure: as below, and the issues would name nothing the user can mend
    return parsed.success ? parsed.data : null;
  } catch {
    // unread-failure: a session that is no JSON is no session, and the answer to both is a login
    return null;
  }
};

/**
 * A session with more than this left of its week is fresh, so for its first half day. The daily sync
 * then renews every day, and a sync right after a login does not.
 */
const FRESH_FOR_MS = 6.5 * MS_PER_DAY;

export const coopSessionState = (
  { expiresAt }: CoopSession,
  now: Date,
): 'fresh' | 'renewable' | 'expired' => {
  const left = expiresAt - now.getTime();
  if (left <= 0) return 'expired';
  return left > FRESH_FOR_MS ? 'fresh' : 'renewable';
};

// ─── Receipt list ─────────────────────────────────────────────────────────────

const listedSchema = z
  .object({
    /** Becomes part of an address. */
    receiptId: z.string().regex(/^[\w-]{1,64}$/),
    // Danish local time, although it ends in Z.
    localPurchaseTimestamp: localDaySchema,
    totalAmount: z.object({ value: kronerSchema, currency: z.literal('DKK') }),
  })
  .transform(
    ({ receiptId, localPurchaseTimestamp, totalAmount }): ListedPurchase => ({
      id: receiptId,
      date: localPurchaseTimestamp,
      hundredths: totalAmount.value,
      charged: true,
      linesAt: receiptId,
    }),
  );

/** One page of the list, newest first. The last has no cursor. */
export const coopReceiptsSchema = z.object({
  receipts: z.array(listedSchema),
  nextCursor: z.string().nullish(),
});
