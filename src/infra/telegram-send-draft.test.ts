import { describe, expect, it, vi } from 'vitest';
import { draftIdFrom } from '../core/turn-stop.js';
import { createTelegramSender } from './telegram-send.js';

type SenderApi = Parameters<typeof createTelegramSender>[0];

const draft = draftIdFrom(99);

const apiWith = (sendMessageDraft: ReturnType<typeof vi.fn>): SenderApi =>
  ({ sendMessage: vi.fn(), editMessageText: vi.fn(), sendMessageDraft }) as unknown as SenderApi;

describe('createTelegramSender — sendDraft', () => {
  it('streams HTML into the draft with a stop button that survives the press', async () => {
    const sendMessageDraft = vi.fn().mockResolvedValue(true);
    await createTelegramSender(apiWith(sendMessageDraft)).sendDraft(7, draft, '<i>…writing</i>');

    expect(sendMessageDraft).toHaveBeenCalledWith(7, draft, '<i>…writing</i>', {
      parse_mode: 'HTML',
      can_stop: true,
      keep_on_stop: true,
    });
  });

  it('sends an empty draft without a parse mode, for the "Thinking…" placeholder', async () => {
    const sendMessageDraft = vi.fn().mockResolvedValue(true);
    await createTelegramSender(apiWith(sendMessageDraft)).sendDraft(7, draft, '');

    expect(sendMessageDraft).toHaveBeenCalledWith(7, draft, '', {
      can_stop: true,
      keep_on_stop: true,
    });
  });

  it('retries a 429 and rethrows anything else', async () => {
    vi.useFakeTimers();
    try {
      const rateLimited = Object.assign(new Error('Too Many Requests'), {
        error_code: 429,
        parameters: { retry_after: 1 },
      });
      const retried = vi.fn().mockRejectedValueOnce(rateLimited).mockResolvedValue(true);
      const sent = createTelegramSender(apiWith(retried)).sendDraft(7, draft, 'x');
      await vi.advanceTimersByTimeAsync(1000);
      await sent;
      expect(retried).toHaveBeenCalledTimes(2);

      const broken = vi.fn().mockRejectedValue(new Error('Bad Request: method not found'));
      await expect(createTelegramSender(apiWith(broken)).sendDraft(7, draft, 'x')).rejects.toThrow(
        'method not found',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
