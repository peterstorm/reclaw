/** Something done over and over until it is stopped. */
export type Polling = {
  /** Start no further round, and resolve once the running one has finished. */
  readonly stop: () => Promise<void>;
};

/** Runs `round` now and again `intervalMs` after each one ends, so two never overlap. A failed round is logged. */
export function startPolling(
  name: string,
  round: () => Promise<void>,
  intervalMs: number,
): Polling {
  const { promise: stopRequested, resolve: requestStop } = Promise.withResolvers<'stop'>();
  let stopping = false;

  const pause = async (): Promise<void> => {
    const { promise: over, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, intervalMs);
    await Promise.race([over, stopRequested]);
    clearTimeout(timer);
  };
  const run = async (): Promise<void> => {
    while (!stopping) {
      try {
        await round();
      } catch (err) {
        console.error(`[${name}] A round failed:`, err instanceof Error ? err.message : err);
      }
      await pause();
    }
  };

  const running = run();
  return {
    stop: () => {
      stopping = true;
      requestStop('stop');
      return running;
    },
  };
}
