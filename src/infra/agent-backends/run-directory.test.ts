import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agyBackend } from './agy-backend.js';
import {
  openRunDirectory,
  parseGitDirPointer,
  resolveGitDirectories,
  resolveStorePath,
} from './run-directory.js';
import { runAgent, runAgentStreaming } from './runner.js';
import type { AgentOptions, FileBackend, LaunchOptions, SpawnFn } from './types.js';

const HAS_STORE = existsSync('/nix/store');
const storeDirectory = (): string => {
  const name = readdirSync('/nix/store').find((entry) =>
    statSync(join('/nix/store', entry)).isDirectory(),
  );
  if (name === undefined) throw new Error('the Nix store has no directory');
  return join('/nix/store', name);
};

const stream = (text: string) => new Response(text).body as ReadableStream;
const lines = (...events: object[]) => events.map((event) => JSON.stringify(event)).join('\n');
const INIT = { event: 'init', conversation_id: 'c-1' };
const step = (step_index: number, step_type: string, state: string, text_delta?: string) => ({
  event: 'step_update',
  step_update: { step_index, step_type, state, text_delta },
});
const result = (more: object = {}) => ({
  event: 'result',
  result: { conversation_id: 'c-1', status: 'SUCCESS', ...more },
});
const ANSWER = step(1, 'agent_response', 'DONE', 'hi');
const OUTPUT = lines(INIT, ANSWER, result());

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reclaw-run-directory-test-'));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

/** An agy that notes what it was given while its files still exist. */
function fakeAgy({ stdout = OUTPUT, stderr = '', exitCode = 0 } = {}) {
  const seen: {
    argv: readonly string[];
    path: string | undefined;
    directory: string;
    agent: string;
    settings: string;
    mode: number;
    stdin: string;
  }[] = [];
  const spawn: SpawnFn = (argv, { env }) => {
    const directory = argv[argv.indexOf('--add-dir') + 1] ?? '';
    const run = {
      argv,
      path: env?.PATH,
      directory,
      agent: readFileSync(join(directory, '.agents/plugins/reclaw/agents/reclaw.md'), 'utf8'),
      settings: readFileSync(join(directory, 'settings.json'), 'utf8'),
      mode: statSync(join(directory, 'settings.json')).mode & 0o777,
      stdin: '',
    };
    seen.push(run);
    return {
      stdin: {
        write: (data) => {
          run.stdin += typeof data === 'string' ? data : new TextDecoder().decode(data);
          return 0;
        },
        end: () => {},
        flush: () => {},
      },
      stdout: stream(stdout),
      stderr: stream(stderr),
      exited: Promise.resolve(exitCode),
      kill: () => {},
    };
  };
  const options: AgentOptions = {
    prompt: 'the prompt',
    cwd,
    allowedTools: ['Read'],
    timeoutMs: 1000,
    _spawn: spawn,
  };
  return { seen, options };
}

const configHome = (): string => {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
};

const RUNNERS = [
  ['runAgent', runAgent],
  [
    'runAgentStreaming',
    (...[backend, options]: Parameters<typeof runAgent>) =>
      runAgentStreaming(backend, options, () => {}),
  ],
] as const;

describe.each(RUNNERS)('%s with a backend that needs files', (_, run) => {
  it('writes them privately for the run, and removes them after it', async () => {
    await writeFile(join(cwd, 'CLAUDE.md'), 'Workspace rules.');
    const { seen, options } = fakeAgy();
    expect(await run(agyBackend, options)).toMatchObject({
      ok: true,
      output: 'hi',
      sessionId: 'c-1',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.agent).toContain('Workspace rules.');
    expect(seen[0]?.mode).toBe(0o600);
    expect(JSON.parse(seen[0]?.stdin ?? '').message.content).toBe('the prompt');
    expect(existsSync(seen[0]?.directory ?? '')).toBe(false);
  });

  it("removes them after a failed run, and reports agy's error rather than its stderr", async () => {
    const error = 'conversation "c-0" not found';
    const { seen, options } = fakeAgy({
      stdout: JSON.stringify({ event: 'result', result: { status: 'ERROR', error } }),
      stderr: 'AGY_ERROR: {"trace":"429429"}',
      exitCode: 1,
    });
    expect(await run(agyBackend, options)).toMatchObject({
      ok: false,
      failure: { kind: 'session-invalid', detail: error },
    });
    expect(existsSync(seen[0]?.directory ?? '')).toBe(false);
  });

  it('keeps the answer when the files cannot be removed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { seen, options } = fakeAgy();
    const spawn: SpawnFn = (...args) => {
      const proc = options._spawn?.(...args);
      if (proc === undefined) throw new Error('no fake agy');
      const locked = join(seen[0]?.directory ?? '', 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'file'), '');
      chmodSync(locked, 0o500);
      return proc;
    };
    const result = await run(agyBackend, { ...options, _spawn: spawn });
    const directory = seen[0]?.directory ?? '';
    chmodSync(join(directory, 'locked'), 0o700);
    await rm(directory, { recursive: true });
    expect(result).toMatchObject({ ok: true, output: 'hi' });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(directory));
    logged.mockRestore();
  });

  it('passes on the system prompt, model, session and skills', async () => {
    const { seen, options } = fakeAgy();
    await run(agyBackend, {
      ...options,
      allowedTools: ['Skill'],
      appendSystemPrompt: 'Persona.',
      modelSelection: { model: 'gemini-helium-high' },
      resumeSessionId: 'c-0',
      skillDirectories: ['/skills/vault'],
    });
    const argv = seen[0]?.argv ?? [];
    expect(argv[argv.indexOf('--model') + 1]).toBe('gemini-helium-high');
    expect(argv[argv.indexOf('--conversation') + 1]).toBe('c-0');
    expect(seen[0]?.agent).toContain('Persona.');
    expect(seen[0]?.agent).toContain('skills: ["/skills/vault"]');
  });

  it('takes a run out of the command sandbox only when it asks for the host', async () => {
    const { seen, options } = fakeAgy();
    const withCommands: AgentOptions = { ...options, allowedTools: ['Bash'] };
    await run(agyBackend, withCommands);
    await run(agyBackend, { ...withCommands, hostAccess: true });
    expect(seen.map(({ settings }) => JSON.parse(settings).enableTerminalSandbox)).toEqual([
      true,
      false,
    ]);
  });

  it.runIf(HAS_STORE)('gives it a PATH that works where /run is hidden', async () => {
    const target = storeDirectory();
    await symlink(target, join(cwd, 'bin'));
    vi.stubEnv('PATH', join(cwd, 'bin'));
    const { seen, options } = fakeAgy();
    await run(agyBackend, options);
    vi.unstubAllEnvs();
    expect(seen[0]?.path).toBe(target);
  });

  it.each([
    ['ends at a tool call', [INIT, ANSWER, step(2, 'tool', 'DONE'), result()], 'protocol'],
    ['is cut off before the result', [INIT, ANSWER], 'protocol'],
    [
      'is refused what it needs',
      [INIT, ANSWER, step(2, 'tool', 'ERROR'), result({ denied_actions: [{ action: 'command' }] })],
      'configuration',
    ],
  ])('fails a run that %s, instead of delivering its narration', async (_, events, kind) => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { options } = fakeAgy({ stdout: lines(...events) });
    expect(await run(agyBackend, options)).toMatchObject({
      ok: false,
      failure: { kind, backend: 'agy' },
    });
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('delivers an answer given despite a refusal, and logs what was refused', async () => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const denied = result({ denied_actions: [{ action: 'command' }] });
    const { options } = fakeAgy({ stdout: lines(INIT, ANSWER, denied) });
    expect(await run(agyBackend, options)).toMatchObject({ ok: true, output: 'hi' });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('refused: command'));
    logged.mockRestore();
  });

  it('reports what agy wrote to stderr when it died without a result', async () => {
    const { options } = fakeAgy({ stdout: lines(INIT), stderr: 'panic: no space', exitCode: 2 });
    expect(await run(agyBackend, options)).toMatchObject({
      ok: false,
      failure: { detail: expect.stringContaining('panic: no space') },
    });
  });

  it.each([
    ['ENOSPC', 'spawn'],
    ['EMFILE', 'spawn'],
    ['EACCES', 'configuration'],
  ])('calls %s while preparing the files a %s failure', async (code, kind) => {
    const { seen, options } = fakeAgy();
    const failing: FileBackend = {
      ...agyBackend,
      planLaunch: () => {
        throw Object.assign(new Error(`${code}: write`), { code });
      },
    };
    expect(await run(failing, options)).toMatchObject({
      ok: false,
      failure: { kind, backend: 'agy', detail: expect.stringContaining(code) },
    });
    expect(seen).toEqual([]);
  });

  it('leaves nothing behind when only some of the files could be written', async () => {
    let directory = '';
    const colliding: FileBackend = {
      ...agyBackend,
      planLaunch: ({ runDirectory }) => {
        directory = runDirectory;
        // `a` is a file by the time `a/b` needs it to be a directory.
        return { argv: ['agy'], stdin: '', files: { a: 'the prompt', 'a/b': '' } };
      },
    };
    const { seen, options } = fakeAgy();
    expect(await run(colliding, options)).toMatchObject({
      ok: false,
      failure: { kind: 'configuration' },
    });
    expect(directory).not.toBe('');
    expect(existsSync(directory)).toBe(false);
    expect(seen).toEqual([]);
  });

  it('starts nothing when a context file cannot be read', async () => {
    await mkdir(join(cwd, 'CLAUDE.md'));
    const { seen, options } = fakeAgy();
    expect(await run(agyBackend, options)).toMatchObject({
      ok: false,
      failure: { kind: 'configuration', backend: 'agy' },
    });
    expect(seen).toEqual([]);
  });
});

describe('resolveStorePath', () => {
  it('leaves entries outside the store, and missing ones, as they are', async () => {
    expect(await resolveStorePath(`${cwd}:/no/such/directory`)).toBe(`${cwd}:/no/such/directory`);
  });

  it.runIf(HAS_STORE)('replaces a link into the store by its target, once', async () => {
    const target = storeDirectory();
    await symlink(target, join(cwd, 'bin'));
    expect(await resolveStorePath(`${join(cwd, 'bin')}:${target}:${cwd}`)).toBe(`${target}:${cwd}`);
  });
});

// ─── Git directories ─────────────────────────────────────────────────────────

describe('parseGitDirPointer', () => {
  it('reads the path from a gitdir line, trimming surrounding whitespace', () => {
    expect(parseGitDirPointer('gitdir: /repo/.git/worktrees/linked\n')).toBe(
      '/repo/.git/worktrees/linked',
    );
    expect(parseGitDirPointer('  gitdir:   /repo/.git/worktrees/linked  \r\n')).toBe(
      '/repo/.git/worktrees/linked',
    );
  });

  it('returns null when the gitdir line is missing or empty', () => {
    expect(parseGitDirPointer('')).toBeNull();
    expect(parseGitDirPointer('not a gitdir pointer\n')).toBeNull();
    expect(parseGitDirPointer('gitdir:\n')).toBeNull();
    expect(parseGitDirPointer('gitdir:   \n')).toBeNull();
  });

  it('round-trips any path on a gitdir line', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => !/[\r\n]/.test(s) && s.trim() === s),
        fc.constantFrom('\n', '\r\n', ''),
        (path, eol) => {
          expect(parseGitDirPointer(`gitdir: ${path}${eol}`)).toBe(path);
        },
      ),
    );
  });

  it('returns null for content without any gitdir line', () => {
    fc.assert(
      fc.property(
        fc.string().filter((content) => !content.includes('gitdir:')),
        (content) => {
          expect(parseGitDirPointer(content)).toBeNull();
        },
      ),
    );
  });
});

describe('resolveGitDirectories', () => {
  const tempDirs: string[] = [];

  const makeTempDir = async (prefix: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  const git = (args: readonly string[], repo: string): string =>
    execFileSync('git', [...args], { cwd: repo, encoding: 'utf8' }).trim();

  const initRepo = async (): Promise<{ base: string; repo: string }> => {
    const base = await makeTempDir('reclaw-git-');
    const repo = join(base, 'repo');
    await mkdir(repo);
    git(['init', '-q'], repo);
    git(['config', 'user.email', 'reclaw@example.test'], repo);
    git(['config', 'user.name', 'Reclaw Test'], repo);
    await writeFile(join(repo, 'file.txt'), 'hello\n');
    git(['add', 'file.txt'], repo);
    git(['commit', '-q', '-m', 'init'], repo);
    return { base, repo };
  };

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('returns no git directories outside a repository', async () => {
    const dir = await makeTempDir('reclaw-not-git-');
    expect(await resolveGitDirectories(dir)).toEqual([]);
  });

  it('finds the repository .git directory from the root and a subdirectory', async () => {
    const { repo } = await initRepo();
    const gitDir = join(repo, '.git');
    const expected = [...new Set([gitDir, await realpath(gitDir)])];
    expect(await resolveGitDirectories(repo)).toEqual(expected);
    const nested = join(repo, 'a', 'b');
    await mkdir(nested, { recursive: true });
    expect(await resolveGitDirectories(nested)).toEqual(expected);
  });

  it('finds the worktree gitdir and the common gitdir of a linked worktree', async () => {
    const { base, repo } = await initRepo();
    const linked = join(base, 'linked');
    git(['worktree', 'add', '-q', linked, '-b', 'linked'], repo);
    const pointer = parseGitDirPointer(await readFile(join(linked, '.git'), 'utf8'));
    expect(pointer).not.toBeNull();
    if (pointer === null) return;
    const worktreeGitDir = resolve(linked, pointer);
    const commonDirContent = await readFile(join(worktreeGitDir, 'commondir'), 'utf8');
    const commonGitDir = resolve(worktreeGitDir, commonDirContent.trim());
    const found = await resolveGitDirectories(linked);
    expect(found).toEqual(expect.arrayContaining([worktreeGitDir, commonGitDir]));
    expect(new Set(found).size).toBe(found.length);
    const nested = join(linked, 'nested');
    await mkdir(nested);
    expect(await resolveGitDirectories(nested)).toEqual(found);
  });

  it('returns the worktree gitdir without throwing when commondir is missing', async () => {
    const { base, repo } = await initRepo();
    const linked = join(base, 'linked-no-common');
    git(['worktree', 'add', '-q', linked, '-b', 'linked-no-common'], repo);
    const pointer = parseGitDirPointer(await readFile(join(linked, '.git'), 'utf8'));
    if (pointer === null) throw new Error('expected gitdir pointer');
    const worktreeGitDir = resolve(linked, pointer);
    await rm(join(worktreeGitDir, 'commondir'));

    const found = await resolveGitDirectories(linked);
    expect(found).toEqual([...new Set([worktreeGitDir, await realpath(worktreeGitDir)])]);
  });

  it.skipIf(process.getuid?.() === 0)(
    'rethrows when a linked worktree commondir file is unreadable',
    async () => {
      const { base, repo } = await initRepo();
      const linked = join(base, 'linked-unreadable-common');
      git(['worktree', 'add', '-q', linked, '-b', 'linked-unreadable-common'], repo);
      const pointer = parseGitDirPointer(await readFile(join(linked, '.git'), 'utf8'));
      if (pointer === null) throw new Error('expected gitdir pointer');
      const commonFile = join(resolve(linked, pointer), 'commondir');
      chmodSync(commonFile, 0o000);
      try {
        await expect(resolveGitDirectories(linked)).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        chmodSync(commonFile, 0o600);
      }
    },
  );

  it('rethrows a .git lookup failure other than absence', async () => {
    const dir = await makeTempDir('reclaw-git-error-');
    const inner = join(dir, 'inner');
    await mkdir(inner);
    chmodSync(inner, 0o000);
    try {
      await expect(resolveGitDirectories(inner)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(inner, 0o700);
    }
  });
});

describe('openRunDirectory', () => {
  const observingBackend = (
    seen: LaunchOptions[],
    {
      contextFiles = [],
      files = {},
    }: Readonly<{
      contextFiles?: readonly string[];
      files?: Readonly<Record<string, string>>;
    }> = {},
  ): FileBackend => ({
    name: 'agy',
    startsFrom: 'files',
    contextFiles,
    cleanEnv: (env) => env,
    parseResult: () => ({ text: null, sessionId: null }),
    extractStreamDelta: () => null,
    extractSessionId: () => null,
    planLaunch: (opts) => {
      seen.push(opts);
      return { argv: ['agy'], stdin: '', files };
    },
  });

  it('passes cwd, git directories, session kind and cortex hook to planLaunch', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'reclaw-open-run-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const seen: LaunchOptions[] = [];
      const backend = observingBackend(seen, { contextFiles: ['CLAUDE.md'] });
      const opened = await openRunDirectory(backend, repo, {
        prompt: 'the prompt',
        allowedTools: [],
        skillDirectories: [],
        isolation: 'cli-sandbox',
        sessionKind: 'scheduled',
        cortexAgyHookScript: '/opt/cortex/hooks/scripts/agy-hook.sh',
      });
      await opened.remove();
      const gitDir = join(repo, '.git');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        prompt: 'the prompt',
        configHome: configHome(),
        cwd: repo,
        isolation: 'cli-sandbox',
        sessionKind: 'scheduled',
        cortexAgyHookScript: '/opt/cortex/hooks/scripts/agy-hook.sh',
        context: [],
      });
      expect(new Set(seen[0]?.gitDirectories)).toEqual(new Set([gitDir, await realpath(gitDir)]));
      expect(seen[0]?.runDirectory).toEqual(expect.any(String));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('forwards canonical realpath of a symlinked cwd alongside the lexical cwd', async () => {
    const base = await mkdtemp(join(tmpdir(), 'reclaw-open-symlink-'));
    try {
      const target = join(base, 'real-ws');
      const link = join(base, 'link-ws');
      await mkdir(target);
      await symlink(target, link);
      const seen: LaunchOptions[] = [];
      const backend = observingBackend(seen);
      const opened = await openRunDirectory(backend, link, {
        prompt: 'hi',
        allowedTools: ['Write'],
        skillDirectories: [],
        isolation: 'cli-sandbox',
        sessionKind: 'chat',
        cortexAgyHookScript: null,
      });
      await opened.remove();
      expect(seen[0]?.cwd).toBe(link);
      expect(seen[0]?.gitDirectories).toContain(await realpath(target));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('gives a sandboxed run no host context or git dirs, the sandbox home, and its run directory', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'reclaw-open-sandboxed-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      await writeFile(join(repo, 'CLAUDE.md'), 'HOST RULES');
      await mkdir(join(repo, '.claude'), { recursive: true });
      await writeFile(join(repo, '.claude/cortex-memory.local.md'), 'HOST MEMORY');
      const seen: LaunchOptions[] = [];
      const backend = observingBackend(seen, {
        contextFiles: ['CLAUDE.md', '.claude/cortex-memory.local.md'],
        files: { 'plan.txt': 'private' },
      });
      const opened = await openRunDirectory(backend, repo, {
        prompt: 'hi',
        allowedTools: [],
        skillDirectories: [],
        isolation: 'outer-sandbox',
        sessionKind: 'chat',
        cortexAgyHookScript: null,
      });
      expect(existsSync(join(opened.runDirectory, 'plan.txt'))).toBe(true);
      await opened.remove();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        isolation: 'outer-sandbox',
        cwd: homedir(),
        context: [],
        gitDirectories: [],
        runDirectory: opened.runDirectory,
      });
      expect(existsSync(opened.runDirectory)).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('passes an absolute XDG_CONFIG_HOME as configHome, ignoring a relative one', async () => {
    const seen: LaunchOptions[] = [];
    const backend = observingBackend(seen);
    const options = {
      prompt: 'hi',
      allowedTools: [],
      skillDirectories: [],
      isolation: 'cli-sandbox' as const,
      sessionKind: 'chat' as const,
      cortexAgyHookScript: null,
    };
    vi.stubEnv('XDG_CONFIG_HOME', '/custom/xdg');
    try {
      const absolute = await openRunDirectory(backend, cwd, options);
      await absolute.remove();
      expect(seen[0]?.configHome).toBe('/custom/xdg');
      vi.stubEnv('XDG_CONFIG_HOME', 'relative');
      const relative = await openRunDirectory(backend, cwd, options);
      await relative.remove();
      expect(seen[1]?.configHome).toBe(join(homedir(), '.config'));
      vi.stubEnv('XDG_CONFIG_HOME', undefined);
      const unset = await openRunDirectory(backend, cwd, options);
      await unset.remove();
      expect(seen[2]?.configHome).toBe(join(homedir(), '.config'));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
