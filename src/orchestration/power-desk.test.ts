import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  POWER_USAGE,
  type PlugReading,
  type WorkstationPowerPort,
  formatBootResult,
  formatConfirmPrompt,
  formatShutdownResult,
  formatStatusMessage,
} from '../core/workstation-power.js';
import type { InlineButton, SendOptions } from '../infra/telegram-send.js';
import {
  POWER_BUSY,
  POWER_CANCELLED,
  POWER_CONFIRM_EXPIRED,
  POWER_ONLY_IN_PRIVATE,
  type PowerDeskDeps,
  createPowerDesk,
} from './power-desk.js';

const CHAT = 7;
const OTHER_CHAT = 9;
const PLAIN = { plain: true, noPreview: true } as const;

type Sent = {
  readonly chatId: number;
  readonly text: string;
  readonly options: SendOptions | undefined;
};

type FakePortState = {
  relayClosed: boolean;
  watts: number;
  ping: boolean;
  now: number;
  relayCalls: boolean[];
  sleeps: number[];
  readCalls: number;
  pingCalls: number;
  sshCalls: number;
  readError: unknown;
  relayError: unknown;
  sshError: unknown;
  queued: PlugReading[];
  beforeSetRelay: ((on: boolean) => Promise<void> | void) | undefined;
  onSetRelay: ((on: boolean) => void) | undefined;
  onSsh: (() => void) | undefined;
};

const readingOf = (relayClosed: boolean, watts: number): PlugReading => ({
  relayClosed,
  watts,
  volts: 230,
  amps: watts / 230,
  totalWh: 65,
});

/** An in-memory plug: records what it was asked, and lets the test script the machine's draw. */
function fakePort(
  initial: Readonly<{ relayClosed?: boolean; watts?: number; ping?: boolean }> = {},
): { readonly port: WorkstationPowerPort; readonly state: FakePortState } {
  const state: FakePortState = {
    relayClosed: initial.relayClosed ?? false,
    watts: initial.watts ?? 0,
    ping: initial.ping ?? false,
    now: 0,
    relayCalls: [],
    sleeps: [],
    readCalls: 0,
    pingCalls: 0,
    sshCalls: 0,
    readError: undefined,
    relayError: undefined,
    sshError: undefined,
    queued: [],
    beforeSetRelay: undefined,
    onSetRelay: undefined,
    onSsh: undefined,
  };
  const port: WorkstationPowerPort = {
    readPlug: async () => {
      state.readCalls++;
      if (state.readError !== undefined) throw state.readError;
      const next = state.queued.shift();
      if (next !== undefined) {
        state.relayClosed = next.relayClosed;
        state.watts = next.watts;
        return next;
      }
      return readingOf(state.relayClosed, state.watts);
    },
    setRelay: async (on) => {
      state.relayCalls.push(on);
      await state.beforeSetRelay?.(on);
      if (state.relayError !== undefined) throw state.relayError;
      state.relayClosed = on;
      state.onSetRelay?.(on);
    },
    sshPoweroff: async () => {
      state.sshCalls++;
      state.onSsh?.();
      if (state.sshError !== undefined) throw state.sshError;
    },
    pingable: async () => {
      state.pingCalls++;
      return state.ping;
    },
    sleep: async (ms) => {
      state.sleeps.push(ms);
      state.now += ms;
    },
    now: () => state.now,
  };
  return { port, state };
}

function makeDesk(
  port: WorkstationPowerPort,
  overrides: Readonly<{
    chatIds?: readonly number[];
    timings?: PowerDeskDeps['timings'];
    tokens?: readonly string[];
  }> = {},
) {
  const messages: Sent[] = [];
  const sendMessage = async (
    chatId: number,
    text: string,
    options?: SendOptions,
  ): Promise<number> => {
    messages.push({ chatId, text, options });
    return messages.length;
  };
  let next = 0;
  const desk = createPowerDesk({
    power: port,
    telegram: { sendMessage },
    chatIds: overrides.chatIds ?? [CHAT],
    newToken: () => {
      const given = overrides.tokens?.[next];
      next++;
      return given ?? `token-${String(next - 1).padStart(4, '0')}`;
    },
    ...(overrides.timings !== undefined ? { timings: overrides.timings } : {}),
  });
  return { desk, messages };
}

const buttonsIn = (messages: readonly Sent[]): readonly InlineButton[] =>
  messages.flatMap((message) => message.options?.buttons ?? []);

const buttonWith = (messages: readonly Sent[], prefix: string): InlineButton => {
  const button = buttonsIn(messages).find((one) => one.callbackData.startsWith(prefix));
  if (button === undefined) throw new Error(`no button starting with ${prefix}`);
  return button;
};

/** Lets the detached work finish a microtask turn after its last send. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('private chat only', () => {
  it('refuses /power from another chat', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(OTHER_CHAT, '/power status');

    expect(messages).toEqual([{ chatId: OTHER_CHAT, text: POWER_ONLY_IN_PRIVATE, options: PLAIN }]);
    expect(state.readCalls).toBe(0);
  });

  it('refuses a power button from another chat without consuming its token', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off --force');
    const cancel = buttonWith(messages, 'power:cancel:');

    expect(await desk.press(OTHER_CHAT, cancel.callbackData)).toBe(POWER_ONLY_IN_PRIVATE);
    expect(await desk.press(CHAT, cancel.callbackData)).toBe(POWER_CANCELLED);
  });
});

describe('/power status', () => {
  it.each(['/power', '/power status'])('reads the plug and pings for %j', async (text) => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237, ping: true });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, text);

    expect(state.readCalls).toBe(1);
    expect(state.pingCalls).toBe(1);
    expect(messages).toEqual([
      {
        chatId: CHAT,
        text: formatStatusMessage(readingOf(true, 237), true),
        options: PLAIN,
      },
    ]);
  });

  it('reports an unreachable ping', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 2.5, ping: false });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power');

    expect(messages[0]?.text).toBe(formatStatusMessage(readingOf(true, 2.5), false));
  });

  it('sends the usage line for an invalid command', async () => {
    const { port, state } = fakePort();
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power nonsense');

    expect(messages).toEqual([{ chatId: CHAT, text: POWER_USAGE, options: PLAIN }]);
    expect(state.readCalls).toBe(0);
  });

  it('reports a plug failure without throwing', async () => {
    const { port, state } = fakePort();
    state.readError = new Error('plug unreachable');
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power status');

    expect(messages).toEqual([
      {
        chatId: CHAT,
        text: 'Workstation power check failed: plug unreachable',
        options: PLAIN,
      },
    ]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('plug unreachable'));
  });
});

describe('/power on', () => {
  it('does nothing when the machine is already running', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power on');

    expect(state.relayCalls).toEqual([]);
    expect(state.pingCalls).toBe(0);
    expect(messages).toEqual([
      { chatId: CHAT, text: 'Already running (237 W). Nothing to do.', options: PLAIN },
    ]);
  });

  it('closes the relay and polls until the machine draws power', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0, ping: true });
    state.onSetRelay = (on) => {
      if (on) state.queued.push(readingOf(true, 2.5), readingOf(true, 5), readingOf(true, 240));
    };
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 60_000 },
    });

    await desk.handle(CHAT, '/power on');
    expect(messages[0]?.text).toBe('Closing relay; booting workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.relayCalls).toEqual([true]);
    expect(state.sleeps).toEqual([1_000, 1_000]);
    expect(state.pingCalls).toBe(1);
    expect(messages[1]?.text).toBe(formatBootResult(true, readingOf(true, 240), true, 60));
    await flush();
  });

  it('cycles AC when the PSU is in standby', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 2.5, ping: false });
    state.onSetRelay = (on) => {
      if (on) state.watts = 237;
    };
    const { desk, messages } = makeDesk(port, {
      timings: { cycleOffMs: 10_000, pollMs: 1_000, bootWaitMs: 60_000 },
    });

    await desk.handle(CHAT, '/power on');
    expect(messages[0]?.text).toBe('Machine is in standby; cycling AC to boot workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.relayCalls).toEqual([false, true]);
    expect(state.sleeps).toEqual([10_000]);
    expect(messages[1]?.text).toBe(formatBootResult(true, readingOf(true, 237), false, 60));
    await flush();
  });

  it('reports a boot timeout', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 3_000 },
    });

    await desk.handle(CHAT, '/power on');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(state.pingCalls).toBe(0);
    expect(messages[1]?.text).toBe(formatBootResult(false, readingOf(true, 0), false, 3));
    await flush();
  });

  it('tells the chat when setting the relay fails and clears the lock', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    state.relayError = new Error('relay jammed');
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power on');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(messages[1]?.text).toBe('Workstation power on failed: relay jammed');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('relay jammed'));
    await flush();

    await desk.handle(CHAT, '/power off');
    expect(messages.at(-1)?.text).toBe('Already off (relay open).');
  });
});

describe('/power off', () => {
  it('says already off when the relay is open', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off');

    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);
    expect(messages).toEqual([{ chatId: CHAT, text: 'Already off (relay open).', options: PLAIN }]);
  });

  it('opens the relay for a standby machine without SSH', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 2.5 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off');
    expect(messages[0]?.text).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.sshCalls).toBe(0);
    expect(state.relayCalls).toEqual([false]);
    expect(messages[1]?.text).toBe(formatShutdownResult(true, readingOf(true, 2.5), 180));
    await flush();
  });

  it('shuts a running machine down over SSH, waits, then opens the relay', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off');
    expect(messages[0]?.text).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.sshCalls).toBe(1);
    expect(state.relayCalls).toEqual([false]);
    expect(messages[1]?.text).toBe(formatShutdownResult(true, readingOf(true, 2.5), 180));
    await flush();
  });

  it('still waits for the draw when SSH exits non-zero as the machine powers off', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    state.sshError = new Error('connection reset');
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(messages[1]?.text).toBe(formatShutdownResult(true, readingOf(true, 2.5), 180));
    expect(console.error).not.toHaveBeenCalled();
    await flush();
  });

  it('asks before shutting down a machine drawing 400 W or more', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 500 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off');

    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);
    expect(messages).toEqual([
      {
        chatId: CHAT,
        text: formatConfirmPrompt('high-draw', 500),
        options: {
          ...PLAIN,
          buttons: [
            { text: '⚡ Shut down anyway', callbackData: 'power:confirm:token-0000' },
            { text: 'Cancel', callbackData: 'power:cancel:token-0000' },
          ],
        },
      },
    ]);
  });
});

describe('/power off --force', () => {
  it('asks before cutting power to a running machine', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off --force');

    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);
    expect(messages).toEqual([
      {
        chatId: CHAT,
        text: formatConfirmPrompt('hard-cut', 237),
        options: {
          ...PLAIN,
          buttons: [
            { text: '⚡ Force cut power', callbackData: 'power:confirm:token-0000' },
            { text: 'Cancel', callbackData: 'power:cancel:token-0000' },
          ],
        },
      },
    ]);
  });

  it('de-energises a standby machine directly', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 2.5 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off --force');
    expect(messages[0]?.text).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.sshCalls).toBe(0);
    expect(state.relayCalls).toEqual([false]);
    expect(messages[1]?.text).toBe(formatShutdownResult(true, readingOf(true, 2.5), 180));
    await flush();
  });
});

describe('confirmation buttons', () => {
  it('executes a confirmation once and rejects its replay', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off --force');
    const confirm = buttonWith(messages, 'power:confirm:');

    expect(await desk.press(CHAT, confirm.callbackData)).toBe('Cutting workstation power…');
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[1]?.text).toBe('Cutting workstation power…');
    expect(messages[2]?.text).toBe('Relay opened (hard power loss).');
    expect(state.relayCalls).toEqual([false]);
    await flush();

    expect(await desk.press(CHAT, confirm.callbackData)).toBe(POWER_CONFIRM_EXPIRED);
    expect(state.relayCalls).toEqual([false]);
  });

  it('rejects a press from a chat that does not own the confirmation', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port, { chatIds: [CHAT, OTHER_CHAT] });

    await desk.handle(CHAT, '/power off --force');
    const confirm = buttonWith(messages, 'power:confirm:');
    const cancel = buttonWith(messages, 'power:cancel:');

    expect(await desk.press(OTHER_CHAT, confirm.callbackData)).toBe(POWER_CONFIRM_EXPIRED);
    expect(await desk.press(CHAT, cancel.callbackData)).toBe(POWER_CANCELLED);
  });

  it('rejects an expired token', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port, { timings: { confirmTtlMs: 1_000 } });

    await desk.handle(CHAT, '/power off --force');
    const confirm = buttonWith(messages, 'power:confirm:');
    state.now += 1_000;

    expect(await desk.press(CHAT, confirm.callbackData)).toBe(POWER_CONFIRM_EXPIRED);
    expect(state.relayCalls).toEqual([]);
  });

  it('cancels a confirmation and discards its token', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off --force');
    const confirm = buttonWith(messages, 'power:confirm:');
    const cancel = buttonWith(messages, 'power:cancel:');

    expect(await desk.press(CHAT, cancel.callbackData)).toBe(POWER_CANCELLED);
    expect(await desk.press(CHAT, confirm.callbackData)).toBe(POWER_CONFIRM_EXPIRED);
    expect(state.relayCalls).toEqual([]);
  });

  it('leaves any other button alone', async () => {
    const { port } = fakePort();
    const { desk } = makeDesk(port);

    expect(await desk.press(CHAT, 'tmux:all')).toBeUndefined();
    expect(await desk.press(CHAT, 'power:bogus:token-0000')).toBeUndefined();
  });

  it('keeps at most 32 pending confirmations, evicting the oldest', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    for (let i = 0; i < 33; i++) await desk.handle(CHAT, '/power off --force');
    expect(messages).toHaveLength(33);

    expect(await desk.press(CHAT, 'power:cancel:token-0000')).toBe(POWER_CONFIRM_EXPIRED);
    expect(await desk.press(CHAT, 'power:cancel:token-0032')).toBe(POWER_CANCELLED);
  });
});

describe('graceful shutdown timeout', () => {
  it('leaves the relay closed and offers a force cut whose confirm opens it', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port, {
      timings: { poweroffWaitMs: 3_000, pollMs: 1_000 },
    });

    await desk.handle(CHAT, '/power off');
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    await flush();

    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(1);
    expect(state.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(messages[1]?.text).toBe(formatShutdownResult(false, readingOf(true, 237), 3));
    expect(messages[1]?.options).toEqual({
      ...PLAIN,
      buttons: [
        { text: '⚡ Force cut power', callbackData: 'power:confirm:token-0000' },
        { text: 'Cancel', callbackData: 'power:cancel:token-0000' },
      ],
    });

    const confirm = buttonWith(messages, 'power:confirm:');
    expect(await desk.press(CHAT, confirm.callbackData)).toBe('Cutting workstation power…');
    await vi.waitFor(() => expect(messages).toHaveLength(4));

    expect(messages[2]?.text).toBe('Cutting workstation power…');
    expect(messages[3]?.text).toBe('Relay opened (hard power loss).');
    expect(state.relayCalls).toEqual([false]);
    expect(state.sshCalls).toBe(1);
    await flush();
  });
});

describe('one power change at a time', () => {
  it('refuses a second on or off while one is in flight, and still answers status', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0, ping: true });
    let releaseRelay: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    state.beforeSetRelay = async () => {
      await gate;
    };
    state.onSetRelay = (on) => {
      if (on) state.watts = 240;
    };
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 60_000 },
    });

    await desk.handle(CHAT, '/power on');
    expect(messages[0]?.text).toBe('Closing relay; booting workstation…');
    expect(state.relayCalls).toEqual([true]);

    await desk.handle(CHAT, '/power on');
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    await desk.handle(CHAT, '/power off');
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    expect(state.relayCalls).toEqual([true]);
    expect(state.sshCalls).toBe(0);

    await desk.handle(CHAT, '/power status');
    expect(messages.at(-1)?.text).toBe(formatStatusMessage(readingOf(false, 0), true));

    releaseRelay();
    await vi.waitFor(() => expect(messages).toHaveLength(5));
    expect(messages[4]?.text).toBe(formatBootResult(true, readingOf(true, 240), true, 60));
    await flush();
  });

  it('refuses on while an off is in flight', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 2.5 });
    let releaseRelay: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    state.beforeSetRelay = async () => {
      await gate;
    };
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, '/power off');
    expect(messages[0]?.text).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(state.relayCalls).toEqual([false]));

    await desk.handle(CHAT, '/power on');
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    expect(state.relayCalls).toEqual([false]);

    releaseRelay();
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[2]?.text).toBe(formatShutdownResult(true, readingOf(true, 2.5), 180));
    await flush();
  });
});
