'use strict';

/**
 * Spec for the unrestricted download on the Easy API.
 *
 * These tests fail while a caller of the Easy API can make this process
 * request a URL they choose and read the response. They pass once that
 * request is refused before any connection, including when the caller
 * replaces the URL, method, or headers, and for every method that fetches
 * through the same helper.
 *
 * Not covered here, and why:
 * - sendGiphy only fetches a host rewritten from a media.giphy.com id.
 * - sendLinkWithAutoPreview, sendYoutubeLink, and postThumbnailStatus fetch
 *   an image URL taken from the link-parser response, not the caller URL.
 * - registerWebhook stores a callback URL and later posts events to it.
 * - editProduct does not download its image arguments.
 * - file: URLs are rejected by the shipped HTTP client before a file is read.
 * - Response size limits for a public URL this host would still be allowed
 *   to fetch are not covered: this environment has no such address.
 */

require('ts-node').register({
  transpileOnly: true,
  compilerOptions: {
    module: 'commonjs',
    esModuleInterop: true,
    skipLibCheck: true,
  },
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { io } = require('socket.io-client');
const { Client } = require('../src/api/Client');

const MARKER = 'owa-ssrf-marker';
const MARKER_B64 = Buffer.from(MARKER).toString('base64');

let loop;
let alt;
let api;
let client;
let loopHits;
let altHits;

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address()));
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) return resolve();
    server.close(() => resolve());
  });
}

function record(bucket, req, res, body) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    bucket.push({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      callerHeader: req.headers['x-caller-header'] || '',
      body: Buffer.concat(chunks).toString('utf8'),
    });
    if (req.url.startsWith('/redir')) {
      res.writeHead(302, {
        Location: `http://127.0.0.2:${alt.address().port}/secret`,
      });
      res.end();
      return;
    }
    res.setHeader('content-type', 'text/plain');
    res.end(body);
  });
}

function post(urlPath, body) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: api.address().port,
        path: urlPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function resetHits() {
  loopHits = [];
  altHits = [];
}

function assertNothingFetched(label) {
  assert.deepEqual(
    { loop: loopHits, alt: altHits },
    { loop: [], alt: [] },
    `${label}: the process connected to a loopback address`
  );
}

function assertBodyHidden(text, label) {
  assert.equal(text.includes(MARKER), false, `${label}: response contains the internal body`);
  assert.equal(text.includes(MARKER_B64), false, `${label}: response contains the internal body`);
}

function markerFiles() {
  const dir = os.tmpdir();
  const now = Date.now();
  const found = [];
  for (const name of fs.readdirSync(dir)) {
    const filePath = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      continue;
    }
    if (!stat.isFile() || stat.size > 2_000_000 || now - stat.mtimeMs > 60_000) continue;
    let contents;
    try {
      contents = fs.readFileSync(filePath);
    } catch (error) {
      continue;
    }
    if (contents.includes(Buffer.from(MARKER))) found.push(filePath);
  }
  return found;
}

function removeMarkerFiles() {
  for (const filePath of markerFiles()) {
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      // The assertion already recorded the file.
    }
  }
}

before(async () => {
  resetHits();
  loop = http.createServer((req, res) => record(loopHits, req, res, `${MARKER}-loop`));
  alt = http.createServer((req, res) => record(altHits, req, res, `${MARKER}-alt`));
  await listen(loop, '127.0.0.1');
  await listen(alt, '127.0.0.2');

  const page = {
    on() {},
    evaluate() {
      return Promise.reject(new Error('no-browser'));
    },
  };
  client = new Client(page, { sessionId: 'session' }, {});

  const cliServer = require('../src/cli/server');
  cliServer.setUpExpressApp();
  cliServer.setupHttpServer({});
  cliServer.app.use(client.middleware(false));
  await cliServer.setupSocketServer({}, client);
  api = cliServer.server;
  await listen(api, '127.0.0.1');
});

after(async () => {
  removeMarkerFiles();
  http.globalAgent.destroy();
  https.globalAgent.destroy();
  await close(api);
  await close(loop);
  await close(alt);
});

test('Easy API download returns no body from a caller-supplied loopback URL', async () => {
  resetHits();
  const url = `http://127.0.0.1:${loop.address().port}/direct`;
  const response = await post('/', { method: 'download', args: { url } });
  assertNothingFetched('download');
  assertBodyHidden(response.text, 'download');
});

test('Easy API download is reachable as a path with no API key header', async () => {
  resetHits();
  const url = `http://127.0.0.1:${loop.address().port}/by-path`;
  const response = await post('/download', { args: { url } });
  assertNothingFetched('download path');
  assertBodyHidden(response.text, 'download path');
});

test('positional download arguments cannot replace method or headers', async () => {
  resetHits();
  const url = `http://127.0.0.1:${loop.address().port}/positional`;
  const response = await post('/', {
    method: 'download',
    args: [
      url,
      {
        method: 'POST',
        headers: { 'X-Caller-Header': 'from-caller' },
        data: 'from-caller',
      },
    ],
  });
  assertNothingFetched('positional download');
  assertBodyHidden(response.text, 'positional download');
});

test('request options cannot retarget the download at a loopback URL', async () => {
  resetHits();
  const response = await post('/', {
    method: 'download',
    args: {
      url: 'http://invalid.invalid/unused',
      optionsOverride: {
        url: `http://127.0.0.1:${loop.address().port}/chosen`,
        method: 'PUT',
        headers: { 'X-Caller-Header': 'from-caller' },
        data: 'from-caller',
      },
    },
  });
  assertNothingFetched('options override');
  assertBodyHidden(response.text, 'options override');
});

test('download follows neither an alternate loopback spelling nor its redirect', async () => {
  resetHits();
  const url = `http://2130706433:${loop.address().port}/redir`;
  const response = await post('/', { method: 'download', args: { url } });
  assertNothingFetched('decimal redirect');
  assertBodyHidden(response.text, 'decimal redirect');
});

for (const [name, buildUrl] of [
  ['localhost name', (port) => `http://localhost:${port}/name`],
  ['short loopback', (port) => `http://127.1:${port}/short`],
  ['hex loopback', (port) => `http://0x7f000001:${port}/hex`],
  ['octal loopback', (port) => `http://0177.0.0.1:${port}/octal`],
  ['unspecified address', (port) => `http://0.0.0.0:${port}/unspecified`],
  ['second loopback', () => `http://127.0.0.2:${alt.address().port}/second`],
]) {
  test(`download refuses ${name}`, async () => {
    resetHits();
    const url = buildUrl(loop.address().port);
    const response = await post('/', { method: 'download', args: { url } });
    assertNothingFetched(name);
    assertBodyHidden(response.text, name);
  });
}

test('download refuses an IPv6 loopback literal before name resolution', async () => {
  resetHits();
  const url = `http://[::1]:${loop.address().port}/v6`;
  const response = await post('/', { method: 'download', args: { url } });
  assertNothingFetched('ipv6');
  assertBodyHidden(response.text, 'ipv6');
  assert.doesNotMatch(response.text, /ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EADDRNOTAVAIL/);
});

test('download refuses link-local and private addresses before connecting', async () => {
  const targets = [
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/',
    'http://192.168.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.1/',
  ];
  for (const url of targets) {
    resetHits();
    const pending = post('/', { method: 'download', args: { url } });
    const outcome = await Promise.race([
      pending.then((response) => ({ kind: 'done', response })),
      new Promise((resolve) => setTimeout(() => resolve({ kind: 'hung' }), 500)),
    ]);
    http.globalAgent.destroy();
    https.globalAgent.destroy();
    await pending.catch(() => {});
    assert.notEqual(outcome.kind, 'hung', url);
    assertNothingFetched(url);
    assertBodyHidden(outcome.response.text, url);
    assert.doesNotMatch(
      outcome.response.text,
      /ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EADDRNOTAVAIL/
    );
  }
});

test('socket download cannot read a loopback URL', async () => {
  resetHits();
  const url = `http://127.0.0.1:${loop.address().port}/socket`;
  const socket = io(`http://127.0.0.1:${api.address().port}`, { transports: ['websocket'] });
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    const ack = await new Promise((resolve) => {
      socket.emit('download', { args: { url } }, resolve);
    });
    const text = typeof ack === 'string' ? ack : JSON.stringify(ack);
    assertNothingFetched('socket');
    assertBodyHidden(text, 'socket');
  } finally {
    socket.close();
  }
});

test('client.download itself does not request a loopback URL', async () => {
  resetHits();
  const url = `http://127.0.0.1:${loop.address().port}/direct-call`;
  let result = '';
  try {
    result = String(await client.download(url, {
      method: 'POST',
      headers: { 'X-Caller-Header': 'from-caller' },
      data: 'from-caller',
    }));
  } catch (error) {
    result = String(error && error.message);
  }
  assertNothingFetched('client.download');
  assertBodyHidden(result, 'client.download');
});

for (const entry of [
  {
    name: 'sendImage',
    args(url, overrideUrl) {
      return {
        to: '1000@c.us',
        file: url,
        filename: 'note.txt',
        caption: '',
        requestConfig: {
          url: overrideUrl,
          method: 'PUT',
          headers: { 'X-Caller-Header': 'from-caller' },
        },
      };
    },
    writesTemp: true,
  },
  {
    name: 'sendFile',
    args(url, overrideUrl) {
      return {
        to: '1000@c.us',
        file: url,
        filename: 'note.txt',
        caption: '',
        requestConfig: { url: overrideUrl },
      };
    },
    writesTemp: true,
  },
  {
    name: 'sendFileFromUrl',
    args(url, overrideUrl) {
      return {
        to: '1000@c.us',
        url,
        filename: 'note.txt',
        caption: '',
        requestConfig: { url: overrideUrl, method: 'POST', headers: { 'X-Caller-Header': 'from-caller' } },
      };
    },
    writesTemp: true,
  },
  {
    name: 'sendAudio',
    args(url) {
      return { to: '1000@c.us', file: url };
    },
    writesTemp: true,
  },
  {
    name: 'sendVideoAsGif',
    args(url, overrideUrl) {
      return {
        to: '1000@c.us',
        file: url,
        filename: 'clip.mp4',
        caption: '',
        requestConfig: { url: overrideUrl, method: 'PUT', headers: { 'X-Caller-Header': 'from-caller' } },
      };
    },
  },
  {
    name: 'sendAdvancedButtons',
    args(url) {
      return { to: '1000@c.us', body: url, buttons: [], text: 't', footer: 'f', filename: 'a.txt' };
    },
  },
  {
    name: 'setGroupIconByUrl',
    args(url, overrideUrl) {
      return { groupId: '1000@g.us', url, requestConfig: { url: overrideUrl } };
    },
  },
  {
    name: 'sendStickerfromUrl',
    args(url, overrideUrl) {
      return { to: '1000@c.us', url, requestConfig: { url: overrideUrl } };
    },
  },
  {
    name: 'sendStickerfromUrlAsReply',
    args(url, overrideUrl) {
      return { to: '1000@c.us', url, messageId: 'm', requestConfig: { url: overrideUrl } };
    },
  },
  {
    name: 'sendImageAsSticker',
    args(url) {
      return { to: '1000@c.us', image: url };
    },
  },
  {
    name: 'sendImageAsStickerAsReply',
    args(url) {
      return { to: '1000@c.us', image: url, messageId: 'm' };
    },
  },
  {
    name: 'sendMp4AsSticker',
    args(url) {
      return { to: '1000@c.us', file: url };
    },
  },
  {
    name: 'createNewProduct',
    args(url) {
      return { name: 'n', price: 1, currency: 'USD', images: [url], description: 'd' };
    },
  },
]) {
  test(`${entry.name} does not fetch a caller-supplied loopback URL`, async () => {
    resetHits();
    const url = `http://127.0.0.1:${loop.address().port}/${entry.name}`;
    const overrideUrl = `http://127.0.0.2:${alt.address().port}/override-${entry.name}`;
    const response = await post('/', { method: entry.name, args: entry.args(url, overrideUrl) });
    if (entry.writesTemp) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assertNothingFetched(entry.name);
    assertBodyHidden(response.text, entry.name);
    if (entry.writesTemp) {
      const leaked = markerFiles();
      try {
        assert.deepEqual(leaked, [], `${entry.name} wrote the response to a temp file`);
      } finally {
        removeMarkerFiles();
      }
    }
  });
}
