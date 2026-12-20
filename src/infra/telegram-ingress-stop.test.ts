import { describe, expect, it, vi } from 'vitest';
import { receiveGenerationStopped } from './telegram-ingress.js';

const AUTHORIZED = 123456;

const depsWith = (stopGeneration = vi.fn()) => ({
  authorizedUserIds: new Set([AUTHORIZED]),
  stopGeneration,
});

describe('receiveGenerationStopped', () => {
  it('forwards an authorized stop press with its chat and draft id', () => {
    const deps = depsWith();
    receiveGenerationStopped(deps, { chat: { id: AUTHORIZED }, draft_id: 42 });
    expect(deps.stopGeneration).toHaveBeenCalledWith(AUTHORIZED, 42);
  });

  it('ignores a stop press from an unauthorized chat', () => {
    const deps = depsWith();
    receiveGenerationStopped(deps, { chat: { id: 999 }, draft_id: 42 });
    expect(deps.stopGeneration).not.toHaveBeenCalled();
  });

  it('ignores a malformed draft id', () => {
    const deps = depsWith();
    for (const draft_id of [0, -5, 1.5]) {
      receiveGenerationStopped(deps, { chat: { id: AUTHORIZED }, draft_id });
    }
    expect(deps.stopGeneration).not.toHaveBeenCalled();
  });
});
