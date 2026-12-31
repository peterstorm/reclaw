import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTelegramSender, isRefusedByTelegram } from './telegram-send.js';

// ─── Fake Bot API ─────────────────────────────────────────────────────────────
//
// createTelegramSender takes only the two Bot API methods it calls, so a plain
// object of fakes stands in for grammY. Each fake call answers from a script.

type SenderApi = Parameters<typeof createTelegramSender>[0];

/** The shape grammY's GrammyError has for a Telegram 429 response. */
const rateLimited = (retryAfter: number) => ({
  error_code: 429,
  description: 'Too Many Requests',
  parameters: { retry_after: retryAfter },
});

/** A 429 that names no wait: grammY's GrammyError (an Error) with empty parameters. */
const rateLimitedWithoutRetryAfter = () =>
  Object.assign(new Error('Call to sendMessage failed! (429: Too Many Requests)'), {
    error_code: 429,
    description: 'Too Many Requests',
    parameters: {},
  });

function fakeApi() {
  const sendMessage = vi.fn();
  const editMessageText = vi.fn();
  const api = { sendMessage, editMessageText } as unknown as SenderApi;
  return { api, sendMessage, editMessageText };
}

/** Walk the 1s, 2s, 4s backoff: each retry fires exactly when its delay elapses, not a tick earlier. */
async function expectBackoffRetries(apiCall: ReturnType<typeof vi.fn>): Promise<void> {
  const callsAfter = async (ms: number): Promise<number> => {
    await vi.advanceTimersByTimeAsync(ms);
    return apiCall.mock.calls.length;
  };
  expect(await callsAfter(999)).toBe(1);
  expect(await callsAfter(1)).toBe(2);
  expect(await callsAfter(1_999)).toBe(2);
  expect(await callsAfter(1)).toBe(3);
  expect(await callsAfter(3_999)).toBe(3);
  expect(await callsAfter(1)).toBe(4);
}

describe('createTelegramSender — 429 rate-limit retry', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
  });

  it("waits Telegram's retry_after before retrying, then returns the sent message id", async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage.mockRejectedValueOnce(rateLimited(2)).mockResolvedValueOnce({ message_id: 77 });
    const sender = createTelegramSender(api);

    const sending = sender.sendMessage(5, 'hello', { plain: true });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(sending).resolves.toBe(77);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(2, 5, 'hello', {});
    expect(warn).toHaveBeenCalledWith(
      '[telegram] 429 rate-limited on sendMessage, retrying in 2s (attempt 1/3)',
    );
  });

  it('falls back to the 1s, 2s, 4s backoff when retry_after is not positive', async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage
      .mockRejectedValueOnce(rateLimited(0))
      .mockRejectedValueOnce(rateLimited(-1))
      .mockRejectedValueOnce(rateLimited(0))
      .mockResolvedValueOnce({ message_id: 9 });
    const sender = createTelegramSender(api);

    const sending = sender.sendMessage(5, 'hello', { plain: true });
    await expectBackoffRetries(sendMessage);
    await expect(sending).resolves.toBe(9);
  });

  it('uses the 1s, 2s, 4s backoff when a 429 carries no retry_after', async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage
      .mockRejectedValueOnce(rateLimitedWithoutRetryAfter())
      .mockRejectedValueOnce({ error_code: 429, description: 'Too Many Requests' })
      .mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 'soon' } })
      .mockResolvedValueOnce({ message_id: 11 });
    const sender = createTelegramSender(api);

    const sending = sender.sendMessage(5, 'hello', { plain: true });
    await expectBackoffRetries(sendMessage);
    await expect(sending).resolves.toBe(11);
    expect(warn).toHaveBeenCalledWith(
      '[telegram] 429 rate-limited on sendMessage, retrying in 1s (attempt 1/3)',
    );
  });

  it('rethrows the last 429 without retry_after once the backoff is exhausted', async () => {
    const { api, sendMessage } = fakeApi();
    const last = rateLimitedWithoutRetryAfter();
    sendMessage
      .mockRejectedValueOnce(rateLimitedWithoutRetryAfter())
      .mockRejectedValueOnce(rateLimitedWithoutRetryAfter())
      .mockRejectedValueOnce(rateLimitedWithoutRetryAfter())
      .mockRejectedValueOnce(last);
    const sender = createTelegramSender(api);

    const sending = sender.sendMessage(5, 'hello', { plain: true });
    const rejection = expect(sending).rejects.toBe(last);
    await vi.advanceTimersByTimeAsync(7_000);

    await rejection;
    expect(sendMessage).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rethrows the last 429 once its three retries are exhausted', async () => {
    const { api, sendMessage } = fakeApi();
    const last = rateLimited(1);
    sendMessage
      .mockRejectedValueOnce(rateLimited(1))
      .mockRejectedValueOnce(rateLimited(1))
      .mockRejectedValueOnce(rateLimited(1))
      .mockRejectedValueOnce(last);
    const sender = createTelegramSender(api);

    const sending = sender.sendMessage(5, 'hello', { plain: true });
    const rejection = expect(sending).rejects.toBe(last);
    await vi.advanceTimersByTimeAsync(3_000);

    await rejection;
    expect(sendMessage).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry an error that is not a 429', async () => {
    const { api, sendMessage } = fakeApi();
    const failure = Object.assign(new Error('Bad Request: chat not found'), { error_code: 400 });
    sendMessage.mockRejectedValueOnce(failure);
    const sender = createTelegramSender(api);

    await expect(sender.sendMessage(5, 'hello', { plain: true })).rejects.toBe(failure);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('retries a rate-limited edit the same way', async () => {
    const { api, editMessageText } = fakeApi();
    editMessageText.mockRejectedValueOnce(rateLimited(3)).mockResolvedValueOnce({});
    const sender = createTelegramSender(api);

    const editing = sender.editMessage(5, 42, 'final', { plain: true });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(editMessageText).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(editing).resolves.toBeUndefined();
    expect(editMessageText).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      '[telegram] 429 rate-limited on editMessage, retrying in 3s (attempt 1/3)',
    );
  });
});

describe('createTelegramSender — inline buttons', () => {
  const STOP = [{ text: '⏹ Stop', callbackData: 'stop:7' }] as const;
  const keyboard = {
    reply_markup: { inline_keyboard: [[{ text: '⏹ Stop', callback_data: 'stop:7' }]] },
  };

  it('sends HTML with the buttons as an inline keyboard', async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage.mockResolvedValueOnce({ message_id: 3 });

    await createTelegramSender(api).sendMessage(5, '<i>…</i>', { html: true, buttons: STOP });

    expect(sendMessage).toHaveBeenCalledWith(5, '<i>…</i>', { parse_mode: 'HTML', ...keyboard });
  });

  it('begins a new row after eight buttons', async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage.mockResolvedValueOnce({ message_id: 3 });
    const buttons = Array.from({ length: 17 }, (_, i) => ({
      text: `${i}`,
      callbackData: `b:${i}`,
    }));

    await createTelegramSender(api).sendMessage(5, 'x', { plain: true, buttons });

    const rows = sendMessage.mock.calls[0]?.[2]?.reply_markup.inline_keyboard;
    expect(rows.map((row: unknown[]) => row.length)).toEqual([8, 8, 1]);
    expect(rows.flat().map((key: { text: string }) => key.text)).toEqual(
      buttons.map(({ text }) => text),
    );
  });

  it('gives a long button a row of its own', async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage.mockResolvedValueOnce({ message_id: 3 });
    const texts = [
      '1. Yes',
      '2. No',
      '3. An answer that needs a whole row',
      'Look',
      'x'.repeat(60),
    ];
    const buttons = texts.map((text) => ({ text, callbackData: text.slice(0, 9) }));
    await createTelegramSender(api).sendMessage(5, 'x', { plain: true, buttons });
    const rows = sendMessage.mock.calls[0]?.[2]?.reply_markup.inline_keyboard;
    expect(rows.map((row: { text: string }[]) => row.map(({ text }) => text))).toEqual([
      ['1. Yes', '2. No'],
      ['3. An answer that needs a whole row', 'Look'],
      ['x'.repeat(60)],
    ]);
  });

  it('keeps the buttons when an HTML send falls back to plain text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, sendMessage } = fakeApi();
    sendMessage
      .mockRejectedValueOnce(new Error("Bad Request: can't parse entities"))
      .mockResolvedValueOnce({ message_id: 4 });

    await expect(
      createTelegramSender(api).sendMessage(5, '<b>x', { html: true, buttons: STOP }),
    ).resolves.toBe(4);

    expect(sendMessage).toHaveBeenLastCalledWith(5, '<b>x', keyboard);
    warn.mockRestore();
  });

  it('repeats the buttons on an edit, HTML and plain', async () => {
    const { api, editMessageText } = fakeApi();
    editMessageText.mockResolvedValue({});
    const sender = createTelegramSender(api);

    await sender.editMessage(5, 42, '<i>half</i>', { html: true, buttons: STOP });
    await sender.editMessage(5, 42, 'half', { plain: true, buttons: STOP });

    expect(editMessageText).toHaveBeenNthCalledWith(1, 5, 42, '<i>half</i>', {
      parse_mode: 'HTML',
      ...keyboard,
    });
    expect(editMessageText).toHaveBeenNthCalledWith(2, 5, 42, 'half', keyboard);
  });

  it('an edit without buttons carries no reply_markup, which removes the keyboard', async () => {
    const { api, editMessageText } = fakeApi();
    editMessageText.mockResolvedValue({});
    const sender = createTelegramSender(api);

    await sender.editMessage(5, 42, 'the reply', { html: true });
    await sender.editMessage(5, 42, 'the reply', { html: true, buttons: [] });

    for (const call of editMessageText.mock.calls) {
      expect(call).toEqual([5, 42, 'the reply', { parse_mode: 'HTML' }]);
    }
  });
});

describe('createTelegramSender — questions', () => {
  const placeholder = 'What has to change';
  const markup = { force_reply: true, input_field_placeholder: placeholder };

  it('asks for a reply, and shows what it is about even when that was deleted', async () => {
    const { api, sendMessage } = fakeApi();
    sendMessage.mockResolvedValue({ message_id: 3 });
    const sender = createTelegramSender(api);

    await sender.sendMessage(5, 'Why?', { plain: true, asks: { about: 42, placeholder } });
    await sender.sendMessage(5, 'Why?', { plain: true, asks: { about: null, placeholder } });

    expect(sendMessage.mock.calls.map((call) => call[2])).toEqual([
      {
        reply_markup: markup,
        reply_parameters: { message_id: 42, allow_sending_without_reply: true },
      },
      { reply_markup: markup },
    ]);
  });
});

describe('isRefusedByTelegram', () => {
  it('is only what trying again cannot change', () => {
    const answered = (error_code: number) => Object.assign(new Error('x'), { error_code });
    expect([400, 403, 429, 500].map((code) => isRefusedByTelegram(answered(code)))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(isRefusedByTelegram(new Error('network'))).toBe(false);
  });
});

describe('createTelegramSender — link previews', () => {
  const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

  it('turns previews off on sends and edits, HTML and plain, only when asked', async () => {
    const { api, sendMessage, editMessageText } = fakeApi();
    sendMessage.mockResolvedValue({ message_id: 1 });
    editMessageText.mockResolvedValue(true);
    const sender = createTelegramSender(api);

    await sender.sendMessage(1, 'a', { plain: true, noPreview: true });
    await sender.sendMessage(1, 'a', { noPreview: true });
    await sender.editMessage(1, 2, 'a', { plain: true, noPreview: true });
    await sender.sendMessage(1, 'a', { plain: true });

    expect(sendMessage.mock.calls.map((call) => call[2])).toEqual([
      NO_PREVIEW,
      { parse_mode: 'HTML', ...NO_PREVIEW },
      {},
    ]);
    expect(editMessageText).toHaveBeenCalledWith(1, 2, 'a', NO_PREVIEW);
  });
});
