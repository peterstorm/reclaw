import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpawnFn } from './agent-backends/types.js';
import { createIsolatedModel } from './isolated-model.js';

const stream = (text: string): ReadableStream =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

const frames = (...list: readonly unknown[]): string =>
  list.map((f) => JSON.stringify(f)).join('\n');
const INIT = { type: 'system', subtype: 'init', tools: [], mcp_servers: [], plugins: ['listed'] };
const RESULT = { type: 'result', subtype: 'success', result: 'the reply', session_id: 's' };

/** A fake CLI printing `stdout`; records how it was started. */
function fakeCli(stdout: string, exitCode = 0) {
  const seen = { args: [] as string[], cwd: '', stdin: '', env: {} as Record<string, unknown> };
  const spawn: SpawnFn = (args, { cwd, env }) => {
    Object.assign(seen, { args, cwd, env });
    return {
      stdin: {
        write: (data) => {
          seen.stdin += new TextDecoder().decode(data);
          return data.length;
        },
        end: () => {},
        flush: () => {},
      },
      stdout: stream(stdout),
      stderr: stream(''),
      exited: Promise.resolve(exitCode),
      kill: () => {},
    };
  };
  return { seen, model: createIsolatedModel({ containment: { kind: 'none' }, spawn }) };
}

describe('createIsolatedModel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('starts the CLI without tools, MCP servers, settings, commands or a transcript', async () => {
    const { seen, model } = fakeCli(frames(INIT, RESULT));
    expect(await model('instructions', 'the email')).toEqual({ ok: true, value: 'the reply' });

    const flagValue = (flag: string) => seen.args[seen.args.indexOf(flag) + 1];
    expect(seen.args).toEqual(
      expect.arrayContaining([
        '--strict-mcp-config',
        '--no-session-persistence',
        '--disable-slash-commands',
        '--include-hook-events',
      ]),
    );
    expect(flagValue('--tools')).toBe('');
    expect(flagValue('--setting-sources')).toBe('');
    expect(flagValue('--system-prompt')).toBe('instructions');
    // Command lines are visible to every process on the host.
    expect(seen.args.join(' ')).not.toContain('the email');
    expect(seen.stdin).toBe('the email');
  });

  it('runs in its own directory, removed afterwards, without service secrets', async () => {
    vi.stubEnv('GMAIL_CLIENT_SECRET', 'secret');
    const { seen, model } = fakeCli(frames(INIT, RESULT));
    await model('i', 'x');
    expect(seen.cwd).toContain('reclaw-isolated-');
    expect(existsSync(seen.cwd)).toBe(false);
    expect(seen.env).not.toHaveProperty('GMAIL_CLIENT_SECRET');
  });

  it.each([
    ['a tool', frames({ ...INIT, tools: ['Bash'] }, RESULT)],
    ['an MCP server', frames({ ...INIT, mcp_servers: [{ name: 'x' }] }, RESULT)],
    ['a hook', frames(INIT, { type: 'system', subtype: 'hook_started' }, RESULT)],
    [
      'a tool and an error',
      frames({ ...INIT, tools: ['Bash'] }, { type: 'result', is_error: true }),
    ],
    ['no startup report', frames(RESULT)],
    ['a startup report without tools', frames({ type: 'system', subtype: 'init' }, RESULT)],
  ])('discards the reply of a run with %s', async (_name, output) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await fakeCli(output).model('i', 'x')).toEqual({
      ok: false,
      error: { kind: 'not-isolated' },
    });
  });

  it.each([
    ['a usage limit', "You've hit your session limit SECRET", { kind: 'quota-exhausted' }],
    ['another error', 'failed on SECRET', { kind: 'failed', reason: 'backend-reported' }],
  ])('reports %s without what the CLI printed', async (_name, message, error) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { model } = fakeCli(frames(INIT, { type: 'result', is_error: true, result: message }));
    expect(await model('i', 'x')).toEqual({ ok: false, error });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
  });

  it('keeps the output of a crashed run out of the failure', async () => {
    const { model } = fakeCli('raw SECRET output', 1);
    const result = await model('i', 'x');
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
});
