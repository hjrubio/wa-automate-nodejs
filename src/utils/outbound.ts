import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { AxiosRequestConfig } from 'axios';
import { CustomError, ERROR_NAME } from '../api/model/errors';

/**
 * @internal
 * Operator-controlled settings for requests whose URL comes from an API caller.
 */
export type OutboundPolicy = {
  /**
   * Hosts (`hostname` or `hostname:port`) that may be reached even when they resolve to a non-public address.
   */
  allowedHosts?: string[];
};

const CALLER_OPTION_KEYS = ['auth', 'headers', 'params', 'timeout', 'maxContentLength', 'maxBodyLength'];

const DROPPED_HEADERS = /^(host|content-length|transfer-encoding|connection|keep-alive|upgrade|te|trailer|proxy-.*)$/i;

const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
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
];

const BLOCKED_V6: [string, number][] = [
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

function v6ToGroups(ip: string): number[] | null {
  let addr = ip.split('%')[0].toLowerCase();
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = v4ToInt(tail);
    if (v4 === null) return null;
    addr = `${addr.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[] = head;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 0) return null;
    groups = [...head, ...new Array(fill).fill('0'), ...rest];
  }
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(parseInt(group, 16));
  }
  return out;
}

function v4InRange(value: number, base: string, bits: number): boolean {
  const size = Math.pow(2, 32 - bits);
  return Math.floor(value / size) === Math.floor(v4ToInt(base) / size);
}

function v6InRange(groups: number[], base: string, bits: number): boolean {
  const baseGroups = v6ToGroups(base);
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const take = Math.min(bits, 16);
    const mask = (0xffff << (16 - take)) & 0xffff;
    if ((groups[i] & mask) !== (baseGroups[i] & mask)) return false;
  }
  return true;
}

/**
 * @internal
 * Returns true only for globally routable unicast addresses.
 */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const value = v4ToInt(ip);
    return value !== null && !BLOCKED_V4.some(([base, bits]) => v4InRange(value, base, bits));
  }
  if (family === 6) {
    const groups = v6ToGroups(ip);
    if (!groups) return false;
    const embedsV4 =
      (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) ||
      (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0));
    if (embedsV4) return isPublicAddress(`${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`);
    return !BLOCKED_V6.some(([base, bits]) => v6InRange(groups, base, bits));
  }
  return false;
}

function normalizeHost(host: string): string {
  return String(host || '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

function isAllowedHost(policy: OutboundPolicy | undefined, host: string, port: string | number): boolean {
  const configured: unknown = policy?.allowedHosts;
  const allowed = typeof configured === 'string' ? configured.split(',') : configured;
  if (!Array.isArray(allowed) || !allowed.length) return false;
  const h = normalizeHost(host);
  return allowed.some(entry => {
    if (typeof entry !== 'string') return false;
    const e = entry.trim().toLowerCase();
    if (net.isIP(e) === 6) return normalizeHost(e) === h;
    const m = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d+))?$/.exec(e);
    return !!m && normalizeHost(m[1]) === h && (!m[2] || m[2] === String(port));
  });
}

function blocked(target: string): CustomError {
  return new CustomError(ERROR_NAME.BLOCKED_URL, `Refusing to connect to ${target}: only public addresses, or hosts listed in allowedOutboundHosts, can be requested`);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;

function publicOnlyLookup(hostname: string, options: any, callback?: LookupCallback): void {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
  const host = normalizeHost(hostname);
  const literal = net.isIP(host);
  const resolve = (cb: (err: NodeJS.ErrnoException | null, addresses?: dns.LookupAddress[]) => void) =>
    literal ? cb(null, [{ address: host, family: literal }]) : dns.lookup(host, { ...opts, all: true }, cb);
  resolve((err, addresses) => {
    if (err) return callback(err);
    if (!addresses || !addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(blocked(hostname));
    }
    if (opts.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

function guardAgent<T extends http.Agent>(agent: T, policy: OutboundPolicy | undefined): T {
  const a = agent as any;
  const createConnection = a.createConnection;
  a.createConnection = function (options: any, callback: (err: Error | null, socket?: net.Socket) => void) {
    const host = options.host || options.hostname;
    const port = options.port || a.defaultPort;
    if (options.socketPath || !host) {
      callback(blocked('a local socket'));
      return undefined;
    }
    if (isAllowedHost(policy, host, port)) {
      return createConnection.call(this, { ...options, lookup: dns.lookup }, callback);
    }
    const literal = normalizeHost(host);
    if (net.isIP(literal) && !isPublicAddress(literal)) {
      callback(blocked(literal));
      return undefined;
    }
    return createConnection.call(this, { ...options, lookup: publicOnlyLookup }, callback);
  };
  return agent;
}

/**
 * @internal
 * Throws unless `url` is an http(s) URL whose host is not a non-public address literal. Hostnames are checked again on every connection.
 */
export function assertOutboundUrl(url: string, policy?: OutboundPolicy): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch (error) {
    throw new CustomError(ERROR_NAME.BLOCKED_URL, `Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CustomError(ERROR_NAME.BLOCKED_URL, `Unsupported URL scheme: ${parsed.protocol}`);
  }
  const host = normalizeHost(parsed.hostname);
  const port = parsed.port || (parsed.protocol === 'https:' ? 443 : 80);
  if (!isAllowedHost(policy, host, port) && (host === 'localhost' || host.endsWith('.localhost') || (net.isIP(host) && !isPublicAddress(host)))) {
    throw blocked(host);
  }
  return parsed;
}

/**
 * @internal
 * Keeps only the caller axios options that cannot change where or how a request is sent.
 */
export function sanitizeRequestConfig(config: any): AxiosRequestConfig {
  const out: AxiosRequestConfig = {};
  if (!config || typeof config !== 'object') return out;
  for (const key of CALLER_OPTION_KEYS) {
    if (config[key] !== undefined) out[key] = config[key];
  }
  if (out.headers !== undefined) {
    const headers = {};
    if (out.headers && typeof out.headers === 'object' && !Array.isArray(out.headers)) {
      Object.keys(out.headers).forEach(name => {
        const value = out.headers[name];
        if (!DROPPED_HEADERS.test(name) && ['string', 'number', 'boolean'].includes(typeof value)) headers[name] = value;
      });
    }
    out.headers = headers;
  }
  if (out.auth !== undefined && !(out.auth && typeof out.auth.username === 'string' && typeof out.auth.password === 'string')) delete out.auth;
  if (out.params !== undefined && (!out.params || typeof out.params !== 'object')) delete out.params;
  ['timeout', 'maxContentLength', 'maxBodyLength'].forEach(key => {
    if (out[key] !== undefined && typeof out[key] !== 'number') delete out[key];
  });
  return out;
}

/**
 * @internal
 * Builds the axios config for a request to a caller-supplied URL. Only the sanitized caller options are kept, and every connection, including redirects, may only reach public addresses or hosts in `policy.allowedHosts`.
 */
export function outboundRequestConfig(url: string, callerConfig: any, policy: OutboundPolicy | undefined, request: AxiosRequestConfig): AxiosRequestConfig {
  const target = assertOutboundUrl(url, policy);
  const caller = sanitizeRequestConfig(callerConfig);
  return {
    ...caller,
    ...request,
    headers: {
      ...((request.headers as any) || {}),
      ...((caller.headers as any) || {}),
    },
    url: target.href,
    baseURL: undefined,
    proxy: false,
    socketPath: undefined,
    transport: undefined,
    httpAgent: guardAgent(new http.Agent(), policy),
    httpsAgent: guardAgent(new https.Agent(), policy),
  } as AxiosRequestConfig;
}
