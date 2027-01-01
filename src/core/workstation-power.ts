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
// The shell does the I/O: the Shelly HTTP adapter in src/infra/workstation-power.ts and the
// hardware choreography in src/orchestration/workstation-power.ts. Every choice lives here.

import { z } from 'zod';
import {
  formatAbsoluteTime,
  formatDuration,
  parseAbsoluteTime,
  parseDuration,
} from './reminder.js';
import { type Result, assertNever, err, ok } from './types.js';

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
  /** Relay open: nothing to do. */
  | { readonly kind: 'already-off' }
  /** Standby: no OS running, just open the relay. */
  | { readonly kind: 'open-relay' }
  /** Running, not force: SSH poweroff, wait for the draw to drop, open the relay. */
  | { readonly kind: 'graceful' }
  /** Running, force: open the relay immediately. */
  | { readonly kind: 'hard-cut' };

/** De-energised: nothing to do. Standby: open the relay. Running: graceful, or hard cut with force. */
export const planOff = (r: PlugReading, force: boolean): OffPlan => {
  const state = machineState(r);
  switch (state) {
    case 'de-energised':
      return { kind: 'already-off' };
    case 'standby':
      return { kind: 'open-relay' };
    case 'running':
      return force ? { kind: 'hard-cut' } : { kind: 'graceful' };
    default:
      return assertNever(state);
  }
};

export const formatReading = (r: PlugReading): string =>
  `${r.watts.toFixed(1)} W (${r.amps.toFixed(2)} A @ ${r.volts.toFixed(0)} V) — ${machineState(r)}`;

// ─── The /power command ────────────────────────────────────────────────────────

export const POWER_USAGE =
  'Usage: /power [status | on | off | off --force | off in <30m|2h|1h30m> [--force] | off at <23:30|11pm> [--force] | schedule | cancel]';

/** Longest wait a scheduled shutdown accepts; far below setTimeout's 24.8-day limit. */
export const MAX_SCHEDULE_MS = 7 * 86_400_000;
export const ALREADY_OFF_MESSAGE = 'Already off (relay open).';
export const formatAlreadyRunning = (watts: number): string =>
  `Already running (${watts.toFixed(0)} W). Nothing to do.`;

const POWER_COMMAND_RE = /^\/power(?:\s|$)/i;

/** Whether a Telegram message addresses the `/power` command at a command boundary. */
export const isPowerCommand = (text: string): boolean => POWER_COMMAND_RE.test(text.trim());

export type PowerCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'on' }
  | { readonly kind: 'off'; readonly force: boolean }
  | { readonly kind: 'schedule-off'; readonly delayMs: number; readonly force: boolean }
  | { readonly kind: 'schedule-show' }
  | { readonly kind: 'schedule-cancel' };

export type PowerCommandError =
  | { readonly kind: 'invalid-command' }
  | { readonly kind: 'invalid-schedule'; readonly reason: string };

/**
 * Parse a Telegram `/power` message. With no argument it means `status`.
 *
 * Accepted arguments, case-insensitively:
 *   - `status`, `draw`, `watts`, `power` — read the plug and ping the machine
 *   - `on`, `boot`, `start` — boot the machine
 *   - `off`, `shutdown`, `stop` — graceful shutdown
 *   - `off --force`, `off force`, `cut` — forced hard cut
 *   - `off in 2h30m`, `off at 23:30` — graceful shutdown later; when it fires it asks first if the
 *     machine is busy. With `--force`/`force` at the end it shuts down without asking.
 *   - `schedule` — show the pending shutdown; `cancel` — drop it
 */
const SINGLE_ARG_COMMANDS: ReadonlyMap<string, PowerCommand> = new Map([
  ['status', { kind: 'status' }],
  ['draw', { kind: 'status' }],
  ['watts', { kind: 'status' }],
  ['power', { kind: 'status' }],
  ['on', { kind: 'on' }],
  ['boot', { kind: 'on' }],
  ['start', { kind: 'on' }],
  ['off', { kind: 'off', force: false }],
  ['shutdown', { kind: 'off', force: false }],
  ['stop', { kind: 'off', force: false }],
  ['cut', { kind: 'off', force: true }],
  ['schedule', { kind: 'schedule-show' }],
  ['cancel', { kind: 'schedule-cancel' }],
]);

/** `off in <duration>` / `off at <time>` → a delay from `now`, at most MAX_SCHEDULE_MS. */
function parseScheduledOff(
  mode: 'in' | 'at',
  words: readonly string[],
  now: Date,
): Result<PowerCommand, PowerCommandError> {
  const last = words.at(-1);
  const force = last === '--force' || last === 'force';
  const when = (force ? words.slice(0, -1) : words).join(' ');
  if (when === '') return err({ kind: 'invalid-command' });
  const delay =
    mode === 'in' ? parseDuration(when.replace(/\s+/g, '')) : parseAbsoluteTime(when, now);
  if (!delay.ok) return err({ kind: 'invalid-schedule', reason: delay.error });
  if (delay.value > MAX_SCHEDULE_MS) {
    return err({ kind: 'invalid-schedule', reason: 'Schedule at most 7 days ahead.' });
  }
  return ok({ kind: 'schedule-off', delayMs: delay.value, force });
}

export function parsePowerCommand(
  text: string,
  now: Date,
): Result<PowerCommand, PowerCommandError> {
  const trimmed = text.trim();
  if (!isPowerCommand(trimmed)) return err({ kind: 'invalid-command' });
  const rest = trimmed.slice('/power'.length).trim().toLowerCase();
  const args = rest === '' ? [] : rest.split(/\s+/);
  const [first, second] = args;
  if (first === undefined) return ok({ kind: 'status' });
  if (args.length === 1) {
    const command = SINGLE_ARG_COMMANDS.get(first);
    return command === undefined ? err({ kind: 'invalid-command' }) : ok(command);
  }
  if (args.length === 2 && first === 'off' && (second === '--force' || second === 'force')) {
    return ok({ kind: 'off', force: true });
  }
  if (first === 'off' && (second === 'in' || second === 'at') && args.length > 2) {
    return parseScheduledOff(second, args.slice(2), now);
  }
  return err({ kind: 'invalid-command' });
}

export const NO_SCHEDULE_MESSAGE = 'No shutdown is scheduled.';
export const SCHEDULE_CANCELLED_MESSAGE = 'Scheduled shutdown cancelled.';

/** Confirms (or shows) a pending scheduled shutdown firing at `fireAt` (epoch ms). */
export function formatScheduledOff(fireAt: number, now: number, force: boolean): string {
  const delayMs = Math.max(0, fireAt - now);
  const wait = formatDuration(Math.round(delayMs / 1000) * 1000);
  return `Workstation shutdown scheduled for ${formatAbsoluteTime(delayMs, new Date(now))} (in ${wait}). ${force ? 'It shuts down even if the machine is busy.' : 'It asks first if the machine is busy.'} /power cancel drops it.`;
}

// ─── Off confirmation ──────────────────────────────────────────────────────────

export type OffConfirmReason = 'high-draw' | 'hard-cut';

/** An unconfirmed off never proceeds directly to a hard cut. */
export type SafeOffPlan = Exclude<OffPlan, { readonly kind: 'hard-cut' }>;

export type OffDecision =
  | { readonly kind: 'proceed'; readonly plan: SafeOffPlan }
  | { readonly kind: 'confirm'; readonly reason: OffConfirmReason; readonly watts: number };

/** Turn an unconfirmed off request into proceed or ask-first, using the draw and force flag. */
export function decideOff(reading: PlugReading, force: boolean): OffDecision {
  const plan = planOff(reading, force);
  switch (plan.kind) {
    case 'already-off':
    case 'open-relay':
      return { kind: 'proceed', plan };
    case 'hard-cut':
      return { kind: 'confirm', reason: 'hard-cut', watts: reading.watts };
    case 'graceful':
      return reading.watts >= BUSY_WATTS
        ? { kind: 'confirm', reason: 'high-draw', watts: reading.watts }
        : { kind: 'proceed', plan };
    default:
      return assertNever(plan);
  }
}

/**
 * What a scheduled shutdown does when it fires. Unforced, it is the ordinary `decideOff`: a busy
 * machine asks first. Forced, nobody is there to answer, so a busy machine is shut down gracefully
 * anyway (never a hard cut: that still needs a person).
 */
export function decideScheduledOff(reading: PlugReading, force: boolean): OffDecision {
  const decision = decideOff(reading, false);
  return force && decision.kind === 'confirm'
    ? { kind: 'proceed', plan: { kind: 'graceful' } }
    : decision;
}

// ─── Confirmation buttons ──────────────────────────────────────────────────────

export const POWER_CALLBACK_PREFIX = 'power:';

export type PowerToken = string & { readonly __brand: 'PowerToken' };
export type PowerTokenError = { readonly kind: 'invalid-token' };

const POWER_TOKEN = /^[A-Za-z0-9_-]{8,32}$/;

/** Parse a button token: 8-32 url-safe characters, fitting Telegram's 64-byte callback data. */
export const makePowerToken = (raw: string): Result<PowerToken, PowerTokenError> =>
  POWER_TOKEN.test(raw) ? ok(raw as PowerToken) : err({ kind: 'invalid-token' });

/**
 * Mint a token from a value this process generated, such as 12 random bytes in base64url.
 * Untrusted input goes through `makePowerToken`; an invalid value here is a programming error.
 */
export function powerTokenFrom(raw: string): PowerToken {
  const parsed = makePowerToken(raw);
  if (!parsed.ok) throw new Error(`Invalid PowerToken: ${raw}`);
  return parsed.value;
}

export type PowerPress =
  | { readonly kind: 'confirm'; readonly token: PowerToken }
  | { readonly kind: 'cancel'; readonly token: PowerToken };

export function powerCallbackData(press: PowerPress): string {
  return `${POWER_CALLBACK_PREFIX}${press.kind}:${press.token}`;
}

/** The press of one of these buttons; null for any other button. */
export function parsePowerPress(data: string): PowerPress | null {
  if (!data.startsWith(POWER_CALLBACK_PREFIX)) return null;
  const parts = data.slice(POWER_CALLBACK_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const [action, raw] = parts;
  if (raw === undefined) return null;
  if (action !== 'confirm' && action !== 'cancel') return null;
  const token = makePowerToken(raw);
  // unread-failure: malformed button data is not a power press
  if (!token.ok) return null;
  return { kind: action, token: token.value };
}

// ─── Port ──────────────────────────────────────────────────────────────────────

/** The hardware I/O the workstation power shells share; the adapter lives in src/infra. */
export type WorkstationPowerPort = Readonly<{
  readPlug: () => Promise<PlugReading>;
  setRelay: (on: boolean) => Promise<void>;
  sshPoweroff: () => Promise<void>;
  pingable: () => Promise<boolean>;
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

export type BootOutcome =
  | { readonly kind: 'booted'; readonly reading: PlugReading; readonly pingable: boolean }
  | { readonly kind: 'timed-out'; readonly reading: PlugReading; readonly waitSeconds: number };

export type ShutdownOutcome =
  | { readonly kind: 'off'; readonly reading: PlugReading }
  | { readonly kind: 'relay-opened' }
  | { readonly kind: 'hard-cut' }
  | { readonly kind: 'already-de-energised'; readonly reading: PlugReading }
  | {
      readonly kind: 'timed-out';
      readonly reading: PlugReading;
      readonly waitSeconds: number;
      readonly sshError?: string;
    };

export function formatBootResult(outcome: BootOutcome): string {
  switch (outcome.kind) {
    case 'booted':
      return outcome.pingable
        ? `Drawing ${outcome.reading.watts.toFixed(0)} W; answering ping.`
        : `Drawing ${outcome.reading.watts.toFixed(0)} W; not answering ping yet (still booting).`;
    case 'timed-out':
      return `Powered but still at ${outcome.reading.watts.toFixed(1)} W (under ${OFF_BELOW_WATTS} W) after ${outcome.waitSeconds}s: check the machine.`;
    default:
      return assertNever(outcome);
  }
}

export function formatShutdownResult(outcome: ShutdownOutcome): string {
  switch (outcome.kind) {
    case 'off':
      return `Shut down cleanly (${outcome.reading.watts.toFixed(1)} W standby); relay opened.`;
    case 'relay-opened':
      return 'Workstation was in standby; relay opened.';
    case 'hard-cut':
      return 'Relay opened (hard power loss).';
    case 'already-de-energised':
      return 'Workstation relay was already opened (de-energised).';
    case 'timed-out': {
      const base = `Still drawing ${outcome.reading.watts.toFixed(0)} W after ${outcome.waitSeconds}s; left the relay closed. Use force cut if it is hung.`;
      return outcome.sshError === undefined
        ? base
        : `${base} (SSH poweroff failed: ${outcome.sshError})`;
    }
    default:
      return assertNever(outcome);
  }
}
