import { describe, expect, it } from 'vitest';
import { parseEgressRequest } from './egress-request.js';

describe('parseEgressRequest', () => {
  it('reads a tunnel, IPv6 included', () => {
    expect(parseEgressRequest('CONNECT example.com:443 HTTP/1.1\r\nHost: x')).toEqual({
      ok: true,
      value: { host: 'example.com', port: 443, forward: { kind: 'tunnel' } },
    });
    expect(parseEgressRequest('CONNECT [::1]:443 HTTP/1.1')).toMatchObject({
      value: { host: '::1' },
    });
  });

  it('rewrites a plain request for its origin, with the Host the URL names', () => {
    const head = [
      'GET http://example.com/a?b=1 HTTP/1.1',
      'Host: internal.lan',
      'Proxy-Authorization: Basic x',
      'Connection: keep-alive',
      'Accept: */*',
    ].join('\r\n');
    expect(parseEgressRequest(head)).toEqual({
      ok: true,
      value: {
        host: 'example.com',
        port: 80,
        forward: {
          kind: 'http',
          head: 'GET /a?b=1 HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\nConnection: close\r\n\r\n',
        },
      },
    });
  });

  it('sees through disguised IPv4 notations, so the address check gets the real one', () => {
    for (const disguised of ['2130706433', '0x7f.1', '017700000001', '127.1'])
      expect(parseEgressRequest(`CONNECT ${disguised}:443 HTTP/1.1`)).toMatchObject({
        value: { host: '127.0.0.1' },
      });
  });

  it.each([
    'CONNECT example.com:22 HTTP/1.1',
    'CONNECT 127.0.0.1:6381 HTTP/1.1',
    'GET http://example.com:8080/ HTTP/1.1',
    'GET /relative HTTP/1.1',
    'GET ftp://example.com/ HTTP/1.1',
    'GET http://example.com/ HTTP/1.1 extra',
    'CONNECT  HTTP/1.1',
    'EHLO example.com',
    '',
  ])('refuses %j', (head) => {
    expect(parseEgressRequest(head).ok).toBe(false);
  });
});
