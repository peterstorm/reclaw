import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BUSY_WATTS,
  OFF_BELOW_WATTS,
  POWER_CALLBACK_PREFIX,
  POWER_USAGE,
  type PlugReading,
  type PowerCommand,
  type PowerPress,
  decideOff,
  digestAuthorization,
  formatBootResult,
  formatConfirmPrompt,
  formatShutdownResult,
  formatStatusMessage,
  isPowerCommand,
  machineState,
  parseDigestChallenge,
  parsePlugReading,
  parsePowerCommand,
  parsePowerPress,
  planOff,
  planOn,
  powerCallbackData,
} from './workstation-power.js';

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
  it('standby just de-energises, even with force', () => {
    expect(planOff(reading(true, 2.5), true).kind).toBe('graceful');
  });
});

describe('digest auth (RFC 7616 §3.9.1, SHA-256)', () => {
  it('matches the RFC test vector', () => {
    const challenge = parseDigestChallenge(
      'Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=SHA-256, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"',
    );
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) return;
    const header = digestAuthorization(
      challenge.value,
      { user: 'Mufasa', password: 'Circle of Life' },
      'GET',
      '/dir/index.html',
      'f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ',
    );
    expect(header).toContain(
      'response="753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1"',
    );
  });
  it('refuses a non-digest or non-SHA-256 challenge', () => {
    expect(parseDigestChallenge('Basic realm="x"').ok).toBe(false);
    expect(parseDigestChallenge('Digest realm="x", nonce="n", algorithm=MD5').ok).toBe(false);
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
  ])('parses %j', (text, command) => {
    expect(parsePowerCommand(text)).toEqual({ ok: true, value: command });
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
  ])('rejects %j with the usage line', (text) => {
    expect(parsePowerCommand(text)).toEqual({ ok: false, error: POWER_USAGE });
  });

  it('recognises only /power with a command boundary', () => {
    expect(isPowerCommand('/power')).toBe(true);
    expect(isPowerCommand('  /POWER  on ')).toBe(true);
    expect(isPowerCommand('/power\tstatus')).toBe(true);
    expect(isPowerCommand('/powerfoo')).toBe(false);
    expect(isPowerCommand('say /power')).toBe(false);
    expect(isPowerCommand('')).toBe(false);
  });

  it('accepts only inputs that isPowerCommand recognises (property)', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        if (parsePowerCommand(text).ok) expect(isPowerCommand(text)).toBe(true);
      }),
    );
  });
});

describe('decideOff', () => {
  it('leaves an already-off plug alone, whatever the flags', () => {
    expect(decideOff(reading(false, 0), false, false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'already-off' },
    });
    expect(decideOff(reading(false, 0), true, true)).toEqual({
      kind: 'proceed',
      plan: { kind: 'already-off' },
    });
  });

  it('de-energises standby without confirmation, even with force', () => {
    expect(decideOff(reading(true, 2.5), false, false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'graceful' },
    });
    expect(decideOff(reading(true, 2.5), true, false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'graceful' },
    });
  });

  it('shuts a running machine down gracefully below the busy threshold', () => {
    expect(decideOff(reading(true, 237), false, false)).toEqual({
      kind: 'proceed',
      plan: { kind: 'graceful' },
    });
  });

  it('asks before shutting down a high-draw machine', () => {
    expect(decideOff(reading(true, BUSY_WATTS), false, false)).toEqual({
      kind: 'confirm',
      reason: 'high-draw',
      watts: BUSY_WATTS,
    });
    expect(decideOff(reading(true, 950), false, false)).toEqual({
      kind: 'confirm',
      reason: 'high-draw',
      watts: 950,
    });
    expect(decideOff(reading(true, 950), false, true)).toEqual({
      kind: 'proceed',
      plan: { kind: 'graceful' },
    });
  });

  it('asks before a hard cut unless it is confirmed', () => {
    expect(decideOff(reading(true, 237), true, false)).toEqual({
      kind: 'confirm',
      reason: 'hard-cut',
      watts: 237,
    });
    expect(decideOff(reading(true, 950), true, false)).toEqual({
      kind: 'confirm',
      reason: 'hard-cut',
      watts: 950,
    });
    expect(decideOff(reading(true, 237), true, true)).toEqual({
      kind: 'proceed',
      plan: { kind: 'hard-cut' },
    });
  });

  it('never cuts or shuts down a high-draw machine without confirmation (property)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: BUSY_WATTS, max: 2300, noNaN: true }),
        fc.boolean(),
        (watts, force) => {
          const decision = decideOff(reading(true, watts), force, false);
          expect(decision.kind).toBe('confirm');
          if (decision.kind === 'confirm') {
            expect(decision.reason).toBe(force ? 'hard-cut' : 'high-draw');
            expect(decision.watts).toBe(watts);
          }
        },
      ),
    );
  });

  it('proceeds exactly with planOff once confirmed (property)', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.double({ min: 0, max: 2300, noNaN: true }),
        fc.boolean(),
        (relayClosed, watts, force) => {
          const r = reading(relayClosed, watts);
          expect(decideOff(r, force, true)).toEqual({
            kind: 'proceed',
            plan: planOff(r, force),
          });
        },
      ),
    );
  });
});

describe('confirmation buttons', () => {
  const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'.split('');
  const token = fc
    .array(fc.constantFrom(...TOKEN_CHARS), { minLength: 8, maxLength: 32 })
    .map((chars) => chars.join(''));
  const press: fc.Arbitrary<PowerPress> = fc
    .tuple(fc.constantFrom('confirm' as const, 'cancel' as const), token)
    .map(([kind, value]) => ({ kind, token: value }));

  it('names the action and token', () => {
    expect(POWER_CALLBACK_PREFIX).toBe('power:');
    expect(powerCallbackData({ kind: 'confirm', token: 'a1b2c3d4' })).toBe(
      'power:confirm:a1b2c3d4',
    );
    expect(powerCallbackData({ kind: 'cancel', token: 'a1b2c3d4' })).toBe('power:cancel:a1b2c3d4');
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
      token: 'abcdefgh',
    });
    const longest = 'a'.repeat(32);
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
    expect(formatBootResult(true, running, true, 120)).toBe('Drawing 240 W; answering ping.');
    expect(formatBootResult(true, running, false, 120)).toBe(
      'Drawing 240 W; not answering ping yet (still booting).',
    );
    expect(formatBootResult(false, reading(true, 4), true, 120)).toBe(
      'Powered but still under 4.0 W after 120s: check the machine.',
    );
  });

  it('formats a shutdown result', () => {
    expect(formatShutdownResult(true, reading(true, 2.5), 180)).toBe(
      'Shut down cleanly (2.5 W standby); relay opened.',
    );
    expect(formatShutdownResult(false, reading(true, 240), 180)).toBe(
      'Still drawing 240 W after 180s; left the relay closed. Use force cut if it is hung.',
    );
  });
});
