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
  let stopping = false;
  let wake = (): void => {};

  const pause = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const run = async (): Promise<void> => {
    while (!stopping) {
      try {
        await round();
      } catch (err) {
        console.error(`[${name}] A round failed:`, err instanceof Error ? err.message : err);
      }
      if (!stopping) await pause();
    }
  };

  const running = run();
  return {
    stop: () => {
      stopping = true;
      wake();
      return running;
    },
  };
}
