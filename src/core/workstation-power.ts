// ─── Workstation power (functional core) ───────────────────────────────────────
//
// Pure decisions for scripts/workstation-power.ts, which drives the AI workstation
// through its Shelly Plug M Gen3. The machine has no Wake-on-LAN (Wi-Fi only), so
// it is powered on by cutting and restoring AC: the BIOS setting "Restore AC Power
// Loss = Power On" boots it when the plug closes. Consequences this module encodes:
//
//   - A PSU in standby behind a *closed* plug will not boot by closing it again;
//     it needs an off/on cycle. `planOn` therefore reads the draw, not just the relay.
//   - Cutting the relay under a running machine is a hard power loss. `planOff`
//     only does that when the caller forces it.
//
// The shell does the I/O (HTTP digest, SSH, sleeping); every choice lives here.

import { createHash } from 'node:crypto';
import { z } from 'zod';

type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };
const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export const assertNever = (x: never): never => {
  throw new Error(`unreachable: ${JSON.stringify(x)}`);
};

// ─── Plug status (parsed at the boundary) ──────────────────────────────────────

const switchStatusSchema = z.object({
  output: z.boolean(),
  apower: z.number().nonnegative(),
  voltage: z.number().nonnegative(),
  current: z.number().nonnegative(),
  aenergy: z.object({ total: z.number().nonnegative() }),
});

export type PlugReading = Readonly<{
  relayClosed: boolean;
  watts: number;
  volts: number;
  amps: number;
  /** Lifetime energy through the plug, Wh. */
  totalWh: number;
}>;

export type StatusParseError = {
  readonly kind: 'invalid-status';
  readonly issues: readonly string[];
};

/** Shelly `Switch.GetStatus` reply → the reading this module reasons about. */
export const parsePlugReading = (raw: unknown): Result<PlugReading, StatusParseError> => {
  const parsed = switchStatusSchema.safeParse(raw);
  return parsed.success
    ? ok({
        relayClosed: parsed.data.output,
        watts: parsed.data.apower,
        volts: parsed.data.voltage,
        amps: parsed.data.current,
        totalWh: parsed.data.aenergy.total,
      })
    : err({
        kind: 'invalid-status',
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
};

// ─── What the draw says the machine is doing ───────────────────────────────────

/** Below this the machine is off: measured 0 W relay open, ~2.5 W PSU standby. */
export const OFF_BELOW_WATTS = 10;

export type MachineState = 'de-energised' | 'standby' | 'running';

export const machineState = (r: PlugReading): MachineState =>
  !r.relayClosed ? 'de-energised' : r.watts < OFF_BELOW_WATTS ? 'standby' : 'running';

// ─── Plans ─────────────────────────────────────────────────────────────────────

export type OnPlan =
  | { readonly kind: 'already-running'; readonly watts: number }
  | { readonly kind: 'close-relay' }
  | { readonly kind: 'cycle-relay' };

/** De-energised: closing the relay is enough. Standby: AC never dropped, so cycle. */
export const planOn = (r: PlugReading): OnPlan => {
  const state = machineState(r);
  switch (state) {
    case 'running':
      return { kind: 'already-running', watts: r.watts };
    case 'de-energised':
      return { kind: 'close-relay' };
    case 'standby':
      return { kind: 'cycle-relay' };
    default:
      return assertNever(state);
  }
};

export type OffPlan =
  | { readonly kind: 'already-off' }
  | { readonly kind: 'graceful' }
  | { readonly kind: 'hard-cut' };

/** Running: ask the OS to shut down, then open the relay. A hard cut needs `force`. */
export const planOff = (r: PlugReading, force: boolean): OffPlan => {
  const state = machineState(r);
  switch (state) {
    case 'de-energised':
      return { kind: 'already-off' };
    case 'standby':
      return { kind: 'graceful' }; // nothing to shut down; just de-energise
    case 'running':
      return force ? { kind: 'hard-cut' } : { kind: 'graceful' };
    default:
      return assertNever(state);
  }
};

export const formatReading = (r: PlugReading): string =>
  `${r.watts.toFixed(1)} W (${r.amps.toFixed(2)} A @ ${r.volts.toFixed(0)} V) — ${machineState(r)}`;

// ─── HTTP Digest (RFC 7616, SHA-256), as the Shelly plug speaks it ─────────────

export type DigestChallenge = Readonly<{
  realm: string;
  nonce: string;
  qop: string;
  algorithm: string;
}>;

export const parseDigestChallenge = (
  header: string,
): Result<DigestChallenge, { readonly kind: 'bad-challenge' }> => {
  if (!header.toLowerCase().startsWith('digest ')) return err({ kind: 'bad-challenge' });
  const fields = new Map<string, string>();
  for (const m of header.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)) {
    fields.set((m[1] ?? '').toLowerCase(), m[2] ?? m[3] ?? '');
  }
  const realm = fields.get('realm');
  const nonce = fields.get('nonce');
  const algorithm = (fields.get('algorithm') ?? 'MD5').toUpperCase();
  const qop = (fields.get('qop') ?? 'auth').split(',')[0]?.trim() ?? 'auth';
  return realm !== undefined && nonce !== undefined && algorithm === 'SHA-256' && qop === 'auth'
    ? ok({ realm, nonce, qop, algorithm })
    : err({ kind: 'bad-challenge' });
};

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export const digestAuthorization = (
  c: DigestChallenge,
  creds: Readonly<{ user: string; password: string }>,
  method: string,
  uri: string,
  cnonce: string,
  nc = 1,
): string => {
  const ncHex = nc.toString(16).padStart(8, '0');
  const ha1 = sha256(`${creds.user}:${c.realm}:${creds.password}`);
  const ha2 = sha256(`${method}:${uri}`);
  const response = sha256(`${ha1}:${c.nonce}:${ncHex}:${cnonce}:${c.qop}:${ha2}`);
  return (
    `Digest username="${creds.user}", realm="${c.realm}", nonce="${c.nonce}", uri="${uri}", ` +
    `algorithm=SHA-256, qop=${c.qop}, nc=${ncHex}, cnonce="${cnonce}", response="${response}"`
  );
};
