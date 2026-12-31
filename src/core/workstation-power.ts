// ─── Workstation power (functional core) ───────────────────────────────────────
//
// Pure decisions for the `/power` command and scripts/workstation-power.ts, which drive the
// AI workstation through its Shelly Plug M Gen3. The machine has no Wake-on-LAN (Wi-Fi
// only), so it is powered on by cutting and restoring AC: the BIOS setting "Restore AC
// Power Loss = Power On" boots it when the plug closes. Consequences this module encodes:
//
//   - A PSU in standby behind a *closed* plug will not boot by closing it again;
//     it needs an off/on cycle. `planOn` therefore reads the draw, not just the relay.
//   - Cutting the relay under a running machine is a hard power loss. `planOff`
//     only does that when the caller forces it, and `decideOff` asks first when the
//     machine is busy or the cut would be hard.
//
// The shell does the I/O (HTTP digest, SSH, sleeping); every choice lives here.

import { z } from 'zod';
import { type Result, assertNever, err, ok } from './types.js';

export { assertNever };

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

/** At or above this draw the GPUs may be busy, so a graceful `off` asks first. */
export const BUSY_WATTS = 400;

export type MachineState = 'de-energised' | 'standby' | 'running';

export const machineState = (r: PlugReading): MachineState => {
  if (!r.relayClosed) return 'de-energised';
  return r.watts < OFF_BELOW_WATTS ? 'standby' : 'running';
};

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

// ─── The /power command ────────────────────────────────────────────────────────

export const POWER_USAGE = 'Usage: /power [status | on | off | off --force]';

export type PowerCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'on' }
  | { readonly kind: 'off'; readonly force: boolean };

export const isPowerCommand = (text: string): boolean => /^\/power(?:\s|$)/i.test(text.trim());

/** Parse a Telegram `/power` message; the usage line is the typed rejection. */
export function parsePowerCommand(text: string): Result<PowerCommand, string> {
  const trimmed = text.trim();
  if (!isPowerCommand(trimmed)) return err(POWER_USAGE);
  const rest = trimmed.slice('/power'.length).trim().toLowerCase();
  const args = rest === '' ? [] : rest.split(/\s+/);
  const [first, second] = args;
  if (first === undefined) return ok({ kind: 'status' });
  if (args.length === 1) {
    if (first === 'status' || first === 'draw' || first === 'watts' || first === 'power') {
      return ok({ kind: 'status' });
    }
    if (first === 'on' || first === 'boot' || first === 'start') return ok({ kind: 'on' });
    if (first === 'off' || first === 'shutdown' || first === 'stop') {
      return ok({ kind: 'off', force: false });
    }
    if (first === 'cut') return ok({ kind: 'off', force: true });
    return err(POWER_USAGE);
  }
  if (args.length === 2 && first === 'off' && (second === '--force' || second === 'force')) {
    return ok({ kind: 'off', force: true });
  }
  return err(POWER_USAGE);
}

// ─── Off confirmation ──────────────────────────────────────────────────────────

export type OffConfirmReason = 'high-draw' | 'hard-cut';

export type OffDecision =
  | { readonly kind: 'proceed'; readonly plan: OffPlan }
  | { readonly kind: 'confirm'; readonly reason: OffConfirmReason; readonly watts: number };

/** Turn an off plan into proceed or ask-first, using the draw and the caller's answer. */
export function decideOff(reading: PlugReading, force: boolean, confirmed: boolean): OffDecision {
  const plan = planOff(reading, force);
  switch (plan.kind) {
    case 'already-off':
      return { kind: 'proceed', plan };
    case 'hard-cut':
      return confirmed
        ? { kind: 'proceed', plan }
        : { kind: 'confirm', reason: 'hard-cut', watts: reading.watts };
    case 'graceful':
      return machineState(reading) === 'running' && reading.watts >= BUSY_WATTS && !confirmed
        ? { kind: 'confirm', reason: 'high-draw', watts: reading.watts }
        : { kind: 'proceed', plan };
    default:
      return assertNever(plan);
  }
}

// ─── Confirmation buttons ──────────────────────────────────────────────────────

export const POWER_CALLBACK_PREFIX = 'power:';

const POWER_TOKEN = /^[A-Za-z0-9_-]{8,32}$/;

export type PowerPress =
  | { readonly kind: 'confirm'; readonly token: string }
  | { readonly kind: 'cancel'; readonly token: string };

export function powerCallbackData(press: PowerPress): string {
  return `${POWER_CALLBACK_PREFIX}${press.kind}:${press.token}`;
}

/** The press of one of these buttons; null for any other button. */
export function parsePowerPress(data: string): PowerPress | null {
  if (!data.startsWith(POWER_CALLBACK_PREFIX)) return null;
  const parts = data.slice(POWER_CALLBACK_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const [action, token] = parts;
  if (token === undefined) return null;
  if (action !== 'confirm' && action !== 'cancel') return null;
  if (!POWER_TOKEN.test(token)) return null;
  return { kind: action, token };
}

// ─── Port ──────────────────────────────────────────────────────────────────────

/** The I/O the workstation power shell needs; the adapter lives in src/infra. */
export type WorkstationPowerPort = Readonly<{
  readPlug: () => Promise<PlugReading>;
  setRelay: (on: boolean) => Promise<void>;
  sshPoweroff: () => Promise<void>;
  pingable: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}>;

// ─── Messages ──────────────────────────────────────────────────────────────────

export const formatStatusMessage = (reading: PlugReading, ping: boolean): string =>
  `Workstation: ${formatReading(reading)} (ping: ${ping ? 'reachable' : 'unreachable'})`;

export function formatConfirmPrompt(reason: OffConfirmReason, watts: number): string {
  switch (reason) {
    case 'high-draw':
      return `Workstation is drawing ${watts.toFixed(0)} W (GPUs may be busy). Shut it down anyway?`;
    case 'hard-cut':
      return `Workstation is running (${watts.toFixed(0)} W). Force-cutting the relay causes hard power loss. Cut power now?`;
    default:
      return assertNever(reason);
  }
}

export function formatBootResult(
  met: boolean,
  reading: PlugReading,
  ping: boolean,
  waitSeconds: number,
): string {
  if (met) {
    return ping
      ? `Drawing ${reading.watts.toFixed(0)} W; answering ping.`
      : `Drawing ${reading.watts.toFixed(0)} W; not answering ping yet (still booting).`;
  }
  return `Powered but still under ${reading.watts.toFixed(1)} W after ${waitSeconds}s: check the machine.`;
}

export function formatShutdownResult(
  met: boolean,
  reading: PlugReading,
  waitSeconds: number,
): string {
  if (met) {
    return `Shut down cleanly (${reading.watts.toFixed(1)} W standby); relay opened.`;
  }
  return `Still drawing ${reading.watts.toFixed(0)} W after ${waitSeconds}s; left the relay closed. Use force cut if it is hung.`;
}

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

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_H0: readonly number[] = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;
const hex32 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
const wordAt = (words: Uint32Array, i: number): number => words[i] ?? 0;

function compress(words: Uint32Array, state: Uint32Array): void {
  let a = wordAt(state, 0);
  let b = wordAt(state, 1);
  let c = wordAt(state, 2);
  let d = wordAt(state, 3);
  let e = wordAt(state, 4);
  let f = wordAt(state, 5);
  let g = wordAt(state, 6);
  let h = wordAt(state, 7);
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + wordAt(words, i)) >>> 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  state[0] = (wordAt(state, 0) + a) >>> 0;
  state[1] = (wordAt(state, 1) + b) >>> 0;
  state[2] = (wordAt(state, 2) + c) >>> 0;
  state[3] = (wordAt(state, 3) + d) >>> 0;
  state[4] = (wordAt(state, 4) + e) >>> 0;
  state[5] = (wordAt(state, 5) + f) >>> 0;
  state[6] = (wordAt(state, 6) + g) >>> 0;
  state[7] = (wordAt(state, 7) + h) >>> 0;
}

/** SHA-256 of a UTF-8 string as lowercase hex (RFC 6234), pure so the core needs no node:crypto. */
const sha256 = (input: string): string => {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  const state = new Uint32Array(SHA256_H0);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const x = wordAt(words, i - 15);
      const y = wordAt(words, i - 2);
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      words[i] = (wordAt(words, i - 16) + s0 + wordAt(words, i - 7) + s1) >>> 0;
    }
    compress(words, state);
  }
  return Array.from(state).map(hex32).join('');
};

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
