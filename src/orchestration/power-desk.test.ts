import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  POWER_USAGE,
  type PlugReading,
  type WorkstationPowerPort,
  formatBootResult,
  formatConfirmPrompt,
  formatShutdownResult,
  formatStatusMessage,
  parsePowerCommand,
  powerTokenFrom,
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
  beforeRead: ((call: number) => Promise<void> | void) | undefined;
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

const stateByPort = new WeakMap<WorkstationPowerPort, FakePortState>();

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
    beforeRead: undefined,
    beforeSetRelay: undefined,
    onSetRelay: undefined,
    onSsh: undefined,
  };
  const port: WorkstationPowerPort = {
    readPlug: async () => {
      state.readCalls++;
      await state.beforeRead?.(state.readCalls);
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
  };
  stateByPort.set(port, state);
  return { port, state };
}

type DeskOverrides = Readonly<{
  chatIds?: readonly number[];
  timings?: PowerDeskDeps['timings'];
  tokens?: readonly string[];
  setTimer?: PowerDeskDeps['setTimer'];
  beforeSend?: (
    call: number,
    chatId: number,
    text: string,
    options: SendOptions | undefined,
  ) => void;
}>;

function makeDesk(port: WorkstationPowerPort, overrides: DeskOverrides = {}) {
  const state = stateByPort.get(port);
  if (state === undefined) throw new Error('makeDesk requires a port from fakePort');
  const messages: Sent[] = [];
  let sends = 0;
  const sendMessage = async (
    chatId: number,
    text: string,
    options?: SendOptions,
  ): Promise<number> => {
    sends++;
    overrides.beforeSend?.(sends, chatId, text, options);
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
      return powerTokenFrom(given ?? `token-${String(next - 1).padStart(4, '0')}`);
    },
    sleep: async (ms) => {
      state.sleeps.push(ms);
      state.now += ms;
    },
    now: () => state.now,
    ...(overrides.setTimer !== undefined ? { setTimer: overrides.setTimer } : {}),
    ...(overrides.timings !== undefined ? { timings: overrides.timings } : {}),
  });
  return { desk, messages };
}

const requestOf = (text: string) => parsePowerCommand(text, new Date(0));

const buttonsIn = (messages: readonly Sent[]): readonly InlineButton[] =>
  messages.flatMap((message) => message.options?.buttons ?? []);

const buttonWith = (messages: readonly Sent[], prefix: string): InlineButton => {
  const button = buttonsIn(messages).find((one) => one.callbackData.startsWith(prefix));
  if (button === undefined) throw new Error(`no button starting with ${prefix}`);
  return button;
};

/** Lets detached work finish one macrotask (timer) turn. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('private chat only', () => {
  it('refuses /power from another chat', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(OTHER_CHAT, requestOf('/power status'));

    expect(messages).toEqual([{ chatId: OTHER_CHAT, text: POWER_ONLY_IN_PRIVATE, options: PLAIN }]);
    expect(state.readCalls).toBe(0);
  });

  it('refuses a power button from another chat without consuming its token', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off --force'));
    const cancel = buttonWith(messages, 'power:cancel:');

    expect(await desk.press(OTHER_CHAT, cancel.callbackData)).toBe(POWER_ONLY_IN_PRIVATE);
    expect(await desk.press(CHAT, cancel.callbackData)).toBe(POWER_CANCELLED);
  });
});

/** A timer fake: records every request; `fire` runs the latest live one. */
function fakeTimer() {
  const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  const setTimer = (fire: () => void, ms: number): (() => void) => {
    const timer = { ms, fire, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const fireLatest = (): void => {
    const live = timers.filter((t) => !t.cancelled).at(-1);
    if (live === undefined) throw new Error('no live timer');
    live.cancelled = true;
    live.fire();
  };
  return { timers, setTimer, fireLatest };
}

describe('/power off in|at (scheduled shutdown)', () => {
  it('schedules, reports, and shows the pending shutdown', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 150 });
    const timer = fakeTimer();
    const { desk, messages } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(CHAT, requestOf('/power off in 2h'));
    await desk.handle(CHAT, requestOf('/power schedule'));

    expect(timer.timers.map((t) => t.ms)).toEqual([7_200_000]);
    expect(messages[0]?.text).toContain('scheduled for');
    expect(messages[0]?.text).toContain('in 2h');
    expect(messages[1]?.text).toContain('scheduled for');
    expect(state.readCalls).toBe(0);
  });

  it('runs the ordinary graceful off when the timer fires', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 150 });
    const timer = fakeTimer();
    const { desk, messages } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(CHAT, requestOf('/power off in 30m'));
    timer.fireLatest();
    await flush();
    await flush();

    expect(state.sshCalls).toBe(1);
    expect(messages.map((m) => m.text)).toContain('Shutting down workstation…');
    await desk.handle(CHAT, requestOf('/power schedule'));
    expect(messages.at(-1)?.text).toBe('No shutdown is scheduled.');
  });

  it('still asks first when the machine is busy at fire time', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 600 });
    const timer = fakeTimer();
    const { desk, messages } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(CHAT, requestOf('/power off in 30m'));
    timer.fireLatest();
    await flush();

    expect(state.sshCalls).toBe(0);
    expect(buttonWith(messages, 'power:confirm:')).toBeDefined();
  });

  it('a forced schedule shuts a busy machine down without asking', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 600 });
    const timer = fakeTimer();
    const { desk, messages } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(CHAT, requestOf('/power off in 30m --force'));
    expect(messages[0]?.text).toContain('even if the machine is busy');
    await desk.handle(CHAT, requestOf('/power schedule'));
    expect(messages[1]?.text).toContain('even if the machine is busy');
    timer.fireLatest();
    await flush();
    await flush();

    expect(state.sshCalls).toBe(1);
    expect(buttonsIn(messages).map((b) => b.text)).not.toContain('⚡ Shut down anyway');
    expect(messages.map((m) => m.text)).toContain('Shutting down workstation…');
  });

  it('replaces an earlier schedule', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 150 });
    const timer = fakeTimer();
    const { desk } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(CHAT, requestOf('/power off in 1h'));
    await desk.handle(CHAT, requestOf('/power off in 2h'));

    expect(timer.timers.map((t) => t.cancelled)).toEqual([true, false]);
  });

  it('cancels, and says so when nothing is scheduled', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 150 });
    const timer = fakeTimer();
    const { desk, messages } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(CHAT, requestOf('/power cancel'));
    await desk.handle(CHAT, requestOf('/power off in 1h'));
    await desk.handle(CHAT, requestOf('/power cancel'));
    await desk.handle(CHAT, requestOf('/power schedule'));

    expect(messages.map((m) => m.text)).toEqual([
      'No shutdown is scheduled.',
      expect.stringContaining('scheduled for'),
      'Scheduled shutdown cancelled.',
      'No shutdown is scheduled.',
    ]);
    expect(timer.timers[0]?.cancelled).toBe(true);
  });

  it('tells a bad schedule why, with the usage line', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 150 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off in 8d'));

    expect(messages[0]?.text).toContain('at most 7 days');
    expect(messages[0]?.text).toContain('Usage: /power');
  });

  it('refuses scheduling from another chat', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 150 });
    const timer = fakeTimer();
    const { desk, messages } = makeDesk(port, { setTimer: timer.setTimer });

    await desk.handle(OTHER_CHAT, requestOf('/power off in 1h'));

    expect(messages[0]?.text).toBe(POWER_ONLY_IN_PRIVATE);
    expect(timer.timers).toEqual([]);
  });
});

describe('/power status', () => {
  it.each(['/power', '/power status'])('reads the plug and pings for %j', async (text) => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237, ping: true });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf(text));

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

    await desk.handle(CHAT, requestOf('/power'));

    expect(messages[0]?.text).toBe(formatStatusMessage(readingOf(true, 2.5), false));
  });

  it('sends the usage line for an invalid command', async () => {
    const { port, state } = fakePort();
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power nonsense'));

    expect(messages).toEqual([{ chatId: CHAT, text: POWER_USAGE, options: PLAIN }]);
    expect(state.readCalls).toBe(0);
  });

  it('reports a plug failure without throwing', async () => {
    const { port, state } = fakePort();
    state.readError = new Error('plug unreachable');
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power status'));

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

    await desk.handle(CHAT, requestOf('/power on'));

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

    await desk.handle(CHAT, requestOf('/power on'));
    expect(messages[0]?.text).toBe('Closing relay; booting workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.relayCalls).toEqual([true]);
    expect(state.sleeps).toEqual([1_000, 1_000]);
    expect(state.pingCalls).toBe(1);
    expect(messages[1]?.text).toBe(
      formatBootResult({ kind: 'booted', reading: readingOf(true, 240), pingable: true }),
    );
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

    await desk.handle(CHAT, requestOf('/power on'));
    expect(messages[0]?.text).toBe('Machine is in standby; cycling AC to boot workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.relayCalls).toEqual([false, true]);
    expect(state.sleeps).toEqual([10_000]);
    expect(messages[1]?.text).toBe(
      formatBootResult({ kind: 'booted', reading: readingOf(true, 237), pingable: false }),
    );
    await flush();
  });

  it('reports a boot timeout', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 3_000 },
    });

    await desk.handle(CHAT, requestOf('/power on'));
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(state.pingCalls).toBe(0);
    expect(messages[1]?.text).toBe(
      formatBootResult({ kind: 'timed-out', reading: readingOf(true, 0), waitSeconds: 3 }),
    );
    await flush();
  });

  it('tells the chat when setting the relay fails and clears the lock', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    state.relayError = new Error('relay jammed');
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power on'));
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(messages[1]?.text).toBe('Workstation power on failed: relay jammed');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('relay jammed'));
    await flush();

    await desk.handle(CHAT, requestOf('/power off'));
    expect(messages.at(-1)?.text).toBe('Already off (relay open).');
  });
});

describe('/power off', () => {
  it('says already off when the relay is open', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off'));

    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);
    expect(messages).toEqual([{ chatId: CHAT, text: 'Already off (relay open).', options: PLAIN }]);
  });

  it.each(['/power off', '/power off --force'])(
    'opens the relay for a standby machine without SSH for %j',
    async (text) => {
      const { port, state } = fakePort({ relayClosed: true, watts: 2.5 });
      const { desk, messages } = makeDesk(port);

      await desk.handle(CHAT, requestOf(text));
      expect(messages[0]?.text).toBe('Shutting down workstation…');
      await vi.waitFor(() => expect(messages).toHaveLength(2));

      expect(state.sshCalls).toBe(0);
      expect(state.relayCalls).toEqual([false]);
      expect(messages[1]?.text).toBe(formatShutdownResult({ kind: 'relay-opened' }));
      await flush();
    },
  );

  it('shuts a running machine down over SSH, waits, then opens the relay', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off'));
    expect(messages[0]?.text).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(state.sshCalls).toBe(1);
    expect(state.relayCalls).toEqual([false]);
    expect(messages[1]?.text).toBe(
      formatShutdownResult({ kind: 'off', reading: readingOf(true, 2.5) }),
    );
    await flush();
  });

  it('still waits for the draw when SSH exits non-zero as the machine powers off', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    state.sshError = Object.assign(new Error('connection reset'), { code: 255 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off'));
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(messages[1]?.text).toBe(
      formatShutdownResult({ kind: 'off', reading: readingOf(true, 2.5) }),
    );
    expect(console.error).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      '[power] ssh poweroff exited during shutdown (verifying via draw):',
      'connection reset',
    );
    await flush();
  });

  it('asks before shutting down a machine drawing 400 W or more', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 500 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off'));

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

    await desk.handle(CHAT, requestOf('/power off --force'));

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
});

describe('confirmation buttons', () => {
  it('executes a confirmation once and rejects its replay', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off --force'));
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

  it('runs a graceful shutdown from a high-draw confirmation button', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 500 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off'));
    expect(messages[0]?.text).toBe(formatConfirmPrompt('high-draw', 500));
    const confirm = buttonWith(messages, 'power:confirm:');

    expect(await desk.press(CHAT, confirm.callbackData)).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(messages).toHaveLength(3));

    expect(state.sshCalls).toBe(1);
    expect(state.relayCalls).toEqual([false]);
    expect(messages[2]?.text).toBe(
      formatShutdownResult({ kind: 'off', reading: readingOf(true, 2.5) }),
    );
    await flush();
  });

  it('rejects a press from a chat that does not own the confirmation', async () => {
    const { port } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port, { chatIds: [CHAT, OTHER_CHAT] });

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');
    const cancel = buttonWith(messages, 'power:cancel:');

    expect(await desk.press(OTHER_CHAT, confirm.callbackData)).toBe(POWER_CONFIRM_EXPIRED);
    expect(await desk.press(CHAT, cancel.callbackData)).toBe(POWER_CANCELLED);
  });

  it('rejects an expired token', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port, { timings: { confirmTtlMs: 1_000 } });

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');
    state.now += 1_000;

    expect(await desk.press(CHAT, confirm.callbackData)).toBe(POWER_CONFIRM_EXPIRED);
    expect(state.relayCalls).toEqual([]);
  });

  it('cancels a confirmation and discards its token', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off --force'));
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

    for (let i = 0; i < 33; i++) await desk.handle(CHAT, requestOf('/power off --force'));
    expect(messages).toHaveLength(33);

    expect(await desk.press(CHAT, 'power:cancel:token-0000')).toBe(POWER_CONFIRM_EXPIRED);
    expect(await desk.press(CHAT, 'power:cancel:token-0001')).toBe(POWER_CANCELLED);
    expect(await desk.press(CHAT, 'power:cancel:token-0032')).toBe(POWER_CANCELLED);
  });

  it('returns already off when the plug is de-energised before the confirmation is pressed', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');
    state.relayClosed = false;
    state.watts = 0;

    expect(await desk.press(CHAT, confirm.callbackData)).toBe('Already off (relay open).');
    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);
  });

  it('returns POWER_BUSY while busy and keeps the confirmation token usable', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    let releaseRelay: () => void = () => {};
    const relayGate = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 3_000 },
    });

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');

    // Put the machine in standby and start a boot whose relay close (the second setRelay call) is held open.
    state.relayClosed = true;
    state.watts = 2.5;
    state.beforeSetRelay = async (on) => {
      if (on) await relayGate;
    };
    state.onSetRelay = (on) => {
      if (on) state.watts = 240;
    };
    await desk.handle(CHAT, requestOf('/power on'));
    await vi.waitFor(() => expect(state.relayCalls).toEqual([false, true]));

    expect(await desk.press(CHAT, confirm.callbackData)).toBe(POWER_BUSY);

    releaseRelay();
    await vi.waitFor(() =>
      expect(messages.at(-1)?.text).toBe(
        formatBootResult({ kind: 'booted', reading: readingOf(true, 240), pingable: false }),
      ),
    );

    // The token survived the busy press and now confirms the hard cut.
    expect(await desk.press(CHAT, confirm.callbackData)).toBe('Cutting workstation power…');
    await vi.waitFor(() => expect(messages.at(-1)?.text).toBe('Relay opened (hard power loss).'));
    expect(state.relayCalls).toEqual([false, true, false]);
    await flush();
  });

  it('sends the full readPlug error to chat and returns a short toast', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port);

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');
    const long = `plug exploded: ${'x'.repeat(300)}`;
    state.readError = new Error(long);

    const toast = await desk.press(CHAT, confirm.callbackData);

    expect(toast).toBe('Could not read the plug. See the message.');
    expect((toast ?? '').length).toBeLessThanOrEqual(200);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.text).toBe(`Workstation power off failed: ${long}`);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[power] power off failed:'),
    );
  });

  it('releases the lock and leaves hardware untouched when the confirmation ack fails inside press()', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    let failOn = 2;
    const { desk, messages } = makeDesk(port, {
      beforeSend: (call) => {
        if (call === failOn) throw new Error('telegram ack failed');
      },
    });

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');
    const toast = await desk.press(CHAT, confirm.callbackData);

    expect(toast).toBe('Could not send acknowledgement; nothing was changed.');
    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);

    failOn = 0;
    await desk.handle(CHAT, requestOf('/power status'));
    expect(messages.at(-1)?.text).toBe(formatStatusMessage(readingOf(true, 237), false));
  });

  it('returns POWER_BUSY when another command claims the lock while press() awaits readPlug()', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    let releasePressRead: () => void = () => {};
    const pressReadGate = new Promise<void>((resolve) => {
      releasePressRead = resolve;
    });
    let releaseRelay: () => void = () => {};
    const relayGate = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 3_000 },
    });

    await desk.handle(CHAT, requestOf('/power off --force'));
    const confirm = buttonWith(messages, 'power:confirm:');

    // Hold press()'s readPlug (call 2), then let /power on claim inFlight (call 3).
    state.beforeRead = async (call) => {
      if (call === 2) await pressReadGate;
    };
    const pressing = desk.press(CHAT, confirm.callbackData);
    await vi.waitFor(() => expect(state.readCalls).toBe(2));

    state.relayClosed = false;
    state.watts = 0;
    state.beforeSetRelay = async () => {
      await relayGate;
    };
    await desk.handle(CHAT, requestOf('/power on'));
    await vi.waitFor(() => expect(state.relayCalls).toEqual([true]));

    releasePressRead();
    expect(await pressing).toBe(POWER_BUSY);
    expect(state.relayCalls).toEqual([true]);

    releaseRelay();
    await flush();
  });
});

describe('failed acknowledgements', () => {
  it('releases the lock and leaves the relay untouched when the on ack fails, then works again', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0, ping: true });
    state.onSetRelay = (on) => {
      if (on) state.watts = 240;
    };
    let failOn = 1;
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 3_000 },
      beforeSend: (call) => {
        if (call === failOn) throw new Error('telegram down');
      },
    });

    await desk.handle(CHAT, requestOf('/power on'));
    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(0);
    expect(messages.at(-1)?.text).toBe('Workstation power on failed: telegram down');
    await flush();

    failOn = 0;
    await desk.handle(CHAT, requestOf('/power on'));
    await vi.waitFor(() => expect(state.relayCalls).toEqual([true]));
    await vi.waitFor(() =>
      expect(messages.at(-1)?.text).toBe(
        formatBootResult({ kind: 'booted', reading: readingOf(true, 240), pingable: true }),
      ),
    );
    await flush();
  });

  it('releases the lock and sends no SSH or relay when the off ack fails, then works again', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    let failOn = 1;
    const { desk, messages } = makeDesk(port, {
      beforeSend: (call) => {
        if (call === failOn) throw new Error('telegram down');
      },
    });

    await desk.handle(CHAT, requestOf('/power off'));
    expect(state.sshCalls).toBe(0);
    expect(state.relayCalls).toEqual([]);
    expect(messages.at(-1)?.text).toBe('Workstation power off failed: telegram down');
    await flush();

    failOn = 0;
    await desk.handle(CHAT, requestOf('/power off'));
    await vi.waitFor(() => expect(state.relayCalls).toEqual([false]));
    expect(state.sshCalls).toBe(1);
    await flush();
  });
});

describe('detached delivery failures', () => {
  it('logs a Telegram failure while reporting a hardware error, releases the lock, and survives', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    state.relayError = new Error('relay jammed');
    let failOn = 2;
    const { desk, messages } = makeDesk(port, {
      beforeSend: (call) => {
        if (call === failOn) throw new Error('telegram down');
      },
    });

    await desk.handle(CHAT, requestOf('/power on'));
    // Call 1 is the ack; call 2 is the failure message, which fails to send.
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('[power] could not tell chat'),
      ),
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('relay jammed'));
    expect(messages.map((message) => message.text)).toEqual([
      'Closing relay; booting workstation…',
    ]);
    await flush();

    failOn = 0;
    await desk.handle(CHAT, requestOf('/power status'));
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]?.text).toBe(formatStatusMessage(readingOf(false, 0), false));
  });

  it.each([
    [
      'on',
      '/power on',
      { relayClosed: false, watts: 0, ping: true },
      'Closing relay; booting workstation…',
    ],
    [
      'off',
      '/power off',
      { relayClosed: true, watts: 2.5, ping: false },
      'Shutting down workstation…',
    ],
  ] as const)(
    'logs a delivery failure for the final %s result without reporting the power change as failed',
    async (_what, text, initial, ack) => {
      const { port, state } = fakePort(initial);
      state.onSetRelay = (on) => {
        if (on) state.watts = 240;
      };
      let failOn = 2;
      const { desk, messages } = makeDesk(port, {
        timings: { pollMs: 1_000, bootWaitMs: 3_000 },
        beforeSend: (call) => {
          if (call === failOn) throw new Error('telegram down');
        },
      });

      await desk.handle(CHAT, requestOf(text));
      await vi.waitFor(() =>
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining('[power] could not deliver result'),
        ),
      );
      expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('power on failed'));
      expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('power off failed'));
      expect(messages.map((message) => message.text)).toEqual([ack]);
      await flush();

      failOn = 0;
      await desk.handle(CHAT, requestOf('/power status'));
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]?.text).toBe(
        formatStatusMessage(readingOf(state.relayClosed, state.watts), state.ping),
      );
    },
  );
});

describe('detached off failure recovery', () => {
  const failures: readonly (readonly [string, (state: FakePortState) => void, string])[] = [
    [
      'relay failure',
      (state) => {
        state.onSsh = () => {
          state.watts = 2.5;
        };
        state.relayError = new Error('relay jammed');
      },
      formatShutdownResult({ kind: 'relay-opened' }),
    ],
    [
      'poll read failure',
      (state) => {
        state.onSsh = () => {
          state.readError = new Error('plug vanished');
        };
      },
      formatShutdownResult({ kind: 'off', reading: readingOf(true, 2.5) }),
    ],
  ];

  it.each(failures)(
    'logs, notifies chat, releases the lock after a %s',
    async (_name, arrange, expectedRecovery) => {
      const { port, state } = fakePort({ relayClosed: true, watts: 237 });
      arrange(state);
      const { desk, messages } = makeDesk(port);

      await desk.handle(CHAT, requestOf('/power off'));
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]?.text).toMatch(
        /^Workstation power off failed: (relay jammed|plug vanished)$/,
      );
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('power off failed'));
      await flush();

      state.relayError = undefined;
      state.readError = undefined;
      state.onSsh = () => {
        state.watts = 2.5;
      };
      await desk.handle(CHAT, requestOf('/power off'));
      await vi.waitFor(() => expect(messages).toHaveLength(4));
      expect(messages[2]?.text).toBe('Shutting down workstation…');
      expect(messages[3]?.text).toBe(expectedRecovery);
      await flush();
    },
  );
});

describe('post-readPlug inFlight race', () => {
  it('sends POWER_BUSY when an overlapping command claims the lock while readPlug was pending', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0, ping: false });
    let releaseFirst: () => void = () => {};
    let releaseSecond: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    state.beforeRead = async (call) => {
      if (call === 1) await firstGate;
      if (call === 2) await secondGate;
    };
    let releaseRelay: () => void = () => {};
    const relayGate = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    state.beforeSetRelay = async (on) => {
      if (on) await relayGate;
    };
    state.onSetRelay = (on) => {
      if (on) state.watts = 240;
    };
    const { desk, messages } = makeDesk(port, {
      timings: { pollMs: 1_000, bootWaitMs: 3_000 },
    });

    const first = desk.handle(CHAT, requestOf('/power on'));
    const second = desk.handle(CHAT, requestOf('/power off'));
    await vi.waitFor(() => expect(state.readCalls).toBe(2));

    releaseFirst();
    await vi.waitFor(() => expect(state.relayCalls).toEqual([true]));
    releaseSecond();
    await second;
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    expect(state.sshCalls).toBe(0);
    expect(state.relayCalls).toEqual([true]);

    releaseRelay();
    await first;
    await vi.waitFor(() =>
      expect(messages.at(-1)?.text).toBe(
        formatBootResult({ kind: 'booted', reading: readingOf(true, 240), pingable: false }),
      ),
    );
    await flush();
  });
});

describe('timings validation', () => {
  it.each<[string, PowerDeskDeps['timings']]>([
    ['zero poll interval', { pollMs: 0 }],
    ['negative boot wait', { bootWaitMs: -1 }],
    ['NaN confirm TTL', { confirmTtlMs: Number.NaN }],
    ['infinite cycle off', { cycleOffMs: Number.POSITIVE_INFINITY }],
  ])('rejects %s at construction', (_name, timings) => {
    const { port } = fakePort();
    expect(() => makeDesk(port, { timings })).toThrow(RangeError);
  });
});

describe('graceful shutdown timeout', () => {
  it('leaves the relay closed and offers a force cut whose confirm opens it', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const { desk, messages } = makeDesk(port, {
      timings: { poweroffWaitMs: 3_000, pollMs: 1_000 },
    });

    await desk.handle(CHAT, requestOf('/power off'));
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    await flush();

    expect(state.relayCalls).toEqual([]);
    expect(state.sshCalls).toBe(1);
    expect(state.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(messages[1]?.text).toBe(
      formatShutdownResult({
        kind: 'timed-out',
        reading: readingOf(true, 237),
        waitSeconds: 3,
      }),
    );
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

    await desk.handle(CHAT, requestOf('/power on'));
    expect(messages[0]?.text).toBe('Closing relay; booting workstation…');
    expect(state.relayCalls).toEqual([true]);

    await desk.handle(CHAT, requestOf('/power on'));
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    await desk.handle(CHAT, requestOf('/power off'));
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    expect(state.relayCalls).toEqual([true]);
    expect(state.sshCalls).toBe(0);

    await desk.handle(CHAT, requestOf('/power status'));
    expect(messages.at(-1)?.text).toBe(formatStatusMessage(readingOf(false, 0), true));

    releaseRelay();
    await vi.waitFor(() => expect(messages).toHaveLength(5));
    expect(messages[4]?.text).toBe(
      formatBootResult({ kind: 'booted', reading: readingOf(true, 240), pingable: true }),
    );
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

    await desk.handle(CHAT, requestOf('/power off'));
    expect(messages[0]?.text).toBe('Shutting down workstation…');
    await vi.waitFor(() => expect(state.relayCalls).toEqual([false]));

    await desk.handle(CHAT, requestOf('/power on'));
    expect(messages.at(-1)?.text).toBe(POWER_BUSY);
    expect(state.relayCalls).toEqual([false]);

    releaseRelay();
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[2]?.text).toBe(formatShutdownResult({ kind: 'relay-opened' }));
    await flush();
  });
});
