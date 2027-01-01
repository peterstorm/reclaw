/**
 * Opens the sandbox one web-reader run lives in (core/agent-sandbox.ts has the policy): resolves
 * the mounts, writes a run-only login into an empty home, and starts the egress proxy. Anything
 * that cannot be set up fails the run; it never falls back to running unsandboxed.
 */

import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AgentFailure } from '../core/agent-failure.js';
import {
  type LoginError,
  agyAuthFile,
  claudeAccessToken,
  piAuthFile,
} from '../core/agent-login.js';
import { type SandboxMount, runsSandboxed, sandboxArgv } from '../core/agent-sandbox.js';
import { errorMessage } from '../core/error-message.js';
import type { FileGrant } from '../core/file-grants.js';
import { type AgentBackendName, type Result, assertNever, err, ok } from '../core/types.js';
import { startEgressProxy } from './egress-proxy.js';

/** Reclaw's checkout: skills run its scripts. Named one by one, since the root holds credentials.json. */
const APP_ROOT = join(import.meta.dirname, '../..');
const APP_PATHS = ['scripts', 'src', 'node_modules', 'package.json', 'tsconfig.json'] as const;

const PI_WEB_SEARCH = '.pi/agent/skills/web-search';
const AGY_TOKEN_PATH = '.gemini/antigravity-cli/antigravity-oauth-token-unified';
const AGY_SESSION_PATH = '.gemini/antigravity-cli/antigravity-oauth-token-unified-session';

export type SandboxRequest = {
  /** One that cannot run in this sandbox is refused. */
  readonly backend: AgentBackendName;
  /** Pi's provider: only its login enters the sandbox. */
  readonly provider: string | undefined;
  readonly grants: readonly FileGrant[];
  /** The run's environment, for its PATH and any login it already carries. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Make the host's CLI renew its login, by using it. */
  readonly renewLogin: () => Promise<void>;
  /** Host paths mounted read-only at the same path, such as a FileBackend's run directory. */
  readonly readOnlyPaths?: readonly string[];
};

export type OpenSandbox = {
  readonly wrap: (argv: readonly string[]) => readonly string[];
  /** The run's login, for its environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly close: () => Promise<void>;
};

export type SandboxHost = {
  readonly home: string;
  readonly now: () => number;
};

const HOST: SandboxHost = { home: homedir(), now: Date.now };

// ─── Login ────────────────────────────────────────────────────────────────────

/** A login as the run receives it: environment variables, and files in its home. */
type RunLogin = {
  readonly env: Readonly<Record<string, string>>;
  readonly files: Readonly<Record<string, string>>;
};

async function readJson(path: string): Promise<unknown> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    return raw;
  } catch {
    // unread-failure: absent or broken, the login parser reports it by name.
    return undefined;
  }
}

async function readLogin(
  request: SandboxRequest,
  host: SandboxHost,
): Promise<Result<RunLogin, LoginError>> {
  switch (request.backend) {
    case 'claude': {
      // Already in the run's environment, so there is nothing to add.
      if (request.env.ANTHROPIC_API_KEY || request.env.CLAUDE_CODE_OAUTH_TOKEN)
        return ok({ env: {}, files: {} });
      const raw = await readJson(join(host.home, '.claude/.credentials.json'));
      const token = claudeAccessToken(raw, host.now());
      return token.ok ? ok({ env: { CLAUDE_CODE_OAUTH_TOKEN: token.value }, files: {} }) : token;
    }
    case 'pi': {
      if (request.provider === undefined)
        return err({ kind: 'unusable', detail: 'a sandboxed Pi run needs RECLAW_PI_PROVIDER' });
      const raw = await readJson(join(host.home, '.pi/agent/auth.json'));
      const auth = piAuthFile(raw, request.provider, host.now());
      return auth.ok
        ? ok({ env: {}, files: { '.pi/agent/auth.json': JSON.stringify(auth.value) } })
        : auth;
    }
    case 'agy': {
      const raw = await readJson(join(host.home, AGY_TOKEN_PATH));
      const auth = agyAuthFile(raw, host.now());
      return auth.ok
        ? ok({
            // The empty session flag is what makes agy read the unified token file.
            env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
            files: {
              [AGY_TOKEN_PATH]: JSON.stringify(auth.value),
              [AGY_SESSION_PATH]: '',
            },
          })
        : auth;
    }
    default:
      return assertNever(request.backend);
  }
}

async function obtainLogin(
  request: SandboxRequest,
  host: SandboxHost,
): Promise<Result<RunLogin, string>> {
  let login = await readLogin(request, host);
  if (!login.ok && login.error.kind === 'expiring') {
    await request.renewLogin();
    login = await readLogin(request, host);
  }
  if (login.ok) return login;
  return err(
    login.error.kind === 'expiring' ? 'login expired and did not renew' : login.error.detail,
  );
}

// ─── Mounts ───────────────────────────────────────────────────────────────────

/** A path to write must exist to be mounted: create it empty the first time. */
async function createIfAbsent(path: string, kind: FileGrant['kind']): Promise<void> {
  if (kind === 'directory') {
    await mkdir(path, { recursive: true });
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await (await open(path, 'a')).close();
}

async function resolveGrant(grant: FileGrant, home: string): Promise<SandboxMount> {
  const target = join(home, grant.path);
  if (grant.access === 'write') await createIfAbsent(target, grant.kind);
  const source = await realpath(target);
  // The grant was parsed by name. A link would point it, writable, at something never parsed.
  if (grant.access === 'write' && source !== join(await realpath(home), grant.path))
    throw new Error(`~/${grant.path} is a symbolic link and cannot be granted for writing`);
  return { source, target, access: grant.access };
}

async function resolveReadOnlyPath(path: string): Promise<SandboxMount> {
  if (resolve(path) !== path) {
    throw new Error(`read-only mount must be an absolute canonical path: ${path}`);
  }
  return { source: await realpath(path), target: path, access: 'read' };
}

async function resolveMounts(request: SandboxRequest, home: string): Promise<SandboxMount[]> {
  const app = await Promise.all(
    APP_PATHS.map(async (name): Promise<SandboxMount> => {
      const target = join(APP_ROOT, name);
      return { source: await realpath(target), target, access: 'read' };
    }),
  );
  const search = join(home, PI_WEB_SEARCH);
  const skills: readonly SandboxMount[] =
    request.backend === 'pi'
      ? [{ source: await realpath(search), target: search, access: 'read' }]
      : [];
  const granted = await Promise.all(request.grants.map((grant) => resolveGrant(grant, home)));
  const readOnly = await Promise.all(
    (request.readOnlyPaths ?? []).map((path) => resolveReadOnlyPath(path)),
  );
  return [...app, ...skills, ...readOnly, ...granted];
}

/** PATH entries that resolve into the Nix store; the sandbox has no others. */
async function storePath(path: string): Promise<string> {
  // unread-failure: an entry that does not exist holds no tool, and the filter drops it.
  const resolve = (entry: string) => realpath(entry).catch(() => '');
  const resolved = await Promise.all(path.split(':').map(resolve));
  return [...new Set(resolved.filter((entry) => entry.startsWith('/nix/store/')))].join(':');
}

// ─── Open ─────────────────────────────────────────────────────────────────────

async function writeHome(homeSource: string, files: RunLogin['files']): Promise<void> {
  await mkdir(homeSource, { mode: 0o700 });
  for (const [name, contents] of Object.entries(files)) {
    const path = join(homeSource, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, { mode: 0o600 });
  }
}

export async function openSandbox(
  request: SandboxRequest,
  host: SandboxHost = HOST,
): Promise<Result<OpenSandbox, AgentFailure>> {
  // The skill parser refuses a skill that names such a backend; AGENT_BACKEND can still choose one.
  // `configuration` sends the run to its next fallback.
  if (!runsSandboxed(request.backend)) {
    const detail = `web-reader skills cannot run on ${request.backend}`;
    return err({ kind: 'configuration', backend: request.backend, detail });
  }
  const login = await obtainLogin(request, host);
  if (!login.ok)
    return err({ kind: 'provider-authentication', backend: request.backend, detail: login.error });

  const runDir = await mkdtemp(join(tmpdir(), 'reclaw-sandbox-'));
  const removeRunDir = () => rm(runDir, { recursive: true, force: true });
  try {
    const homeSource = join(runDir, 'home');
    const egressSocket = join(runDir, 'egress.sock');
    await writeHome(homeSource, login.value.files);
    const layout = {
      home: host.home,
      homeSource,
      egressSocket,
      path: await storePath(request.env.PATH ?? ''),
      systemProfile: await realpath('/run/current-system'),
      mounts: await resolveMounts(request, host.home),
    };
    const proxy = await startEgressProxy(egressSocket);
    return ok({
      wrap: (argv) => sandboxArgv(layout, argv),
      env: login.value.env,
      close: async () => {
        await proxy.close();
        await removeRunDir();
      },
    });
  } catch (e) {
    await removeRunDir();
    const detail = `sandbox could not be opened: ${errorMessage(e)}`;
    return err({ kind: 'configuration', backend: request.backend, detail });
  }
}
