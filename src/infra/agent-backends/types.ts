/**
 * Agent backend abstraction types.
 *
 * These types define the contract for multi-backend agent subprocess execution.
 * `claude`, `pi` and `agy` all implement AgentBackend, so consumers do not know which CLI
 * runs. The CLIs differ in kind on one point only: whether flags are enough to start one.
 */

import type { AgentContainment } from '../../core/agent-containment.js';
import type { AgentFailure } from '../../core/agent-failure.js';
import type { FileGrant } from '../../core/file-grants.js';
import type { AgentModelSelection } from '../../core/model-selection.js';
import type { StreamChunk } from '../../core/stream-state.js';
import type { AgentBackendName } from '../../core/types.js';
import type { openSandbox } from '../agent-sandbox.js';

export type { AgentModelSelection, StreamChunk };

// ─── Subprocess Spawn ─────────────────────────────────────────────────────────

export type SpawnFn = (
  args: string[],
  options: {
    cwd: string;
    stdin: 'pipe';
    stdout: 'pipe';
    stderr: 'pipe';
    env: Record<string, string | undefined>;
  },
) => {
  stdin: { write(data: Uint8Array): number; end(): void; flush(): void | Promise<void> };
  stdout: ReadableStream;
  stderr: ReadableStream;
  exited: Promise<number>;
  kill(): void;
};

// ─── Agent Options & Result ───────────────────────────────────────────────────

/** Whether a run is an interactive chat turn or a scheduled/background job. */
export type AgentSessionKind = 'chat' | 'scheduled';

export type AgentOptions = {
  readonly prompt: string;
  readonly cwd: string;
  readonly allowedTools: readonly string[];
  readonly timeoutMs: number;
  /** Explicit per-run grants merged onto the closed agent environment baseline. */
  readonly env?: Readonly<Record<string, string>>;
  readonly resumeSessionId?: string;
  /**
   * Instructions appended to the backend's system prompt. Instructions go here, never into `prompt`:
   * `prompt` is what the user said, and UserPromptSubmit hooks (cortex's
   * prompt-recall) rank memories against it. Absent, never empty.
   */
  readonly appendSystemPrompt?: string;
  readonly modelSelection?: AgentModelSelection;
  /** Skills for a CLI that finds none itself (a FileBackend); the others ignore it. */
  readonly skillDirectories?: readonly string[];
  readonly backend?: AgentBackendName;
  /** Chat when omitted; scheduled runs get their own agy agent name. */
  readonly sessionKind?: AgentSessionKind;
  /** Resolved host path to cortex's `hooks/scripts/agy-hook.sh`; omit when unavailable. */
  readonly cortexAgyHookScript?: string;
  /**
   * Where the run's process tree lives and how it is killed. Defaults to
   * `none` (signal the agent process only). Production sets `systemd-scope`,
   * so a timeout reaps everything the run started. See core/agent-containment.
   */
  readonly containment?: AgentContainment;
  /**
   * Run inside the web-reader sandbox with these files; absent, the run is not sandboxed. A
   * sandboxed run ends with no session id: its session is gone with its home directory, and a
   * conversation that read the web must not be resumed with chat's authority.
   */
  readonly sandbox?: readonly FileGrant[];
  /** The run's commands need the host: a CLI with a command sandbox of its own leaves it off. */
  readonly hostAccess?: true;
  /**
   * The caller's stop (the user pressed the stop button on the turn's status message). Streaming runs
   * only: an abort kills the run like a timeout does, and the run ends `ok` with
   * the text streamed so far — the caller asked for it, so it is not a failure
   * to retry. The caller owns the signal and knows the reply is partial.
   */
  readonly signal?: AbortSignal;
  /**
   * Receives everything a non-streaming run wrote to stdout, however the run ended: a timeout or
   * a nonzero exit otherwise reports none of it. For callers that must judge the run itself.
   */
  readonly onRawOutput?: (rawOutput: string) => void;
  readonly _spawn?: SpawnFn;
  readonly _openSandbox?: typeof openSandbox;
};

export type AgentResult =
  | {
      readonly ok: true;
      readonly output: string;
      readonly sessionId: string | null;
      readonly durationMs: number;
    }
  | { readonly ok: false; readonly failure: AgentFailure };

// ─── Streaming Types ──────────────────────────────────────────────────────────

export type StreamDelta =
  | { readonly type: 'thinking'; readonly thinking: string }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'block_start'; readonly blockType: 'thinking' | 'text' }
  /** The text of the current block was given up: the model starts it over. */
  | { readonly type: 'discard_text' };

/**
 * Streaming callback, invoked once per stream delta and block start.
 *
 * MUST be synchronous. The runner calls it fire-and-forget and does NOT await
 * the return value — returning a Promise would float (unhandled rejection on
 * throw, no ordering guarantee against subsequent chunks). The `void` return
 * type only discards results at conforming call sites; it does not reject
 * Promise-returning implementations, so the synchronous-handler invariant is
 * upheld by this contract and the runner's callback try/catch, not by the
 * compiler. Keep handlers cheap; push any async work (I/O, network) onto a
 * separate queue rather than doing it here.
 */
export type OnStreamChunk = (chunk: StreamChunk) => void;

// ─── Backend Interface ────────────────────────────────────────────────────────

/** The run options a backend turns into argv. */
export type BuildArgsOptions = Readonly<{
  resumeSessionId?: string;
  appendSystemPrompt?: string;
  allowedTools: readonly string[];
  modelSelection?: AgentModelSelection;
}>;

/** What a run's whole output says. */
export type ParsedOutput = Readonly<{
  text: string | null;
  sessionId: string | null;
  /**
   * Provider/agent-level failure reported inside an exit-0 run (e.g. pi's
   * `stopReason: "error"` with a 429 quota message). When this is set, the run
   * failed even though the process exited cleanly. These are the CLI's own
   * words, and the runner classifies them.
   */
  errorMessage?: string | null;
  /**
   * An exit-0 run that has no answer although the CLI named no error. The backend knows what is
   * wrong from the shape of the output, so it gives the kind too.
   */
  failure?: Readonly<{ kind: 'configuration' | 'protocol'; detail: string }> | null;
  /** What the CLI did not let the run do. A run that answered all the same is not a failure. */
  refusedActions?: readonly string[];
}>;

/** What every CLI needs: its environment, and how its output reads. */
interface AgentCli {
  readonly name: AgentBackendName;
  cleanEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
  parseResult(rawOutput: string): ParsedOutput;
  extractStreamDelta(line: string): StreamDelta | null;
  extractSessionId(line: string): string | null;
  /**
   * A failed run names its error in its output, and that is read before stderr. For a CLI whose
   * stderr adds ids to the error: their digits can read as a status code.
   */
  readonly reportsFailureInOutput?: true;
}

/** A CLI that flags describe completely. It gets the prompt on stdin as it is. */
export interface ArgvBackend extends AgentCli {
  readonly startsFrom: 'argv';
  buildArgs(opts: BuildArgsOptions): string[];
}

/** A file of the run's working directory, as its text. */
export type ContextFile = Readonly<{ path: string; text: string }>;

/** Where the run's commands execute: the CLI's own sandbox, the host, or Reclaw's outer sandbox. */
export type RunIsolation = 'cli-sandbox' | 'host' | 'outer-sandbox';

export type LaunchOptions = BuildArgsOptions &
  Readonly<{
    prompt: string;
    /** Absolute path of the directory the planned files will be in. */
    runDirectory: string;
    /** The user's home directory, for a sandbox that mounts a path from it by absolute path. */
    home: string;
    /** Those of the backend's contextFiles that exist. */
    context: readonly ContextFile[];
    skillDirectories: readonly string[];
    isolation: RunIsolation;
    /**
     * For `outer-sandbox`, the sandbox home (the only workspace root); otherwise the resolved
     * workspace path (lexical).
     */
    cwd: string;
    /** For `outer-sandbox`, empty; otherwise canonical workspace paths plus enclosing git dirs. */
    gitDirectories: readonly string[];
    sessionKind: AgentSessionKind;
    /** Resolved host path to cortex's agy hook, or null when unavailable. */
    cortexAgyHookScript: string | null;
  }>;

export type LaunchPlan = Readonly<{
  argv: readonly string[];
  stdin: string;
  /** Contents by path below the run directory. */
  files: Readonly<Record<string, string>>;
}>;

/** A CLI that reads its instructions and permissions from files, written for each run. */
export interface FileBackend extends AgentCli {
  readonly startsFrom: 'files';
  /** Files below the working directory to hand to planLaunch, which the CLI does not read itself. */
  readonly contextFiles: readonly string[];
  planLaunch(opts: LaunchOptions): LaunchPlan;
}

export type AgentBackend = ArgvBackend | FileBackend;
