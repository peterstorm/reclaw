// ─── Isolated model runs ──────────────────────────────────────────────────────
//
// The one place that starts a model for text a stranger wrote. An ordinary run with
// `allowedTools: []` is not enough: MCP servers still start, Cortex's hooks store what they see,
// and the transcript stays on disk (ADR 0018). These flags switch all of that off, and the run's
// own startup report is checked, so a CLI that changes its flags fails instead of leaking.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentContainment } from '../core/agent-containment.js';
import type { AgentFailure } from '../core/agent-failure.js';
import { isRecord } from '../core/is-record.js';
import type { IsolatedModel, IsolatedModelFailure } from '../core/mailbox.js';
import { err, ok } from '../core/types.js';
import { claudeBackend } from './agent-backends/claude-backend.js';
import { runAgent } from './agent-backends/runner.js';
import type { AgentBackend, SpawnFn } from './agent-backends/types.js';

const MODEL = 'sonnet';
const RUN_TIMEOUT_MS = 90_000;

const NOT_ISOLATED = 'reclaw: run was not isolated';
/** Wording that core/agent-failure classifies as an exhausted usage window. */
const QUOTA_EXHAUSTED = 'reclaw: usage limit reached';
const REPORTED = 'reclaw: model run reported an error';

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/** What a run's own startup report says. `unknown`: it printed none. */
type Isolation = 'isolated' | 'broken' | 'unknown';

/** Isolated means it started with no tools and no MCP servers, and no hook ran. */
function isolationOf(rawOutput: string): Isolation {
  const system = rawOutput
    .split('\n')
    .map(parseLine)
    .filter(isRecord)
    .filter((frame) => frame.type === 'system');
  if (system.some(({ subtype }) => typeof subtype === 'string' && subtype.includes('hook'))) {
    return 'broken';
  }
  const starts = system.filter((frame) => frame.subtype === 'init');
  if (starts.length === 0) return 'unknown';
  return starts.every((frame) => isEmptyList(frame.tools) && isEmptyList(frame.mcp_servers))
    ? 'isolated'
    : 'broken';
}

/** The CLI's error text may quote the input, and the runner logs it: keep only what it means. */
function redactedDiagnostic(message: string): string {
  return /hit your|usage limit|weekly limit|out of extra usage/i.test(message)
    ? QUOTA_EXHAUSTED
    : REPORTED;
}

function isolatedClaudeBackend(instructions: string): AgentBackend {
  return {
    ...claudeBackend,
    buildArgs: () => [
      'claude',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-hook-events',
      '--permission-mode',
      'dontAsk',
      '--tools',
      '',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--model',
      MODEL,
      '--system-prompt',
      instructions,
    ],
    parseResult: (rawOutput) => {
      const { text, errorMessage } = claudeBackend.parseResult(rawOutput);
      const isolation = isolationOf(rawOutput);
      // A run that crashed before its report has no text either: that is an ordinary failure.
      if (isolation === 'broken' || (isolation === 'unknown' && text !== null)) {
        return { text: null, sessionId: null, errorMessage: NOT_ISOLATED };
      }
      return errorMessage
        ? { text: null, sessionId: null, errorMessage: redactedDiagnostic(errorMessage) }
        : { text, sessionId: null };
    },
  };
}

/** Only the failure's kind leaves this module: its detail can hold the tail of the output. */
function toModelFailure(failure: AgentFailure): IsolatedModelFailure {
  if (failure.kind === 'provider-quota-exhausted') return { kind: 'quota-exhausted' };
  if ('detail' in failure && failure.detail.includes(NOT_ISOLATED)) return { kind: 'not-isolated' };
  return { kind: 'failed', reason: failure.kind };
}

type IsolatedModelDeps = Readonly<{
  containment: AgentContainment;
  spawn?: SpawnFn;
}>;

export function createIsolatedModel({ containment, spawn }: IsolatedModelDeps): IsolatedModel {
  return async (instructions, input) => {
    // An empty directory, so no project file can add instructions to the run.
    const cwd = await mkdtemp(join(tmpdir(), 'reclaw-isolated-'));
    try {
      const result = await runAgent(isolatedClaudeBackend(instructions), {
        prompt: input,
        cwd,
        allowedTools: [],
        timeoutMs: RUN_TIMEOUT_MS,
        containment,
        ...(spawn !== undefined ? { _spawn: spawn } : {}),
      });
      return result.ok ? ok(result.output) : err(toModelFailure(result.failure));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}
