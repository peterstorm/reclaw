// ─── Agent Logins for Sandboxed Runs ──────────────────────────────────────────
//
// A sandboxed run calls its model, so it needs a login. It gets the short-lived access token
// only: a refresh token would outlive the run in the hands of whoever stole it, and would let
// the run rotate the host's own login away.

import { z } from 'zod';
import { type Result, err, ok } from './types.js';

/**
 * Both CLIs renew a token in its last minutes. One that close to its end is renewed on the host
 * first; one with more life left cannot be renewed early and is used as it is.
 */
export const RENEWAL_WINDOW_MS = 5 * 60 * 1000;

export type LoginError =
  | { readonly kind: 'expiring' }
  | { readonly kind: 'unusable'; readonly detail: string };

const unusable = (detail: string): Result<never, LoginError> => err({ kind: 'unusable', detail });

const ClaudeCredentialsSchema = z.object({
  claudeAiOauth: z.object({ accessToken: z.string().min(1), expiresAt: z.number() }),
});

/** The access token in Claude's `.credentials.json`. */
export function claudeAccessToken(raw: unknown, now: number): Result<string, LoginError> {
  const parsed = ClaudeCredentialsSchema.safeParse(raw);
  if (!parsed.success) return unusable('no Claude login in ~/.claude/.credentials.json');
  const { accessToken, expiresAt } = parsed.data.claudeAiOauth;
  return expiresAt - now <= RENEWAL_WINDOW_MS ? err({ kind: 'expiring' }) : ok(accessToken);
}

const PiAuthFileSchema = z.record(z.string(), z.unknown());
const PiLoginSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('oauth'), expires: z.number() }).passthrough(),
  z.object({ type: z.literal('api_key') }).passthrough(),
]);

/** Pi's `auth.json` cut down to one provider, without its refresh token. */
export function piAuthFile(
  raw: unknown,
  provider: string,
  now: number,
): Result<Readonly<Record<string, unknown>>, LoginError> {
  const file = PiAuthFileSchema.safeParse(raw);
  const login = PiLoginSchema.safeParse(file.success ? file.data[provider] : undefined);
  if (!login.success) return unusable(`no usable "${provider}" login in ~/.pi/agent/auth.json`);
  if (login.data.type === 'api_key') return ok({ [provider]: login.data });
  return login.data.expires - now <= RENEWAL_WINDOW_MS
    ? err({ kind: 'expiring' })
    : ok({ [provider]: { ...login.data, refresh: '' } });
}
