import {
  type AgentTarget,
  type FallbackChain,
  makeAgentTarget,
  makeFallbackChain,
} from '../model-selection.js';

/** A FallbackChain of `targets`; throws on a repeat, which is a mistake in the test. */
export function fallbackChain(...targets: readonly AgentTarget[]): FallbackChain {
  const chain = makeFallbackChain(targets);
  if (!chain.ok) throw new Error(chain.error);
  return chain.value;
}

/** A Pi target parsed from `raw`; throws on an invalid target, which is a mistake in the test. */
export function piTarget(raw: string): AgentTarget {
  const target = makeAgentTarget('pi', raw);
  if (!target.ok) throw new Error(target.error.kind);
  return target.value;
}
