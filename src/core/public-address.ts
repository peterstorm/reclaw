// ─── Public Addresses ─────────────────────────────────────────────────────────
//
// Sandboxed runs may talk to the internet, never to this host or its networks: Redis (no
// password, and a queued chat job runs with full authority), k3s, the router, the desktop.

import { BlockList, isIP } from 'node:net';

type Family = 'ipv4' | 'ipv6';

const FAMILIES: ReadonlyMap<number, Family> = new Map([
  [4, 'ipv4'],
  [6, 'ipv6'],
]);

const familyOf = (address: string): Family | undefined => FAMILIES.get(isIP(address));

function subnets(family: Family, nets: readonly (readonly [string, number])[]): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of nets) list.addSubnet(net, prefix, family);
  return list;
}

const RESERVED_V4 = subnets('ipv4', [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT, and Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]);

/** Only global unicast is public; that alone excludes ::1, fc00::/7, fe80::/10 and mapped IPv4. */
const GLOBAL_V6 = subnets('ipv6', [['2000::', 3]]);
const RESERVED_V6 = subnets('ipv6', [
  ['2001::', 23], // Teredo and other protocol assignments
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 embeds an IPv4 address
  ['3fff::', 20],
]);

/** A network this host is attached to, as `os.networkInterfaces()` reports it. */
export type LocalNetwork = { readonly address: string; readonly prefix: number };

/**
 * Whether `address` is on the public internet and not on one of the host's own networks. The
 * second half matters for IPv6, where the machines at home have global addresses.
 */
export function isPublicAddress(address: string, localNetworks: readonly LocalNetwork[]): boolean {
  const family = familyOf(address);
  if (family === undefined) return false;
  const isReserved =
    family === 'ipv4'
      ? RESERVED_V4.check(address, family)
      : !GLOBAL_V6.check(address, family) || RESERVED_V6.check(address, family);
  if (isReserved) return false;
  const local = localNetworks.filter((net) => familyOf(net.address) === family);
  return !subnets(
    family,
    local.map((net) => [net.address, net.prefix]),
  ).check(address, family);
}
