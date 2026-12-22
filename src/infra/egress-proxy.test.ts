import { mkdtemp, rm } from 'node:fs/promises';
import { type AddressInfo, type Server, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EgressProxy, startEgressProxy } from './egress-proxy.js';

const PUBLIC = '93.184.215.14';

/** Answers every connection with what it received first, so a test sees what went upstream. */
function echoServer(): Promise<Server> {
  const server = createServer((socket) => {
    socket.once('data', (data) => socket.end(`upstream got: ${data.toString()}`));
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe('startEgressProxy', () => {
  let dir: string;
  let upstream: Server;
  let proxy: EgressProxy;
  const dialled = vi.fn();
  const names: Record<string, readonly string[]> = {
    'example.com': [PUBLIC],
    'mixed.example': ['10.0.0.1', PUBLIC],
    'rebind.example': ['127.0.0.1'],
    'lan.example': ['203.98.1.2'],
  };

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    dialled.mockClear();
    dir = await mkdtemp(join(tmpdir(), 'egress-'));
    upstream = await echoServer();
    proxy = await startEgressProxy(join(dir, 's'), {
      resolve: async (host) => {
        const addresses = names[host] ?? (/^[\d.]+$/.test(host) ? [host] : undefined);
        if (addresses === undefined) throw new Error('ENOTFOUND');
        return addresses;
      },
      localNetworks: () => [{ address: '203.98.1.1', prefix: 24 }],
      connect: (address, port) => {
        dialled(address, port);
        return connect({ host: '127.0.0.1', port: (upstream.address() as AddressInfo).port });
      },
    });
  });

  afterEach(async () => {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true });
    vi.restoreAllMocks();
  });

  /** Send `first`; after the proxy's first answer send `then`; resolve with everything received. */
  const talk = (first: string, then?: string): Promise<string> =>
    new Promise((resolve, reject) => {
      let received = '';
      const client = connect(join(dir, 's'), () => client.write(first));
      client.on('data', (data) => {
        if (received === '' && then !== undefined) client.write(then);
        received += data.toString();
      });
      client.on('close', () => resolve(received));
      client.on('error', reject);
    });

  it('tunnels to the address it checked', async () => {
    const answer = await talk('CONNECT example.com:443 HTTP/1.1\r\n\r\n', 'client hello');
    expect(answer).toContain('200 Connection Established');
    expect(answer).toContain('upstream got: client hello');
    expect(dialled).toHaveBeenCalledExactlyOnceWith(PUBLIC, 443);
  });

  it('forwards a plain request in origin form, body included', async () => {
    const answer = await talk(
      'POST http://example.com/x HTTP/1.1\r\nHost: example.com\r\nContent-Length: 2\r\n\r\nhi',
    );
    expect(answer).toMatch(/upstream got: POST \/x HTTP\/1.1/);
    expect(dialled).toHaveBeenCalledExactlyOnceWith(PUBLIC, 80);
  });

  it('dials the public address of a name that also has a private one', async () => {
    await talk('CONNECT mixed.example:443 HTTP/1.1\r\n\r\n', 'x');
    expect(dialled).toHaveBeenCalledExactlyOnceWith(PUBLIC, 443);
  });

  it.each([
    ['a name that resolves to loopback', 'rebind.example:443', '403'],
    ['an address on a network of this host', 'lan.example:443', '403'],
    ['a private address', '192.168.0.1:80', '403'],
    ['a port that is not for the web', 'example.com:6381', '400'],
    ['a name that does not resolve', 'nowhere.example:443', '502'],
  ])('refuses %s without dialling', async (_, target, status) => {
    expect(await talk(`CONNECT ${target} HTTP/1.1\r\n\r\n`)).toContain(`HTTP/1.1 ${status}`);
    expect(dialled).not.toHaveBeenCalled();
  });

  it('drops a client whose request head never ends', async () => {
    expect(await talk('x'.repeat(40_000)).catch(() => '')).toBe('');
    expect(dialled).not.toHaveBeenCalled();
  });
});
