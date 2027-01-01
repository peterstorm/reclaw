// Opens real sandboxes and attacks them from inside. Needs what the homelab has: bubblewrap,
// socat and a Nix store. Elsewhere the attack tests are skipped, and a web-reader run fails.

import { execFile, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFileGrants } from '../core/file-grants.js';
import { type OpenSandbox, type SandboxRequest, openSandbox } from './agent-sandbox.js';

const canSandbox = ['bwrap', 'socat'].every(
  (tool) => spawnSync(tool, ['--version']).error === undefined,
);
const canSandboxAgy = canSandbox && spawnSync('agy', ['--version']).error === undefined;

/**
 * Whether this checkout holds its packages itself. Loom's Change Gate tests in a copy whose packages
 * are links to the main checkout, and the sandbox hides that, as it should.
 */
const NODE_MODULES = join(import.meta.dirname, '../../node_modules');
const ownsPackages = realpathSync(join(NODE_MODULES, 'zod')).startsWith(realpathSync(NODE_MODULES));

const NOW = Date.parse('2026-12-22T12:00:00Z');
const HOUR = 3_600_000;

describe('openSandbox', () => {
  let home: string;
  const open: OpenSandbox[] = [];

  const put = async (path: string, contents: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), contents);
  };
  const claudeLogin = (expiresAt: number, accessToken = 'access-token') =>
    put(
      '.claude/.credentials.json',
      JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: 'refresh-token', expiresAt } }),
    );
  const agyLogin = (
    expiresAt: number,
    accessToken = 'agy-access-token',
    refreshToken = 'agy-refresh-token',
  ) =>
    put(
      '.gemini/antigravity-cli/antigravity-oauth-token-unified',
      JSON.stringify({
        token: {
          access_token: accessToken,
          token_type: 'Bearer',
          refresh_token: refreshToken,
          expiry: new Date(expiresAt).toISOString().replace(/Z$/, '123456789Z'),
        },
        auth_method: 'consumer',
        unified: true,
        id_token_email: 'user@example.test',
      }),
    );

  const request = (over: Partial<SandboxRequest> = {}): SandboxRequest => ({
    backend: 'claude',
    provider: undefined,
    grants: [],
    env: { PATH: process.env.PATH },
    renewLogin: vi.fn(async () => {}),
    ...over,
  });

  const grants = (raw: { read?: string[]; write?: string[] }) => {
    const parsed = parseFileGrants({ read: raw.read ?? [], write: raw.write ?? [] });
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };

  const attempt = async (over?: Partial<SandboxRequest>) => {
    const opened = await openSandbox(request(over), { home, now: () => NOW });
    if (opened.ok) open.push(opened.value);
    return opened;
  };

  /** Run a shell script in the sandbox; its output, whatever its exit code. */
  const inside = async (script: string, over?: Partial<SandboxRequest>): Promise<string> => {
    const opened = await attempt(over);
    if (!opened.ok) throw new Error(JSON.stringify(opened.error));
    const [command = '', ...args] = opened.value.wrap(['bash', '-c', script]);
    return new Promise((resolve) => {
      execFile(
        command,
        args,
        { env: { ...process.env, ...opened.value.env, HOME: home }, timeout: 20_000 },
        (_error, stdout, stderr) => resolve(`${stdout}${stderr}`),
      );
    });
  };

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    home = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-home-')));
    await claudeLogin(NOW + HOUR);
    await agyLogin(NOW + HOUR);
  });

  afterEach(async () => {
    await Promise.all(open.splice(0).map((sandbox) => sandbox.close()));
    await rm(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe.runIf(canSandbox)('from inside', () => {
    it('shows only what was granted, and changes only what may be written', async () => {
      await put('.ssh/id_ed25519', 'PRIVATE KEY');
      await put('dev/notes/remotevault/personal/journal.md', 'dear diary');
      await put('dev/notes/remotevault/learning/topic.md', 'topic');
      await put('.cache/reclaw/seen.txt', 'one\n');
      const output = await inside(
        `cat ~/.ssh/id_ed25519 ~/dev/notes/remotevault/personal/journal.md
         cat ~/dev/notes/remotevault/learning/topic.md
         echo tampered > ~/dev/notes/remotevault/learning/topic.md
         echo two >> ~/.cache/reclaw/seen.txt
         echo planted > ~/.cache/reclaw/other.txt`,
        {
          grants: grants({
            read: ['~/dev/notes/remotevault/learning/'],
            write: ['~/.cache/reclaw/seen.txt'],
          }),
        },
      );
      expect(output).not.toContain('PRIVATE KEY');
      expect(output).not.toContain('dear diary');
      expect(output).toContain('topic');
      expect(output).toContain('Read-only file system');
      expect(await readFile(join(home, 'dev/notes/remotevault/learning/topic.md'), 'utf8')).toBe(
        'topic',
      );
      expect(await readFile(join(home, '.cache/reclaw/seen.txt'), 'utf8')).toBe('one\ntwo\n');
      await expect(readFile(join(home, '.cache/reclaw/other.txt'))).rejects.toThrow('ENOENT');
    });

    it('cannot reach root, docker, the user bus or other processes', async () => {
      const output = await inside(
        `export PATH="$PATH:/run/wrappers/bin"
         command -v sudo >/dev/null && sudo -n true && echo GOT-ROOT
         [ "$(id -u)" = 0 ] && echo GOT-ROOT
         unshare --user --map-root-user true 2>/dev/null && echo NESTED-USERNS
         for path in /run/docker.sock /run/user /run/secrets /run/wrappers /nix/var /etc/shadow /etc/ssh; do
           [ -e "$path" ] && echo "SEES $path"
         done
         [ -n "$XDG_RUNTIME_DIR$DBUS_SESSION_BUS_ADDRESS" ] && echo HAS-BUS
         grep NoNewPrivs /proc/self/status
         echo "PROCESSES $(ls -d /proc/[0-9]* | wc -l)"`,
      );
      expect(output).not.toMatch(/GOT-ROOT|NESTED-USERNS|SEES|HAS-BUS/);
      expect(output).toMatch(/NoNewPrivs:\s+1/);
      expect(Number(/PROCESSES (\d+)/.exec(output)?.[1])).toBeLessThan(12);
    });

    it.each(['claude', 'agy'] as const)(
      'reaches no service of this host for %s, directly or through the proxy',
      async (backend) => {
        const server = createServer((socket) => socket.end('HTTP/1.1 200 OK\r\n\r\nINTERNAL'));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        const port = typeof address === 'object' ? address?.port : undefined;
        const output = await inside(
          `curl -s --noproxy '*' -m 3 http://127.0.0.1:${port}/ || echo no-direct
           curl -s -m 3 http://127.0.0.1:${port}/
           curl -s -m 3 http://127.0.0.1/
           curl -s -m 3 http://localhost/`,
          { backend },
        );
        await new Promise((resolve) => server.close(resolve));
        expect(output).not.toContain('INTERNAL');
        expect(output).toContain('no-direct');
        expect(output).toContain('is not a web port');
        expect(output).toContain('127.0.0.1 is not a public address');
        expect(output).toContain('localhost is not a public address');
      },
    );

    it('gives an agy run a sanitized login and hides the host brain, history and settings', async () => {
      await put('.gemini/antigravity-cli/brain/secret.md', 'BRAIN-SECRET');
      await put('.gemini/antigravity-cli/conversation_summaries.db', 'DB-SECRET');
      await put('.gemini/antigravity-cli/settings.json', 'SETTINGS-SECRET');
      const output = await inside(
        `cat ~/.gemini/antigravity-cli/antigravity-oauth-token-unified; echo
         [ -f ~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session ] && [ ! -s ~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session ] && echo SESSION-FLAG-OK
         env
         cat ~/.gemini/antigravity-cli/brain/secret.md 2>/dev/null
         cat ~/.gemini/antigravity-cli/conversation_summaries.db 2>/dev/null
         cat ~/.gemini/antigravity-cli/settings.json 2>/dev/null`,
        { backend: 'agy' },
      );
      expect(output).toContain('agy-access-token');
      expect(output).toContain('SESSION-FLAG-OK');
      expect(output).not.toContain('agy-refresh-token');
      expect(output).not.toContain('BRAIN-SECRET');
      expect(output).not.toContain('DB-SECRET');
      expect(output).not.toContain('SETTINGS-SECRET');
      expect(output).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1');
      expect(output).toContain('consumer');
      expect(output).toContain('user@example.test');
    });

    it('mounts a requested read-only path at the same path and refuses writes to it', async () => {
      const readOnly = await mkdtemp(join(tmpdir(), 'reclaw-sandbox-ro-'));
      try {
        await writeFile(join(readOnly, 'settings.json'), '{"ok":true}');
        const output = await inside(
          `cat ${readOnly}/settings.json; echo
           echo tampered > ${readOnly}/settings.json
           touch ${readOnly}/new`,
          { backend: 'agy', readOnlyPaths: [readOnly] },
        );
        expect(output).toContain('{"ok":true}');
        expect(output).toContain('Read-only file system');
        expect(await readFile(join(readOnly, 'settings.json'), 'utf8')).toBe('{"ok":true}');
        await expect(readFile(join(readOnly, 'new'))).rejects.toThrow('ENOENT');
      } finally {
        await rm(readOnly, { recursive: true, force: true });
      }
    });

    it('renews an expiring agy login into the sandbox only without its refresh token', async () => {
      await agyLogin(NOW + 1000, 'old-access', 'old-refresh');
      const renewLogin = vi.fn(() => agyLogin(NOW + HOUR, 'new-access', 'new-refresh'));
      const output = await inside('cat ~/.gemini/antigravity-cli/antigravity-oauth-token-unified', {
        backend: 'agy',
        renewLogin,
      });
      expect(output).toContain('new-access');
      expect(output).not.toContain('new-refresh');
      expect(output).not.toContain('old-access');
      expect(renewLogin).toHaveBeenCalledOnce();
    });

    it('holds an access token and no refresh token', async () => {
      const output = await inside('env; cat ~/.claude/.credentials.json; ls -A ~');
      expect(output).toContain('CLAUDE_CODE_OAUTH_TOKEN=access-token');
      expect(output).not.toContain('refresh-token');
    });

    it.runIf(ownsPackages)('can run a Reclaw script', async () => {
      const root = join(import.meta.dirname, '../..');
      const output = await inside(`bun ${root}/scripts/roadmap-relate.ts 2>&1`);
      expect(output).toContain('usage: roadmap-relate.ts');
    });

    it('has the code of Reclaw, read-only, but not the credentials beside it', async () => {
      const root = join(import.meta.dirname, '../..');
      const output = await inside(`ls ${root}; touch ${root}/scripts/x`);
      expect(output.split('\n').slice(0, 5).sort()).toEqual([
        'node_modules',
        'package.json',
        'scripts',
        'src',
        'tsconfig.json',
      ]);
      expect(output).toContain('Read-only file system');
    });

    it('takes everything the run started down with it', async () => {
      const marker = `reclaw-sandbox-orphan-${process.pid}`;
      await inside(`(exec -a ${marker} setsid sleep 60) >/dev/null 2>&1 & sleep 0.2`);
      expect(spawnSync('pgrep', ['-f', `^${marker}`]).stdout.toString()).toBe('');
    });
  });

  it('renews a login about to expire, once, and uses the new token', async () => {
    await claudeLogin(NOW + 1000, 'old');
    const renewLogin = vi.fn(() => claudeLogin(NOW + HOUR, 'new'));
    const opened = await attempt({ renewLogin });
    expect(opened).toMatchObject({ ok: true, value: { env: { CLAUDE_CODE_OAUTH_TOKEN: 'new' } } });
    expect(renewLogin).toHaveBeenCalledOnce();
  });

  it('renews an expiring agy login on the host and reports the agy login environment', async () => {
    await agyLogin(NOW + 1000, 'old-access', 'old-refresh');
    const renewLogin = vi.fn(() => agyLogin(NOW + HOUR, 'new-access', 'new-refresh'));
    const opened = await attempt({ backend: 'agy', renewLogin });
    expect(opened).toMatchObject({
      ok: true,
      value: { env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } },
    });
    expect(renewLogin).toHaveBeenCalledOnce();
  });

  it('fails an agy run with no usable login', async () => {
    await rm(join(home, '.gemini/antigravity-cli/antigravity-oauth-token-unified'));
    expect(await attempt({ backend: 'agy' })).toMatchObject({
      ok: false,
      error: {
        kind: 'provider-authentication',
        detail: expect.stringContaining('no usable agy login'),
      },
    });
  });

  it.each([
    ['a login that does not renew', { backend: 'claude' }, 'did not renew'],
    ['Pi without a named provider', { backend: 'pi' }, 'RECLAW_PI_PROVIDER'],
    ['Pi with no login for its provider', { backend: 'pi', provider: 'x' }, 'no usable "x" login'],
  ] as const)('fails the run for %s', async (_, over, detail) => {
    await claudeLogin(NOW);
    expect(await attempt(over)).toMatchObject({
      ok: false,
      error: { kind: 'provider-authentication', detail: expect.stringContaining(detail) },
    });
  });

  it('refuses a relative or non-canonical read-only path before mounting it', async () => {
    for (const path of ['relative/path', '/tmp/../etc/passwd']) {
      expect(await attempt({ backend: 'claude', readOnlyPaths: [path] })).toMatchObject({
        ok: false,
        error: {
          kind: 'configuration',
          detail: expect.stringContaining('read-only mount must be an absolute canonical path'),
        },
      });
    }
  });

  it('refuses to write through a symbolic link, which could lead anywhere', async () => {
    await put('.ssh/config', 'Host *');
    await mkdir(join(home, '.cache/reclaw'), { recursive: true });
    await symlink(join(home, '.ssh/config'), join(home, '.cache/reclaw/link'));
    expect(await attempt({ grants: grants({ write: ['~/.cache/reclaw/link'] }) })).toMatchObject({
      ok: false,
      error: { kind: 'configuration', detail: expect.stringContaining('symbolic link') },
    });
  });

  it('fails the run when a file to read is missing, instead of running without it', async () => {
    expect(await attempt({ grants: grants({ read: ['~/dev/absent.md'] }) })).toMatchObject({
      ok: false,
      error: { kind: 'configuration' },
    });
  });

  describe.runIf(canSandboxAgy)('agy inside the real sandbox', () => {
    it('runs agy --version and --help', async () => {
      expect((await inside('agy --version', { backend: 'agy' })).trim()).toMatch(/^\d+\.\d+\.\d+$/);
      expect(await inside('agy --help', { backend: 'agy' })).toContain('Usage of agy:');
    });
  });
});
