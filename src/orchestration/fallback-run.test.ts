import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fallbackChain } from '../core/__fixtures__/fallback-chain.js';
import type { AgentFailure } from '../core/agent-failure.js';
import { type AgentTarget, type ClaudeModel, makeAgentTarget } from '../core/model-selection.js';
import type { AgentResult } from '../infra/agent-backends/index.js';
import { runWithFallback } from './fallback-run.js';

const CLAUDE: AgentTarget = { backend: 'claude' };
const SONNET: AgentTarget = { backend: 'claude', model: 'sonnet' as ClaudeModel };
const PI: AgentTarget = { backend: 'pi' };
const piTarget = (raw: string): AgentTarget => {
  const target = makeAgentTarget('pi', raw);
  if (!target.ok) throw new Error(target.error.kind);
  return target.value;
};
const PI_COPILOT = piTarget('github-copilot/claude-sonnet-5.5:medium');
const PI_LOCAL = piTarget('desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max');

const quota: AgentFailure = { kind: 'provider-quota-exhausted', backend: 'claude', detail: 'q' };
const badModel: AgentFailure = { kind: 'model-unavailable', backend: 'claude', detail: 'm' };
const throttled: AgentFailure = { kind: 'provider-rate-limited', backend: 'pi', detail: '429' };

const failedWith = (failure: AgentFailure): AgentResult => ({ ok: false, failure });
const answered: AgentResult = { ok: true, output: 'hi', sessionId: 's', durationMs: 1 };

/** Run with `results` in order; also returns the targets tried. */
async function runWith(
  results: readonly AgentResult[],
  options: { readonly cancelled?: () => boolean } = {},
) {
  const run = vi.fn<(target: AgentTarget) => Promise<AgentResult>>();
  for (const result of results) run.mockResolvedValueOnce(result);
  const outcome = await runWithFallback({
    primary: CLAUDE,
    chain: fallbackChain(SONNET, PI),
    run,
    label: '[test]',
    ...options,
  });
  return { outcome, tried: run.mock.calls.map(([target]) => target) };
}

describe('runWithFallback', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('keeps an answer from the primary', async () => {
    const { outcome, tried } = await runWith([answered]);
    expect(tried).toEqual([CLAUDE]);
    expect(outcome).toEqual({ result: answered, target: CLAUDE, primaryFailure: null });
  });

  it('skips the same-backend model when the whole backend is out of quota', async () => {
    const { outcome, tried } = await runWith([failedWith(quota), answered]);
    expect(tried).toEqual([CLAUDE, PI]);
    expect(outcome).toEqual({ result: answered, target: PI, primaryFailure: quota });
  });

  it('stays on the backend when only its model is refused', async () => {
    const { outcome, tried } = await runWith([failedWith(badModel), answered]);
    expect(tried).toEqual([CLAUDE, SONNET]);
    expect(outcome.primaryFailure).toBe(badModel);
  });

  it('walks the chain, blaming the primary and returning the last failure', async () => {
    const { outcome, tried } = await runWith([
      failedWith(badModel),
      failedWith(quota),
      failedWith(throttled),
    ]);
    expect(tried).toEqual([CLAUDE, SONNET, PI]);
    expect(outcome).toEqual({
      result: failedWith(throttled),
      target: PI,
      primaryFailure: badModel,
    });
  });

  it('continues from one Pi provider out of quota to the next Pi provider', async () => {
    const quotaOnPi: AgentFailure = {
      kind: 'provider-quota-exhausted',
      backend: 'pi',
      detail: 'quota',
    };
    const run = vi.fn<(target: AgentTarget) => Promise<AgentResult>>();
    run.mockResolvedValueOnce(failedWith(quotaOnPi));
    run.mockResolvedValueOnce(answered);
    const outcome = await runWithFallback({
      primary: PI_COPILOT,
      chain: fallbackChain(PI_LOCAL),
      run,
      label: '[test]',
    });
    expect(run.mock.calls.map(([target]) => target)).toEqual([PI_COPILOT, PI_LOCAL]);
    expect(outcome).toEqual({ result: answered, target: PI_LOCAL, primaryFailure: quotaOnPi });
  });

  it('starts nothing further once cancelled', async () => {
    const { tried } = await runWith([failedWith(quota)], { cancelled: () => true });
    expect(tried).toEqual([CLAUDE]);
  });
});
