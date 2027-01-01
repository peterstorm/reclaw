import { describe, expect, it, vi } from 'vitest';
import type { MergeDeskListOutcome } from '../core/host-inputs.js';
import { PRS_USAGE } from '../core/merge-desk.js';
import { err, ok } from '../core/types.js';
import { PRS_ONLY_IN_PRIVATE, createMergeDesk } from './merge-desk.js';

const PLAIN = { plain: true, noPreview: true };

const makeDesk = (
  runList: () => Promise<MergeDeskListOutcome> = vi
    .fn<() => Promise<MergeDeskListOutcome>>()
    .mockResolvedValue({ ok: true, stdout: '' }),
  chatIds: readonly number[] = [111],
) => {
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const desk = createMergeDesk({
    runList,
    telegram: { sendMessage },
    chatIds,
  });
  return { desk, sendMessage, runList };
};

describe('createMergeDesk', () => {
  it('refuses non-private chats before validating args or calling runList', async () => {
    const runList = vi.fn<() => Promise<MergeDeskListOutcome>>();
    const { desk, sendMessage } = makeDesk(runList, [111]);

    await desk.handle(999, err({ kind: 'unexpected-args' }));

    expect(runList).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(999, PRS_ONLY_IN_PRIVATE, PLAIN);
  });

  it.each([{ kind: 'unexpected-args' as const }, { kind: 'not-prs-command' as const }])(
    'sends usage on %o without calling runList',
    async (error) => {
      const runList = vi.fn<() => Promise<MergeDeskListOutcome>>();
      const { desk, sendMessage } = makeDesk(runList);

      await desk.handle(111, err(error));

      expect(runList).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledWith(111, PRS_USAGE, PLAIN);
    },
  );

  it('sends formatted PR list as plain text with previews disabled', async () => {
    const runList = vi.fn<() => Promise<MergeDeskListOutcome>>().mockResolvedValue({
      ok: true,
      stdout: [
        'loom#610 (2d) fix(gate): <checks> https://example.com',
        'reclaw#65 (0d) feat(prs): waits for your answer',
      ].join('\n'),
    });
    const { desk, sendMessage } = makeDesk(runList);

    await desk.handle(111, ok({ kind: 'list' }));

    expect(runList).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith(
      111,
      [
        '2 open pull requests:',
        '',
        'loom#610 (2d) fix(gate): <checks> https://example.com',
        'reclaw#65 (0d) feat(prs): waits for your answer',
      ].join('\n'),
      PLAIN,
    );
  });

  it('reports empty stdout cleanly', async () => {
    const { desk, sendMessage } = makeDesk();

    await desk.handle(111, ok({ kind: 'list' }));

    expect(sendMessage).toHaveBeenCalledWith(111, 'No open pull requests.', PLAIN);
  });

  it('surfaces merge-desk list failure outcome as plain text', async () => {
    const runList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockResolvedValue({ ok: false, detail: 'no oauth token' });
    const { desk, sendMessage } = makeDesk(runList);

    await desk.handle(111, ok({ kind: 'list' }));

    expect(sendMessage).toHaveBeenCalledWith(111, 'Merge desk list failed: no oauth token', PLAIN);
  });

  it('catches an unexpected throw from runList, logs it, and replies with failure', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const runList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockRejectedValue(new Error('spawn EACCES'));
    const { desk, sendMessage } = makeDesk(runList);

    await desk.handle(111, ok({ kind: 'list' }));

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('spawn EACCES'));
    expect(sendMessage).toHaveBeenCalledWith(111, 'Merge desk list failed: spawn EACCES', PLAIN);
    errorSpy.mockRestore();
  });

  it('splits messages exceeding Telegram 4096-character limit across multiple plain sends', async () => {
    const manyLines = Array.from(
      { length: 80 },
      (_, i) => `reclaw#${i + 1} (${i}d) ${'a'.repeat(60)}: waits for your answer`,
    ).join('\n');
    const runList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockResolvedValue({ ok: true, stdout: manyLines });
    const { desk, sendMessage } = makeDesk(runList);

    await desk.handle(111, ok({ kind: 'list' }));

    expect(sendMessage.mock.calls.length).toBeGreaterThan(1);
    for (const call of sendMessage.mock.calls) {
      expect(call[0]).toBe(111);
      expect((call[1] as string).length).toBeLessThanOrEqual(4096);
      expect(call[2]).toEqual(PLAIN);
    }
  });
});
