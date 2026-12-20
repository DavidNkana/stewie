const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 3;

function ipv4ToWords(value) {
  const octets = value.split('.').map(Number);
  if (octets.length !== 4 || octets.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  return [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
}

function ipv6Words(value) {
  let address = String(value || '').toLowerCase().split('%')[0];
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    const ipv4 = ipv4ToWords(address.slice(lastColon + 1));
    if (!ipv4) return null;
    address = `${address.slice(0, lastColon)}:${ipv4[0].toString(16)}:${ipv4[1].toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const zeroCount = 8 - left.length - right.length;
  if (zeroCount < 0 || (halves.length === 1 && zeroCount !== 0)) return null;
  const words = [...left, ...Array(zeroCount).fill('0'), ...right].map(part => Number.parseInt(part || '0', 16));
  return words.length === 8 && words.every(word => Number.isInteger(word) && word >= 0 && word <= 0xffff) ? words : null;
}

/** Blocks non-public IPv4/IPv6 targets, including mapped IPv4 and special-use ranges. */
function isPrivateAddress(address) {
  const value = String(address || '').replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(value);
  if (family === 4) {
    const [a, b, c] = value.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 88 && c === 99) || (b === 0 && c === 2)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (family === 6) {
    const words = ipv6Words(value);
    if (!words) return true;
    const mapped = words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff;
    if (mapped) {
      const ipv4 = [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.');
      return isPrivateAddress(ipv4);
    }
    const first = words[0];
    // Global unicast is 2000::/3. This excludes unspecified, loopback,
    // link-local, unique-local, multicast, and reserved ranges by default.
    if (first < 0x2000 || first >= 0x4000) return true;
    if (first === 0x2001 && (words[1] === 0x0db8 || words[1] <= 0x01ff)) return true;
    return false;
  }
  return true;
}

function safeUrlLabel(url) {
  const copy = new URL(url.toString());
  copy.username = '';
  copy.password = '';
  copy.search = '';
  copy.hash = '';
  return `${copy.origin}${copy.pathname}`;
}

async function resolvePublicTarget(rawUrl, lookupImpl = dns.lookup) {
  let url;
  try {
    url = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl));
  } catch {
    throw new Error('not a valid url');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('only http and https are allowed');
  if (url.username || url.password) throw new Error('credentials in urls are not allowed');
  url.hash = '';

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(hostname);
  let records;
  if (literalFamily) {
    records = [{ address: hostname, family: literalFamily }];
  } else {
    records = await lookupImpl(hostname, { all: true, verbatim: true });
  }
  if (!records?.length) throw new Error('host did not resolve');
  if (records.some(record => isPrivateAddress(record.address))) throw new Error('refusing to fetch a non-public address');
  return { url, hostname, address: records[0].address, family: records[0].family };
}

/** Resolves and validates every redirect target. The request itself is pinned to the validated IP. */
async function fetchPublicBuffer(rawUrl, options = {}) {
  const lookupImpl = options.lookupImpl || dns.lookup;
  const requestImpl = options.requestImpl || requestPinned;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes || MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  let target = await resolvePublicTarget(rawUrl, lookupImpl);

  for (let redirects = 0; ; redirects++) {
    const response = await requestImpl(target, {
      timeoutMs,
      maxBytes,
      headers: options.headers || {
        'user-agent': 'Mozilla/5.0 (compatible; StewieBot/1.0; +https://github.com/DavidNkana/stewie)',
        accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8'
      }
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.location) throw new Error('redirect has no location');
      if (redirects >= maxRedirects) throw new Error('too many redirects');
      target = await resolvePublicTarget(new URL(response.location, target.url), lookupImpl);
      continue;
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`fetch returned ${response.status}`);
    if (response.buffer.length > maxBytes) throw new Error('response too large');
    return {
      url: safeUrlLabel(target.url),
      contentType: response.headers['content-type'] || '',
      buffer: response.buffer,
      status: response.status
    };
  }
}

function requestPinned(target, options = {}) {
  const transport = target.url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    let bytes = 0;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const request = transport.request({
      protocol: target.url.protocol,
      hostname: target.hostname,
      port: target.url.port || undefined,
      path: `${target.url.pathname}${target.url.search}`,
      method: 'GET',
      headers: options.headers,
      servername: net.isIP(target.hostname) ? undefined : target.hostname,
      lookup: (_hostname, lookupOptions, callback) => {
        if (lookupOptions?.all) return callback(null, [{ address: target.address, family: target.family }]);
        return callback(null, target.address, target.family);
      }
    }, response => {
      const status = Number(response.statusCode || 0);
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.resume();
        return finish(null, { status, location, headers: response.headers, buffer: Buffer.alloc(0) });
      }
      const length = Number(response.headers['content-length'] || 0);
      if (length > options.maxBytes) {
        response.destroy();
        return finish(new Error('response too large'));
      }
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > options.maxBytes) {
          response.destroy(new Error('response too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(null, { status, headers: response.headers, buffer: Buffer.concat(chunks) }));
      response.on('error', error => finish(error));
    });
    const timer = setTimeout(() => request.destroy(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' })), options.timeoutMs);
    request.on('error', error => finish(error));
    request.end();
  });
}

/** Resolves a public URL for callers that only need validation. */
async function assertPublicUrl(rawUrl, lookupImpl = dns.lookup) {
  return (await resolvePublicTarget(rawUrl, lookupImpl)).url;
}

/** Removes markup and collapses whitespace so the model gets readable text. */
function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTitle(html) {
  const match = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? htmlToText(match[1]).slice(0, 200) : null;
}

async function fetchUrl(rawUrl, options = {}) {
  const fetched = await fetchPublicBuffer(rawUrl, { ...options, maxBytes: options.maxBytes || MAX_BYTES });
  if (fetched.contentType.includes('application/pdf')) {
    return { url: fetched.url, contentType: fetched.contentType, note: 'PDF content: use read_pdf with this url' };
  }
  const html = fetched.buffer.toString('utf8');
  return {
    url: fetched.url,
    contentType: fetched.contentType,
    title: extractTitle(html),
    text: htmlToText(html).slice(0, options.maxChars || 6000)
  };
}

module.exports = { fetchUrl, fetchPublicBuffer, htmlToText, extractTitle, isPrivateAddress, assertPublicUrl, resolvePublicTarget, MAX_BYTES };
