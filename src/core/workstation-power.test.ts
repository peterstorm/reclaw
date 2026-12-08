import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  OFF_BELOW_WATTS,
  type PlugReading,
  digestAuthorization,
  machineState,
  parseDigestChallenge,
  parsePlugReading,
  planOff,
  planOn,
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
