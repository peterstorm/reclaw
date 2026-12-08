#!/usr/bin/env bun
/**
 * Workstation power (I/O shell) — power the AI workstation on/off and read its draw
 * through the Shelly Plug M Gen3 it is plugged into. Decisions live in
 * src/core/workstation-power.ts; this file only talks to the plug and the machine.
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
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import {
  type PlugReading,
  assertNever,
  digestAuthorization,
  formatReading,
  machineState,
  parseDigestChallenge,
  parsePlugReading,
  planOff,
  planOn,
} from '../src/core/workstation-power.js';

const PLUG = process.env.SHELLY_HOST ?? '192.168.0.58';
const WORKSTATION = process.env.WORKSTATION_HOST ?? '192.168.0.80';
const SSH_USER = process.env.WORKSTATION_SSH_USER ?? 'peterstorm';
const SECRET_FILE =
  process.env.SHELLY_SECRET_FILE ?? `${homedir()}/.dotfiles/secrets/hosts/homelab/shelly.yaml`;

const CYCLE_OFF_MS = 10_000; // long enough for the PSU rails to drop, so the BIOS sees an AC loss
const POWEROFF_WAIT_MS = 180_000;
const BOOT_WAIT_MS = 120_000;
const POLL_MS = 3_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ─── plug I/O ──────────────────────────────────────────────────────────────────

const sops = (key: string): string =>
  execFileSync('sops', ['-d', '--extract', `["${key}"]`, SECRET_FILE], { encoding: 'utf8' }).trim();

const rpc = async (method: string, params: Record<string, string> = {}): Promise<unknown> => {
  const uri = `/rpc/${method}${Object.keys(params).length > 0 ? `?${new URLSearchParams(params)}` : ''}`;
  const url = `http://${PLUG}${uri}`;
  const first = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (first.status !== 401)
    throw new Error(`plug ${method}: expected a digest challenge, got HTTP ${first.status}`);
  const challenge = parseDigestChallenge(first.headers.get('www-authenticate') ?? '');
  if (!challenge.ok) throw new Error(`plug ${method}: unsupported auth challenge`);
  const authorization = digestAuthorization(
    challenge.value,
    { user: sops('shelly_user'), password: sops('shelly_password') },
    'GET',
    uri,
    randomBytes(16).toString('hex'),
  );
  const res = await fetch(url, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok)
    throw new Error(
      `plug ${method}: HTTP ${res.status}${res.status === 401 ? ' (login rejected)' : ''}`,
    );
  const body: unknown = await res.json();
  return body;
};

const readPlug = async (): Promise<PlugReading> => {
  const parsed = parsePlugReading(await rpc('Switch.GetStatus', { id: '0' }));
  if (!parsed.ok) throw new Error(`plug status unreadable: ${parsed.error.issues.join('; ')}`);
  return parsed.value;
};

const setRelay = async (on: boolean): Promise<void> => {
  await rpc('Switch.Set', { id: '0', on: String(on) });
};

// ─── machine I/O ───────────────────────────────────────────────────────────────

const ssh = (command: string): void => {
  execFileSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', `${SSH_USER}@${WORKSTATION}`, command],
    {
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  );
};

const pingable = (): boolean => {
  try {
    execFileSync('ping', ['-c1', '-W1', WORKSTATION], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

/** Poll the plug until the predicate holds or the deadline passes; returns the last reading. */
const waitFor = async (
  holds: (r: PlugReading) => boolean,
  timeoutMs: number,
): Promise<{ readonly met: boolean; readonly reading: PlugReading }> => {
  const deadline = Date.now() + timeoutMs;
  let reading = await readPlug();
  while (!holds(reading) && Date.now() < deadline) {
    await sleep(POLL_MS);
    reading = await readPlug();
  }
  return { met: holds(reading), reading };
};

// ─── commands ──────────────────────────────────────────────────────────────────

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const status = async (): Promise<void> => {
  const r = await readPlug();
  say(formatReading(r));
  say(JSON.stringify({ ...r, state: machineState(r), pingable: pingable() }));
};

const power = async (): Promise<void> => {
  say(`${(await readPlug()).watts.toFixed(1)} W`);
};

const bootWait = async (): Promise<void> => {
  const { met, reading } = await waitFor((r) => machineState(r) === 'running', BOOT_WAIT_MS);
  say(
    met
      ? `Drawing ${reading.watts.toFixed(0)} W; ${pingable() ? 'answering ping' : 'not answering ping yet (still booting)'}.`
      : `Powered but still under ${reading.watts.toFixed(1)} W after ${BOOT_WAIT_MS / 1000}s: check the machine.`,
  );
};

const on = async (): Promise<void> => {
  const plan = planOn(await readPlug());
  switch (plan.kind) {
    case 'already-running':
      say(`Already running (${plan.watts.toFixed(0)} W). Nothing to do.`);
      return;
    case 'close-relay':
      await setRelay(true);
      say('Relay closed; booting.');
      return bootWait();
    case 'cycle-relay':
      say('Machine is off but the PSU is live: cycling AC so the BIOS boots it.');
      await setRelay(false);
      await sleep(CYCLE_OFF_MS);
      await setRelay(true);
      return bootWait();
    default:
      return assertNever(plan);
  }
};

const off = async (force: boolean): Promise<void> => {
  const plan = planOff(await readPlug(), force);
  switch (plan.kind) {
    case 'already-off':
      say('Already off (relay open).');
      return;
    case 'hard-cut':
      await setRelay(false);
      say('Relay opened with the machine running: hard power loss (--force).');
      return;
    case 'graceful': {
      try {
        ssh('sudo -n systemctl poweroff');
      } catch {
        // ssh exits non-zero when the connection drops during poweroff; the draw is the proof, not the exit code
      }
      const { met, reading } = await waitFor(
        (r) => machineState(r) === 'standby',
        POWEROFF_WAIT_MS,
      );
      if (!met) {
        say(
          `Still drawing ${reading.watts.toFixed(0)} W after ${POWEROFF_WAIT_MS / 1000}s; left the relay closed. Use "off --force" to cut it.`,
        );
        process.exitCode = 1;
        return;
      }
      await setRelay(false);
      say(`Shut down cleanly (${reading.watts.toFixed(1)} W standby); relay opened.`);
      return;
    }
    default:
      return assertNever(plan);
  }
};

const run = async (): Promise<void> => {
  const [command, ...flags] = process.argv.slice(2);
  switch (command) {
    case 'status':
      return status();
    case 'power':
      return power();
    case 'on':
      return on();
    case 'off':
      return off(flags.includes('--force'));
    default:
      throw new Error('usage: workstation-power.ts status | power | on | off [--force]');
  }
};

run().then(
  () => process.exit(process.exitCode ?? 0),
  (e: unknown) => {
    process.stderr.write(`workstation-power: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
