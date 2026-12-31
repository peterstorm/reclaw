// ─── Workstation power (Shelly Plug adapter) ──────────────────────────────────
//
// The imperative shell around src/core/workstation-power.ts: reads the Shelly Plug M Gen3
// over RFC 7616 HTTP digest, sets its relay, powers the workstation down over SSH, and pings
// it. Every decision lives in the core. The Shelly login is decrypted with sops lazily and
// never appears in a command line, log line or error message.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import {
  type PlugReading,
  type WorkstationPowerPort,
  digestAuthorization,
  parseDigestChallenge,
  parsePlugReading,
} from '../core/workstation-power.js';

const run = promisify(execFile);

export const DEFAULT_PLUG_HOST = '192.168.0.58';
export const DEFAULT_WORKSTATION_HOST = '192.168.0.80';
export const DEFAULT_SSH_USER = 'peterstorm';

const SOPS_TIMEOUT_MS = 10_000;
const SSH_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 5_000;
const HTTP_TIMEOUT_MS = 8_000;
const SSH_CONNECT_TIMEOUT_S = 6;
const POWEROFF_COMMAND = 'sudo -n systemctl poweroff';
const DEFAULT_SECRET_FILE = '.dotfiles/secrets/hosts/homelab/shelly.yaml';

type SecretKey = 'shelly_user' | 'shelly_password';
type Credentials = Readonly<{ user: string; password: string }>;
type ReadSecret = (key: SecretKey) => Promise<string>;
type RunSsh = (host: string, user: string, command: string) => Promise<void>;
type RunPing = (host: string) => Promise<boolean>;

export type WorkstationPowerAdapterOptions = Readonly<{
  plugHost?: string;
  workstationHost?: string;
  sshUser?: string;
  secretFile?: string;
  fetchFn?: typeof fetch;
  readSecret?: ReadSecret;
  runSsh?: RunSsh;
  runPing?: RunPing;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}>;

const defaultReadSecret =
  (secretFile: string): ReadSecret =>
  async (key) => {
    const { stdout } = await run('sops', ['-d', '--extract', `["${key}"]`, secretFile], {
      timeout: SOPS_TIMEOUT_MS,
    });
    return stdout.trim();
  };

const defaultRunSsh: RunSsh = async (host, user, command) => {
  await run(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      `ConnectTimeout=${SSH_CONNECT_TIMEOUT_S}`,
      `${user}@${host}`,
      command,
    ],
    { timeout: SSH_TIMEOUT_MS },
  );
};

const defaultRunPing: RunPing = async (host) => {
  try {
    await run('ping', ['-c1', '-W1', host], { timeout: PING_TIMEOUT_MS });
    return true;
  } catch {
    // unread-failure: ping exits non-zero (1) when the host does not answer, which is the answer.
    return false;
  }
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Read both Shelly credentials on first use; a failed read is not cached. */
const cachedCredentials = (readSecret: ReadSecret): (() => Promise<Credentials>) => {
  let cached: Promise<Credentials> | null = null;
  return () => {
    if (cached === null) {
      const loaded = (async (): Promise<Credentials> => ({
        user: await readSecret('shelly_user'),
        password: await readSecret('shelly_password'),
      }))();
      cached = loaded.catch((error: unknown) => {
        cached = null;
        throw error;
      });
    }
    return cached;
  };
};

type RpcDeps = Readonly<{
  plugHost: string;
  fetchFn: typeof fetch;
  credentials: () => Promise<Credentials>;
}>;

/** One Shelly RPC call: digest challenge, then the authenticated GET. */
const rpc = async (
  deps: RpcDeps,
  method: string,
  params: Readonly<Record<string, string>> = {},
): Promise<unknown> => {
  const query = new URLSearchParams(params).toString();
  const uri = `/rpc/${method}${query === '' ? '' : `?${query}`}`;
  const url = `http://${deps.plugHost}${uri}`;
  const first = await deps.fetchFn(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (first.status !== 401) {
    throw new Error(`plug ${method}: expected a digest challenge, got HTTP ${first.status}`);
  }
  const challenge = parseDigestChallenge(first.headers.get('www-authenticate') ?? '');
  if (!challenge.ok) throw new Error(`plug ${method}: unsupported auth challenge`);
  const creds = await deps.credentials();
  const authorization = digestAuthorization(
    challenge.value,
    { user: creds.user, password: creds.password },
    'GET',
    uri,
    randomBytes(16).toString('hex'),
  );
  const response = await deps.fetchFn(url, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    const rejected = response.status === 401 ? ' (login rejected)' : '';
    throw new Error(`plug ${method}: HTTP ${response.status}${rejected}`);
  }
  const body: unknown = await response.json();
  return body;
};

export function createWorkstationPowerPort(
  options: WorkstationPowerAdapterOptions = {},
): WorkstationPowerPort {
  const plugHost = options.plugHost ?? process.env.SHELLY_HOST ?? DEFAULT_PLUG_HOST;
  const workstationHost =
    options.workstationHost ?? process.env.WORKSTATION_HOST ?? DEFAULT_WORKSTATION_HOST;
  const sshUser = options.sshUser ?? process.env.WORKSTATION_SSH_USER ?? DEFAULT_SSH_USER;
  const secretFile =
    options.secretFile ?? process.env.SHELLY_SECRET_FILE ?? `${homedir()}/${DEFAULT_SECRET_FILE}`;
  const fetchFn = options.fetchFn ?? fetch;
  const readSecret = options.readSecret ?? defaultReadSecret(secretFile);
  const runSsh = options.runSsh ?? defaultRunSsh;
  const runPing = options.runPing ?? defaultRunPing;
  const sleep = options.sleep ?? defaultSleep;
  const deps: RpcDeps = { plugHost, fetchFn, credentials: cachedCredentials(readSecret) };

  const readPlug = async (): Promise<PlugReading> => {
    const parsed = parsePlugReading(await rpc(deps, 'Switch.GetStatus', { id: '0' }));
    if (!parsed.ok) throw new Error(`plug status unreadable: ${parsed.error.issues.join('; ')}`);
    return parsed.value;
  };

  const setRelay = async (on: boolean): Promise<void> => {
    await rpc(deps, 'Switch.Set', { id: '0', on: String(on) });
  };

  const sshPoweroff = (): Promise<void> => runSsh(workstationHost, sshUser, POWEROFF_COMMAND);
  const pingable = (): Promise<boolean> => runPing(workstationHost);

  return {
    readPlug,
    setRelay,
    sshPoweroff,
    pingable,
    sleep,
    now: options.now ?? Date.now,
  };
}
