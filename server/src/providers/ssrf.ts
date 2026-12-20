import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIPv4, isIPv6 } from 'node:net';

import { ErrorCode } from '@shared/errors';

import { ProviderError } from './errors';

export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export type ProviderDnsResolver = (hostname: string) => Promise<readonly DnsAddress[]>;

export interface SsrfPolicy {
  readonly allowPrivate: boolean;
  /** Hostnames are matched case-insensitively; IP entries are matched after normalization. */
  readonly hostAllowlist: ReadonlySet<string>;
  readonly ipAllowlist: ReadonlySet<string>;
}

export interface SsrfPolicyOptions {
  allowPrivate?: boolean;
  allowlist?: string | readonly string[];
}

function subnet(list: BlockList, address: string, prefix: number, family: 'ipv4' | 'ipv6'): void {
  list.addSubnet(address, prefix, family);
}

function rules(entries: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']>): BlockList {
  const list = new BlockList();
  for (const [address, prefix, family] of entries) subnet(list, address, prefix, family);
  return list;
}

// Link-local, unspecified, multicast, and reserved destinations are never
// valid provider targets, even when private local providers are enabled.
const ALWAYS_BLOCKED = rules([
  ['0.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
  ['fd00:ec2::254', 128, 'ipv6'],
]);

// Loopback is included here because ALLOW_PRIVATE_PROVIDER_HOSTS=true is the
// local-llama.cpp compatibility mode. Setting it to false disables loopback,
// RFC1918, unique-local, CGNAT, and benchmarking destinations as well.
const PRIVATE_BLOCKED = rules([
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fec0::', 10, 'ipv6'],
]);

const DEFAULT_RESOLVER: ProviderDnsResolver = async (hostname) => {
  const addresses = await dnsLookup(hostname, { all: true, verbatim: true });
  return addresses.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

function parseAllowlist(value: string | readonly string[] | undefined): string[] {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function normalizeHostname(hostname: string): string {
  const unwrapped =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return unwrapped.replace(/\.$/, '').toLowerCase();
}

function parseIpv6(address: string): number[] | null {
  if (!isIPv6(address) || address.includes('%')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string, allowIpv4: boolean): number[] | null => {
    if (part === '') return [];
    const pieces = part.split(':');
    const groups: number[] = [];
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index];
      if (piece === undefined || piece.length === 0) return null;
      if (allowIpv4 && index === pieces.length - 1 && piece.includes('.')) {
        if (!isIPv4(piece)) return null;
        const octets = piece.split('.').map(Number);
        groups.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0));
        groups.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
        groups.push(Number.parseInt(piece, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0] ?? '', halves.length === 1);
  const right = parseGroups(halves[1] ?? '', true);
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function ipv4FromGroups(high: number, low: number): string {
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
}

/** Normalize IPv4-mapped and IPv4-compatible IPv6 so IPv4 rules cannot be bypassed. */
function normalizeAddress(address: string): DnsAddress | null {
  const unwrapped = normalizeHostname(address);
  if (isIPv4(unwrapped)) return { address: unwrapped, family: 4 };
  const groups = parseIpv6(unwrapped);
  if (groups === null) return null;
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const compatible =
    groups.slice(0, 6).every((group) => group === 0) &&
    (groups[6] !== 0 || groups[7] !== 0) &&
    (groups[6] !== 0 || groups[7] !== 1);
  if (mapped || compatible) {
    return {
      address: ipv4FromGroups(groups[6] ?? 0, groups[7] ?? 0),
      family: 4,
    };
  }
  return { address: unwrapped, family: 6 };
}

function blocked(list: BlockList, address: DnsAddress): boolean {
  return list.check(address.address, address.family === 4 ? 'ipv4' : 'ipv6');
}

function assertAddressPolicy(address: DnsAddress, policy: SsrfPolicy, depth = 0): void {
  if (
    blocked(ALWAYS_BLOCKED, address) ||
    (!policy.allowPrivate && blocked(PRIVATE_BLOCKED, address))
  ) {
    throw new ProviderError(ErrorCode.ENDPOINT_NOT_ALLOWED);
  }
  if (depth > 0 || address.family !== 6) return;
  const groups = parseIpv6(address.address);
  if (groups === null) return;

  // Check addresses embedded by transition mechanisms too. This prevents a
  // public-looking 6to4/Teredo prefix from hiding a loopback/private target.
  let embedded: string | null = null;
  if (groups[0] === 0x2002) {
    embedded = ipv4FromGroups(groups[1] ?? 0, groups[2] ?? 0);
  } else if (groups[0] === 0x2001 && groups[1] === 0) {
    const high = (groups[6] ?? 0) ^ 0xffff;
    const low = (groups[7] ?? 0) ^ 0xffff;
    embedded = ipv4FromGroups(high, low);
  }
  if (embedded !== null && isIPv4(embedded)) {
    assertAddressPolicy({ address: embedded, family: 4 }, policy, depth + 1);
  }
}

export function createSsrfPolicy(options: SsrfPolicyOptions = {}): SsrfPolicy {
  const hostAllowlist = new Set<string>();
  const ipAllowlist = new Set<string>();
  for (const raw of parseAllowlist(options.allowlist)) {
    if (raw.includes('://') || raw.includes('/') || raw.includes('@') || /\s/.test(raw)) {
      throw new TypeError('PROVIDER_HOST_ALLOWLIST must contain only comma-separated hosts or IPs');
    }
    const hostname = normalizeHostname(raw);
    const normalized = normalizeAddress(hostname);
    if (normalized !== null) ipAllowlist.add(normalized.address);
    else if (hostname.length > 0) hostAllowlist.add(hostname);
  }
  return {
    allowPrivate: options.allowPrivate ?? true,
    hostAllowlist,
    ipAllowlist,
  };
}

export const DEFAULT_SSRF_POLICY: SsrfPolicy = createSsrfPolicy();

function endpointError(): never {
  throw new ProviderError(ErrorCode.ENDPOINT_NOT_ALLOWED);
}

/**
 * Synchronous config-load/edit validation. DNS is deliberately repeated at
 * request time; a hostname that passes this check is not yet connection proof.
 */
export function validateProviderBaseUrl(
  value: string,
  policy: SsrfPolicy = DEFAULT_SSRF_POLICY,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return endpointError();
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.search !== '' ||
    url.hostname.length === 0
  ) {
    return endpointError();
  }
  const hostname = normalizeHostname(url.hostname);
  if (hostname === 'metadata.google.internal') return endpointError();
  const literal = normalizeAddress(hostname);
  if (literal !== null) assertAddressPolicy(literal, policy);

  const hasAllowlist = policy.hostAllowlist.size > 0 || policy.ipAllowlist.size > 0;
  if (hasAllowlist) {
    const hostnameAllowed = policy.hostAllowlist.has(hostname);
    const literalAllowed = literal !== null && policy.ipAllowlist.has(literal.address);
    if (literal !== null && !hostnameAllowed && !literalAllowed) return endpointError();
    // For a hostname, an IP allowlist is completed after DNS resolution. A
    // hostname-only allowlist can and must be enforced at config load time.
    if (
      literal === null &&
      policy.ipAllowlist.size === 0 &&
      policy.hostAllowlist.size > 0 &&
      !hostnameAllowed
    ) {
      return endpointError();
    }
  }
  return url;
}

/** Resolve, check every answer, apply the allowlist, and return safe pin candidates. */
export async function resolveProviderAddresses(
  value: string | URL,
  policy: SsrfPolicy = DEFAULT_SSRF_POLICY,
  resolver: ProviderDnsResolver = DEFAULT_RESOLVER,
): Promise<readonly DnsAddress[]> {
  const url = validateProviderBaseUrl(value instanceof URL ? value.href : value, policy);
  const hostname = normalizeHostname(url.hostname);
  const literal = normalizeAddress(hostname);
  let addresses: readonly DnsAddress[];
  if (literal !== null) {
    addresses = [literal];
  } else {
    let resolved: readonly DnsAddress[];
    try {
      resolved = await resolver(hostname);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
    }
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
    }
    const normalized: DnsAddress[] = [];
    for (const entry of resolved) {
      const address = normalizeAddress(entry.address);
      if (address === null || (entry.family !== 4 && entry.family !== 6)) {
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
      normalized.push(address);
    }
    addresses = normalized;
  }

  // No connection is made until every answer has passed every address rule.
  for (const address of addresses) assertAddressPolicy(address, policy);

  const hasAllowlist = policy.hostAllowlist.size > 0 || policy.ipAllowlist.size > 0;
  if (hasAllowlist) {
    const hostnameAllowed = policy.hostAllowlist.has(hostname);
    const addressesAllowed =
      addresses.length > 0 && addresses.every((address) => policy.ipAllowlist.has(address.address));
    if (!hostnameAllowed && !addressesAllowed) return endpointError();
  }
  return addresses;
}
