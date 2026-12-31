import { describe, expect, it } from 'vitest';
import { runAgentStreaming } from './runner';
import type { AgentBackend, AgentOptions, SpawnFn, StreamChunk } from './types';

// A caller's stop (AbortSignal) ends a streaming run early: the run is killed,
// and the result is `ok` with what it streamed so far and the session it opened.

const encoder = new TextEncoder();

/** A run that streams `lines`, then hangs until killed (exit 137); counts kills. */
function streamThenHang(lines: readonly string[]): { spawn: SpawnFn; kills: () => number } {
  let kills = 0;
  const spawn: SpawnFn = () => {
    let stdout!: ReadableStreamDefaultController<Uint8Array>;
    let exit!: (code: number) => void;
    return {
      stdin: { write: () => 0, end: () => {}, flush: () => {} },
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          stdout = controller;
          for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
        },
      }),
      stderr: new ReadableStream({ start: (c) => c.close() }),
      exited: new Promise<number>((resolve) => {
        exit = resolve;
      }),
      kill: () => {
        kills++;
        stdout.close();
        exit(137);
      },
    };
  };
  return { spawn, kills: () => kills };
}

const backend: AgentBackend = {
  name: 'claude',
  startsFrom: 'argv',
  buildArgs: () => ['mock-cli'],
  cleanEnv: (env) => env,
  parseResult: () => ({ text: null, sessionId: null }),
  extractStreamDelta: (line) => {
    if (line === 'BLOCK') return { type: 'block_start', blockType: 'text' };
    if (line === 'DISCARD') return { type: 'discard_text' };
    return line.startsWith('TEXT:') ? { type: 'text', text: line.slice(5) } : null;
  },
  extractSessionId: (line) => (line.startsWith('SESSION:') ? line.slice(8) : null),
};

const options = (spawn: SpawnFn, signal: AbortSignal): AgentOptions => ({
  prompt: 'p',
  cwd: '/tmp',
  allowedTools: [],
  timeoutMs: 5000,
  signal,
  _spawn: spawn,
});

describe('runAgentStreaming with a stop signal', () => {
  it('kills the run on abort and returns the streamed text and session as ok', async () => {
    const run = streamThenHang(['SESSION:s-1', 'TEXT:half ', 'TEXT:an answer']);
    const stop = new AbortController();
    const chunks: StreamChunk[] = [];

    const result = await runAgentStreaming(backend, options(run.spawn, stop.signal), (chunk) => {
      chunks.push(chunk);
      if (chunks.length === 2) stop.abort();
    });

    expect(run.kills()).toBe(1);
    expect(result).toMatchObject({ ok: true, output: 'half an answer', sessionId: 's-1' });
  });

  it('leaves out the text the model gave up, and only that', async () => {
    const run = streamThenHang(['TEXT:Kept. ', 'BLOCK', 'TEXT:given up', 'DISCARD', 'TEXT:Again.']);
    const stop = new AbortController();
    const chunks: StreamChunk[] = [];

    const result = await runAgentStreaming(backend, options(run.spawn, stop.signal), (chunk) => {
      chunks.push(chunk);
      if (chunks.length === 5) stop.abort();
    });

    expect(result).toMatchObject({ ok: true, output: 'Kept. Again.' });
    expect(chunks.at(-1)).toEqual({ phase: 'text', text: 'Again.' });
  });

  it('does not spawn at all when already stopped', async () => {
    let spawned = false;
    const spawn: SpawnFn = () => {
      spawned = true;
      throw new Error('must not spawn');
    };
    const stop = new AbortController();
    stop.abort();

    const result = await runAgentStreaming(backend, options(spawn, stop.signal), () => {});

    expect(spawned).toBe(false);
    expect(result).toMatchObject({ ok: true, output: '', sessionId: null });
  });

  it('is unaffected by a signal that never fires', async () => {
    const spawn: SpawnFn = () => ({
      stdin: { write: () => 0, end: () => {}, flush: () => {} },
      stdout: new ReadableStream({
        start(c) {
          c.enqueue(encoder.encode('SESSION:s-2\nTEXT:full\n'));
          c.close();
        },
      }),
      stderr: new ReadableStream({ start: (c) => c.close() }),
      exited: Promise.resolve(0),
      kill: () => {
        throw new Error('must not kill');
      },
    });

    const result = await runAgentStreaming(
      backend,
      options(spawn, new AbortController().signal),
      () => {},
    );

    expect(result).toMatchObject({ ok: true, output: 'full', sessionId: 's-2' });
  });
});
