import { type AgentTarget, type FallbackChain, makeFallbackChain } from '../model-selection.js';

/** A FallbackChain of `targets`; throws on a repeat, which is a mistake in the test. */
export function fallbackChain(...targets: readonly AgentTarget[]): FallbackChain {
  const chain = makeFallbackChain(targets);
  if (!chain.ok) throw new Error(chain.error);
  return chain.value;
}
