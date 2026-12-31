// ─── Workstation power (shared hardware workflow) ─────────────────────────────
//
// The choreography both the Telegram /power desk and scripts/workstation-power.ts use to
// move the workstation between off and running through its Shelly plug. Pure decisions
// live in src/core/workstation-power.ts; this module only sequences the port calls and
// waits on the clock, so the chat and the terminal script cannot drift apart.

import { errorMessage } from '../core/error-message.js';
import { assertNever } from '../core/types.js';
import {
  type BootOutcome,
  type OffPlan,
  type OnPlan,
  type PlugReading,
  type ShutdownOutcome,
  type WorkstationPowerPort,
  machineState,
} from '../core/workstation-power.js';

export const DEFAULT_POWER_TIMINGS = {
  cycleOffMs: 10_000,
  bootWaitMs: 120_000,
  poweroffWaitMs: 180_000,
  pollMs: 3_000,
} as const;

export type PowerTimings = Readonly<{
  cycleOffMs: number;
  bootWaitMs: number;
  poweroffWaitMs: number;
  pollMs: number;
}>;

const positiveMilliseconds = (name: string, value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(
      `Power timing ${name} must be a finite number greater than 0, got ${String(value)}`,
    );
  }
  return value;
};

/** Parse timing overrides, enforcing finite positive milliseconds for every duration. */
export const powerTimings = (overrides: Partial<PowerTimings> = {}): PowerTimings => ({
  cycleOffMs: positiveMilliseconds(
    'cycleOffMs',
    overrides.cycleOffMs ?? DEFAULT_POWER_TIMINGS.cycleOffMs,
  ),
  bootWaitMs: positiveMilliseconds(
    'bootWaitMs',
    overrides.bootWaitMs ?? DEFAULT_POWER_TIMINGS.bootWaitMs,
  ),
  poweroffWaitMs: positiveMilliseconds(
    'poweroffWaitMs',
    overrides.poweroffWaitMs ?? DEFAULT_POWER_TIMINGS.poweroffWaitMs,
  ),
  pollMs: positiveMilliseconds('pollMs', overrides.pollMs ?? DEFAULT_POWER_TIMINGS.pollMs),
});

export type PowerClock = Readonly<{
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}>;

/** Poll the plug until `holds` is true or the deadline passes; returns the last reading. */
export const waitFor = async (
  readPlug: () => Promise<PlugReading>,
  holds: (reading: PlugReading) => boolean,
  timeoutMs: number,
  pollMs: number,
  clock: PowerClock,
): Promise<{ readonly met: boolean; readonly reading: PlugReading }> => {
  const deadline = clock.now() + timeoutMs;
  let reading = await readPlug();
  while (!holds(reading) && clock.now() < deadline) {
    await clock.sleep(pollMs);
    reading = await readPlug();
  }
  return { met: holds(reading), reading };
};

/** Close or cycle the relay, then wait for the draw to show the machine running. */
export const executeOn = async (
  port: WorkstationPowerPort,
  plan: Exclude<OnPlan, { readonly kind: 'already-running' }>,
  timings: PowerTimings,
  clock: PowerClock,
): Promise<BootOutcome> => {
  switch (plan.kind) {
    case 'close-relay':
      await port.setRelay(true);
      break;
    case 'cycle-relay':
      await port.setRelay(false);
      await clock.sleep(timings.cycleOffMs);
      await port.setRelay(true);
      break;
    default:
      return assertNever(plan);
  }
  const { met, reading } = await waitFor(
    port.readPlug,
    (one) => machineState(one) === 'running',
    timings.bootWaitMs,
    timings.pollMs,
    clock,
  );
  if (!met) {
    return { kind: 'timed-out', reading, waitSeconds: Math.round(timings.bootWaitMs / 1000) };
  }
  return { kind: 'booted', reading, pingable: await port.pingable() };
};

/** SSH exit code when the connection drops as the remote powers off. */
const SSH_DISCONNECT_EXIT = 255;

/**
 * A failure with a definite exit code or errno that did not come from the connection
 * dropping: sudo's non-zero exit (1), a missing ssh binary (ENOENT), a permissions failure,
 * and so on. Signal kills and timeouts (where execFile sets `code: null`) and exit 255 fall
 * through to draw verification instead of failing fast.
 */
const isImmediateSshFailure = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = error.code;
  return (typeof code === 'number' || typeof code === 'string') && code !== SSH_DISCONNECT_EXIT;
};

/** Open the relay, or on a running machine shut it down over SSH first and wait for the draw. */
export const executeOff = async (
  port: WorkstationPowerPort,
  plan: Exclude<OffPlan, { readonly kind: 'already-off' }>,
  timings: PowerTimings,
  clock: PowerClock,
): Promise<ShutdownOutcome> => {
  switch (plan.kind) {
    case 'open-relay':
      await port.setRelay(false);
      return { kind: 'relay-opened' };
    case 'hard-cut':
      await port.setRelay(false);
      return { kind: 'hard-cut' };
    case 'graceful': {
      let sshError: string | undefined;
      try {
        await port.sshPoweroff();
      } catch (error: unknown) {
        if (isImmediateSshFailure(error)) throw error;
        sshError = errorMessage(error);
        console.warn('[power] ssh poweroff exited during shutdown (verifying via draw):', sshError);
      }
      const { reading } = await waitFor(
        port.readPlug,
        (one) => machineState(one) !== 'running',
        timings.poweroffWaitMs,
        timings.pollMs,
        clock,
      );
      const state = machineState(reading);
      switch (state) {
        case 'de-energised':
          return { kind: 'already-de-energised', reading };
        case 'standby':
          await port.setRelay(false);
          return { kind: 'off', reading };
        case 'running':
          return {
            kind: 'timed-out',
            reading,
            waitSeconds: Math.round(timings.poweroffWaitMs / 1000),
            ...(sshError !== undefined ? { sshError } : {}),
          };
        default:
          return assertNever(state);
      }
    }
    default:
      return assertNever(plan);
  }
};
