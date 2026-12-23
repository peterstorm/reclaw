// ─── Gmail login (OAuth for a desktop app, with PKCE) ─────────────────────────

import { z } from 'zod';
import { type Result, err, ok } from './types.js';

/** The only permission Reclaw asks for: read, never send, change or delete. */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

/** The OAuth app registered with Google; it identifies Reclaw, not the mailbox. */
export type GmailOAuthClient = Readonly<{ clientId: string; clientSecret: string }>;

/** The stored login: lets its holder read the whole mailbox until Google ends it. */
export const gmailLoginSchema = z.object({ refreshToken: z.string().min(1) });
export type GmailLogin = Readonly<z.infer<typeof gmailLoginSchema>>;

type LoginAttempt = Readonly<{
  clientId: string;
  redirectUri: string;
  /** Ties the redirect to this attempt. */
  state: string;
  /** SHA-256 of the PKCE verifier, base64url. */
  codeChallenge: string;
}>;

export function consentUrl({ clientId, redirectUri, state, codeChallenge }: LoginAttempt): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    // Together these make Google return a refresh token on every login.
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/** Google's error code, such as `access_denied`, without anything that could be markup. */
const refusedWith = (code: string): string => `Google refused: ${code.replace(/[^\w ]/g, '')}`;

/** The authorization code in the address Google redirected to, if it belongs to this attempt. */
export function parseLoginRedirect(address: string, state: string): Result<string, string> {
  let params: URLSearchParams;
  try {
    params = new URL(address.trim(), 'http://127.0.0.1').searchParams;
  } catch {
    return err('that is not a web address');
  }
  if (params.get('state') !== state) return err('that address is not from this login attempt');
  const refusal = params.get('error');
  if (refusal !== null) return err(refusedWith(refusal));
  const code = params.get('code');
  return code === null || code === '' ? err('that address has no login code') : ok(code);
}

const refusalSchema = z.object({ error: z.string() });
const grantSchema = z.object({ refresh_token: z.string().min(1), scope: z.string() });

/** Parse Google's answer to a code. A login that can do more than read mail is refused. */
export function parseLoginGrant(raw: unknown): Result<GmailLogin, string> {
  const refusal = refusalSchema.safeParse(raw);
  if (refusal.success) return err(refusedWith(refusal.data.error));
  const parsed = grantSchema.safeParse(raw);
  if (!parsed.success) return err('Google returned no lasting login');
  if (parsed.data.scope !== GMAIL_SCOPE) {
    return err('the login does not have exactly the read-only Gmail permission');
  }
  return ok({ refreshToken: parsed.data.refresh_token });
}
