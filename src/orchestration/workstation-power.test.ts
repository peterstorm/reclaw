import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlugReading, WorkstationPowerPort } from '../core/workstation-power.js';
import {
  DEFAULT_POWER_TIMINGS,
  type PowerClock,
  type PowerTimings,
  executeOff,
  executeOn,
  powerTimings,
} from './workstation-power.js';

const readingOf = (relayClosed: boolean, watts: number): PlugReading => ({
  relayClosed,
  watts,
  volts: 230,
  amps: watts / 230,
  totalWh: 65,
});

type FakePortState = {
  relayClosed: boolean;
  watts: number;
  ping: boolean;
  now: number;
  relayCalls: boolean[];
  sshCalls: number;
  pingCalls: number;
  sleeps: number[];
  onSetRelay: ((on: boolean) => void) | undefined;
  onSsh: (() => void) | undefined;
  sshError: unknown;
};

function fakePort(
  initial: Readonly<{ relayClosed?: boolean; watts?: number; ping?: boolean }> = {},
): { readonly port: WorkstationPowerPort; readonly state: FakePortState } {
  const state: FakePortState = {
    relayClosed: initial.relayClosed ?? false,
    watts: initial.watts ?? 0,
    ping: initial.ping ?? false,
    now: 0,
    relayCalls: [],
    sshCalls: 0,
    pingCalls: 0,
    sleeps: [],
    onSetRelay: undefined,
    onSsh: undefined,
    sshError: undefined,
  };
  const port: WorkstationPowerPort = {
    readPlug: async () => readingOf(state.relayClosed, state.watts),
    setRelay: async (on) => {
      state.relayCalls.push(on);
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
  return { port, state };
}

const clockOf = (state: FakePortState): PowerClock => ({
  sleep: async (ms) => {
    state.sleeps.push(ms);
    state.now += ms;
  },
  now: () => state.now,
});

const timings: PowerTimings = {
  cycleOffMs: 10_000,
  bootWaitMs: 3_000,
  poweroffWaitMs: 3_000,
  pollMs: 1_000,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DEFAULT_POWER_TIMINGS', () => {
  it('matches the homelab timing defaults', () => {
    expect(DEFAULT_POWER_TIMINGS).toEqual({
      cycleOffMs: 10_000,
      bootWaitMs: 120_000,
      poweroffWaitMs: 180_000,
      pollMs: 3_000,
    });
  });
});

describe('powerTimings', () => {
  it('fills unspecified values from the defaults and accepts positive overrides', () => {
    expect(powerTimings()).toEqual(DEFAULT_POWER_TIMINGS);
    expect(powerTimings({ pollMs: 250 })).toEqual({ ...DEFAULT_POWER_TIMINGS, pollMs: 250 });
  });

  it.each<[string, Partial<PowerTimings>]>([
    ['zero poll interval', { pollMs: 0 }],
    ['negative boot wait', { bootWaitMs: -1 }],
    ['NaN cycle off', { cycleOffMs: Number.NaN }],
    ['infinite poweroff wait', { poweroffWaitMs: Number.POSITIVE_INFINITY }],
  ])('rejects %s', (_name, overrides) => {
    expect(() => powerTimings(overrides)).toThrow(RangeError);
  });
});

describe('executeOn', () => {
  it('closes the relay and reports a booted machine with its ping result', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0, ping: true });
    state.onSetRelay = (on) => {
      if (on) state.watts = 240;
    };
    const outcome = await executeOn(port, { kind: 'close-relay' }, timings, clockOf(state));
    expect(outcome).toEqual({
      kind: 'booted',
      reading: readingOf(true, 240),
      pingable: true,
    });
    expect(state.relayCalls).toEqual([true]);
    expect(state.sleeps).toEqual([]);
    expect(state.pingCalls).toBe(1);
  });

  it('cycles AC first when the PSU is in standby', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 2.5, ping: false });
    state.onSetRelay = (on) => {
      if (on) state.watts = 237;
    };
    const outcome = await executeOn(port, { kind: 'cycle-relay' }, timings, clockOf(state));
    expect(outcome).toEqual({
      kind: 'booted',
      reading: readingOf(true, 237),
      pingable: false,
    });
    expect(state.relayCalls).toEqual([false, true]);
    expect(state.sleeps).toEqual([timings.cycleOffMs]);
    expect(state.pingCalls).toBe(1);
  });

  it('reports a boot timeout without probing ping', async () => {
    const { port, state } = fakePort({ relayClosed: false, watts: 0 });
    const outcome = await executeOn(port, { kind: 'close-relay' }, timings, clockOf(state));
    expect(outcome).toEqual({
      kind: 'timed-out',
      reading: readingOf(true, 0),
      waitSeconds: 3,
    });
    expect(state.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(state.pingCalls).toBe(0);
  });
});

describe('executeOff', () => {
  it('opens the relay on standby without calling SSH or re-reading the plug', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 2.5 });
    state.sshError = new Error('SSH must not be called on standby');
    const outcome = await executeOff(port, { kind: 'open-relay' }, timings, clockOf(state));
    expect(outcome).toEqual({ kind: 'relay-opened' });
    expect(state.sshCalls).toBe(0);
    expect(state.relayCalls).toEqual([false]);
    expect(state.sleeps).toEqual([]);
  });

  it('opens the relay immediately on a hard cut without re-reading the plug', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const outcome = await executeOff(port, { kind: 'hard-cut' }, timings, clockOf(state));
    expect(outcome).toEqual({ kind: 'hard-cut' });
    expect(state.sshCalls).toBe(0);
    expect(state.relayCalls).toEqual([false]);
  });

  it('polls across multiple intervals during graceful shutdown until standby is reached', async () => {
    const readings = [readingOf(true, 220), readingOf(true, 180), readingOf(true, 2.5)];
    let index = 0;
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    const queuedPort: WorkstationPowerPort = {
      ...port,
      readPlug: async () =>
        readings[Math.min(index++, readings.length - 1)] ?? readingOf(true, 2.5),
    };
    const outcome = await executeOff(queuedPort, { kind: 'graceful' }, timings, clockOf(state));
    expect(outcome).toEqual({ kind: 'off', reading: readingOf(true, 2.5) });
    expect(state.sshCalls).toBe(1);
    expect(state.sleeps).toEqual([1_000, 1_000]);
    expect(state.relayCalls).toEqual([false]);
  });

  it('powers a running machine off gracefully, then opens the relay', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.watts = 2.5;
    };
    const outcome = await executeOff(port, { kind: 'graceful' }, timings, clockOf(state));
    expect(outcome).toEqual({ kind: 'off', reading: readingOf(true, 2.5) });
    expect(state.sshCalls).toBe(1);
    expect(state.relayCalls).toEqual([false]);
    expect(state.sleeps).toEqual([]);
  });

  it('does not open the relay again when the machine was externally de-energised', async () => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.onSsh = () => {
      state.relayClosed = false;
      state.watts = 0;
    };
    const outcome = await executeOff(port, { kind: 'graceful' }, timings, clockOf(state));
    expect(outcome).toEqual({
      kind: 'already-de-energised',
      reading: readingOf(false, 0),
    });
    expect(state.sshCalls).toBe(1);
    expect(state.relayCalls).toEqual([]);
    expect(state.sleeps).toEqual([]);
  });

  const failFast: readonly (readonly [string, Error])[] = [
    ['exit 1 from sudo -n', Object.assign(new Error('sudo: a password is required'), { code: 1 })],
    ['ENOENT', Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' })],
    ['EACCES', Object.assign(new Error('spawn ssh EACCES'), { code: 'EACCES' })],
  ];

  it.each(failFast)('fails fast on a non-disconnect SSH failure (%s)', async (_name, error) => {
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.sshError = error;
    await expect(executeOff(port, { kind: 'graceful' }, timings, clockOf(state))).rejects.toBe(
      error,
    );
    expect(state.sshCalls).toBe(1);
    expect(state.relayCalls).toEqual([]);
    expect(state.sleeps).toEqual([]);
  });

  const dropLike: readonly (readonly [string, Error])[] = [
    ['exit 255', Object.assign(new Error('Connection to host closed'), { code: 255 })],
    [
      'signal/timeout kill (code: null)',
      Object.assign(new Error('Command timed out'), {
        code: null,
        killed: true,
        signal: 'SIGTERM',
      }),
    ],
    ['code: undefined', Object.assign(new Error('connection dropped'), { code: undefined })],
    ['unknown error', new Error('connection reset')],
  ];

  it.each(dropLike)('retains a disconnect-like SSH error on timeout (%s)', async (_name, error) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.sshError = error;
    const outcome = await executeOff(port, { kind: 'graceful' }, timings, clockOf(state));
    expect(outcome).toEqual({
      kind: 'timed-out',
      reading: readingOf(true, 237),
      waitSeconds: 3,
      sshError: error.message,
    });
    expect(state.relayCalls).toEqual([]);
    expect(state.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(warn).toHaveBeenCalledWith(
      '[power] ssh poweroff exited during shutdown (verifying via draw):',
      error.message,
    );
  });

  it('drops the SSH error from the outcome when the draw shows the machine off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = Object.assign(new Error('Connection to host closed'), { code: 255 });
    const { port, state } = fakePort({ relayClosed: true, watts: 237 });
    state.sshError = error;
    state.onSsh = () => {
      state.watts = 2.5;
    };
    const outcome = await executeOff(port, { kind: 'graceful' }, timings, clockOf(state));
    expect(outcome).toEqual({ kind: 'off', reading: readingOf(true, 2.5) });
    expect(state.relayCalls).toEqual([false]);
    expect(warn).toHaveBeenCalledWith(
      '[power] ssh poweroff exited during shutdown (verifying via draw):',
      error.message,
    );
  });
});
