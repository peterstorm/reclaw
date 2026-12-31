#!/usr/bin/env bun
/**
 * Workstation power (CLI) — power the AI workstation on/off and read its draw through the
 * Shelly Plug M Gen3 it is plugged into. Decisions live in src/core/workstation-power.ts;
 * the I/O adapter lives in src/infra/workstation-power.ts and is shared with the Telegram
 * `/power` command.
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
 * The plug login is decrypted with sops at call time: never argv, never a file on disk.
 */
import { errorMessage } from '../src/core/error-message.js';
import {
  type PlugReading,
  assertNever,
  formatBootResult,
  formatReading,
  formatShutdownResult,
  machineState,
  planOff,
  planOn,
} from '../src/core/workstation-power.js';
import { createWorkstationPowerPort } from '../src/infra/workstation-power.js';

const CYCLE_OFF_MS = 10_000; // long enough for the PSU rails to drop, so the BIOS sees an AC loss
const POWEROFF_WAIT_MS = 180_000;
const BOOT_WAIT_MS = 120_000;
const POLL_MS = 3_000;

const port = createWorkstationPowerPort();

/** Poll the plug until the predicate holds or the deadline passes; returns the last reading. */
const waitFor = async (
  holds: (r: PlugReading) => boolean,
  timeoutMs: number,
): Promise<{ readonly met: boolean; readonly reading: PlugReading }> => {
  const deadline = port.now() + timeoutMs;
  let reading = await port.readPlug();
  while (!holds(reading) && port.now() < deadline) {
    await port.sleep(POLL_MS);
    reading = await port.readPlug();
  }
  return { met: holds(reading), reading };
};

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

const bootWait = async (): Promise<void> => {
  const { met, reading } = await waitFor((r) => machineState(r) === 'running', BOOT_WAIT_MS);
  const ping = met ? await port.pingable() : false;
  say(formatBootResult(met, reading, ping, BOOT_WAIT_MS / 1000));
};

const on = async (): Promise<void> => {
  const plan = planOn(await port.readPlug());
  switch (plan.kind) {
    case 'already-running':
      say(`Already running (${plan.watts.toFixed(0)} W). Nothing to do.`);
      return;
    case 'close-relay':
      await port.setRelay(true);
      say('Relay closed; booting.');
      return bootWait();
    case 'cycle-relay':
      say('Machine is off but the PSU is live: cycling AC so the BIOS boots it.');
      await port.setRelay(false);
      await port.sleep(CYCLE_OFF_MS);
      await port.setRelay(true);
      return bootWait();
    default:
      return assertNever(plan);
  }
};

const off = async (force: boolean): Promise<void> => {
  const plan = planOff(await port.readPlug(), force);
  switch (plan.kind) {
    case 'already-off':
      say('Already off (relay open).');
      return;
    case 'hard-cut':
      await port.setRelay(false);
      say('Relay opened with the machine running: hard power loss (--force).');
      return;
    case 'graceful': {
      try {
        await port.sshPoweroff();
      } catch {
        // unread-failure: ssh exits non-zero when the connection drops during poweroff; the draw is the proof, not the exit code
      }
      const { met, reading } = await waitFor(
        (r) => machineState(r) === 'standby',
        POWEROFF_WAIT_MS,
      );
      if (!met) {
        say(formatShutdownResult(false, reading, POWEROFF_WAIT_MS / 1000));
        process.exitCode = 1;
        return;
      }
      await port.setRelay(false);
      say(formatShutdownResult(true, reading, POWEROFF_WAIT_MS / 1000));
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
