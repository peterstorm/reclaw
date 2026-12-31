#!/usr/bin/env bun
/**
 * Workstation power (CLI) — power the AI workstation on/off and read its draw through the
 * Shelly Plug M Gen3 it is plugged into. Decisions live in src/core/workstation-power.ts;
 * the I/O adapter lives in src/infra/workstation-power.ts and the hardware choreography is
 * shared with the Telegram `/power` command through src/orchestration/workstation-power.ts.
 *
 * Usage:
 *   bun scripts/workstation-power.ts status        one line + JSON: relay, watts, state
 *   bun scripts/workstation-power.ts power         just the draw, e.g. "237.0 W"
 *   bun scripts/workstation-power.ts on            boot it (cycles the relay if it is in standby)
 *   bun scripts/workstation-power.ts off           graceful: ssh poweroff, wait for the draw to fall, open the relay
 *   bun scripts/workstation-power.ts off --force   open the relay under a running machine (hard power loss)
 *
 * Env: SHELLY_HOST (192.168.0.58), WORKSTATION_HOST (192.168.0.80), WORKSTATION_SSH_USER (peterstorm),
 *      SHELLY_SECRET_FILE (~/.dotfiles/secrets/hosts/homelab/shelly.yaml; sops: shelly_user, shelly_password).
 * The plug login is decrypted with sops lazily on first use and cached in memory (evicted on a
 * failed read or an HTTP 401): never argv, never a file on disk.
 */
import { setTimeout as pause } from 'node:timers/promises';
import { errorMessage } from '../src/core/error-message.js';
import { assertNever } from '../src/core/types.js';
import {
  ALREADY_OFF_MESSAGE,
  formatAlreadyRunning,
  formatBootResult,
  formatReading,
  formatShutdownResult,
  machineState,
  planOff,
  planOn,
} from '../src/core/workstation-power.js';
import { createWorkstationPowerPort } from '../src/infra/workstation-power.js';
import {
  DEFAULT_POWER_TIMINGS,
  type PowerClock,
  executeOff,
  executeOn,
} from '../src/orchestration/workstation-power.js';

const port = createWorkstationPowerPort();
const clock: PowerClock = { sleep: (ms) => pause(ms), now: Date.now };

// ─── commands ──────────────────────────────────────────────────────────────────

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const status = async (): Promise<void> => {
  const r = await port.readPlug();
  say(formatReading(r));
  say(JSON.stringify({ ...r, state: machineState(r), pingable: await port.pingable() }));
};

const power = async (): Promise<void> => {
  say(`${(await port.readPlug()).watts.toFixed(1)} W`);
};

const on = async (): Promise<void> => {
  const plan = planOn(await port.readPlug());
  switch (plan.kind) {
    case 'already-running':
      say(formatAlreadyRunning(plan.watts));
      return;
    case 'close-relay': {
      say('Closing relay; booting.');
      const outcome = await executeOn(port, plan, DEFAULT_POWER_TIMINGS, clock);
      say(formatBootResult(outcome));
      if (outcome.kind === 'timed-out') process.exitCode = 1;
      return;
    }
    case 'cycle-relay': {
      say('Machine is off but the PSU is live: cycling AC so the BIOS boots it.');
      const outcome = await executeOn(port, plan, DEFAULT_POWER_TIMINGS, clock);
      say(formatBootResult(outcome));
      if (outcome.kind === 'timed-out') process.exitCode = 1;
      return;
    }
    default:
      return assertNever(plan);
  }
};

const off = async (force: boolean): Promise<void> => {
  const plan = planOff(await port.readPlug(), force);
  switch (plan.kind) {
    case 'already-off':
      say(ALREADY_OFF_MESSAGE);
      return;
    case 'hard-cut':
    case 'open-relay':
    case 'graceful': {
      const outcome = await executeOff(port, plan, DEFAULT_POWER_TIMINGS, clock);
      say(formatShutdownResult(outcome));
      if (outcome.kind === 'timed-out') process.exitCode = 1;
      return;
    }
    default:
      return assertNever(plan);
  }
};

const run = async (): Promise<void> => {
  const [command, ...flags] = process.argv.slice(2);
  if (command === 'status') return status();
  if (command === 'power') return power();
  if (command === 'on') return on();
  if (command === 'off') return off(flags.includes('--force'));
  throw new Error('usage: workstation-power.ts status | power | on | off [--force]');
};

run().then(
  () => process.exit(process.exitCode ?? 0),
  (e: unknown) => {
    process.stderr.write(`workstation-power: ${errorMessage(e)}\n`);
    process.exit(1);
  },
);
