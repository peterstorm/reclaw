import { describe, expect, it, vi } from 'vitest';
import type { MergeDeskListOutcome } from '../core/host-inputs.js';
import { PRS_USAGE, formatPrsReply } from '../core/merge-desk.js';
import { type TelegramUserId, err, makeTelegramUserId, ok } from '../core/types.js';
import { PRS_ONLY_IN_PRIVATE, createMergeDesk } from './merge-desk.js';

const PLAIN = { plain: true, noPreview: true };

const authorizedChat = (raw: number): TelegramUserId => {
  const parsed = makeTelegramUserId(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

const makeDesk = (
  runList: () => Promise<MergeDeskListOutcome> = vi
    .fn<() => Promise<MergeDeskListOutcome>>()
    .mockResolvedValue({ ok: true, stdout: '' }),
  chatIds: readonly TelegramUserId[] = [authorizedChat(111)],
) => {
  const sendMessage = vi.fn().mockResolvedValue(1);
  const sendChunkedMessage = vi.fn().mockResolvedValue([1]);
  const desk = createMergeDesk({
    runList,
    telegram: { sendMessage, sendChunkedMessage },
    chatIds,
  });
  return { desk, sendMessage, sendChunkedMessage, runList };
};

describe('createMergeDesk', () => {
  it('refuses non-private chats before validating args or calling runList', async () => {
    const runList = vi.fn<() => Promise<MergeDeskListOutcome>>();
    const { desk, sendMessage } = makeDesk(runList, [authorizedChat(111)]);

    await desk.handle(999, err({ kind: 'unexpected-args' }));

    expect(runList).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(999, PRS_ONLY_IN_PRIVATE, PLAIN);
  });

  it('sends usage on unexpected args without calling runList', async () => {
    const runList = vi.fn<() => Promise<MergeDeskListOutcome>>();
    const { desk, sendMessage } = makeDesk(runList);

    await desk.handle(111, err({ kind: 'unexpected-args' }));

    expect(runList).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(111, PRS_USAGE, PLAIN);
  });

  it('sends formatted PR list as plain text with previews disabled', async () => {
    const runList = vi.fn<() => Promise<MergeDeskListOutcome>>().mockResolvedValue({
      ok: true,
      stdout: [
        'loom#610 (2d) fix(gate): <checks> https://example.com',
        'reclaw#65 (0d) feat(prs): waits for your answer',
      ].join('\n'),
    });
    const { desk, sendMessage, sendChunkedMessage } = makeDesk(runList);
    const reply = [
      '2 open pull requests:',
      '',
      'loom#610 (2d) fix(gate): <checks> https://example.com',
      'reclaw#65 (0d) feat(prs): waits for your answer',
    ].join('\n');

    await desk.handle(111, ok({ kind: 'list' }));

    expect(runList).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendChunkedMessage).toHaveBeenCalledWith(111, [reply], PLAIN);
  });

  it('reports empty stdout cleanly', async () => {
    const { desk, sendChunkedMessage } = makeDesk();

    await desk.handle(111, ok({ kind: 'list' }));

    expect(sendChunkedMessage).toHaveBeenCalledWith(111, ['No open pull requests.'], PLAIN);
  });

  it('surfaces merge-desk list failure as plain text and logs the untruncated detail', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const detail = `no oauth token ${'x'.repeat(500)}`;
      const runList = vi
        .fn<() => Promise<MergeDeskListOutcome>>()
        .mockResolvedValue({ ok: false, detail });
      const { desk, sendChunkedMessage } = makeDesk(runList);

      await desk.handle(111, ok({ kind: 'list' }));

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(detail));
      expect(sendChunkedMessage).toHaveBeenCalledWith(
        111,
        [formatPrsReply({ ok: false, detail })],
        PLAIN,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('catches an unexpected throw from runList, logs it, and replies with failure', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const runList = vi
        .fn<() => Promise<MergeDeskListOutcome>>()
        .mockRejectedValue(new Error('spawn EACCES'));
      const { desk, sendChunkedMessage } = makeDesk(runList);

      await desk.handle(111, ok({ kind: 'list' }));

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('spawn EACCES'));
      expect(sendChunkedMessage).toHaveBeenCalledWith(
        111,
        ['Merge desk list failed: spawn EACCES'],
        PLAIN,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('sends long lists in line-preserving chunks through sendChunkedMessage', async () => {
    const prLines = Array.from(
      { length: 80 },
      (_, i) => `reclaw#${i + 1} (${i}d) ${'a'.repeat(60)}: waits for your answer`,
    );
    const stdout = prLines.join('\n');
    const runList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockResolvedValue({ ok: true, stdout });
    const { desk, sendMessage, sendChunkedMessage } = makeDesk(runList);

    await desk.handle(111, ok({ kind: 'list' }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendChunkedMessage).toHaveBeenCalledOnce();
    const call = sendChunkedMessage.mock.calls[0];
    expect(call?.[0]).toBe(111);
    expect(call?.[2]).toEqual(PLAIN);
    const chunks = call?.[1] as readonly string[];
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
    expect(chunks.join('')).toBe(formatPrsReply({ ok: true, stdout }));
    expect(chunks[0]).toContain('80 open pull requests:');
    expect(chunks[0]).toContain('reclaw#1 ');
  });
});
