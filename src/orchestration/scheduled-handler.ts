import fs from 'node:fs/promises';
import { resolveSkillEnvironment } from '../core/agent-environment.js';
import { type AgentFailure, formatAgentFailure } from '../core/agent-failure.js';
import { sandboxInstructions } from '../core/agent-sandbox.js';
import { fallbackNotice, primaryTarget, withFallbackNotice } from '../core/backend-fallback.js';
import { localDate, localDayOfWeek } from '../core/clock.js';
import type { HostInputResolver } from '../core/host-inputs.js';
import { splitMessage } from '../core/message-splitter.js';
import { type AgentTarget, NO_FALLBACK, requestedModel } from '../core/model-selection.js';
import { getAllowedTools } from '../core/permissions.js';
import { buildPrompt, scheduledRunInstructions } from '../core/prompt-builder.js';
import { ALL_CLEAR } from '../core/scheduled-output.js';
import type { SkillQualitySignal, SkillRunStatus } from '../core/skill-quality.js';
import {
  type AgentBackendName,
  type AgentSessionId,
  type HostInputName,
  type ScheduledJob,
  type ScheduledOutcome,
  type SkillConfig,
  type SkillRegistry,
  makeAgentSessionId,
  scheduledCompleted,
  scheduledFailed,
  scheduledSkipped,
} from '../core/types.js';
import type { AgentOptions, AgentResult } from '../infra/agent-backends/index.js';
import type { AppConfig } from '../infra/config.js';
import type { SessionStore } from '../infra/session-store.js';
import type { TelegramAdapter } from '../infra/telegram.js';
import { type FallbackRun, runWithFallback } from './fallback-run.js';
import { type ScriptSkillDeps, defaultScriptStateRoot, runScriptSkill } from './script-skill.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type ScheduledDeps = {
  readonly runAgent: (options: AgentOptions) => Promise<AgentResult>;
  readonly telegram: TelegramAdapter;
  readonly skillRegistry: SkillRegistry;
  readonly config: AppConfig;
  /** Service environment source for the skill's explicit, parsed grants. */
  readonly processEnvironment?: Readonly<Record<string, string | undefined>>;
  /** Session store for saving message→session mappings (reply-to routing). */
  readonly sessionStore?: SessionStore;
  /** Awaitable Cortex extraction used by the legacy inline completion path. */
  readonly triggerCortexExtraction?: (sessionId: string, cwd: string) => void | Promise<void>;
  /** Fire-and-forget skill execution quality recorder. Anomalies only. */
  readonly recordSkillQuality?: (signal: SkillQualitySignal) => void;
  /** Production workers persist completion effects in the delivery outbox. */
  readonly completionMode?: 'inline' | 'durable';
  /** Loader for script-skill modules. Required: importing files of after the start is a defect (ADR 0032). */
  readonly importScriptModule: ScriptSkillDeps['importModule'];
  /** Root of script skills' state directories; defaults to ~/.cache/reclaw/script-skills. */
  readonly scriptStateRoot?: string;
  /** Clock for script skills; defaults to the system clock. */
  readonly scriptNow?: () => Date;
  /** Host-collected inputs (merge-desk list, evolve digest) declared by a skill. */
  readonly resolveHostInputs?: HostInputResolver;
};

export type ScheduledActivityFailure =
  | { readonly kind: 'agent'; readonly failure: AgentFailure }
  | { readonly kind: 'orchestration'; readonly message: string };

export type ScheduledActivityOutcome =
  | {
      readonly kind: 'completed';
      readonly response: string;
      readonly suppressed: boolean;
      /** The agent session that produced this response, when one exists. Script skills have none. */
      readonly session: {
        readonly backend: AgentBackendName;
        readonly sessionId: AgentSessionId;
      } | null;
    }
  | Extract<ScheduledOutcome, { readonly kind: 'skipped' }>
  | { readonly kind: 'failed'; readonly cause: ScheduledActivityFailure };

export type ScheduledHandlerOutcome = ScheduledOutcome | ScheduledActivityOutcome;

// ─── Constants ────────────────────────────────────────────────────────────────

/** Sentinel output that scheduled skills use to signal "nothing to report". */
const SUPPRESS_SENTINEL = ALL_CLEAR;

// ─── Handler (imperative shell) ───────────────────────────────────────────────

/**
 * Process a scheduled job end-to-end.
 *
 * FR-002: Route to AI engine and return response.
 * FR-007: Fresh subprocess per job.
 * FR-009: Personality/instructions file shapes agent behavior.
 * FR-011: Apply 'scheduled' permission profile.
 * FR-023: Skip silently if outside validity window.
 */
export function handleScheduledJob(
  job: ScheduledJob,
  deps: ScheduledDeps & { readonly completionMode: 'durable' },
): Promise<ScheduledActivityOutcome>;
export function handleScheduledJob(
  job: ScheduledJob,
  deps: ScheduledDeps,
): Promise<ScheduledOutcome>;
export async function handleScheduledJob(
  job: ScheduledJob,
  deps: ScheduledDeps,
): Promise<ScheduledHandlerOutcome> {
  const emit = qualityEmitter(job, deps.recordSkillQuality);
  const start = await prepareScheduledRun(job, deps, emit);
  if (start.kind === 'outcome') return start.outcome;

  const { result, target, primaryFailure } = await runSkill(
    job,
    start.skill,
    deps,
    start.now,
    start.hostInputs,
  );
  const notice = primaryFailure === null ? null : fallbackNotice(primaryFailure, target);

  // 8. Handle failure — no user notification for scheduled (goes to dead letter)
  if (!result.ok) {
    const message = formatAgentFailure(result.failure);
    emit('claude_error', 0, message);
    return deps.completionMode === 'durable'
      ? { kind: 'failed', cause: { kind: 'agent', failure: result.failure } }
      : scheduledFailed(message);
  }

  // 9–12. Deliver (or hand to the durable outbox) and record success.
  return completeRun(result, target.backend, notice, deps, emit);
}

type PreparedScheduledRun =
  | { readonly kind: 'outcome'; readonly outcome: ScheduledHandlerOutcome }
  | {
      readonly kind: 'run';
      readonly now: Date;
      readonly skill: PromptSkillConfig;
      readonly hostInputs: readonly HostInputName[] | null;
    };

type SelectedScheduledSkill =
  | { readonly kind: 'outcome'; readonly outcome: ScheduledHandlerOutcome }
  | {
      readonly kind: 'run';
      readonly skill: PromptSkillConfig;
      readonly hostInputs: readonly HostInputName[] | null;
    };

/** Steps 1–6: validate the job, resolve its skill and host inputs, or name why it cannot run. */
async function prepareScheduledRun(
  job: ScheduledJob,
  deps: ScheduledDeps,
  emit: QualityEmit,
): Promise<PreparedScheduledRun> {
  // 1. Enforce the immutable deadline accepted with the job. Hot reload may
  // change future schedules, but must not mutate already-queued work.
  const now = new Date();
  if (!isWithinJobWindow(job, now)) {
    emit('validity_expired', 0, null);
    // Skip, not fail: the window only recedes, so every retry is guaranteed to
    // land further outside it. Failing here costs three backoff cycles and a
    // dead-letter alert for a job that correctly chose not to run.
    return { kind: 'outcome', outcome: scheduledSkipped('validity-window-expired') };
  }
  const selected = await selectScheduledSkill(job, deps, emit);
  return selected.kind === 'outcome'
    ? selected
    : { kind: 'run', now, skill: selected.skill, hostInputs: selected.hostInputs };
}

/** Steps 2–6: resolve the skill, or name why this job cannot run it. */
async function selectScheduledSkill(
  job: ScheduledJob,
  deps: ScheduledDeps,
  emit: QualityEmit,
): Promise<SelectedScheduledSkill> {
  // 2. Resolve the current skill definition. A complete immutable execution
  // plan remains separate follow-up work; the persisted deadline is authoritative now.
  const skill = deps.skillRegistry.get(job.skillId);
  if (skill === undefined) {
    emit('skill_not_found', 0, null);
    // Deliberately a failure, not a skip: the registry is populated
    // asynchronously by the skill watcher, so a miss here can be a transient
    // startup race rather than a deleted skill. Retrying gives the watcher time
    // to catch up; a genuinely deleted skill still dead-letters with a signal
    // the operator wants to see.
    return {
      kind: 'outcome',
      outcome:
        deps.completionMode === 'durable'
          ? { kind: 'failed', cause: { kind: 'orchestration', message: 'skill not found' } }
          : scheduledFailed('skill not found'),
    };
  }

  // 3–7a. Script skills run in-process: no agent, no prompt, no fallback.
  if ('script' in skill) {
    return { kind: 'outcome', outcome: await runScriptScheduledJob(skill, deps, emit) };
  }

  // 3–7b. Build the prompt and run the agent, with the skill's fallback.
  const hostInputs =
    skill.permissionProfile !== 'web-reader' &&
    skill.hostInputs !== undefined &&
    skill.hostInputs.length > 0
      ? skill.hostInputs
      : null;
  if (hostInputs !== null && deps.resolveHostInputs === undefined) {
    const message = `skill "${skill.id}" requires hostInputs (${hostInputs.join(', ')}) but no host-input resolver is configured`;
    emit('claude_error', 0, message);
    return {
      kind: 'outcome',
      outcome:
        deps.completionMode === 'durable'
          ? { kind: 'failed', cause: { kind: 'orchestration', message } }
          : scheduledFailed(message),
    };
  }
  return { kind: 'run', skill, hostInputs };
}

// ─── Steps ────────────────────────────────────────────────────────────────

/**
 * 3–7a. Run an in-process script skill. No agent backend, no session, no
 * fallback: the script does its own failure handling and returns either a
 * message or silence. A thrown or timed-out script fails the job (BullMQ
 * retries); an expected nothing-to-report is a `silent` outcome.
 */
async function runScriptScheduledJob(
  skill: SkillConfig & { readonly script: string },
  deps: ScheduledDeps,
  emit: QualityEmit,
): Promise<ScheduledHandlerOutcome> {
  const scriptDeps: ScriptSkillDeps = {
    skillsDir: deps.config.skillsDir,
    stateRoot: deps.scriptStateRoot ?? defaultScriptStateRoot(),
    env: deps.processEnvironment ?? {},
    timeoutMs: skill.timeout ? skill.timeout * 1000 : deps.config.scheduledTimeoutMs,
    now: deps.scriptNow ?? (() => new Date()),
    importModule: deps.importScriptModule,
  };
  const result = await runScriptSkill(skill, scriptDeps);
  if (!result.ok) {
    emit('script_error', 0, result.error);
    return deps.completionMode === 'durable'
      ? { kind: 'failed', cause: { kind: 'orchestration', message: result.error } }
      : scheduledFailed(result.error);
  }
  const suppressed = result.value.kind === 'silent';
  const response = suppressed ? SUPPRESS_SENTINEL : result.value.text;
  emit(suppressed ? 'suppressed' : 'success', response.length, null);
  if (deps.completionMode === 'durable') {
    return { kind: 'completed', response, suppressed, session: null };
  }
  if (!suppressed) {
    await deliverInline(response, null, deps);
  }
  return scheduledCompleted(response);
}

/**
 * 3–6. Personality (FR-009) as the system prompt, prompt (pure), allowed tools
 * (FR-011) and environment grants; 7. run the agent subprocess (FR-007), then
 * the skill's fallback chain while the target tried cannot serve
 * (core/backend-fallback.ts).
 */
type PromptSkillConfig = Extract<SkillConfig, { readonly promptTemplate: string }>;

async function runSkill(
  job: ScheduledJob,
  skill: PromptSkillConfig,
  deps: ScheduledDeps,
  now: Date,
  hostInputs: readonly HostInputName[] | null,
): Promise<FallbackRun> {
  const instructions = scheduledRunInstructions(
    await loadPersonality(deps.config.personalityPath),
    skill.id,
  );
  const basePromptVariables = promptVariables(deps.config, now);
  const hostInputValues =
    hostInputs !== null && deps.resolveHostInputs !== undefined
      ? await deps.resolveHostInputs(hostInputs, {
          workspacePath: deps.config.workspacePath,
          now,
          skillId: skill.id,
          timezone: deps.config.timezone,
        })
      : {};
  const prompt = buildPrompt(skill.promptTemplate, {
    ...basePromptVariables,
    ...hostInputValues,
  });
  return runWithFallback({
    primary: primaryTarget(skill, deps.config.agentBackend),
    chain: skill.fallback ?? NO_FALLBACK,
    defaults: { piProvider: deps.config.piProvider },
    run: skillRunner(skill, deps, prompt, instructions),
    label: `[scheduled] ${job.skillId}`,
  });
}

/**
 * 9. Suppress the ALL_CLEAR sentinel (alert-only skills). Durable production
 * execution returns here: its delivery and Cortex extraction are persisted as
 * independently retryable outbox jobs. The legacy inline path 10. sends to
 * every authorized user, 11. awaits Cortex extraction, 12. records success.
 */
async function completeRun(
  result: Extract<AgentResult, { ok: true }>,
  sessionBackend: AgentBackendName,
  notice: string | null,
  deps: ScheduledDeps,
  emit: QualityEmit,
): Promise<ScheduledHandlerOutcome> {
  const { response, isSuppressed } = composeResponse(result.output, notice);
  const sessionId = resumableSession(result.sessionId);

  if (deps.completionMode === 'durable') {
    emit(isSuppressed ? 'suppressed' : 'success', response.length, null);
    return {
      kind: 'completed',
      response,
      suppressed: isSuppressed,
      session: sessionId === null ? null : { backend: sessionBackend, sessionId },
    };
  }

  if (!isSuppressed) {
    await deliverInline(response, sessionId === null ? null : { sessionId, sessionBackend }, deps);
  }
  if (sessionId !== null) {
    await deps.triggerCortexExtraction?.(sessionId, deps.config.workspacePath);
  }
  emit(isSuppressed ? 'suppressed' : 'success', response.length, null);
  return scheduledCompleted(response);
}

/** The session replies resume, or null: a run without a usable one is delivered all the same. */
function resumableSession(reported: string | null): AgentSessionId | null {
  if (reported === null) return null;
  const parsed = makeAgentSessionId(reported);
  if (parsed.ok) return parsed.value;
  console.warn(`[scheduled] replies cannot resume this run: ${parsed.error}`);
  return null;
}

type QualityEmit = (
  status: SkillRunStatus,
  outputLength: number,
  errorMessage: string | null,
) => void;

/** Records the run's quality signal, timed from now. */
function qualityEmitter(
  job: ScheduledJob,
  recordSkillQuality: ScheduledDeps['recordSkillQuality'],
): QualityEmit {
  const startedAt = performance.now();
  return (status, outputLength, errorMessage) => {
    recordSkillQuality?.({
      skillId: job.skillId,
      status,
      durationMs: Math.round(performance.now() - startedAt),
      outputLength,
      errorMessage,
      timestamp: new Date().toISOString(),
    });
  };
}

/** Whether `now` lies inside the window the job was accepted with. */
function isWithinJobWindow(job: ScheduledJob, now: Date): boolean {
  const nowMs = now.getTime();
  return nowMs >= Date.parse(job.triggeredAt) && nowMs <= Date.parse(job.validUntil);
}

/** The personality file, or '' when it cannot be read (FR-009). */
async function loadPersonality(personalityPath: string): Promise<string> {
  try {
    return await fs.readFile(personalityPath, 'utf-8');
  } catch (error) {
    console.warn(
      `[scheduled] Personality unavailable at ${personalityPath}; continuing without it:`,
      error instanceof Error ? error.message : error,
    );
    return '';
  }
}

function promptVariables(config: AppConfig, now: Date): Parameters<typeof buildPrompt>[1] {
  return {
    date: localDate(now, config.timezone),
    dayOfWeek: localDayOfWeek(now, config.timezone),
    latitude: config.latitude,
    longitude: config.longitude,
    timezone: config.timezone,
    locationName: config.locationName,
    workspacePath: config.workspacePath,
    ...(config.scriptsDir !== undefined ? { scriptsDir: config.scriptsDir } : {}),
  };
}

type SkillRun = (target: AgentTarget) => Promise<AgentResult>;

/**
 * Runs the skill's prompt on one agent target, with the skill's allowed tools
 * (FR-011) and its explicit service-environment grants. Undefined grant values
 * are omitted so scripts can use their intentional file fallbacks. The
 * instructions ride in the system prompt on every target, fallback included.
 */
function skillRunner(
  skill: PromptSkillConfig,
  deps: ScheduledDeps,
  prompt: string,
  instructions: string,
): SkillRun {
  const environment = resolveSkillEnvironment(deps.processEnvironment ?? {}, skill.environment);
  const allowedTools = getAllowedTools(skill.permissionProfile);
  const sandbox = skill.permissionProfile === 'web-reader' ? skill.files : undefined;
  const hostAccess = skill.permissionProfile !== 'web-reader' && skill.hostAccess === true;
  const appendSystemPrompt =
    sandbox === undefined ? instructions : `${instructions}\n\n${sandboxInstructions(sandbox)}`;
  return (target) => {
    const modelSelection = requestedModel(target);
    return deps.runAgent({
      prompt,
      appendSystemPrompt,
      ...(sandbox !== undefined ? { sandbox } : {}),
      ...(hostAccess ? { hostAccess } : {}),
      cwd: deps.config.workspacePath,
      allowedTools,
      timeoutMs: skill.timeout ? skill.timeout * 1000 : deps.config.scheduledTimeoutMs,
      ...(Object.keys(environment).length > 0 ? { env: environment } : {}),
      backend: target.backend,
      sessionKind: 'scheduled',
      ...(modelSelection !== undefined ? { modelSelection } : {}),
    });
  };
}

/**
 * The message to deliver. An ALL_CLEAR output is suppressed; a fallback run is
 * announced on its message, never on a suppressed one.
 */
function composeResponse(
  output: string,
  notice: string | null,
): { readonly response: string; readonly isSuppressed: boolean } {
  const isSuppressed = output.trim() === SUPPRESS_SENTINEL;
  return {
    response: withFallbackNotice(isSuppressed ? null : notice, output),
    isSuppressed,
  };
}

/**
 * Send the response to every authorized user. 10b: with a session, map each
 * sent message to it so reply-to-message can resume the session.
 */
async function deliverInline(
  response: string,
  session: {
    readonly sessionId: AgentSessionId;
    readonly sessionBackend: AgentBackendName;
  } | null,
  deps: ScheduledDeps,
): Promise<void> {
  const chunks = splitMessage(response);
  for (const userId of deps.config.authorizedUserIds) {
    const messageIds = await deps.telegram.sendChunkedMessage(userId, chunks);
    if (session !== null && deps.sessionStore) {
      for (const msgId of messageIds) {
        await deps.sessionStore.saveMessageReference(userId, msgId, {
          schemaVersion: 1,
          backend: session.sessionBackend,
          sessionId: session.sessionId,
        });
      }
    }
  }
}
