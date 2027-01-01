import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentContainmentSchema } from '../../core/agent-containment.js';
import { err, ok } from '../../core/types.js';
import type { OpenSandbox } from '../agent-sandbox.js';
import { agyBackend } from './agy-backend.js';
import { claudeBackend } from './claude-backend.js';
import { runAgent, runAgentStreaming } from './runner.js';
import type { AgentOptions, SpawnFn } from './types.js';

const stream = (text: string) => new Response(text).body as ReadableStream;
const RESULT = JSON.stringify({
  type: 'result',
  subtype: 'success',
  result: 'hi',
  session_id: 's',
});

function setup(exitCode = 0) {
  const spawned: { argv: string[]; env: Record<string, string | undefined> }[] = [];
  const spawn: SpawnFn = (argv, { env }) => {
    spawned.push({ argv, env });
    return {
      stdin: { write: () => 0, end: () => {}, flush: () => {} },
      stdout: stream(exitCode === 0 ? RESULT : ''),
      stderr: stream(''),
      exited: Promise.resolve(exitCode),
      kill: () => {},
    };
  };
  const sandbox: OpenSandbox = {
    wrap: (argv) => ['bwrap', '--', ...argv],
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'run-only' },
    close: vi.fn(async () => {}),
  };
  const openSandbox = vi.fn<NonNullable<AgentOptions['_openSandbox']>>(async () => ok(sandbox));
  const options: AgentOptions = {
    prompt: 'p',
    cwd: '/tmp',
    allowedTools: ['WebFetch'],
    timeoutMs: 1000,
    sandbox: [],
    _spawn: spawn,
    _openSandbox: openSandbox,
  };
  return { spawned, sandbox, openSandbox, options };
}

afterEach(() => vi.restoreAllMocks());

const RUNNERS = [
  ['runAgent', runAgent],
  [
    'runAgentStreaming',
    (...[backend, options]: Parameters<typeof runAgent>) =>
      runAgentStreaming(backend, options, () => {}),
  ],
] as const;

describe.each(RUNNERS)('%s with a sandbox', (_, run) => {
  it('runs the agent in it with its login, forgets the session, and closes it', async () => {
    const { spawned, sandbox, options } = setup();
    expect(await run(claudeBackend, options)).toMatchObject({
      ok: true,
      output: 'hi',
      sessionId: null,
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.argv.slice(0, 3)).toEqual(['bwrap', '--', 'claude']);
    expect(spawned[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('run-only');
    expect(sandbox.close).toHaveBeenCalledOnce();
  });

  it('never runs unsandboxed when the sandbox cannot be opened', async () => {
    const { spawned, openSandbox, options } = setup();
    const failure = { kind: 'configuration', backend: 'claude', detail: 'no' } as const;
    openSandbox.mockResolvedValue(err(failure));
    expect(await run(claudeBackend, options)).toEqual({ ok: false, failure });
    expect(spawned).toEqual([]);
  });

  it('closes it after a failed run too', async () => {
    const { sandbox, options } = setup(1);
    expect(await run(claudeBackend, options)).toMatchObject({ ok: false });
    expect(sandbox.close).toHaveBeenCalledOnce();
  });
});

describe('runAgent', () => {
  it('puts the sandbox inside the run scope, so tearing the scope down reaches it', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { spawned, options } = setup();
    const containment = agentContainmentSchema.parse({
      kind: 'systemd-scope',
      slice: 'agents.slice',
      bindsTo: null,
      runtimeMaxSec: 60,
    });
    await runAgent(claudeBackend, { ...options, containment });
    const argv = spawned[0]?.argv ?? [];
    expect(argv[0]).toBe('systemd-run');
    expect(argv.slice(argv.indexOf('--') + 1, argv.indexOf('--') + 2)).toEqual(['bwrap']);
  });

  it('renews a login with a tool-less run on the host', async () => {
    const { spawned, sandbox, openSandbox, options } = setup();
    openSandbox.mockImplementation(async ({ renewLogin }) => {
      await renewLogin();
      return ok(sandbox);
    });
    await runAgent(claudeBackend, options);
    expect(spawned.map(({ argv }) => argv[0])).toEqual(['claude', 'bwrap']);
    expect(spawned[0]?.argv).toEqual(expect.arrayContaining(['--tools', '']));
    expect(spawned[0]?.argv).not.toContain('--allowedTools');
  });

  it('keeps the session of a run that was not sandboxed', async () => {
    const { sandbox: _sandbox, ...options } = setup().options;
    expect(await runAgent(claudeBackend, options)).toMatchObject({ sessionId: 's' });
  });
});

const AGY_OUTPUT = [
  JSON.stringify({ event: 'init', conversation_id: 'c-1' }),
  JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'hi' },
  }),
  JSON.stringify({ event: 'result', result: { conversation_id: 'c-1', status: 'SUCCESS' } }),
].join('\n');

type AgySpawn = {
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  readonly settings: unknown;
};

function setupAgy() {
  const spawned: AgySpawn[] = [];
  const spawn: SpawnFn = (argv, { env }) => {
    const settingsPath = argv[argv.indexOf('--settings') + 1];
    const settings: unknown =
      settingsPath === undefined ? undefined : JSON.parse(readFileSync(settingsPath, 'utf8'));
    spawned.push({ argv, env, settings });
    return {
      stdin: { write: () => 0, end: () => {}, flush: () => {} },
      stdout: stream(AGY_OUTPUT),
      stderr: stream(''),
      exited: Promise.resolve(0),
      kill: () => {},
    };
  };
  const sandbox: OpenSandbox = {
    wrap: (argv) => ['bwrap', '--', ...argv],
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
    close: vi.fn(async () => {}),
  };
  const requests: Parameters<NonNullable<AgentOptions['_openSandbox']>>[0][] = [];
  const openSandbox = vi.fn<NonNullable<AgentOptions['_openSandbox']>>(async (request) => {
    requests.push(request);
    return ok(sandbox);
  });
  const options: AgentOptions = {
    prompt: 'p',
    cwd: '/tmp',
    allowedTools: ['Bash'],
    timeoutMs: 1000,
    sandbox: [],
    _spawn: spawn,
    _openSandbox: openSandbox,
  };
  return { spawned, sandbox, openSandbox, requests, options };
}

describe.each(RUNNERS)('%s with a sandboxed agy run', (_, run) => {
  it('mounts its run directory read-only, runs agy inside the sandbox, and forgets the session', async () => {
    const { spawned, requests, sandbox, options } = setupAgy();
    const result = await run(agyBackend, options);
    expect(result).toMatchObject({ ok: true, output: 'hi', sessionId: null });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.argv.slice(0, 3)).toEqual(['bwrap', '--', 'agy']);
    expect(spawned[0]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    const request = requests[0];
    const runDirectory = request?.readOnlyPaths?.[0] ?? '';
    expect(runDirectory).not.toBe('');
    expect(spawned[0]?.argv).toContain(runDirectory);
    expect(request?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(spawned[0]?.settings).toMatchObject({
      agentMode: '',
      toolPermission: 'request-review',
      enableTerminalSandbox: false,
    });
    expect(existsSync(runDirectory)).toBe(false);
    expect(sandbox.close).toHaveBeenCalledOnce();
  });

  it('removes the run directory when the sandbox cannot be opened', async () => {
    const { spawned, openSandbox, options } = setupAgy();
    let runDirectory = '';
    openSandbox.mockImplementation(async (request) => {
      runDirectory = request.readOnlyPaths?.[0] ?? '';
      expect(existsSync(runDirectory)).toBe(true);
      return err({ kind: 'configuration', backend: 'agy', detail: 'no' });
    });
    expect(await run(agyBackend, options)).toMatchObject({
      ok: false,
      failure: { kind: 'configuration' },
    });
    expect(runDirectory).not.toBe('');
    expect(existsSync(runDirectory)).toBe(false);
    expect(spawned).toEqual([]);
  });

  it('renews an agy login on the host, outside the sandbox and with no tools', async () => {
    const { spawned, sandbox, openSandbox, options } = setupAgy();
    openSandbox.mockImplementation(async ({ renewLogin }) => {
      await renewLogin();
      return ok(sandbox);
    });
    await run(agyBackend, options);
    expect(spawned).toHaveLength(2);
    expect(spawned[0]?.argv[0]).toBe('agy');
    expect(spawned[0]?.settings).toMatchObject({
      agentMode: '',
      toolPermission: 'request-review',
      permissions: { allow: [] },
    });
    expect(spawned[1]?.argv[0]).toBe('bwrap');
  });
});
