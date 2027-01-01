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
  // unread-failure: a broken auth file has no usable provider login, reported below.
  const login = PiLoginSchema.safeParse(file.success ? file.data[provider] : undefined);
  if (!login.success) return unusable(`no usable "${provider}" login in ~/.pi/agent/auth.json`);
  if (login.data.type === 'api_key') return ok({ [provider]: login.data });
  return login.data.expires - now <= RENEWAL_WINDOW_MS
    ? err({ kind: 'expiring' })
    : ok({ [provider]: { ...login.data, refresh: '' } });
}

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/;

/** RFC3339 to epoch milliseconds, truncating fractional seconds to milliseconds. */
function parseRfc3339(raw: string): number | null {
  const match = RFC3339.exec(raw);
  if (match === null) return null;
  const [
    ,
    yearRaw = '',
    monthRaw = '',
    dayRaw = '',
    hourRaw = '',
    minuteRaw = '',
    secondRaw = '',
    fraction = '',
    zone = '',
  ] = match;
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const second = Number(secondRaw);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  // setUTCFullYear handles years below 100 that Date.UTC would turn into 19xx.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, Number(fraction.slice(0, 3).padEnd(3, '0')));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    return null;
  let offsetMinutes = 0;
  if (zone !== 'Z' && zone !== 'z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMins = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }
  return date.getTime() - offsetMinutes * 60_000;
}

const AgyTokenSchema = z
  .object({
    access_token: z.string().min(1),
    expiry: z.string().min(1),
    token_type: z.string().optional(),
    refresh_token: z.string().optional(),
  })
  .passthrough();

const AgyAuthFileSchema = z.object({ token: AgyTokenSchema }).passthrough();

const AGY_LOGIN_PATH = '~/.gemini/antigravity-cli/antigravity-oauth-token-unified';

/** agy's unified token file without its refresh token, which would outlive the run. */
export function agyAuthFile(
  raw: unknown,
  now: number,
): Result<Readonly<Record<string, unknown>>, LoginError> {
  const parsed = AgyAuthFileSchema.safeParse(raw);
  if (!parsed.success) return unusable(`no usable agy login in ${AGY_LOGIN_PATH}`);
  const expiresAt = parseRfc3339(parsed.data.token.expiry);
  if (expiresAt === null) return unusable(`agy login in ${AGY_LOGIN_PATH} has an invalid expiry`);
  if (expiresAt - now <= RENEWAL_WINDOW_MS) return err({ kind: 'expiring' });
  const token = Object.fromEntries(
    Object.entries(parsed.data.token).filter(([key]) => key !== 'refresh_token'),
  );
  return ok({ ...parsed.data, token });
}
