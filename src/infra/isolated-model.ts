// ─── Isolated model runs ──────────────────────────────────────────────────────
//
// The one place that starts a model on an email. (Web pages go to the web-reader sandbox, ADR
// 0017.) An ordinary run with `allowedTools: []` is not enough: MCP servers still start, Cortex's
// hooks store what they see, and the transcript stays on disk (ADR 0018). These flags switch all
// of that off. Tools, MCP servers and hooks are also checked against each run's own startup
// report. That nothing is written to disk is checked only by scripts/verify-mail-isolation.ts, so
// run it after a CLI update.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentContainment } from '../core/agent-containment.js';
import {
  type AgentFailure,
  agentFailurePolicy,
  classifyAgentDiagnostic,
} from '../core/agent-failure.js';
import { isRecord } from '../core/is-record.js';
import type { IsolatedModel, IsolatedModelFailure } from '../core/mailbox.js';
import { type Result, err, ok } from '../core/types.js';
import { claudeBackend } from './agent-backends/claude-backend.js';
import { runAgent } from './agent-backends/runner.js';
import type { AgentBackend, AgentResult, SpawnFn } from './agent-backends/types.js';

const MODEL = 'sonnet';
const RUN_TIMEOUT_MS = 90_000;

/** Stands in for the CLI's error text, which may quote the input and which the runner logs. */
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

/** What a run's output says about the run, whether or not it ended well. */
type RunReport = Readonly<{
  isolation: Isolation;
  /** What the error the CLI reported means; null when it reported none. */
  failure: AgentFailure | null;
}>;

function readReport(rawOutput: string): RunReport {
  const { errorMessage } = claudeBackend.parseResult(rawOutput);
  return {
    isolation: isolationOf(rawOutput),
    failure: errorMessage ? classifyAgentDiagnostic(claudeBackend.name, errorMessage) : null,
  };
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
      return errorMessage
        ? { text: null, sessionId: null, errorMessage: REPORTED }
        : { text, sessionId: null };
    },
  };
}

/** Only the failure's kind leaves this module: its detail can hold the tail of the output. */
function toModelFailure(failure: AgentFailure): IsolatedModelFailure {
  if (failure.kind === 'provider-quota-exhausted') return { kind: 'quota-exhausted' };
  // One garbled reply says nothing about the next run.
  const isLasting = failure.kind !== 'protocol' && !agentFailurePolicy(failure).retryable;
  return { kind: isLasting ? 'unusable' : 'failed', reason: failure.kind };
}

/**
 * The run's reply, if the run was isolated. A broken isolation outranks every other outcome. A
 * run that crashed before its startup report gave no reply either: that is an ordinary failure.
 */
function judgeRun(result: AgentResult, report: RunReport): Result<string, IsolatedModelFailure> {
  if (report.isolation === 'broken' || (result.ok && report.isolation === 'unknown')) {
    return err({ kind: 'not-isolated' });
  }
  if (result.ok) return ok(result.output);
  const reported = report.failure?.kind === 'backend-reported' ? null : report.failure;
  return err(toModelFailure(reported ?? result.failure));
}

type IsolatedModelDeps = Readonly<{
  containment: AgentContainment;
  spawn?: SpawnFn;
}>;

export function createIsolatedModel({ containment, spawn }: IsolatedModelDeps): IsolatedModel {
  return async (instructions, input) => {
    // An empty directory, so no project file can add instructions to the run.
    const cwd = await mkdtemp(join(tmpdir(), 'reclaw-isolated-'));
    let report: RunReport = { isolation: 'unknown', failure: null };
    try {
      const result = await runAgent(isolatedClaudeBackend(instructions), {
        prompt: input,
        cwd,
        allowedTools: [],
        timeoutMs: RUN_TIMEOUT_MS,
        containment,
        onRawOutput: (rawOutput) => {
          report = readReport(rawOutput);
        },
        ...(spawn !== undefined ? { _spawn: spawn } : {}),
      });
      return judgeRun(result, report);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}
