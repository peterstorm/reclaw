/**
 * Shared subprocess runner for agent backends.
 *
 * Owns the full subprocess lifecycle: containment, spawn, stdin delivery,
 * timeout enforcement, teardown, stdout collection/streaming, and result
 * parsing. Backend-agnostic — delegates arg building or launch planning, env
 * cleaning, and output parsing to the AgentBackend interface.
 */

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  type AgentContainment,
  type AgentRunId,
  NO_CONTAINMENT,
  agentScopeUnit,
  containAgentInvocation,
  parseAgentRunId,
} from '../../core/agent-containment.js';
import { buildAgentProcessEnvironment } from '../../core/agent-environment.js';
import {
  type AgentFailure,
  classifyAgentDiagnostic,
  classifyAgentExit,
  formatAgentFailure,
  normalizeAgentFailureDetail,
} from '../../core/agent-failure.js';
import { type Result, assertNever, err, ok } from '../../core/types.js';
import { type OpenSandbox, openSandbox } from '../agent-sandbox.js';
import { openRunDirectory, resolveStorePath } from './run-directory.js';
import type {
  AgentBackend,
  AgentOptions,
  AgentResult,
  BuildArgsOptions,
  OnStreamChunk,
  SpawnFn,
  StreamChunk,
  StreamDelta,
} from './types.js';

// ─── Default Spawn ────────────────────────────────────────────────────────────

/**
 * Lazily resolved default spawn implementation.
 * Tests inject _spawn so this is never called during test execution.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getDefaultSpawn = (): SpawnFn => Bun.spawn as unknown as SpawnFn;

// ─── Diagnostics ──────────────────────────────────────────────────────────────

function failed(failure: AgentFailure): AgentResult {
  return { ok: false, failure };
}

function boundedDetail(error: unknown): string {
  return normalizeAgentFailureDetail(String(error));
}

/** ENOENT from the spawn itself means the executable is missing: permanent, so `configuration`. */
function spawnFailure(backend: string, error: unknown): AgentFailure {
  const detail = boundedDetail(error);
  return { kind: /\benoent\b/i.test(detail) ? 'configuration' : 'spawn', backend, detail };
}

/**
 * Build a human-readable failure detail for a nonzero subprocess exit.
 *
 * Claude routinely exits nonzero with an EMPTY stderr, emitting its real
 * diagnostic as a structured error frame on *stdout*. Reporting only stderr
 * yields the opaque "exited with code 1:" seen in production. Prefer, in order:
 * stderr → the backend's parsed errorMessage → the tail of raw stdout. A backend
 * that reportsFailureInOutput swaps the first two. Capped so a runaway stream
 * can't bloat the error string / logs.
 */
function buildExitDetail(backend: AgentBackend, stderrText: string, rawStdout: string): string {
  const stderr = stderrText.trim();
  const parsedErr = backend.parseResult(rawStdout).errorMessage?.trim() ?? '';
  const [first, second] = backend.reportsFailureInOutput
    ? [parsedErr, stderr]
    : [stderr, parsedErr];
  const named = first || second;
  if (named !== '') return named.slice(0, 800);

  const tail = rawStdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .slice(-3)
    .join(' | ');
  if (tail !== '') return tail.slice(0, 800);

  return '(no diagnostic output on stderr or stdout)';
}

// ─── Run Lifecycle ────────────────────────────────────────────────────────────

type SpawnOptions = Parameters<SpawnFn>[1];

function mintRunId(): AgentRunId {
  const raw = randomUUID();
  const runId = parseAgentRunId(raw);
  // randomUUID() is specified to return a lowercase v4 UUID.
  if (runId === null) throw new Error(`randomUUID returned a non-UUID: ${raw}`);
  return runId;
}

/**
 * Run a teardown command to completion. Teardown follows a failure that is
 * already being reported, so its own failure is logged, never thrown: the
 * scope's RuntimeMaxSec= and BindsTo= remain as backstops, and the log names
 * the command so an operator can finish the job by hand.
 */
async function runTeardown(
  spawnFn: SpawnFn,
  argv: readonly string[],
  spawnOptions: SpawnOptions,
): Promise<void> {
  const command = argv.join(' ');
  let proc: ReturnType<SpawnFn>;
  try {
    proc = spawnFn([...argv], spawnOptions);
  } catch (spawnErr) {
    console.error(`[runner] teardown could not start (${command}): ${boundedDetail(spawnErr)}`);
    return;
  }
  proc.stdin.end();
  const [stderrText, , exitCode] = await Promise.all([
    new Response(proc.stderr).text().catch(() => ''),
    new Response(proc.stdout).text().catch(() => ''),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    console.error(
      `[runner] teardown failed (${command}) exit=${exitCode}: ${stderrText.trim().slice(0, 400)}`,
    );
  }
}

/** A started agent run: its process plus the controls both runners share. */
type StartedRun = {
  readonly proc: ReturnType<SpawnFn>;
  /** Everything the process wrote to stderr; drained concurrently from the start. */
  readonly stderr: Promise<string>;
  readonly startMs: number;
  /** True once the deadline fired; teardown has started by then. */
  readonly timedOut: () => boolean;
  /** Disarm the deadline once stdout has ended. */
  readonly clearDeadline: () => void;
  /**
   * Kill every process the run started — under `systemd-scope` that includes
   * descendants that detached with setsid/nohup. Idempotent: every call
   * returns the same promise, which resolves when teardown has finished.
   */
  readonly terminate: () => Promise<void>;
};

/** One run, ready to spawn: its id, its contained invocation, and how to spawn it. */
type PreparedRun = {
  readonly runId: AgentRunId;
  readonly containment: AgentContainment;
  readonly invocation: ReturnType<typeof containAgentInvocation>;
  readonly spawnFn: SpawnFn;
  readonly spawnOptions: SpawnOptions;
};

function runEnvironment(
  backend: AgentBackend,
  { modelSelection, env }: AgentOptions,
): Record<string, string | undefined> {
  return backend.cleanEnv(
    buildAgentProcessEnvironment(
      process.env,
      {
        backend: backend.name,
        ...(modelSelection?.provider ? { provider: modelSelection.provider } : {}),
      },
      env,
    ),
  );
}

/** The backend's own part of a run: what to start, and what it reads from stdin. */
type Launch = Readonly<{
  argv: readonly string[];
  stdin: string;
  env: Record<string, string | undefined>;
}>;

function buildArgsOptions(options: AgentOptions): BuildArgsOptions {
  const { allowedTools, resumeSessionId, appendSystemPrompt, modelSelection } = options;
  return {
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
    allowedTools,
    ...(modelSelection ? { modelSelection } : {}),
  };
}

/** Run `execute` with the backend's launch. The files a FileBackend needs exist until it ends. */
async function withLaunch(
  backend: AgentBackend,
  options: AgentOptions,
  execute: (launch: Launch) => Promise<AgentResult>,
): Promise<AgentResult> {
  const env = runEnvironment(backend, options);
  const { prompt, cwd, skillDirectories = [] } = options;
  if ('buildArgs' in backend) {
    return execute({ argv: backend.buildArgs(buildArgsOptions(options)), stdin: prompt, env });
  }

  let directory: Awaited<ReturnType<typeof openRunDirectory>>;
  try {
    directory = await openRunDirectory(backend, cwd, {
      ...buildArgsOptions(options),
      prompt,
      skillDirectories,
    });
  } catch (e) {
    const detail = `could not write the run's files: ${boundedDetail(e)}`;
    return failed({ kind: 'configuration', backend: backend.name, detail });
  }
  try {
    const { argv, stdin } = directory.plan;
    return await execute({
      argv,
      stdin,
      env: { ...env, ...(env.PATH ? { PATH: await resolveStorePath(env.PATH) } : {}) },
    });
  } finally {
    await directory.remove();
  }
}

/**
 * Wrap the backend's launch: in the sandbox, if any, and around that in the configured
 * containment, whose teardown must reach the sandbox itself.
 */
function prepareRun(
  options: AgentOptions,
  launch: Launch,
  sandbox: OpenSandbox | null,
): PreparedRun {
  const { cwd, _spawn } = options;
  const spawnFn: SpawnFn = _spawn ?? getDefaultSpawn();
  const processEnv = { ...launch.env, ...sandbox?.env };

  const containment = options.containment ?? NO_CONTAINMENT;
  const runId = mintRunId();
  return {
    runId,
    containment,
    invocation: containAgentInvocation(
      containment,
      runId,
      sandbox?.wrap(launch.argv) ?? launch.argv,
    ),
    spawnFn,
    spawnOptions: { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: processEnv },
  };
}

/** StartedRun.terminate for `proc`: kill it, then run the containment's teardown, once. */
function terminatorFor(proc: ReturnType<SpawnFn>, prepared: PreparedRun): () => Promise<void> {
  const { invocation, spawnFn, spawnOptions } = prepared;
  let teardown: Promise<void> | null = null;
  return () => {
    teardown ??= (async () => {
      proc.kill();
      if (invocation.teardownArgv !== null) {
        await runTeardown(spawnFn, invocation.teardownArgv, spawnOptions);
      }
    })();
    return teardown;
  };
}

/**
 * Contain, spawn and arm one agent run: wrap its launch in the configured
 * containment, spawn, deliver the prompt and start the deadline. A failure
 * before the run is live comes back as an AgentFailure, with anything already
 * started torn down.
 */
async function startRun(
  backend: AgentBackend,
  options: AgentOptions,
  launch: Launch,
  sandbox: OpenSandbox | null,
): Promise<Result<StartedRun, AgentFailure>> {
  const prepared = prepareRun(options, launch, sandbox);
  const startMs = Date.now();

  let proc: ReturnType<SpawnFn>;
  try {
    proc = prepared.spawnFn([...prepared.invocation.argv], prepared.spawnOptions);
  } catch (spawnErr) {
    return err(spawnFailure(backend.name, spawnErr));
  }
  if (prepared.containment.kind === 'systemd-scope') {
    console.info(`[runner] ${backend.name} run in ${agentScopeUnit(prepared.runId)}`);
  }
  const terminate = terminatorFor(proc, prepared);

  // Drain stderr concurrently to prevent pipe deadlocks
  const stderr: Promise<string> = new Response(proc.stderr).text().catch((drainErr) => {
    console.warn(`[runner] stderr drain failed: ${drainErr}`);
    return '';
  });

  // Write prompt to stdin and close
  try {
    proc.stdin.write(new TextEncoder().encode(launch.stdin));
    proc.stdin.end();
  } catch (stdinErr) {
    await terminate();
    return err({ kind: 'input-write', backend: backend.name, detail: boundedDetail(stdinErr) });
  }

  // Timeout enforcement. terminate() never rejects, so the floating call is safe;
  // the runner awaits the same promise before it reports the timeout.
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    void terminate();
  }, options.timeoutMs);

  return ok({
    proc,
    stderr,
    startMs,
    timedOut: () => timedOut,
    clearDeadline: () => clearTimeout(timeoutId),
    terminate,
  });
}

/** A run that exited 0 before its deadline. */
type CleanExit = { readonly durationMs: number };

/**
 * Wait for a run whose stdout has ended to exit, and disarm its deadline. A
 * deadline that fired or a nonzero exit is the run's failure; otherwise the
 * clean exit and how long the run took.
 */
async function awaitCleanExit(
  backend: AgentBackend,
  run: StartedRun,
  timeoutMs: number,
  rawOutput: string,
): Promise<Result<CleanExit, AgentFailure>> {
  const exitCode = await run.proc.exited;
  run.clearDeadline();
  const durationMs = Date.now() - run.startMs;

  if (run.timedOut()) {
    await run.terminate();
    return err({ kind: 'timeout', backend: backend.name, timeoutMs });
  }

  if (exitCode !== 0) {
    const stderrText = await run.stderr;
    return err(
      classifyAgentExit(backend.name, exitCode, buildExitDetail(backend, stderrText, rawOutput)),
    );
  }
  return ok({ durationMs });
}

/** A failure the backend reported inside an exit-0 run, classified and logged. */
function reportedFailure(backend: AgentBackend, errorMessage: string): AgentResult {
  const failure = classifyAgentDiagnostic(backend.name, errorMessage);
  console.warn(`[runner] ${formatAgentFailure(failure)}`);
  return failed(failure);
}

// ─── Sandbox ──────────────────────────────────────────────────────────────────

const RENEWAL_TIMEOUT_MS = 90_000;

/** The smallest run there is, on the host: the CLI renews an expiring login when it uses it. */
async function renewLogin(backend: AgentBackend, options: AgentOptions): Promise<void> {
  const { modelSelection, containment, _spawn } = options;
  const renewal = await collectRun(
    backend,
    {
      prompt: 'Reply with OK.',
      cwd: tmpdir(),
      allowedTools: [],
      timeoutMs: RENEWAL_TIMEOUT_MS,
      ...(modelSelection ? { modelSelection } : {}),
      ...(containment ? { containment } : {}),
      ...(_spawn ? { _spawn } : {}),
    },
    null,
  );
  if (!renewal.ok)
    console.warn(`[runner] login renewal failed: ${formatAgentFailure(renewal.failure)}`);
}

/** Run `execute` in the sandbox the options ask for, if any, and close it afterwards. */
async function withSandbox(
  backend: AgentBackend,
  options: AgentOptions,
  execute: (sandbox: OpenSandbox | null) => Promise<AgentResult>,
): Promise<AgentResult> {
  if (options.sandbox === undefined) return execute(null);
  const opened = await (options._openSandbox ?? openSandbox)({
    backend: backend.name,
    provider: options.modelSelection?.provider,
    grants: options.sandbox,
    env: runEnvironment(backend, options),
    renewLogin: () => renewLogin(backend, options),
  });
  if (!opened.ok) return failed(opened.error);
  try {
    const result = await execute(opened.value);
    return result.ok ? { ...result, sessionId: null } : result;
  } finally {
    await opened.value.close();
  }
}

// ─── Non-Streaming Runner ─────────────────────────────────────────────────────

/**
 * Execute an agent subprocess, collect stdout, and return an AgentResult.
 *
 * FR-101: Returns success data or one typed AgentFailure.
 * FR-105: Timeout enforcement — kills the run (its whole scope when contained)
 *         after timeoutMs.
 * FR-108: Identical return shape regardless of backend.
 * FR-113: Prompt delivered via stdin.
 */
export async function runAgent(backend: AgentBackend, options: AgentOptions): Promise<AgentResult> {
  return withSandbox(backend, options, (sandbox) => collectRun(backend, options, sandbox));
}

async function collectRun(
  backend: AgentBackend,
  options: AgentOptions,
  sandbox: OpenSandbox | null,
): Promise<AgentResult> {
  return withLaunch(backend, options, (launch) => collectLaunch(backend, options, launch, sandbox));
}

async function collectLaunch(
  backend: AgentBackend,
  options: AgentOptions,
  launch: Launch,
  sandbox: OpenSandbox | null,
): Promise<AgentResult> {
  const started = await startRun(backend, options, launch, sandbox);
  if (!started.ok) return failed(started.error);
  const run = started.value;

  // Collect stdout
  let rawOutput: string;
  try {
    rawOutput = await new Response(run.proc.stdout).text();
  } catch (stdoutErr) {
    run.clearDeadline();
    await run.terminate();
    return failed({ kind: 'output-read', backend: backend.name, detail: boundedDetail(stdoutErr) });
  }

  options.onRawOutput?.(rawOutput);
  const exited = await awaitCleanExit(backend, run, options.timeoutMs, rawOutput);
  if (!exited.ok) return failed(exited.error);
  const { durationMs } = exited.value;

  const parsed = backend.parseResult(rawOutput);
  // A backend-reported failure wins even when an earlier assistant message
  // produced text before a tool/provider failure terminated the turn.
  if (parsed.errorMessage) return reportedFailure(backend, parsed.errorMessage);
  // parseResult returning null means the backend recognised no structured
  // assistant text in a *successful* (exit 0) run — a parser/output-format
  // mismatch, not a real reply. Surface it instead of silently shipping raw
  // protocol bytes downstream as if they were the answer.
  if (parsed.text === null) {
    const detail = `produced no parseable assistant text (exit 0, ${rawOutput.length} bytes)`;
    console.warn(`[runner] ${backend.name} protocol error: ${detail}`);
    return failed({ kind: 'protocol', backend: backend.name, detail });
  }

  return { ok: true, output: parsed.text, sessionId: parsed.sessionId, durationMs };
}

// ─── Streaming Runner ─────────────────────────────────────────────────────────

/**
 * What a streaming run has seen so far. The block accumulators feed the
 * consumer, which renders only the current block; `text` spans every block and
 * backs the exit-0 protocol fallback. Thinking is never read across blocks, so
 * it is not accumulated globally.
 */
type StreamProgress = {
  readonly phase: 'thinking' | 'text';
  readonly blockThinking: string;
  readonly blockText: string;
  readonly text: string;
};

const INITIAL_STREAM_PROGRESS: StreamProgress = {
  phase: 'thinking',
  blockThinking: '',
  blockText: '',
  text: '',
};

function applyStreamDelta(progress: StreamProgress, delta: StreamDelta): StreamProgress {
  switch (delta.type) {
    case 'block_start':
      return delta.blockType === 'thinking'
        ? { ...progress, phase: 'thinking', blockThinking: '' }
        : { ...progress, phase: 'text', blockText: '' };
    case 'thinking':
      return {
        ...progress,
        phase: 'thinking',
        blockThinking: progress.blockThinking + delta.thinking,
      };
    case 'text':
      return {
        ...progress,
        phase: 'text',
        blockText: progress.blockText + delta.text,
        text: progress.text + delta.text,
      };
    default:
      return assertNever(delta);
  }
}

function streamChunkOf(progress: StreamProgress): StreamChunk {
  return progress.phase === 'thinking'
    ? { phase: 'thinking', thinking: progress.blockThinking }
    : { phase: 'text', text: progress.blockText };
}

/** Feed each complete stdout line to `onLine`, then any non-blank unterminated tail. */
async function forEachStdoutLine(
  stdout: ReadableStream,
  onLine: (line: string) => void,
): Promise<void> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      onLine(line);
      newlineIdx = buffer.indexOf('\n');
    }
  }

  // Process any remaining buffer content
  if (buffer.trim() !== '') {
    onLine(buffer);
  }
}

/** Everything a streaming run read from stdout. */
type StreamTranscript = {
  readonly lines: readonly string[];
  readonly progress: StreamProgress;
  readonly sessionId: string | null;
};

/**
 * Read a run's stdout line by line: collect every line, track the session id
 * and fold each stream delta into the progress handed to `onChunk`.
 */
async function readStream(
  backend: AgentBackend,
  stdout: ReadableStream,
  onChunk: OnStreamChunk,
): Promise<StreamTranscript> {
  let progress = INITIAL_STREAM_PROGRESS;
  let sessionId: string | null = null;
  const lines: string[] = [];

  await forEachStdoutLine(stdout, (line) => {
    lines.push(line);
    sessionId = backend.extractSessionId(line) ?? sessionId;

    const delta = backend.extractStreamDelta(line);
    if (delta === null) return;
    progress = applyStreamDelta(progress, delta);
    try {
      onChunk(streamChunkOf(progress));
    } catch (cbErr) {
      // Callback faults must not propagate into the stdout read loop —
      // a throwing onChunk (e.g. Telegram edit failure) should not abort
      // an otherwise-healthy stream.
      console.warn('[runner] onChunk callback threw:', cbErr);
    }
  });
  return { lines, progress, sessionId };
}

/**
 * The reply of a streaming run that exited 0: the backend's parsed final text,
 * or the text accumulated from deltas when the parse found none.
 */
function streamedReply(
  backend: AgentBackend,
  transcript: StreamTranscript,
  rawOutput: string,
  durationMs: number,
): AgentResult {
  const { progress } = transcript;
  // Unlike the non-streaming path, a null parse here is less alarming — we still
  // have the deltas accumulated during streaming — but it does mean the final
  // message-end frame was missing/unparseable, so warn for the same diagnostic
  // reason (silent format drift otherwise looks like a healthy short reply).
  const parsed = backend.parseResult(rawOutput);
  // A backend-reported failure wins even if partial text streamed before the
  // provider rejected the turn. Treating narration as success would suppress
  // retries and could persist an incomplete response.
  if (parsed.errorMessage) return reportedFailure(backend, parsed.errorMessage);
  if (parsed.text === null) {
    if (progress.text.length === 0) {
      const detail = 'produced no assistant text on exit-0 stream';
      console.warn(`[runner] ${backend.name} protocol error: ${detail}`);
      return failed({ kind: 'protocol', backend: backend.name, detail });
    }
    console.warn(
      `[runner] ${backend.name}.parseResult found no final assistant text on exit-0 stream; falling back to ${progress.text.length} accumulated bytes`,
    );
  }
  const output = parsed.text ?? progress.text;

  // Use parseResult sessionId if streaming didn't capture one
  const sessionId = transcript.sessionId ?? parsed.sessionId;

  return { ok: true, output, sessionId, durationMs };
}

/** A run its caller stopped: the text it streamed before the kill, and its session. */
function stoppedRun(transcript: StreamTranscript | null, durationMs: number): AgentResult {
  return {
    ok: true,
    output: transcript?.progress.text ?? '',
    sessionId: transcript?.sessionId ?? null,
    durationMs,
  };
}

/**
 * Execute an agent subprocess with line-by-line streaming.
 *
 * FR-102: Streaming with callbacks — onChunk receives StreamChunk with the
 *         current phase and the current block's accumulated thinking/text.
 * FR-105: Timeout enforcement.
 * FR-108: Identical return shape.
 * FR-113: Prompt delivered via stdin.
 */
export async function runAgentStreaming(
  backend: AgentBackend,
  options: AgentOptions,
  onChunk: OnStreamChunk,
): Promise<AgentResult> {
  return withSandbox(backend, options, (sandbox) =>
    withLaunch(backend, options, (launch) =>
      streamLaunch(backend, options, onChunk, launch, sandbox),
    ),
  );
}

async function streamLaunch(
  backend: AgentBackend,
  options: AgentOptions,
  onChunk: OnStreamChunk,
  launch: Launch,
  sandbox: OpenSandbox | null,
): Promise<AgentResult> {
  if (options.signal?.aborted) return stoppedRun(null, 0);
  const started = await startRun(backend, options, launch, sandbox);
  if (!started.ok) return failed(started.error);
  const run = started.value;

  // A stop kills the run like the deadline does; terminate() never rejects.
  let stopped = false;
  const onStop = (): void => {
    stopped = true;
    void run.terminate();
  };
  options.signal?.addEventListener('abort', onStop, { once: true });

  let transcript: StreamTranscript;
  try {
    transcript = await readStream(backend, run.proc.stdout, onChunk);
  } catch (readErr) {
    run.clearDeadline();
    await run.terminate();
    if (stopped) return stoppedRun(null, Date.now() - run.startMs);
    if (run.timedOut()) {
      return failed({ kind: 'timeout', backend: backend.name, timeoutMs: options.timeoutMs });
    }
    return failed({ kind: 'output-read', backend: backend.name, detail: boundedDetail(readErr) });
  } finally {
    options.signal?.removeEventListener('abort', onStop);
  }

  if (stopped) {
    run.clearDeadline();
    await run.terminate();
    return stoppedRun(transcript, Date.now() - run.startMs);
  }

  // Use backend.parseResult for final text; fall back to accumulated text.
  const rawOutput = transcript.lines.join('\n');
  const exited = await awaitCleanExit(backend, run, options.timeoutMs, rawOutput);
  if (!exited.ok) return failed(exited.error);
  return streamedReply(backend, transcript, rawOutput, exited.value.durationMs);
}
