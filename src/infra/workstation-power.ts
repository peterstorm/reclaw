// ─── Workstation power (Shelly Plug adapter) ──────────────────────────────────
//
// The imperative shell around src/core/workstation-power.ts: reads the Shelly Plug M Gen3
// over RFC 7616 HTTP digest, sets its relay, powers the workstation down over SSH, and pings
// it. Every decision lives in the core. The Shelly login is decrypted with sops lazily on
// first use and cached in memory; the cache is evicted when a read fails or the plug answers
// HTTP 401, so rotated credentials are picked up. It never appears in a command line, log
// line or error message.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { errorMessage } from '../core/error-message.js';
import { type Result, err, ok } from '../core/types.js';
import {
  type PlugReading,
  type WorkstationPowerPort,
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

/** Whether a ping failure is the host not answering (exit 1), not the probe breaking. */
const pingUnreachable = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 1;

/**
 * Run one ping attempt. `ping` exits 1 when the host does not answer, which is an answer;
 * anything else — missing binary, permissions, timeout, another exit code — is a broken probe
 * worth a warning, and still means unreachable.
 */
export const probePing = async (attempt: () => Promise<unknown>): Promise<boolean> => {
  try {
    await attempt();
    return true;
  } catch (error: unknown) {
    if (pingUnreachable(error)) return false;
    console.warn('[power] ping probe failed unexpectedly:', errorMessage(error));
    return false;
  }
};

const defaultRunPing: RunPing = (host) =>
  probePing(() => run('ping', ['-c1', '-W1', host], { timeout: PING_TIMEOUT_MS }));

type CredentialCache = Readonly<{
  readonly get: () => Promise<Credentials>;
  readonly clear: () => void;
}>;

/** Read both Shelly credentials on first use; a failed read is not cached. */
const cachedCredentials = (readSecret: ReadSecret): CredentialCache => {
  let cached: Promise<Credentials> | null = null;
  return {
    get: () => {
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
    },
    clear: () => {
      cached = null;
    },
  };
};

type RpcDeps = Readonly<{
  plugHost: string;
  fetchFn: typeof fetch;
  credentials: CredentialCache;
}>;

// ─── HTTP Digest (RFC 7616, SHA-256), as the Shelly plug speaks it ─────────────

export type DigestChallenge = Readonly<{
  realm: string;
  nonce: string;
  qop: 'auth';
  algorithm: 'SHA-256';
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
    ? ok({ realm, nonce, qop: 'auth', algorithm: 'SHA-256' })
    : err({ kind: 'bad-challenge' });
};

const sha256 = (input: string): string => createHash('sha256').update(input).digest('hex');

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
  const creds = await deps.credentials.get();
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
  if (response.status === 401) deps.credentials.clear();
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
  };
}
