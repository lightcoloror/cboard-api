'use strict';

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { URL } = require('url');

const DEFAULT_MAX_URL_LENGTH = 2048;
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal'
]);
const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.localhost.localdomain',
  '.local',
  '.internal',
  '.home.arpa'
];
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

function stripBracketsAndZone(value) {
  let host = String(value || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIndex = host.indexOf('%');
  if (zoneIndex !== -1) {
    host = host.slice(0, zoneIndex);
  }
  return host.replace(/\.+$/, '');
}

function parseIpv4Octets(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPrivateOrReservedIpv4Octets(octets) {
  if (!octets || octets.length !== 4) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6Groups(ip) {
  let normalized = stripBracketsAndZone(ip);
  if (!normalized) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4Part = normalized.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const parseGroups = segment => {
    if (!segment) return [];
    const parts = segment.split(':');
    const values = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      values.push(parseInt(part, 16));
    }
    return values;
  };

  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(ip) {
  const groups = expandIpv6Groups(ip);
  if (!groups) return true;

  const isAllZeroPrefix = groups.slice(0, 6).every(g => g === 0);
  const isAllZeroFirstFive = groups.slice(0, 5).every(g => g === 0);

  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped) and ::0:0/96 (IPv4-compatible)
  if (
    (isAllZeroFirstFive && groups[5] === 0xffff) ||
    (isAllZeroPrefix && (groups[6] !== 0 || groups[7] !== 0))
  ) {
    const octets = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff
    ];
    return isPrivateOrReservedIpv4Octets(octets);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    const octets = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff
    ];
    return isPrivateOrReservedIpv4Octets(octets);
  }

  const first = groups[0];
  // fc00::/7 (Unique Local Address fc00:: - fdff::)
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local) and fec0::/10 (deprecated site-local)
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((first & 0xff00) === 0xff00) return true;
  // 100::/64 (Discard-only)
  if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true;
  }
  // 2001:db8::/32 (Documentation)
  if (first === 0x2001 && groups[1] === 0x0db8) return true;

  return false;
}

function isPrivateOrReservedIp(address) {
  const cleaned = stripBracketsAndZone(address);
  if (!cleaned) return true;
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4Octets(parseIpv4Octets(cleaned));
  }
  if (ipVersion === 6) {
    return isPrivateOrReservedIpv6(cleaned);
  }
  return false;
}

function isLoopbackIp(address) {
  const cleaned = stripBracketsAndZone(address);
  if (!cleaned) return false;
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(cleaned);
    return Boolean(octets && octets[0] === 127);
  }
  if (ipVersion === 6) {
    const groups = expandIpv6Groups(cleaned);
    if (!groups) return false;
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return true;
    if (
      groups.slice(0, 5).every(g => g === 0) &&
      groups[5] === 0xffff &&
      ((groups[6] >> 8) & 0xff) === 127
    ) {
      return true;
    }
  }
  return false;
}

function isLoopbackHostname(hostname) {
  const cleaned = stripBracketsAndZone(hostname);
  if (!cleaned) return false;
  return LOOPBACK_HOSTNAMES.has(cleaned) || isLoopbackIp(cleaned);
}

function isPrivateOrReservedHostname(hostname) {
  const cleaned = stripBracketsAndZone(hostname);
  if (!cleaned) return true;
  if (BLOCKED_HOSTNAMES.has(cleaned)) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some(suffix => cleaned.endsWith(suffix))) {
    return true;
  }
  if (net.isIP(cleaned)) {
    return isPrivateOrReservedIp(cleaned);
  }
  // Reject non-standard numeric IPv4 encodings that bypass naive checks (e.g. 2130706433 or 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(cleaned)) {
    return true;
  }
  return false;
}

function matchesHostAllowlist(hostname, { allowedHosts, allowedHostSuffixes } = {}) {
  const cleaned = stripBracketsAndZone(hostname);
  if (allowedHosts) {
    const hostSet =
      allowedHosts instanceof Set
        ? allowedHosts
        : new Set(Array.from(allowedHosts, item => stripBracketsAndZone(item)));
    if (!hostSet.has(cleaned)) return false;
  }
  if (allowedHostSuffixes) {
    const suffixes = Array.from(allowedHostSuffixes, item =>
      stripBracketsAndZone(item)
    ).filter(Boolean);
    const matched = suffixes.some(
      suffix => cleaned === suffix || cleaned.endsWith(`.${suffix}`)
    );
    if (!matched) return false;
  }
  return true;
}

function validateOutboundUrl(rawUrl, options = {}) {
  const {
    allowHttp = false,
    allowLoopback = false,
    allowPrivate = false,
    disallowPort = false,
    allowedHosts = null,
    allowedHostSuffixes = null,
    maxLength = DEFAULT_MAX_URL_LENGTH
  } = options;

  const text = String(rawUrl || '').trim();
  if (
    !text ||
    text.length > maxLength ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(text);
  } catch (_) {
    return null;
  }

  const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtocols.includes(parsed.protocol)) return null;
  if (parsed.username || parsed.password) return null;
  if (disallowPort && parsed.port) return null;

  const hostname = stripBracketsAndZone(parsed.hostname);
  if (!hostname) return null;

  if (!allowPrivate) {
    const loopbackAllowed = allowLoopback && isLoopbackHostname(hostname);
    if (!loopbackAllowed && isPrivateOrReservedHostname(hostname)) {
      return null;
    }
  }

  if (
    (allowedHosts || allowedHostSuffixes) &&
    !matchesHostAllowlist(hostname, { allowedHosts, allowedHostSuffixes })
  ) {
    return null;
  }

  return parsed;
}

function createOutboundUrlBlockedError(message = 'Outbound request destination is not allowed') {
  const error = new Error(message);
  error.code = 'OUTBOUND_URL_BLOCKED';
  error.status = 502;
  return error;
}

function createSafeDnsLookup(lookupImpl = dns.lookup, { allowLoopback = false } = {}) {
  return function safeDnsLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const normalizedHost = stripBracketsAndZone(hostname);
    if (
      !normalizedHost ||
      (!(allowLoopback && isLoopbackHostname(normalizedHost)) &&
        isPrivateOrReservedHostname(normalizedHost))
    ) {
      return process.nextTick(() => cb(createOutboundUrlBlockedError()));
    }

    const wantAll = Boolean(opts && opts.all);
    const lookupOptions = {
      ...(opts && typeof opts === 'object' ? opts : {}),
      all: true
    };
    return lookupImpl(hostname, lookupOptions, (error, addresses) => {
      if (error) return cb(error);
      const list = Array.isArray(addresses) ? addresses : [];
      if (!list.length) {
        return cb(createOutboundUrlBlockedError());
      }
      for (const entry of list) {
        const ip = typeof entry === 'string' ? entry : entry && entry.address;
        const loopbackOk = allowLoopback && isLoopbackIp(ip);
        if (!ip || (!loopbackOk && isPrivateOrReservedIp(ip))) {
          return cb(createOutboundUrlBlockedError());
        }
      }
      if (wantAll) {
        return cb(null, list);
      }
      const first = list[0];
      return cb(null, first.address, first.family);
    });
  };
}

function createSafeHttpAgents({ lookup = dns.lookup, allowLoopback = false } = {}) {
  const safeLookup = createSafeDnsLookup(lookup, { allowLoopback });
  return {
    httpAgent: new http.Agent({ lookup: safeLookup }),
    httpsAgent: new https.Agent({ lookup: safeLookup })
  };
}

function isRedirectStatus(status) {
  const code = Number(status);
  return Number.isInteger(code) && code >= 300 && code < 400;
}

const defaultSafeAgents = createSafeHttpAgents();

module.exports = {
  DEFAULT_MAX_URL_LENGTH,
  createOutboundUrlBlockedError,
  createSafeDnsLookup,
  createSafeHttpAgents,
  defaultSafeAgents,
  isLoopbackHostname,
  isLoopbackIp,
  isPrivateOrReservedHostname,
  isPrivateOrReservedIp,
  isRedirectStatus,
  matchesHostAllowlist,
  stripBracketsAndZone,
  validateOutboundUrl
};
