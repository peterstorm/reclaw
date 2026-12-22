import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isPublicAddress } from './public-address.js';

const HOME = [
  { address: '192.168.0.28', prefix: 24 },
  { address: '2a02:aa7:1:2::28', prefix: 64 },
  { address: '80.62.1.9', prefix: 32 },
];

describe('isPublicAddress', () => {
  it.each(['1.1.1.1', '93.184.215.14', '172.32.0.1', '2606:4700:4700::1111'])(
    'lets %s through',
    (address) => {
      expect(isPublicAddress(address, HOME)).toBe(true);
    },
  );

  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '10.42.0.1',
    '172.17.0.1',
    '192.168.0.1',
    '169.254.169.254',
    '100.100.1.1',
    '255.255.255.255',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'fd00::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    'localhost',
    '',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address, [])).toBe(false);
  });

  it.each(['2a02:aa7:1:2::99', '80.62.1.9'])(
    'refuses %s, a global address on a network of this host',
    (address) => {
      expect(isPublicAddress(address, HOME)).toBe(false);
      expect(isPublicAddress(address, [])).toBe(true);
    },
  );

  it('refuses every loopback and RFC 1918 address (property)', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    const prefix = fc.oneof(
      fc.tuple(fc.constantFrom(10, 127), octet),
      fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 })),
      fc.constant([192, 168] as const),
    );
    fc.assert(
      fc.property(prefix, octet, octet, ([a, b], c, d) => {
        expect(isPublicAddress(`${a}.${b}.${c}.${d}`, [])).toBe(false);
        expect(isPublicAddress(`::ffff:${a}.${b}.${c}.${d}`, [])).toBe(false);
      }),
    );
  });
});
