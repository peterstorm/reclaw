import { describe, expect, it, vi } from 'vitest';
import {
  STOP_ACK_FINISHED,
  STOP_ACK_STOPPING,
  answerPress,
  receiveButtonPress,
  receiveStopPress,
} from './telegram-ingress.js';

const AUTHORIZED = 123456;
const CHAT = 789;

const depsWith = (stopped: boolean) => ({
  authorizedUserIds: new Set([AUTHORIZED]),
  stopTurn: vi.fn().mockReturnValue(stopped),
});

const press = (data: string, from = AUTHORIZED) => ({
  from: { id: from },
  message: { chat: { id: CHAT } },
  data,
});

describe('receiveStopPress', () => {
  it("stops the turn the button names, in the button's chat", () => {
    const deps = depsWith(true);
    expect(receiveStopPress(deps, press('stop:42'))).toBe(STOP_ACK_STOPPING);
    expect(deps.stopTurn).toHaveBeenCalledWith(CHAT, 42);
  });

  it('says so when the turn already finished', () => {
    expect(receiveStopPress(depsWith(false), press('stop:42'))).toBe(STOP_ACK_FINISHED);
  });

  it("falls back to the presser's id when the press carries no message", () => {
    const deps = depsWith(true);
    receiveStopPress(deps, { from: { id: AUTHORIZED }, data: 'stop:7' });
    expect(deps.stopTurn).toHaveBeenCalledWith(AUTHORIZED, 7);
  });

  it('answers an unauthorized press silently and stops nothing', () => {
    const deps = depsWith(true);
    expect(receiveStopPress(deps, press('stop:42', 999))).toBeUndefined();
    expect(deps.stopTurn).not.toHaveBeenCalled();
  });

  it('answers any other button silently and stops nothing', () => {
    const deps = depsWith(true);
    for (const data of ['', 'stop:', 'stop:0', 'appr:5:y', 'stop:abc']) {
      expect(receiveStopPress(deps, press(data))).toBeUndefined();
    }
    expect(deps.stopTurn).not.toHaveBeenCalled();
  });
});

describe('receiveButtonPress', () => {
  const depsFor = (pressButton = vi.fn().mockResolvedValue('Approved.')) => ({
    ...depsWith(true),
    pressButton,
  });

  it('hands any other button to its handler, and answers with its toast', async () => {
    const deps = depsFor();
    expect(await receiveButtonPress(deps, press('other:1'))).toBe('Approved.');
    expect(deps.pressButton).toHaveBeenCalledWith(CHAT, 'other:1');
  });

  it('keeps a stop press to itself', async () => {
    const deps = depsFor();
    expect(await receiveButtonPress(deps, press('stop:42'))).toBe(STOP_ACK_STOPPING);
    expect(deps.pressButton).not.toHaveBeenCalled();
  });

  it('answers an unauthorized press silently and hands it to nobody', async () => {
    const deps = depsFor();
    expect(await receiveButtonPress(deps, press('other:1', 999))).toBeUndefined();
    expect(deps.pressButton).not.toHaveBeenCalled();
  });

  it('a handler that fails does not fail the ingress', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = depsFor(vi.fn().mockRejectedValue(new Error('boom')));
    expect(await receiveButtonPress(deps, press('other:1'))).toBeUndefined();
    expect(error).toHaveBeenCalledWith('[telegram] A button press failed:', 'boom');
    error.mockRestore();
  });
});

describe('answerPress', () => {
  it('swallows a failed answer so the ingress keeps polling', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      answerPress(() => Promise.reject(new Error('query is too old'))),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[telegram] answerCallbackQuery failed:', 'query is too old');
    warn.mockRestore();
  });
});
