import { type AgentFailure, formatAgentFailure } from '../core/agent-failure.js';
import {
  type FailedAttempt,
  type FallbackDefaults,
  planFallback,
} from '../core/backend-fallback.js';
import { type AgentTarget, type FallbackChain, describeTarget } from '../core/model-selection.js';
import type { AgentResult } from '../infra/agent-backends/index.js';

export type FallbackRunPlan = {
  readonly primary: AgentTarget;
  readonly chain: FallbackChain;
  /** Service-wide facts that resolve failure domains, such as Pi's default provider. */
  readonly defaults: FallbackDefaults;
  readonly run: (target: AgentTarget) => Promise<AgentResult>;
  /** Names the run in the log line of each hop, e.g. `[scheduled] tech-digest`. */
  readonly label: string;
  /** Checked after each failure: a cancelled run starts no further target. */
  readonly cancelled?: () => boolean;
};

/** The run that answered, or the last to fail, and the target it ran on. */
export type FallbackRun = {
  readonly result: AgentResult;
  readonly target: AgentTarget;
  /** Why the primary did not serve; null when the primary's own result stands. */
  readonly primaryFailure: AgentFailure | null;
};

/** Run on the primary target, then along the chain for as long as planFallback names a next one. */
export async function runWithFallback(plan: FallbackRunPlan): Promise<FallbackRun> {
  const failed: FailedAttempt[] = [];
  let target = plan.primary;
  while (true) {
    const result = await plan.run(target);
    const answer: FallbackRun = { result, target, primaryFailure: failed[0]?.failure ?? null };
    if (result.ok || plan.cancelled?.()) return answer;

    failed.push({ target, failure: result.failure });
    const next = planFallback(failed, plan.chain, plan.defaults);
    if (next === null) return answer;
    console.warn(
      `${plan.label}: ${formatAgentFailure(result.failure)} — falling back to ${describeTarget(next)}`,
    );
    target = next;
  }
}
