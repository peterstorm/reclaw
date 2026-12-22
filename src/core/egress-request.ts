// ─── Egress Requests ──────────────────────────────────────────────────────────
//
// The two forms an HTTP client sends its proxy: `CONNECT host:443` for https, and an absolute
// URL (`GET http://host/path`) for plain http. Parsed from the raw request head.

import { type Result, err, ok } from './types.js';

/** Web ports only: no mail, SSH or database ports through the web proxy. */
const WEB_PORTS: ReadonlySet<number> = new Set([80, 443]);

export type EgressRequest = {
  readonly host: string;
  readonly port: number;
  /** A tunnel relays bytes untouched; plain http starts with this rewritten head. */
  readonly forward: { readonly kind: 'tunnel' } | { readonly kind: 'http'; readonly head: string };
};

/** Headers for the proxy itself, and those the rewritten head sets. */
const REPLACED_HEADER = /^(proxy-[a-z-]+|connection|host)\s*:/i;

/** `head` is everything up to, not including, the blank line. */
export function parseEgressRequest(head: string): Result<EgressRequest, string> {
  const [requestLine = '', ...headers] = head.split('\r\n');
  const [method, target, version, ...extra] = requestLine.split(' ');
  if (!method || !target || !version?.startsWith('HTTP/1.') || extra.length > 0)
    return err('malformed request line');

  const isTunnel = method === 'CONNECT';
  if (!isTunnel && !target.startsWith('http://')) return err('only http and CONNECT are proxied');
  const url = URL.parse(isTunnel ? `https://${target}` : target);
  if (url === null || url.hostname === '') return err('malformed target');

  // URL drops a scheme's default port.
  const port = url.port === '' ? (isTunnel ? 443 : 80) : Number(url.port);
  if (!WEB_PORTS.has(port)) return err(`port ${port} is not a web port`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isTunnel) return ok({ host, port, forward: { kind: 'tunnel' } });

  // One request per connection: a second one could name another host unchecked.
  const forwarded = [
    `${method} ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    ...headers.filter((header) => !REPLACED_HEADER.test(header)),
    'Connection: close',
  ];
  return ok({ host, port, forward: { kind: 'http', head: `${forwarded.join('\r\n')}\r\n\r\n` } });
}
