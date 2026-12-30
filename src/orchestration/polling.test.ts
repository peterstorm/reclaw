import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPolling } from './polling.js';

describe('startPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts at once, and again only after a round has ended and the pause is over', async () => {
    const ends: (() => void)[] = [];
    const round = vi.fn(() => new Promise<void>((resolve) => ends.push(resolve)));
    const polling = startPolling('test', round, 1_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(round).toHaveBeenCalledTimes(1);
    ends[0]?.();
    await vi.advanceTimersByTimeAsync(999);
    expect(round).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(round).toHaveBeenCalledTimes(2);

    let stopped = false;
    const stop = polling.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stopped).toBe(false);
    ends[1]?.();
    await stop;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(round).toHaveBeenCalledTimes(2);
  });

  it('goes on after a round that failed, and stops during a pause', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const round = vi.fn().mockRejectedValue(new Error('no Redis'));
    const polling = startPolling('test', round, 1_000);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(round).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledWith('[test] A round failed:', 'no Redis');
    await polling.stop();
    expect(vi.getTimerCount()).toBe(0);
    error.mockRestore();
  });
});
