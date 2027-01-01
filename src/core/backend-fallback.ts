import { match } from 'ts-pattern';
import { type AgentFailure, formatAgentFailure } from './agent-failure.js';
import {
  type AgentTarget,
  type FallbackChain,
  bareTarget,
  describeTarget,
  sameTarget,
} from './model-selection.js';
import {
  AGENT_BACKEND_NAMES,
  type AgentBackendName,
  type SkillAgent,
  type SkillConfig,
} from './types.js';

/**
 * How far a failure reaches:
 * - `task`: this run failed; it would most likely fail elsewhere too, at double the cost.
 * - `model`: the provider refuses this model; another model on the same backend can serve.
 * - `provider`: one Pi provider cannot serve (quota spent, rate limited, unreachable, or
 *   credentials or billing broken); another Pi provider can.
 * - `backend`: nothing on this backend can serve right now (a Claude or agy failure, or the
 *   Pi binary or its configuration broken).
 */
export type FailureReach = 'task' | 'model' | 'provider' | 'backend';

/** How far a failure reaches, knowing the backend it failed on. */
export function failureReach(failure: AgentFailure, backend: AgentBackendName): FailureReach {
  return match(failure)
    .returnType<FailureReach>()
    .with(
      { kind: 'provider-quota-exhausted' },
      { kind: 'provider-rate-limited' },
      { kind: 'provider-unavailable' },
      { kind: 'provider-authentication' },
      { kind: 'provider-billing' },
      () => (backend === 'pi' ? 'provider' : 'backend'),
    )
    .with({ kind: 'configuration' }, { kind: 'spawn' }, () => 'backend')
    .with({ kind: 'model-unavailable' }, () => 'model')
    .with(
      { kind: 'timeout' },
      { kind: 'session-invalid' },
      { kind: 'input-write' },
      { kind: 'output-read' },
      { kind: 'process-exit' },
      { kind: 'protocol' },
      { kind: 'backend-reported' },
      () => 'task',
    )
    .exhaustive();
}

/**
 * How far a failure reaches without naming a backend. `backend` means the whole backend;
 * failureReach narrows it to one Pi provider when the target is a Pi target.
 */
export type FailureScope = 'task' | 'model' | 'backend';

export function failureScope(failure: AgentFailure): FailureScope {
  const reach = failureReach(failure, 'claude');
  return reach === 'task' || reach === 'model' ? reach : 'backend';
}

/** A run that failed, and the target it failed on. */
export type FailedAttempt = {
  readonly target: AgentTarget;
  readonly failure: AgentFailure;
};

/** Service-wide facts that resolve a target's failure domain: Pi's default provider. */
export type FallbackDefaults = Readonly<{ readonly piProvider?: string | undefined }>;

function effectiveProvider(target: AgentTarget, defaults: FallbackDefaults): string | undefined {
  return target.backend === 'pi' ? (target.provider ?? defaults.piProvider) : undefined;
}

/**
 * Whether `target` and `candidate` share a failure domain: the same backend, and for Pi the
 * same effective provider — its pin, or the service's RECLAW_PI_PROVIDER for a bare target. A
 * bare Pi target therefore lands in its service provider's domain, not a domain of its own.
 */
export function sameFailureDomain(
  target: AgentTarget,
  candidate: AgentTarget,
  defaults: FallbackDefaults,
): boolean {
  if (target.backend !== candidate.backend) return false;
  if (target.backend !== 'pi') return true;
  return effectiveProvider(target, defaults) === effectiveProvider(candidate, defaults);
}

/** Whether a failed attempt already tells us `candidate` cannot serve either. */
function rulesOut(
  { target, failure }: FailedAttempt,
  candidate: AgentTarget,
  defaults: FallbackDefaults,
): boolean {
  if (sameTarget(target, candidate)) return true;
  return match(failureReach(failure, target.backend))
    .with('task', 'model', () => false)
    .with('provider', () => sameFailureDomain(target, candidate, defaults))
    .with('backend', () => target.backend === candidate.backend)
    .exhaustive();
}

/**
 * Where to rerun after `failed` (every attempt so far, oldest first), or null to keep the last
 * failure. The first target in the chain that no attempt rules out; never one already tried,
 * so a run makes at most one attempt per target.
 */
export function planFallback(
  failed: readonly FailedAttempt[],
  chain: FallbackChain,
  defaults: FallbackDefaults,
): AgentTarget | null {
  const last = failed.at(-1);
  if (last === undefined || failureScope(last.failure) === 'task') return null;
  return (
    chain.find((candidate) => failed.every((attempt) => !rulesOut(attempt, candidate, defaults))) ??
    null
  );
}

/** The target a skill runs on first: its own, or the service's AGENT_BACKEND. */
export function primaryTarget(skill: SkillAgent, serviceBackend: AgentBackendName): AgentTarget {
  if (skill.backend === 'claude') {
    return skill.model === undefined
      ? bareTarget('claude')
      : { backend: 'claude', model: skill.model };
  }
  if (skill.backend === 'pi') {
    return skill.model === undefined
      ? bareTarget('pi')
      : {
          backend: 'pi',
          ...(skill.provider !== undefined ? { provider: skill.provider } : {}),
          model: skill.model,
        };
  }
  return bareTarget(skill.backend ?? serviceBackend);
}

/**
 * Which backends reclaw relies on: the service's own plus every one a skill runs on or falls back
 * to. A fallback whose login has expired is otherwise only discovered in the outage it was meant
 * for. `configured` is AGENT_BACKEND as it is in the environment: unset means claude, as in
 * config.ts, and any other value stops the service itself.
 */
export function backendsInUse(
  configured: string | undefined,
  skills: Iterable<SkillConfig>,
): ReadonlySet<AgentBackendName> {
  const serviceBackend = AGENT_BACKEND_NAMES.find((name) => name === configured) ?? 'claude';
  const ofSkills = [...skills]
    .filter((skill) => !('script' in skill))
    .flatMap((skill) => [primaryTarget(skill, serviceBackend), ...(skill.fallback ?? [])])
    .map((target) => target.backend);
  return new Set([serviceBackend, ...ofSkills]);
}

/**
 * Whether some fallback is in another failure domain from `primary`, so an outage of its
 * backend or of its Pi provider can be answered. A missing or broken Pi binary still defeats
 * both providers, but that is a configuration failure, not an outage of the provider.
 */
function survivesOutageOf(
  primary: AgentTarget,
  chain: FallbackChain,
  defaults: FallbackDefaults,
): boolean {
  return chain.some((target) => !sameFailureDomain(primary, target, defaults));
}

/**
 * Skills that declare a fallback but none in another failure domain than the one they run on,
 * so an outage of that backend or Pi provider stops them. Depends on AGENT_BACKEND and
 * RECLAW_PI_PROVIDER, which the skill parser cannot see. A skill with no fallback at all chose
 * that, and is not listed.
 */
export function skillsWithInertFallback(
  skills: Iterable<SkillConfig>,
  serviceBackend: AgentBackendName,
  defaults: FallbackDefaults,
): readonly SkillConfig['id'][] {
  return [...skills]
    .filter(
      (skill) =>
        skill.fallback !== undefined &&
        !survivesOutageOf(primaryTarget(skill, serviceBackend), skill.fallback, defaults),
    )
    .map((skill) => skill.id);
}

const NOTICE_REASON_MAX = 160;

/** One line telling the reader this answer came from a fallback, and why the primary did not serve. */
export function fallbackNotice(failure: AgentFailure, used: AgentTarget): string {
  const reason = formatAgentFailure(failure);
  const short =
    reason.length > NOTICE_REASON_MAX ? `${reason.slice(0, NOTICE_REASON_MAX - 1)}…` : reason;
  return `⚠️ Fallback: ran on ${describeTarget(used)} — ${short}`;
}

/**
 * The notice for a chat turn a fallback answered. A session cannot be resumed on another
 * backend, so when a turn that was continuing a conversation moved to one, the reader is told
 * its earlier context did not come along, and how to get back to it once `primary` serves again.
 */
export function chatFallbackNotice(
  failure: AgentFailure,
  used: AgentTarget,
  primary: AgentBackendName,
  wasResuming: boolean,
): string {
  const notice = fallbackNotice(failure, used);
  return wasResuming && used.backend !== primary
    ? `${notice}\n_The earlier conversation did not carry over. Reply to one of its messages to continue it on ${primary}._`
    : notice;
}

/** The startup line naming the chat fallback, so a missing or inert one is visible in the log. */
export function describeChatFallback(
  primary: AgentBackendName,
  chain: FallbackChain,
  defaults: FallbackDefaults,
): string {
  if (chain.length === 0) return '[main] Chat fallback: none';
  const line = `[main] Chat fallback: ${chain.map(describeTarget).join(', then ')}`;
  const domain = primary === 'pi' ? 'provider' : 'backend';
  return survivesOutageOf(bareTarget(primary), chain, defaults)
    ? line
    : `${line} — inert when ${primary} is down: no fallback on another ${domain}`;
}

/** The delivered text: the fallback notice, if any, above the answer. */
export function withFallbackNotice(notice: string | null, output: string): string {
  return notice === null ? output : `${notice}\n\n${output}`;
}
