/**
 * The only way out of a sandboxed run: an HTTP proxy on a unix socket that connects to public web
 * addresses and refuses everything else.
 *
 * The name is resolved here, once, and the connection goes to the address that was checked, so a
 * name that answers differently the second time (DNS rebinding) gains nothing.
 */

import { lookup } from 'node:dns/promises';
import { type Server, type Socket, connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { type EgressRequest, parseEgressRequest } from '../core/egress-request.js';
import { errorMessage } from '../core/error-message.js';
import { type LocalNetwork, isPublicAddress } from '../core/public-address.js';

const HEAD_END = Buffer.from('\r\n\r\n');
const MAX_HEAD_BYTES = 32 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;

/** The network calls the proxy makes, replaced in tests. */
export type EgressNetwork = {
  readonly resolve: (host: string) => Promise<readonly string[]>;
  readonly localNetworks: () => readonly LocalNetwork[];
  readonly connect: (address: string, port: number) => Socket;
};

function hostNetworks(): readonly LocalNetwork[] {
  return Object.values(networkInterfaces()).flatMap((addresses) =>
    (addresses ?? []).flatMap(({ address, cidr }) => {
      const prefix = Number(cidr?.split('/')[1]);
      return Number.isInteger(prefix) ? [{ address, prefix }] : [];
    }),
  );
}

const HOST_NETWORK: EgressNetwork = {
  resolve: async (host) => (await lookup(host, { all: true })).map(({ address }) => address),
  localNetworks: hostNetworks,
  connect: (address, port) => connect({ host: address, port }),
};

export type EgressProxy = { readonly close: () => Promise<void> };

/** Read up to the blank line that ends a request head; what follows it is `rest`. */
function readHead(
  client: Socket,
): Promise<{ readonly head: string; readonly rest: Buffer } | null> {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    const finish = (result: { head: string; rest: Buffer } | null) => {
      client.off('data', onData);
      client.off('close', onClose);
      client.pause();
      resolve(result);
    };
    const onClose = () => finish(null);
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf(HEAD_END);
      if (end !== -1) {
        finish({
          head: received.subarray(0, end).toString('latin1'),
          rest: received.subarray(end + HEAD_END.length),
        });
      } else if (received.length > MAX_HEAD_BYTES) finish(null);
    };
    client.on('data', onData);
    client.on('close', onClose);
  });
}

function refuse(client: Socket, status: string, reason: string): void {
  client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n${reason}\n`);
}

function relay(client: Socket, upstream: Socket, request: EgressRequest, rest: Buffer): void {
  let connected = false;
  upstream.setTimeout(CONNECT_TIMEOUT_MS, () => {
    if (!connected) upstream.destroy(new Error('connect timed out'));
  });
  upstream.on('connect', () => {
    connected = true;
    if (request.forward.kind === 'tunnel')
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    else upstream.write(request.forward.head, 'latin1');
    if (rest.length > 0) upstream.write(rest);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.on('error', (e) => {
    if (connected) client.destroy();
    else refuse(client, '502 Bad Gateway', errorMessage(e));
  });
  upstream.on('close', () => connected && client.end());
  client.on('close', () => upstream.destroy());
}

async function serve(client: Socket, network: EgressNetwork): Promise<void> {
  const received = await readHead(client);
  if (received === null) {
    client.destroy();
    return;
  }
  const request = parseEgressRequest(received.head);
  if (!request.ok) {
    refuse(client, '400 Bad Request', request.error);
    return;
  }
  const { host, port } = request.value;
  let addresses: readonly string[];
  try {
    addresses = await network.resolve(host);
  } catch (e) {
    refuse(client, '502 Bad Gateway', errorMessage(e));
    return;
  }
  const localNetworks = network.localNetworks();
  const address = addresses.find((candidate) => isPublicAddress(candidate, localNetworks));
  if (address === undefined) {
    console.warn(`[egress] refused ${host}:${port}: not a public address`);
    refuse(client, '403 Forbidden', `${host} is not a public address`);
    return;
  }
  if (client.destroyed) return;
  relay(client, network.connect(address, port), request.value, received.rest);
}

export async function startEgressProxy(
  socketPath: string,
  network: EgressNetwork = HOST_NETWORK,
): Promise<EgressProxy> {
  const clients = new Set<Socket>();
  const server: Server = createServer((client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    // A client that hangs up mid-request is ordinary; without a listener it would crash the service.
    client.on('error', () => client.destroy());
    void serve(client, network).catch((e) => {
      console.error('[egress] request failed:', errorMessage(e));
      client.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const client of clients) client.destroy();
      }),
  };
}
