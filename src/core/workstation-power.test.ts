import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BUSY_WATTS,
  MAX_SCHEDULE_MS,
  OFF_BELOW_WATTS,
  POWER_CALLBACK_PREFIX,
  type PlugReading,
  type PowerCommand,
  type PowerPress,
  decideOff,
  decideScheduledOff,
  formatBootResult,
  formatConfirmPrompt,
  formatScheduledOff,
  formatShutdownResult,
  formatStatusMessage,
  machineState,
  makePowerToken,
  parsePlugReading,
  parsePowerCommand,
  parsePowerPress,
  planOff,
  planOn,
  powerCallbackData,
  powerTokenFrom,
} from './workstation-power.js';

/** 2027-01-01 20:00 local: a fixed `now` so `off at` is deterministic. */
const NOW = new Date(2027, 0, 1, 20, 0, 0);

const reading = (relayClosed: boolean, watts: number): PlugReading => ({
  relayClosed,
  watts,
  volts: 230,
  amps: watts / 230,
  totalWh: 65,
});

describe('parsePlugReading', () => {
  it('parses a real Switch.GetStatus reply', () => {
    const r = parsePlugReading({
      id: 0,
      source: 'init',
      output: true,
      apower: 237,
      voltage: 230,
      current: 1.146,
      aenergy: { total: 65.152, by_minute: [0, 0, 0], minute_ts: 1 },
    });
    expect(r).toEqual({
      ok: true,
      value: { relayClosed: true, watts: 237, volts: 230, amps: 1.146, totalWh: 65.152 },
    });
  });
  it('rejects a reply without power data instead of reading it as 0 W', () => {
    expect(parsePlugReading({ id: 0, output: true }).ok).toBe(false);
    expect(parsePlugReading(null).ok).toBe(false);
  });
});

describe('machineState', () => {
  it('relay open is de-energised whatever the draw says', () => {
    expect(machineState(reading(false, 0))).toBe('de-energised');
  });
  it('closed relay under the threshold is standby, at or over it is running', () => {
    expect(machineState(reading(true, 2.5))).toBe('standby');
    expect(machineState(reading(true, OFF_BELOW_WATTS))).toBe('running');
    expect(machineState(reading(true, 237))).toBe('running');
  });
});

describe('planOn', () => {
  it('standby needs a cycle: AC never dropped, so the BIOS would not boot it', () => {
    expect(planOn(reading(true, 2.5))).toEqual({ kind: 'cycle-relay' });
  });
  it('de-energised just closes the relay', () => {
    expect(planOn(reading(false, 0))).toEqual({ kind: 'close-relay' });
  });
  it('running is left alone', () => {
    expect(planOn(reading(true, 240))).toEqual({ kind: 'already-running', watts: 240 });
  });
});

describe('planOff', () => {
  it('never cuts a running machine without force (property)', () => {
    fc.assert(
      fc.property(fc.double({ min: OFF_BELOW_WATTS, max: 2300, noNaN: true }), (w) => {
        expect(planOff(reading(true, w), false).kind).toBe('graceful');
        expect(planOff(reading(true, w), true).kind).toBe('hard-cut');
      }),
    );
  });
  it('is already off when the relay is open', () => {
    expect(planOff(reading(false, 0), false)).toEqual({ kind: 'already-off' });
    expect(planOff(reading(false, 0), true)).toEqual({ kind: 'already-off' });
  });
  it('standby just opens the relay, even with force', () => {
    expect(planOff(reading(true, 2.5), false)).toEqual({ kind: 'open-relay' });
    expect(planOff(reading(true, 2.5), true)).toEqual({ kind: 'open-relay' });
  });
});

describe('the /power command', () => {
  it.each<[string, PowerCommand]>([
    ['/power', { kind: 'status' }],
    ['/power status', { kind: 'status' }],
    ['/power draw', { kind: 'status' }],
    ['/power watts', { kind: 'status' }],
    ['/power power', { kind: 'status' }],
    ['  /PoWeR   StAtUs  ', { kind: 'status' }],
    ['/power on', { kind: 'on' }],
    ['/power boot', { kind: 'on' }],
    ['/power start', { kind: 'on' }],
    ['/power off', { kind: 'off', force: false }],
    ['/power shutdown', { kind: 'off', force: false }],
    ['/power stop', { kind: 'off', force: false }],
    ['/power off --force', { kind: 'off', force: true }],
    ['/power off force', { kind: 'off', force: true }],
    ['/power cut', { kind: 'off', force: true }],
    ['/power schedule', { kind: 'schedule-show' }],
    ['/power cancel', { kind: 'schedule-cancel' }],
    ['/power off in 2h', { kind: 'schedule-off', delayMs: 7_200_000, force: false }],
    ['/power off in 1h 30m', { kind: 'schedule-off', delayMs: 5_400_000, force: false }],
    ['/power OFF IN 45m', { kind: 'schedule-off', delayMs: 2_700_000, force: false }],
    ['/power off at 23:30', { kind: 'schedule-off', delayMs: 3.5 * 3_600_000, force: false }],
    ['/power off at 11 pm', { kind: 'schedule-off', delayMs: 3 * 3_600_000, force: false }],
    ['/power off in 2h --force', { kind: 'schedule-off', delayMs: 7_200_000, force: true }],
    ['/power off in 2h force', { kind: 'schedule-off', delayMs: 7_200_000, force: true }],
    [
      '/power off at 23:30 --force',
      { kind: 'schedule-off', delayMs: 3.5 * 3_600_000, force: true },
    ],
    ['/power off in 1h 30m --force', { kind: 'schedule-off', delayMs: 5_400_000, force: true }],
    ['/power off at 19:00', { kind: 'schedule-off', delayMs: 23 * 3_600_000, force: false }],
  ])('parses %j', (text, command) => {
    expect(parsePowerCommand(text, NOW)).toEqual({ ok: true, value: command });
  });

  it.each([
    '',
    'status',
    'power on',
    '/tmux status',
    '/powerfoo',
    '/powered on',
    '/power status extra',
    '/power off --force now',
    '/power unknown',
    '/power off in',
    '/power off at',
    '/power off soon 2h',
    '/power off in --force',
    '/power off at force',
    '/power schedule now',
  ])('rejects %j with invalid-command', (text) => {
    expect(parsePowerCommand(text, NOW)).toEqual({ ok: false, error: { kind: 'invalid-command' } });
  });

  it.each([
    ['/power off in banana', 'Invalid duration'],
    ['/power off in 0m', 'greater than zero'],
    ['/power off in 8d', 'at most 7 days'],
    ['/power off in 2h --force now', 'Invalid duration'],
    ['/power off at 25:99', ''],
  ])('rejects the schedule %j with its reason', (text, fragment) => {
    const parsed = parsePowerCommand(text, NOW);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe('invalid-schedule');
      if (parsed.error.kind === 'invalid-schedule') expect(parsed.error.reason).toContain(fragment);
    }
  });

  it('accepts any whole-minute delay up to the limit and rejects beyond it (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_SCHEDULE_MS / 60_000 + 500 }), (minutes) => {
        const parsed = parsePowerCommand(`/power off in ${minutes}m`, NOW);
        expect(parsed.ok).toBe(minutes * 60_000 <= MAX_SCHEDULE_MS);
      }),
    );
  });

  it('formats a scheduled shutdown with clock time and wait', () => {
    const text = formatScheduledOff(NOW.getTime() + 5_400_000, NOW.getTime(), false);
    expect(text).toContain('21:30');
    expect(text).toContain('in 1h 30m');
    expect(text).toContain('asks first');
    expect(text).toContain('/power cancel');
    expect(formatScheduledOff(NOW.getTime() + 60_000, NOW.getTime(), true)).toContain(
      'even if the machine is busy',
    );
  });

  it('decides a scheduled shutdown: forced never asks, unforced asks only when busy', () => {
    const busy = reading(true, BUSY_WATTS);
    expect(decideScheduledOff(busy, false)).toEqual(decideOff(busy, false));
    expect(decideScheduledOff(busy, true)).toEqual({ kind: 'proceed', plan: { kind: 'graceful' } });
    fc.assert(
      fc.property(fc.double({ min: 0, max: 3000, noNaN: true }), fc.boolean(), (watts, closed) => {
        const r = reading(closed, watts);
        expect(decideScheduledOff(r, true).kind).toBe('proceed');
        const unforced = decideScheduledOff(r, false);
        expect(unforced).toEqual(decideOff(r, false));
      }),
    );
  });

  it('recognises only /power with a command boundary', () => {
    expect(parsePowerCommand('/power', NOW).ok).toBe(true);
    expect(parsePowerCommand('  /POWER  on ', NOW).ok).toBe(true);
    expect(parsePowerCommand('/power\tstatus', NOW).ok).toBe(true);
    expect(parsePowerCommand('/powerfoo', NOW).ok).toBe(false);
    expect(parsePowerCommand('say /power', NOW).ok).toBe(false);
    expect(parsePowerCommand('', NOW).ok).toBe(false);
  });

  it('accepts only messages that begin with /power at a boundary (property)', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        if (parsePowerCommand(text, NOW).ok) {
          expect(/^\/power(?:\s|$)/i.test(text.trim())).toBe(true);
        }
      }),
    );
  });
});

describe('decideOff', () => {
  it('leaves an already-off plug alone, whatever the force flag', () => {
    expect(decideOff(reading(false, 0), false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'already-off' },
    });
    expect(decideOff(reading(false, 0), true)).toEqual({
      kind: 'proceed',
      plan: { kind: 'already-off' },
    });
  });

  it('opens the relay on standby without confirmation, even with force', () => {
    expect(decideOff(reading(true, 2.5), false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'open-relay' },
    });
    expect(decideOff(reading(true, 2.5), true)).toEqual({
      kind: 'proceed',
      plan: { kind: 'open-relay' },
    });
  });

  it('shuts a running machine down gracefully below the busy threshold', () => {
    expect(decideOff(reading(true, 237), false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'graceful' },
    });
    expect(decideOff(reading(true, BUSY_WATTS - 0.1), false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'graceful' },
    });
  });

  it('asks before shutting down a high-draw machine', () => {
    expect(decideOff(reading(true, BUSY_WATTS), false)).toEqual({
      kind: 'confirm',
      reason: 'high-draw',
      watts: BUSY_WATTS,
    });
    expect(decideOff(reading(true, 950), false)).toEqual({
      kind: 'confirm',
      reason: 'high-draw',
      watts: 950,
    });
  });

  it('always asks before a hard cut on a running machine', () => {
    expect(decideOff(reading(true, 237), true)).toEqual({
      kind: 'confirm',
      reason: 'hard-cut',
      watts: 237,
    });
    expect(decideOff(reading(true, 950), true)).toEqual({
      kind: 'confirm',
      reason: 'hard-cut',
      watts: 950,
    });
  });

  it('never cuts or shuts down a high-draw machine without confirmation (property)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: BUSY_WATTS, max: 2300, noNaN: true }),
        fc.boolean(),
        (watts, force) => {
          const decision = decideOff(reading(true, watts), force);
          expect(decision.kind).toBe('confirm');
          if (decision.kind === 'confirm') {
            expect(decision.reason).toBe(force ? 'hard-cut' : 'high-draw');
            expect(decision.watts).toBe(watts);
          }
        },
      ),
    );
  });

  it('proceeds gracefully for any running draw strictly below BUSY_WATTS without force (property)', () => {
    fc.assert(
      fc.property(fc.double({ min: OFF_BELOW_WATTS, max: BUSY_WATTS - 0.01, noNaN: true }), (w) => {
        expect(decideOff(reading(true, w), false)).toEqual({
          kind: 'proceed',
          plan: { kind: 'graceful' },
        });
      }),
    );
  });
});

describe('PowerToken', () => {
  it('parses 8 to 32 url-safe characters', () => {
    expect(makePowerToken('abcdefgh')).toEqual({ ok: true, value: 'abcdefgh' });
    expect(makePowerToken('a'.repeat(32)).ok).toBe(true);
    expect(makePowerToken('a'.repeat(33))).toEqual({
      ok: false,
      error: { kind: 'invalid-token' },
    });
    expect(makePowerToken('short')).toEqual({ ok: false, error: { kind: 'invalid-token' } });
    expect(makePowerToken('bad token')).toEqual({ ok: false, error: { kind: 'invalid-token' } });
  });

  it('powerTokenFrom mints a token and throws on an invalid one', () => {
    expect(powerTokenFrom('a1b2c3d4e5f6g7h8')).toBe('a1b2c3d4e5f6g7h8');
    expect(() => powerTokenFrom('short')).toThrow('Invalid PowerToken: short');
  });
});

describe('confirmation buttons', () => {
  const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'.split('');
  const token = fc
    .array(fc.constantFrom(...TOKEN_CHARS), { minLength: 8, maxLength: 32 })
    .map((chars) => powerTokenFrom(chars.join('')));
  const press: fc.Arbitrary<PowerPress> = fc
    .tuple(fc.constantFrom('confirm' as const, 'cancel' as const), token)
    .map(([kind, value]) => ({ kind, token: value }));

  it('names the action and token', () => {
    expect(POWER_CALLBACK_PREFIX).toBe('power:');
    const short = powerTokenFrom('a1b2c3d4');
    expect(powerCallbackData({ kind: 'confirm', token: short })).toBe('power:confirm:a1b2c3d4');
    expect(powerCallbackData({ kind: 'cancel', token: short })).toBe('power:cancel:a1b2c3d4');
  });

  it('comes back as it was sent and fits in 64 bytes (property)', () => {
    fc.assert(
      fc.property(press, (sent) => {
        const data = powerCallbackData(sent);
        expect(parsePowerPress(data)).toEqual(sent);
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      }),
    );
  });

  it.each([
    '',
    'stop:confirm:abcdefgh',
    'POWER:confirm:abcdefgh',
    'power:confirm',
    'power:confirm:short',
    'power:confirm:abcdefghijklmnopqrstuvwxyz1234567',
    'power:confirm:abcdefgh!',
    'power:unknown:abcdefgh',
    'power:confirm:abcdefgh:extra',
    'power:confirm:abc defgh',
  ])('rejects %j', (data) => {
    expect(parsePowerPress(data)).toBeNull();
  });

  it('accepts tokens at both length bounds', () => {
    expect(parsePowerPress('power:confirm:abcdefgh')).toEqual({
      kind: 'confirm',
      token: powerTokenFrom('abcdefgh'),
    });
    const longest = powerTokenFrom('a'.repeat(32));
    expect(parsePowerPress(`power:cancel:${longest}`)).toEqual({
      kind: 'cancel',
      token: longest,
    });
  });

  it('powerCallbackData is the inverse of every accepted press (property)', () => {
    fc.assert(
      fc.property(fc.string(), (data) => {
        const parsed = parsePowerPress(data);
        if (parsed !== null) expect(powerCallbackData(parsed)).toBe(data);
      }),
    );
  });
});

describe('messages', () => {
  it('formats a status line with the ping result', () => {
    expect(formatStatusMessage(reading(true, 237), true)).toBe(
      'Workstation: 237.0 W (1.03 A @ 230 V) — running (ping: reachable)',
    );
    expect(formatStatusMessage(reading(true, 237), false)).toBe(
      'Workstation: 237.0 W (1.03 A @ 230 V) — running (ping: unreachable)',
    );
  });

  it('explains why a confirmation is needed', () => {
    expect(formatConfirmPrompt('high-draw', 950)).toBe(
      'Workstation is drawing 950 W (GPUs may be busy). Shut it down anyway?',
    );
    expect(formatConfirmPrompt('hard-cut', 237.4)).toBe(
      'Workstation is running (237 W). Force-cutting the relay causes hard power loss. Cut power now?',
    );
  });

  it('formats a boot result with and without ping', () => {
    const running = reading(true, 240);
    expect(formatBootResult({ kind: 'booted', reading: running, pingable: true })).toBe(
      'Drawing 240 W; answering ping.',
    );
    expect(formatBootResult({ kind: 'booted', reading: running, pingable: false })).toBe(
      'Drawing 240 W; not answering ping yet (still booting).',
    );
    expect(
      formatBootResult({ kind: 'timed-out', reading: reading(true, 4), waitSeconds: 120 }),
    ).toBe('Powered but still at 4.0 W (under 10 W) after 120s: check the machine.');
  });

  it('formats a shutdown result', () => {
    expect(formatShutdownResult({ kind: 'off', reading: reading(true, 2.5) })).toBe(
      'Shut down cleanly (2.5 W standby); relay opened.',
    );
    expect(formatShutdownResult({ kind: 'relay-opened' })).toBe(
      'Workstation was in standby; relay opened.',
    );
    expect(formatShutdownResult({ kind: 'hard-cut' })).toBe('Relay opened (hard power loss).');
    expect(formatShutdownResult({ kind: 'already-de-energised', reading: reading(false, 0) })).toBe(
      'Workstation relay was already opened (de-energised).',
    );
    expect(
      formatShutdownResult({
        kind: 'timed-out',
        reading: reading(true, 240),
        waitSeconds: 180,
      }),
    ).toBe('Still drawing 240 W after 180s; left the relay closed. Use force cut if it is hung.');
    expect(
      formatShutdownResult({
        kind: 'timed-out',
        reading: reading(true, 240),
        waitSeconds: 180,
        sshError: 'connection reset',
      }),
    ).toBe(
      'Still drawing 240 W after 180s; left the relay closed. Use force cut if it is hung. (SSH poweroff failed: connection reset)',
    );
  });
});
