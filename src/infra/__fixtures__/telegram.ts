import { vi } from 'vitest';
import type { TelegramAdapter } from '../telegram.js';

/** A Telegram adapter that sends nothing and always succeeds; override only what the test is about. */
export const fakeTelegram = (overrides: Partial<TelegramAdapter> = {}): TelegramAdapter => ({
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  sendMessage: vi.fn().mockResolvedValue(1),
  editMessage: vi.fn().mockResolvedValue(undefined),
  sendChunkedMessage: vi.fn().mockResolvedValue([1]),
  onMessage: vi.fn(),
  onStopPressed: vi.fn(),
  onButtonPressed: vi.fn(),
  onReply: vi.fn(),
  ...overrides,
});
