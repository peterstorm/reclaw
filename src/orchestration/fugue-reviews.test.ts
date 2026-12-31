import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Decision,
  type Fugue,
  type FugueFailure,
  type RunState,
  type ShownReview,
  WHY_QUESTION,
  parseShownReview,
  reviewTokenFrom,
  serializeShownReview,
} from '../core/fugue-review.js';
import { type Result, err, ok } from '../core/types.js';
import type { SendOptions, TelegramSender } from '../infra/telegram-send.js';
import {
  ALL_SHOWN,
  NOT_ALL_SHOWN,
  NOT_KNOWN,
  NOT_SHOWN,
  PRESS_APPROVE,
  REJECTED_WITH_REASON,
  REVIEW_OVER,
  SAY_WHY,
  createFugueReviews,
  noAnswer,
  notWorked,
  refusedBy,
} from './fugue-reviews.js';

const CHAT = 700;
const NETWORK = new Error('network');
const BLOCKED = Object.assign(new Error('bot was blocked by the user'), { error_code: 403 });
const DOWN: FugueFailure = { kind: 'unreachable', detail: 'TimeoutError' };

type Taken = { readonly opening: string; readonly decision: Decision };
type GateState = { opening: string; output: unknown; decisions: Taken[]; open: boolean };

/** A Fugue whose runs each wait at one gate. While `down`, no call is answered; `loses` takes a decision and loses the answer. */
function fakeFugue() {
  const gates = new Map<string, GateState>();
  const states = new Map<string, RunState>();
  const mode = { down: false, loses: false };
  let openings = 0;

  const answer = <T>(value: () => T): Result<T, FugueFailure> =>
    mode.down ? err(DOWN) : ok(value());
  const fugue: Fugue = {
    openReviews: async () =>
      answer(() =>
        [...gates].flatMap(([runId, { opening, open }]) =>
          open ? [{ runId, opening, openUntil: 0 }] : [],
        ),
      ),
    review: async (runId) =>
      answer(() => {
        const gate = gates.get(runId);
        if (gate === undefined || !gate.open) return null;
        const { opening, output } = gate;
        return {
          runId,
          dagId: 'newsletter',
          nodeId: 'review',
          opening,
          prompt: 'ok?',
          actsAs: 'nobody',
          output,
        };
      }),
    run: async (runId) => answer(() => states.get(runId) ?? { kind: 'unknown' }),
    decide: async ({ runId, opening }, decision) => {
      if (mode.down) return err(DOWN);
      const gate = gates.get(runId);
      if (gate === undefined || !gate.open || gate.opening !== opening) return ok('over');
      gate.decisions.push({ opening, decision });
      gate.open = false;
      states.set(runId, { kind: 'going' });
      return mode.loses ? err(DOWN) : ok('taken');
    },
  };
  return {
    fugue,
    mode,
    gate: (runId: string) => gates.get(runId),
    ask: (runId: string, given?: unknown) => {
      openings += 1;
      const output = given ?? `Dear reader, about opening-${openings}.`;
      const decisions = gates.get(runId)?.decisions ?? [];
      gates.set(runId, { opening: `opening-${openings}`, output, decisions, open: true });
      states.set(runId, { kind: 'at-a-review' });
    },
    becomes: (runId: string, state: RunState) => {
      const gate = gates.get(runId);
      if (gate !== undefined) gate.open = false;
      states.set(runId, state);
    },
  };
}

type Message = {
  chatId: number;
  text: string;
  buttons: readonly string[];
  /** The message it asks about; undefined when it asks nothing. */
  asksAbout: number | null | undefined;
};

/** A chat as the user sees it. `fails` is thrown by every call while it is set, or only by those to the chat `failsIn`. */
function fakeTelegram() {
  const messages: Message[] = [];
  const mode: { fails: unknown; failsIn: number | undefined } = {
    fails: undefined,
    failsIn: undefined,
  };
  const show = (chatId: number, text: string, options?: SendOptions): Message => {
    expect(options).toMatchObject({ plain: true, noPreview: true });
    const isIn = mode.failsIn === undefined || mode.failsIn === chatId;
    if (mode.fails !== undefined && isIn) throw mode.fails;
    const buttons = options?.buttons?.map((b) => b.callbackData) ?? [];
    return { chatId, text, buttons, asksAbout: options?.asks?.about };
  };
  const telegram: TelegramSender = {
    sendMessage: async (chatId, text, options) => messages.push(show(chatId, text, options)),
    editMessage: async (chatId, messageId, text, options) => {
      messages[messageId - 1] = show(chatId, text, options);
    },
    sendChunkedMessage: async (chatId, chunks, options) =>
      chunks.map((chunk) => messages.push(show(chatId, chunk, options))),
  };
  return { telegram, messages, mode };
}

const memory = () => {
  const reviews = new Map<string, ShownReview>();
  return {
    reviews,
    shown: {
      all: async () => [...reviews.values()],
      find: async (token: string) => reviews.get(token) ?? null,
      save: async (review: ShownReview) => {
        // As it comes back from Redis: what cannot be stored is not there.
        const stored = parseShownReview(JSON.parse(serializeShownReview(review)));
        if (stored === null) throw new Error('stored a review that cannot be read');
        reviews.set(stored.token, stored);
      },
      remove: async (token: string) => {
        reviews.delete(token);
      },
    },
  };
};

const setup = (chatIds: readonly number[] = [CHAT]) => {
  const host = fakeFugue();
  const chat = fakeTelegram();
  const store = memory();
  let tokens = 0;
  /** Reclaw as it starts: everything but the store is new. */
  const start = () =>
    createFugueReviews({
      fugue: host.fugue,
      shown: store.shown,
      telegram: chat.telegram,
      chatIds,
      newToken: () => {
        tokens += 1;
        return reviewTokenFrom(String(tokens).padStart(16, '0'));
      },
      timeZone: 'UTC',
    });
  const button = (action: string, at = 0): string =>
    chat.messages[at]?.buttons.find((data) => data.startsWith(`fugue:${action}:`)) ?? 'none';
  /** The message as a reply to it names it; the last one without `at`. */
  const message = (at = chat.messages.length - 1) => ({
    messageId: at + 1,
    text: chat.messages[at]?.text,
  });
  return { host, chat, store, start, button, message, ...start() };
};
const APPROVE: Decision = { kind: 'approve' };

describe('the Fugue reviews in the chat', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a review once, in every chat, also after a restart', async () => {
    const { host, chat, start, round } = setup([CHAT, 800]);
    host.ask('run-1');
    await round();
    await round();
    await start().round();
    expect(chat.messages.map(({ chatId }) => chatId)).toEqual([CHAT, 800]);
    expect(chat.messages[0]?.text).toContain('Dear reader');
    expect(chat.messages[0]?.buttons).toHaveLength(2);
  });

  it.each<[Decision, readonly (readonly [string, string])[], RunState, string]>([
    [
      APPROVE,
      [['approve', 'Approved.']],
      { kind: 'completed' },
      '✅ Approved. The run has finished.',
    ],
    [
      { kind: 'reject', reason: null },
      [
        ['reject', SAY_WHY],
        ['just-reject', 'Rejected.'],
      ],
      { kind: 'rejected' },
      '❌ Rejected. The run has ended.',
    ],
  ])(
    'sends %j to Fugue, drops the buttons, and says how it ended',
    async (decision, presses, end, said) => {
      const { host, chat, store, round, press, button } = setup();
      host.ask('run-1');
      await round();
      let data = '';
      for (const [action, toast] of presses) {
        data = button(action);
        expect(await press(CHAT, data)).toBe(toast);
      }
      expect(host.gate('run-1')?.decisions).toEqual([{ opening: 'opening-1', decision }]);
      expect(chat.messages[0]).toMatchObject({ buttons: [] });
      expect(chat.messages[0]?.text).toContain(`${presses.at(-1)?.[1]} The run goes on.`);
      expect(await press(CHAT, data)).toBe(REVIEW_OVER);

      host.becomes('run-1', end);
      await round();
      expect(chat.messages).toHaveLength(presses.length);
      expect(chat.messages[0]?.text.startsWith(said)).toBe(true);
      expect(chat.messages[0]?.text).toContain('Dear reader');
      expect(store.reviews.size).toBe(0);
    },
  );

  it('shows a review that was sent back as a new one, and closes the old', async () => {
    const { host, chat, round, press, button } = setup();
    host.ask('run-1', 'first');
    await round();
    const old = button('approve');
    host.ask('run-1', 'second');
    expect(await press(CHAT, old)).toBe(REVIEW_OVER);
    await round();
    expect(
      chat.messages.map(({ text, buttons }) => [text.includes('second'), buttons.length]),
    ).toEqual([
      [false, 0],
      [true, 2],
    ]);
    expect(host.gate('run-1')?.decisions).toEqual([]);
  });

  it('says when nobody decided in time, and keeps the buttons until Fugue says so', async () => {
    const { host, chat, round } = setup();
    host.ask('run-1');
    await round();
    host.becomes('run-1', { kind: 'at-a-review' });
    await round();
    expect(chat.messages[0]?.buttons).toHaveLength(2);
    expect(console.warn).not.toHaveBeenCalled();
    host.becomes('run-1', { kind: 'expired' });
    await round();
    expect(chat.messages[0]).toMatchObject({ buttons: [] });
    expect(chat.messages[0]?.text).toContain('nobody decided in time');
  });

  it('tells once, in a message of its own, that a run failed, though its edit fails for a while', async () => {
    const { host, chat, store, round, press, button } = setup();
    host.ask('run-1');
    await round();
    await press(CHAT, button('approve'));
    host.becomes('run-1', { kind: 'failed', message: 'A step failed' });
    const edit = vi.spyOn(chat.telegram, 'editMessage').mockRejectedValue(NETWORK);
    await round();
    await round();
    edit.mockRestore();
    await round();
    await round();
    expect(chat.messages).toHaveLength(2);
    expect(chat.messages[1]?.text).toContain('newsletter failed after its review: A step failed');
    expect(chat.messages[0]?.text).toContain('The run failed: A step failed');
    expect(store.reviews.size).toBe(0);
  });

  it('does not wait forever for a message that the user deleted', async () => {
    const { host, chat, store, round } = setup();
    host.ask('run-1');
    await round();
    host.becomes('run-1', { kind: 'completed' });
    chat.mode.fails = Object.assign(new Error('message to edit not found'), { error_code: 400 });
    await round();
    expect(store.reviews.size).toBe(0);
  });

  it('one review that fails does not hold up the others', async () => {
    const { host, chat, round } = setup();
    host.ask('run-1');
    host.ask('run-2');
    vi.spyOn(host.fugue, 'review').mockResolvedValueOnce(err(DOWN));
    await round();
    expect(chat.messages.map(({ text }) => text.includes('run-2'))).toEqual([true]);
    await round();
    expect(chat.messages).toHaveLength(2);
  });

  it('while Fugue is down it changes nothing, asks for another press, and logs it once', async () => {
    const { host, chat, round, press, button } = setup();
    host.ask('run-1');
    await round();
    host.mode.down = true;
    await round();
    await round();
    expect(await press(CHAT, button('approve'))).toBe(noAnswer('press'));
    expect(chat.messages[0]?.buttons).toHaveLength(2);
    const warned = vi.mocked(console.warn).mock.calls.flat();
    expect(warned.filter((line) => String(line).includes('the list'))).toHaveLength(1);
    expect(console.info).not.toHaveBeenCalled();
    host.mode.down = false;
    await round();
    await round();
    const over = '[fugue-reviews] the list: works again';
    expect(
      vi
        .mocked(console.info)
        .mock.calls.flat()
        .filter((line) => line === over),
    ).toEqual([over]);
    expect(await press(CHAT, button('approve'))).toBe('Approved.');
  });

  it('says what Fugue took, also when the message cannot be changed at once', async () => {
    const { host, chat, round, press, button } = setup();
    host.ask('run-1');
    await round();
    const data = button('approve');
    chat.mode.fails = NETWORK;
    expect(await press(CHAT, data)).toBe('Approved.');
    chat.mode.fails = undefined;
    await round();
    expect(chat.messages[0]?.text).toContain('✅ Approved. The run goes on.');
  });

  it('decides once when two buttons are pressed together', async () => {
    const { host, round, press, button } = setup();
    host.ask('run-1');
    await round();
    await press(CHAT, button('reject'));
    const toasts = await Promise.all(
      ['approve', 'just-reject'].map((action) => press(CHAT, button(action))),
    );
    expect(toasts).toEqual(['Approved.', REVIEW_OVER]);
    expect(host.gate('run-1')?.decisions).toMatchObject([{ decision: APPROVE }]);
  });

  describe('Reject asks why', () => {
    const REASON = 'The title is wrong.\nAnd so is the date.';
    const rejected = { opening: 'opening-1', decision: { kind: 'reject', reason: REASON } };
    /** A review that waits, after a press of Reject. */
    const asked = async () => {
      const all = setup();
      all.host.ask('run-1');
      await all.round();
      expect(await all.press(CHAT, all.button('reject'))).toBe(SAY_WHY);
      return all;
    };

    it('and decides nothing until it is told, also after a restart', async () => {
      const { host, chat, start, message } = await asked();
      expect(chat.messages[1]).toMatchObject({ text: WHY_QUESTION, asksAbout: 1 });
      expect(chat.messages[0]?.buttons).toHaveLength(2);
      expect(host.gate('run-1')?.decisions).toEqual([]);
      const again = start();
      await again.round();
      expect(await again.reply(CHAT, message(), REASON)).toBe(REJECTED_WITH_REASON);
      expect(host.gate('run-1')?.decisions).toEqual([rejected]);
      expect(chat.messages[0]?.text).toContain('❌ Rejected. The run goes on.');
    });

    it('but takes a reply to the review itself without asking', async () => {
      const { host, round, reply, message } = setup();
      host.ask('run-1');
      await round();
      expect(await reply(CHAT, message(), REASON)).toBe(REJECTED_WITH_REASON);
      expect(host.gate('run-1')?.decisions).toEqual([rejected]);
      expect(await reply(CHAT, message(), REASON)).toBe(REVIEW_OVER);
      expect(host.gate('run-1')?.decisions).toHaveLength(1);
    });

    it('once, however often and wherever it is pressed, and never decides by that', async () => {
      const { host, chat, round, press, reply, button, message } = setup([CHAT, 800]);
      host.ask('run-1');
      await round();
      const data = button('reject');
      const presses = [CHAT, 800, CHAT, 800].map((chatId) => press(chatId, data));
      expect(await Promise.all(presses)).toEqual(Array(4).fill(SAY_WHY));
      expect(await press(CHAT, data)).toBe(SAY_WHY);
      expect(host.gate('run-1')?.decisions).toEqual([]);
      expect(chat.messages.map(({ chatId }) => chatId)).toEqual([CHAT, 800, CHAT, 800]);
      expect(await reply(CHAT, message(2), 'ok')).toBe(PRESS_APPROVE);
      expect(await reply(800, message(3), REASON)).toBe(REJECTED_WITH_REASON);
      expect(host.gate('run-1')?.decisions).toEqual([rejected]);
    });

    it('and offers “Just reject” in that chat, again when the button could not be changed', async () => {
      const { host, chat, round, press, button } = setup([CHAT, 800]);
      host.ask('run-1');
      await round();
      const data = button('reject');
      vi.spyOn(chat.telegram, 'editMessage').mockRejectedValueOnce(NETWORK);
      expect(await press(CHAT, data)).toBe(SAY_WHY);
      expect(button('just-reject')).toBe('none');
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('network'));
      expect(await press(CHAT, data)).toBe(SAY_WHY);
      expect([button('reject'), button('just-reject', 1)]).toEqual(['none', 'none']);
      expect(await press(CHAT, button('just-reject'))).toBe('Rejected.');
      expect(chat.messages[0]?.text).toContain('Dear reader');
    });

    it('also when it is in no message there that could be changed', async () => {
      const { host, chat, store, round, press, button } = setup();
      host.ask('run-1');
      await round();
      const data = button('reject');
      const [review] = store.reviews.values();
      if (review !== undefined) await store.shown.save({ ...review, messages: [] });
      expect(await press(CHAT, data)).toBe(SAY_WHY);
      expect(chat.messages[1]).toMatchObject({ asksAbout: null });
    });

    it('once in each chat, and can still be approved', async () => {
      const { host, chat, round, press, button } = setup([CHAT, 800]);
      host.ask('run-1');
      await round();
      expect(await press(CHAT, button('reject'))).toBe(SAY_WHY);
      expect(await press(800, button('reject', 1))).toBe(SAY_WHY);
      expect(chat.messages.map(({ chatId, asksAbout }) => [chatId, asksAbout])).toEqual([
        [CHAT, undefined],
        [800, undefined],
        [CHAT, 1],
        [800, 2],
      ]);
      expect(await press(CHAT, button('approve'))).toBe('Approved.');
      expect(host.gate('run-1')?.decisions).toMatchObject([{ decision: APPROVE }]);
    });

    it('and takes no yes for a reason', async () => {
      const { host, reply, message } = await asked();
      expect(await reply(CHAT, message(0), 'Yes!')).toBe(PRESS_APPROVE);
      expect(await reply(CHAT, message(1), 'ok')).toBe(PRESS_APPROVE);
      expect(host.gate('run-1')?.open).toBe(true);
    });

    it('and keeps a late reason from the agents, also when nothing is stored any more', async () => {
      const { host, store, round, reply, message } = await asked();
      host.becomes('run-1', { kind: 'expired' });
      await round();
      expect(store.reviews.size).toBe(0);
      for (const at of [0, 1]) expect(await reply(CHAT, message(at), REASON)).toBe(NOT_KNOWN);
    });

    it('and leaves a reply to any other message, and a command, to others', async () => {
      const { reply, message } = await asked();
      expect(await reply(CHAT, { messageId: 99, text: 'Good morning' }, REASON)).toBeUndefined();
      expect(await reply(CHAT, { messageId: 99, text: undefined }, REASON)).toBeUndefined();
      expect(await reply(800, { messageId: 1, text: 'Theirs' }, REASON)).toBeUndefined();
      expect(await reply(CHAT, message(), '/stop')).toBeUndefined();
    });

    it('and asks again when the question could not be sent', async () => {
      const { host, chat, round, press, button } = setup();
      host.ask('run-1');
      await round();
      chat.mode.fails = NETWORK;
      expect(await press(CHAT, button('reject'))).toBe(notWorked('press'));
      chat.mode.fails = undefined;
      expect(await press(CHAT, button('reject'))).toBe(SAY_WHY);
      expect(host.gate('run-1')?.decisions).toEqual([]);
    });

    it('and says when a reply did not work, in words that fit a reply', async () => {
      const { host, store, reply, message } = await asked();
      host.mode.down = true;
      expect(await reply(CHAT, message(), REASON)).toBe(noAnswer('reply'));
      host.mode.down = false;
      vi.spyOn(host.fugue, 'decide').mockResolvedValueOnce(
        err({ kind: 'refused', status: 401, detail: 'unauthorized' }),
      );
      expect(await reply(CHAT, message(), REASON)).toBe(refusedBy(401, 'reply'));
      vi.spyOn(store.shown, 'find').mockRejectedValueOnce(new Error('no Redis'));
      expect(await reply(CHAT, message(), REASON)).toBe(notWorked('reply'));
      vi.spyOn(store.shown, 'all').mockRejectedValueOnce(new Error('no Redis'));
      await expect(reply(CHAT, message(), REASON)).rejects.toThrow('no Redis');
      expect(await reply(CHAT, message(), REASON)).toBe(REJECTED_WITH_REASON);
    });
  });

  it('leaves a button that is not its own to others', async () => {
    expect(await setup().press(CHAT, 'stop:42')).toBeUndefined();
  });

  describe('Show all', () => {
    it('is there only for an output that was cut, and sends all of it', async () => {
      const output = Array.from({ length: 900 }, (_, i) => `line ${i}.`).join('\n');
      const { host, chat, round, press, button } = setup();
      host.ask('run-1', output);
      await round();
      expect(await press(CHAT, button('show'))).toBe(ALL_SHOWN);
      expect(
        chat.messages
          .slice(1)
          .map(({ text }) => text)
          .join(''),
      ).toBe(output);
      expect(chat.messages[0]?.buttons).toHaveLength(3);
    });

    it('says when even that is not everything', async () => {
      const { host, chat, round, press, reply, button, message } = setup();
      host.ask('run-1', 'x'.repeat(4_096 * 20 + 1));
      await round();
      expect(await press(CHAT, button('show'))).toBe(NOT_ALL_SHOWN);
      expect(chat.messages).toHaveLength(22);
      expect(chat.messages.at(-1)?.text).toContain('GET /runs/run-1/review');
      for (const at of [1, 20, 21])
        expect(await reply(CHAT, message(at), 'ok')).toBe(PRESS_APPROVE);
      expect(await reply(CHAT, message(5), 'why x?')).toBe(REJECTED_WITH_REASON);
      expect(host.gate('run-1')?.decisions).toMatchObject([{ decision: { reason: 'why x?' } }]);
    });

    it('says that it was shown, also when that cannot be kept', async () => {
      const { host, store, round, press, button } = setup();
      host.ask('run-1', 'x'.repeat(5_000));
      await round();
      vi.spyOn(store.shown, 'save').mockRejectedValueOnce(new Error('no Redis'));
      expect(await press(CHAT, button('show'))).toBe(ALL_SHOWN);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no Redis'));
    });

    it('never shows the output of a later review, and says when Fugue does not answer', async () => {
      const { host, chat, round, press, button } = setup();
      host.ask('run-1', 'x'.repeat(5_000));
      await round();
      const show = button('show');
      host.mode.down = true;
      expect(await press(CHAT, show)).toBe(NOT_SHOWN);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('“show” for run run-1 did not work'),
      );
      host.mode.down = false;
      host.ask('run-1', 'another');
      expect(await press(CHAT, show)).toBe(REVIEW_OVER);
      expect(chat.messages).toHaveLength(1);
    });
  });

  describe('one chat that fails', () => {
    it('that blocks the bot keeps no review from the others, and is not tried again', async () => {
      const { host, chat, round, press, button, store } = setup([CHAT, 800]);
      Object.assign(chat.mode, { fails: BLOCKED, failsIn: CHAT });
      host.ask('run-1');
      await round();
      await round();
      expect(chat.messages.map(({ chatId }) => chatId)).toEqual([800]);
      expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(1);
      expect(await press(800, button('approve'))).toBe('Approved.');
      host.becomes('run-1', { kind: 'completed' });
      await round();
      expect(chat.messages[0]?.text).toContain('✅ Approved. The run has finished.');
      expect(store.reviews.size).toBe(0);
    });

    it('for a while gets the review later, and the other one does not get it twice', async () => {
      const { host, chat, round, press, button } = setup([CHAT, 800]);
      Object.assign(chat.mode, { fails: NETWORK, failsIn: 800 });
      host.ask('run-1');
      await round();
      await round();
      expect(chat.messages.map(({ chatId }) => chatId)).toEqual([CHAT]);
      chat.mode.fails = undefined;
      await round();
      expect(chat.messages.map(({ chatId }) => chatId)).toEqual([CHAT, 800]);
      await press(CHAT, button('approve'));
      expect(chat.messages.map(({ buttons }) => buttons.length)).toEqual([0, 0]);
    });

    it('is told of a failed run as soon as it can be, and each chat once for all reviews of the run', async () => {
      const { host, chat, store, round, press, button } = setup([CHAT, 800]);
      host.ask('run-1');
      await round();
      await press(CHAT, button('approve'));
      host.ask('run-1');
      await round();
      await press(CHAT, button('approve', 2));
      host.becomes('run-1', { kind: 'failed', message: 'A step failed' });
      Object.assign(chat.mode, { fails: NETWORK, failsIn: 800 });
      await round();
      await round();
      const told = () =>
        chat.messages.filter(({ text }) => text.includes('failed after')).map((m) => m.chatId);
      expect(told()).toEqual([CHAT]);
      chat.mode.fails = undefined;
      await round();
      await round();
      expect(told()).toEqual([CHAT, 800]);
      expect(store.reviews.size).toBe(0);
    });
  });

  it('still says that nobody decided when the first edit fails', async () => {
    const { host, chat, round } = setup();
    host.ask('run-1');
    await round();
    host.becomes('run-1', { kind: 'expired' });
    chat.mode.fails = NETWORK;
    await round();
    chat.mode.fails = undefined;
    await round();
    expect(chat.messages[0]?.text).toContain('nobody decided in time');
    expect(chat.messages[0]?.text).not.toContain('Decided.');
  });

  it('does not call a review approved because its run was, at a later one', async () => {
    const { host, chat, round, press, button } = setup();
    host.ask('run-1', 'first');
    await round();
    host.ask('run-1', 'second');
    await round();
    await press(CHAT, button('approve', 1));
    host.becomes('run-1', { kind: 'completed' });
    await round();
    expect(chat.messages.map(({ text }) => text.split('\n')[0])).toEqual([
      'Decided. The run has finished.',
      '✅ Approved. The run has finished.',
    ]);
  });

  it('a review that is newer than the list keeps its buttons', async () => {
    const { host, chat, round } = setup();
    host.ask('run-1', 'first');
    const listed = await host.fugue.openReviews();
    host.ask('run-1', 'second');
    vi.spyOn(host.fugue, 'openReviews').mockResolvedValueOnce(listed);
    await round();
    await round();
    await round();
    expect(
      chat.messages.map(({ text, buttons }) => [text.includes('second'), buttons.length]),
    ).toEqual([[true, 2]]);
  });

  it('a press during the sending is not undone by it', async () => {
    const { host, chat, store, round, press, button } = setup([CHAT, 800]);
    const { promise: secondSend, resolve: send } = Promise.withResolvers<void>();
    const sendMessage = chat.telegram.sendMessage;
    vi.spyOn(chat.telegram, 'sendMessage').mockImplementation(async (chatId, ...rest) => {
      if (chatId === 800) await secondSend;
      return sendMessage(chatId, ...rest);
    });
    host.ask('run-1');
    const sending = round();
    await vi.waitFor(() => expect(chat.messages).toHaveLength(1));
    const pressing = press(CHAT, button('approve'));
    await vi.waitFor(() => expect(host.gate('run-1')?.open).toBe(false));
    send();
    await Promise.all([sending, pressing]);
    expect(chat.messages.map(({ buttons }) => buttons.length)).toEqual([0, 0]);
    expect([...store.reviews.values()]).toMatchObject([
      { state: { phase: 'approved', said: '✅ Approved. The run goes on.' } },
    ]);
  });

  describe('a press that does not work', () => {
    it.each<[FugueFailure, string]>([
      [DOWN, noAnswer('press')],
      [{ kind: 'refused', status: 401, detail: 'unauthorized' }, refusedBy(401, 'press')],
      [{ kind: 'refused', status: 302, detail: 'not an answer of Fugue' }, refusedBy(302, 'press')],
      [{ kind: 'refused', status: 429, detail: 'too-many-requests' }, noAnswer('press')],
      [{ kind: 'refused', status: 500, detail: 'internal' }, noAnswer('press')],
      [
        { kind: 'refused', status: 200, detail: 'an answer that reclaw cannot read' },
        noAnswer('press'),
      ],
    ])('%j is answered “%s”, and logged each time', async (failure, toast) => {
      const { host, round, press, button } = setup();
      host.ask('run-1');
      await round();
      vi.spyOn(host.fugue, 'decide').mockResolvedValue(err(failure));
      expect(await press(CHAT, button('approve'))).toBe(toast);
      expect(await press(CHAT, button('approve'))).toBe(toast);
      expect(console.warn).toHaveBeenCalledTimes(2);
    });

    it('does not blame Fugue for a failure here', async () => {
      const { host, chat, store, round, press, button } = setup();
      host.ask('run-1', 'x'.repeat(5_000));
      await round();
      chat.mode.fails = NETWORK;
      expect(await press(CHAT, button('show'))).toBe(NOT_SHOWN);
      vi.spyOn(store.shown, 'find').mockRejectedValue(new Error('no Redis'));
      expect(await press(CHAT, button('approve'))).toBe(notWorked('press'));
      expect(vi.mocked(console.warn).mock.calls).toEqual([
        ['[fugue-reviews] “show” did not work: network'],
        ['[fugue-reviews] “approve” did not work: no Redis'],
      ]);
      expect(host.gate('run-1')?.decisions).toEqual([]);
    });
  });

  it('whatever happens, each review is decided at most once, and its messages end up true', async () => {
    const step = fc.constantFrom(
      ...(['ask', 'ask-again', 'round', 'approve', 'reject', 'restart'] as const),
      ...(['just-reject', 'reply'] as const),
      ...(['finish', 'expire', 'fail'] as const),
      ...(['fugue-down', 'fugue-loses', 'fugue-up'] as const),
      ...(['telegram-down', 'chat-down', 'telegram-up'] as const),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
        const { host, chat, store, start } = setup([CHAT, 800]);
        let reviews = start();
        let asked = 0;
        const runs = () => Array.from({ length: asked }, (_, i) => `run-${i}`);
        const everyRun = (isOpen: boolean, state: RunState) => {
          for (const run of runs()) if (host.gate(run)?.open === isOpen) host.becomes(run, state);
        };
        const lastButton = (action: string) =>
          chat.messages
            .flatMap((m) => m.buttons)
            .findLast((data) => data.includes(`:${action}:`)) ?? '';
        const act: Record<(typeof steps)[number], () => unknown> = {
          ask: () => host.ask(`run-${asked++}`),
          'ask-again': () => asked > 0 && host.ask(`run-${asked - 1}`),
          round: () => reviews.round(),
          approve: () => reviews.press(CHAT, lastButton('approve')),
          reject: () => reviews.press(CHAT, lastButton('reject')),
          'just-reject': () => reviews.press(CHAT, lastButton('just-reject')),
          reply: () => {
            const last = chat.messages.findLastIndex(({ chatId }) => chatId === CHAT);
            const to = { messageId: last + 1, text: chat.messages[last]?.text };
            return reviews.reply(CHAT, to, 'because');
          },
          restart: () => {
            reviews = start();
          },
          finish: () => everyRun(false, { kind: 'completed' }),
          expire: () => everyRun(true, { kind: 'expired' }),
          fail: () => everyRun(false, { kind: 'failed', message: 'why' }),
          'fugue-down': () => Object.assign(host.mode, { down: true }),
          'fugue-loses': () => Object.assign(host.mode, { loses: true }),
          'fugue-up': () => Object.assign(host.mode, { down: false, loses: false }),
          'telegram-down': () => Object.assign(chat.mode, { fails: NETWORK, failsIn: undefined }),
          'chat-down': () => Object.assign(chat.mode, { fails: NETWORK, failsIn: CHAT }),
          'telegram-up': () => Object.assign(chat.mode, { fails: undefined }),
        };
        for (const name of steps) await act[name]();
        for (const name of ['fugue-up', 'telegram-up', 'round', 'round'] as const) {
          await act[name]();
        }

        for (const run of runs()) {
          const gate = host.gate(run);
          const taken = gate?.decisions ?? [];
          expect(new Set(taken.map(({ opening }) => opening)).size).toBe(taken.length);
          const about = chat.messages.filter(({ text }) => text.includes(`Run: ${run}\n`));
          expect(about.filter(({ buttons }) => buttons.length > 0).map((m) => m.chatId)).toEqual(
            gate?.open
              ? expect.toSatisfy((ids: number[]) => ids.toSorted().join() === '700,800')
              : [],
          );
          for (const { text } of about) {
            const its = taken.find(({ opening }) => text.includes(`about ${opening}.`));
            if (text.includes('Approved.')) expect(its?.decision.kind).toBe('approve');
            if (text.includes('Rejected.')) expect(its?.decision.kind).toBe('reject');
          }
        }
        act.finish();
        await reviews.round();
        const kept = new Set([...store.reviews.values()].map(({ runId }) => runId));
        expect([...kept].toSorted()).toEqual(
          runs()
            .filter((run) => host.gate(run)?.open)
            .toSorted(),
        );
      }),
      { numRuns: 400 },
    );
  });
});
