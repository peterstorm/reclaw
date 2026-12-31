import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLUG_HOST,
  DEFAULT_SSH_USER,
  DEFAULT_WORKSTATION_HOST,
  createWorkstationPowerPort,
} from './workstation-power.js';

type Reply = Readonly<{
  status: number;
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
}>;

type Call = Readonly<{
  url: string;
  authorization: string | null;
}>;

function scriptedFetch(replies: readonly Reply[]): {
  readonly fetchFn: typeof fetch;
  readonly calls: readonly Call[];
} {
  const queue = [...replies];
  const calls: Call[] = [];
  const fetchFn = Object.assign(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push({ url, authorization });
      const reply = queue.shift();
      if (reply === undefined) throw new Error(`unexpected fetch: ${url}`);
      return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        ...(reply.headers === undefined ? {} : { headers: reply.headers }),
      });
    },
    { preconnect: (): void => {} },
  );
  return { fetchFn, calls };
}

const CHALLENGE = 'Digest realm="shelly", nonce="n1", algorithm=SHA-256, qop="auth"';
const CHALLENGED: Reply = { status: 401, headers: { 'www-authenticate': CHALLENGE } };

const STATUS_BODY = {
  id: 0,
  source: 'init',
  output: true,
  apower: 237,
  voltage: 230,
  current: 1.146,
  aenergy: { total: 65.152, by_minute: [0, 0, 0], minute_ts: 1 },
};

const secrets = async (key: 'shelly_user' | 'shelly_password'): Promise<string> =>
  key === 'shelly_user' ? 'user' : 'hunter2-secret';

describe('createWorkstationPowerPort', () => {
  it('has the homelab defaults', () => {
    expect(DEFAULT_PLUG_HOST).toBe('192.168.0.58');
    expect(DEFAULT_WORKSTATION_HOST).toBe('192.168.0.80');
    expect(DEFAULT_SSH_USER).toBe('peterstorm');
  });

  it('reads the plug with a digest challenge-response', async () => {
    const { fetchFn, calls } = scriptedFetch([CHALLENGED, { status: 200, body: STATUS_BODY }]);
    const port = createWorkstationPowerPort({
      plugHost: '10.0.0.2',
      fetchFn,
      readSecret: secrets,
    });
    expect(await port.readPlug()).toEqual({
      relayClosed: true,
      watts: 237,
      volts: 230,
      amps: 1.146,
      totalWh: 65.152,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      url: 'http://10.0.0.2/rpc/Switch.GetStatus?id=0',
      authorization: null,
    });
    expect(calls[1]?.url).toBe('http://10.0.0.2/rpc/Switch.GetStatus?id=0');
    const authorization = calls[1]?.authorization ?? '';
    expect(authorization).toContain('Digest username="user", realm="shelly", nonce="n1"');
    expect(authorization).toContain('uri="/rpc/Switch.GetStatus?id=0"');
    expect(authorization).toContain('algorithm=SHA-256, qop=auth, nc=00000001');
    expect(authorization).toMatch(/cnonce="[0-9a-f]{32}"/);
    expect(authorization).toMatch(/response="[0-9a-f]{64}"/);
  });

  it('reads both secrets only when a challenge asks for them', async () => {
    const keys: string[] = [];
    const { fetchFn } = scriptedFetch([CHALLENGED, { status: 200, body: STATUS_BODY }]);
    const port = createWorkstationPowerPort({
      plugHost: '10.0.0.2',
      fetchFn,
      readSecret: async (key) => {
        keys.push(key);
        return secrets(key);
      },
    });
    expect(keys).toEqual([]);
    await port.readPlug();
    expect(keys).toEqual(['shelly_user', 'shelly_password']);
  });

  it('refuses a non-challenge reply without asking for secrets', async () => {
    const keys: string[] = [];
    const { fetchFn } = scriptedFetch([{ status: 500 }]);
    const port = createWorkstationPowerPort({
      plugHost: 'plug',
      fetchFn,
      readSecret: async (key) => {
        keys.push(key);
        return secrets(key);
      },
    });
    await expect(port.readPlug()).rejects.toThrow(
      'plug Switch.GetStatus: expected a digest challenge, got HTTP 500',
    );
    expect(keys).toEqual([]);
  });

  it('refuses a challenge header it cannot answer', async () => {
    const { fetchFn } = scriptedFetch([
      { status: 401, headers: { 'www-authenticate': 'Basic realm="shelly"' } },
    ]);
    const port = createWorkstationPowerPort({
      plugHost: 'plug',
      fetchFn,
      readSecret: secrets,
    });
    await expect(port.readPlug()).rejects.toThrow(
      'plug Switch.GetStatus: unsupported auth challenge',
    );
  });

  it('reports a rejected plug login without exposing the credentials', async () => {
    const { fetchFn } = scriptedFetch([CHALLENGED, { status: 401 }]);
    const port = createWorkstationPowerPort({
      plugHost: 'plug',
      fetchFn,
      readSecret: secrets,
    });
    const error = await port.readPlug().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : '';
    expect(message).toBe('plug Switch.GetStatus: HTTP 401 (login rejected)');
    expect(message).not.toContain('hunter2-secret');
  });

  it('reports a malformed Switch.GetStatus payload', async () => {
    const { fetchFn } = scriptedFetch([CHALLENGED, { status: 200, body: { id: 0, output: true } }]);
    const port = createWorkstationPowerPort({
      plugHost: 'plug',
      fetchFn,
      readSecret: secrets,
    });
    await expect(port.readPlug()).rejects.toThrow('plug status unreadable:');
  });

  it.each([true, false])('sets the relay to %s', async (on) => {
    const { fetchFn, calls } = scriptedFetch([CHALLENGED, { status: 200, body: {} }]);
    const port = createWorkstationPowerPort({
      plugHost: 'plug',
      fetchFn,
      readSecret: secrets,
    });
    await port.setRelay(on);
    const expectedUrl = `http://plug/rpc/Switch.Set?id=0&on=${String(on)}`;
    expect(calls[0]?.url).toBe(expectedUrl);
    expect(calls[1]?.url).toBe(expectedUrl);
    expect(calls[1]?.authorization).toContain(`uri="/rpc/Switch.Set?id=0&on=${String(on)}"`);
  });

  it('powers the workstation off over ssh with the configured host and user', async () => {
    const commands: (readonly [string, string, string])[] = [];
    const port = createWorkstationPowerPort({
      workstationHost: '10.0.0.3',
      sshUser: 'alice',
      runSsh: async (host, user, command) => {
        commands.push([host, user, command]);
      },
    });
    await port.sshPoweroff();
    expect(commands).toEqual([['10.0.0.3', 'alice', 'sudo -n systemctl poweroff']]);
  });

  it('lets the caller decide what a dropped ssh connection means', async () => {
    const failure = new Error('ssh exited 255');
    const port = createWorkstationPowerPort({
      runSsh: async () => {
        throw failure;
      },
    });
    await expect(port.sshPoweroff()).rejects.toBe(failure);
  });

  it.each([true, false])('reports pingable as %s', async (answer) => {
    const hosts: string[] = [];
    const port = createWorkstationPowerPort({
      workstationHost: '10.0.0.3',
      runPing: async (host) => {
        hosts.push(host);
        return answer;
      },
    });
    expect(await port.pingable()).toBe(answer);
    expect(hosts).toEqual(['10.0.0.3']);
  });

  it('offers the injected clock and sleep', async () => {
    const waits: number[] = [];
    const port = createWorkstationPowerPort({
      now: () => 1_234_567,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(port.now()).toBe(1_234_567);
    await port.sleep(3_000);
    expect(waits).toEqual([3_000]);
  });
});
