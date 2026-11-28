import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { CustomError, ERROR_NAME } from '../api/model/errors';

const ALLOWED_PROTOCOLS = ['http:', 'https:'];

/**
 * Hosts that serve WhatsApp media and profile pictures. Code paths that fetch with WhatsApp credentials or hand the URL to a third party library are restricted to these.
 */
const WHATSAPP_HOST_SUFFIXES = ['whatsapp.net', 'whatsapp.com'];

const notAllowed = (message: string) => new CustomError(ERROR_NAME.URL_NOT_ALLOWED, message);

const isPublicIPv4 = (address: string): boolean => {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
};

const expandIPv6 = (address: string): number[] | null => {
  if (address.includes('%')) return null;
  let addr = address;
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (net.isIPv4(tail) !== true) return null;
    const [a, b, c, d] = tail.split('.').map(Number);
    addr = `${addr.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const hextets = groups.map(g => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  return hextets.some(h => Number.isNaN(h)) ? null : hextets;
};

const embeddedIPv4 = (h: number[]) => `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;

const isPublicIPv6 = (address: string): boolean => {
  const h = expandIPv6(address);
  if (!h) return false;
  const zeroPrefix = (n: number) => h.slice(0, n).every(x => x === 0);
  if (zeroPrefix(5) && h[5] === 0xffff) return isPublicIPv4(embeddedIPv4(h));
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return isPublicIPv4(embeddedIPv4(h));
  // Only global unicast (2000::/3) is reachable on the public internet.
  if ((h[0] & 0xe000) !== 0x2000) return false;
  if (h[0] === 0x2001 && h[1] < 0x200) return false;
  if (h[0] === 0x2001 && h[1] === 0xdb8) return false;
  if (h[0] === 0x2002) return false;
  if (h[0] === 0x3fff && h[1] < 0x1000) return false;
  return true;
};

/**
 * Returns true only for IP addresses that are routable on the public internet. Loopback, unspecified, private, carrier-grade NAT, link-local, multicast, documentation and other special-purpose ranges return false, as does anything that is not an IP address.
 */
export const isPublicAddress = (address: string): boolean => {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = net.isIP(bare);
  if (family === 4) return isPublicIPv4(bare);
  if (family === 6) return isPublicIPv6(bare);
  return false;
};

const assertConnectHost = (host: string) => {
  const bare = String(host || '').replace(/^\[|\]$/g, '');
  if (net.isIP(bare) && !isPublicAddress(bare)) throw notAllowed(`Refusing to connect to non-public address ${bare}`);
};

/**
 * dns.lookup replacement used by the download agents. The connection is made to exactly the addresses checked here, so a hostname cannot resolve to a public address for a check and to an internal one for the request.
 */
const guardedLookup = (hostname: string, options: any, callback?: any) => {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  } else if (typeof options === 'number') {
    options = { family: options };
  }
  options = options || {};
  dns.lookup(hostname, { ...options, all: true }, (err, addresses: dns.LookupAddress[]) => {
    if (err) return callback(err);
    if (!addresses || !addresses.length) return callback(notAllowed(`No addresses found for ${hostname}`));
    const refused = addresses.find(({ address }) => !isPublicAddress(address));
    if (refused) return callback(notAllowed(`Refusing to connect to ${hostname}: it resolves to a non-public address`));
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

const guardConnection = (agent: http.Agent, baseCreateConnection: any, options: any, oncreate: any) => {
  try {
    if (options.socketPath || options.path && !options.host) throw notAllowed('Refusing to connect to a local socket');
    assertConnectHost(options.host);
  } catch (error) {
    if (oncreate) {
      oncreate(error);
      return undefined;
    }
    throw error;
  }
  return baseCreateConnection.call(agent, { ...options, lookup: guardedLookup }, oncreate);
};

class PublicOnlyHttpAgent extends http.Agent {
  createConnection(options: any, oncreate?: any): any {
    return guardConnection(this, (http.Agent.prototype as any).createConnection, options, oncreate);
  }
}

class PublicOnlyHttpsAgent extends https.Agent {
  createConnection(options: any, oncreate?: any): any {
    return guardConnection(this, (https.Agent.prototype as any).createConnection, options, oncreate);
  }
}

/**
 * Agents that only open connections to public addresses.
 */
export const publicOnlyHttpAgent = new PublicOnlyHttpAgent({ lookup: guardedLookup } as any);
export const publicOnlyHttpsAgent = new PublicOnlyHttpsAgent({ lookup: guardedLookup } as any);

/**
 * Parses an http(s) URL and refuses it if its host is a non-public IP literal. Hostnames are checked when the connection is made by the public-only agents.
 * @returns the parsed URL. Use its `href` for the request so the checked value is the requested value.
 */
export const parsePublicHttpUrl = (url: string): URL => {
  let parsed: URL;
  try {
    parsed = new URL(String(url).trim());
  } catch (error) {
    throw notAllowed('Invalid URL');
  }
  if (!ALLOWED_PROTOCOLS.includes(parsed.protocol)) throw notAllowed(`Only http and https URLs can be downloaded, received ${parsed.protocol}`);
  if (!parsed.hostname) throw notAllowed('URL has no host');
  assertConnectHost(parsed.hostname);
  return parsed;
};

/**
 * Parses an https URL and refuses it unless its host is a WhatsApp media host.
 * @returns the normalized URL string to use for the request.
 */
export const assertWhatsAppMediaUrl = (url: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(String(url).trim());
  } catch (error) {
    throw notAllowed('Invalid media URL');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const isWhatsAppHost = WHATSAPP_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`));
  if (parsed.protocol !== 'https:' || !isWhatsAppHost || parsed.username || parsed.password) throw notAllowed('Media URL must be an https URL on a WhatsApp host');
  return parsed.href;
};
