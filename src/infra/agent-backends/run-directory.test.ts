import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agyBackend } from './agy-backend.js';
import { resolveStorePath } from './run-directory.js';
import { runAgent, runAgentStreaming } from './runner.js';
import type { AgentOptions, SpawnFn } from './types.js';

const stream = (text: string) => new Response(text).body as ReadableStream;
const OUTPUT = [
  { event: 'init', conversation_id: 'c-1' },
  {
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'hi' },
  },
  { event: 'result', result: { conversation_id: 'c-1', status: 'SUCCESS' } },
]
  .map((event) => JSON.stringify(event))
  .join('\n');

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reclaw-run-directory-test-'));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

/** An agy that notes what it was given while its files still exist. */
function fakeAgy({ stdout = OUTPUT, stderr = '', exitCode = 0 } = {}) {
  const seen: { directory: string; agent: string; mode: number; stdin: string }[] = [];
  const spawn: SpawnFn = (argv) => {
    const directory = argv[argv.indexOf('--add-dir') + 1] ?? '';
    const run = {
      directory,
      agent: readFileSync(join(directory, '.agents/plugins/reclaw/agents/reclaw.md'), 'utf8'),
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
  const store = readdirSync('/', { withFileTypes: true }).some((entry) => entry.name === 'nix');

  it('leaves entries outside the store, and missing ones, as they are', async () => {
    expect(await resolveStorePath(`${cwd}:/no/such/directory`)).toBe(`${cwd}:/no/such/directory`);
  });

  it.runIf(store)('replaces a link into the store by its target, once', async () => {
    const target = `/nix/store/${readdirSync('/nix/store').find((name) => statSync(join('/nix/store', name)).isDirectory())}`;
    await symlink(target, join(cwd, 'bin'));
    expect(await resolveStorePath(`${join(cwd, 'bin')}:${target}:${cwd}`)).toBe(`${target}:${cwd}`);
  });
});
