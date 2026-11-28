/**
 * Spec for sticker conversion credential disclosure.
 *
 * These tests fail while stickerServerRequest posts the client config.
 * They pass once a sticker request carries only the media (and any
 * non-secret fields the converter needs) and the client config object is
 * absent from the body, including on the retry after a failed attempt.
 *
 * Run:
 *   node --require ts-node/register/transpile-only --test --test-concurrency=1 test/sticker-config-disclosure.test.ts
 */
import assert from 'assert';
import { EventEmitter } from 'events';
import { createServer, Server } from 'http';
import { Readable } from 'stream';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { test } from 'node:test';
import axios from 'axios';
import { Client } from '../src/api/Client';
import { cli } from '../src/cli/setup';
import { app, server, setUpExpressApp, setupAuthenticationLayer } from '../src/cli/server';

const IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const MP4 = 'data:video/mp4;base64,AAAA';
const CHAT = '12345678901@c.us';
const GROUP = '123456789012345678@g.us';
const MESSAGE = 'true_12345678901@c.us_PLACEHOLDERMSG';

const SECRETS = {
  easyApiKey: 'placeholder-easy-api-key',
  licenseKey: 'placeholder-license-key',
  chatwootToken: 'placeholder-chatwoot-token',
  cloudAccessKeyId: 'placeholder-cloud-access-key-id',
  cloudSecretAccessKey: 'placeholder-cloud-secret-access-key',
  sessionBucketAuth: 'placeholder-session-bucket-auth',
};

const SCRUBBED = {
  devtoolsPass: 'placeholder-devtools-pass',
  proxyPass: 'placeholder-proxy-pass',
  sessionData: 'placeholder-session-data',
  browserWs: 'placeholder-browser-ws',
};

const secretValues = Object.values(SECRETS);

type Captured = { url: string; raw: string; body: any };

function sessionInfo() {
  return {
    WA_VERSION: '2.3000.0',
    PAGE_UA: 'test-agent',
    WA_AUTOMATE_VERSION: '4.76.0',
    BROWSER_VERSION: 'test-browser',
  };
}

function pageStub() {
  return {
    on() {},
    evaluate() {
      return 'true_12345678901@c.us_STICKER';
    },
  };
}

function secretConfig(stickerServerEndpoint?: string) {
  return {
    sessionId: 'session',
    stickerServerEndpoint,
    key: SECRETS.easyApiKey,
    licenseKey: SECRETS.licenseKey,
    chatwootUrl: 'http://127.0.0.1/api/v1/accounts/1/inboxes/1',
    chatwootApiAccessToken: SECRETS.chatwootToken,
    cloudUploadOptions: {
      provider: 'AWS',
      accessKeyId: SECRETS.cloudAccessKeyId,
      secretAccessKey: SECRETS.cloudSecretAccessKey,
      bucket: 'placeholder-bucket',
    },
    sessionDataBucketAuth: SECRETS.sessionBucketAuth,
    devtools: { user: 'placeholder-devtools-user', pass: SCRUBBED.devtoolsPass },
    proxyServerCredentials: { username: 'placeholder-proxy-user', password: SCRUBBED.proxyPass },
    sessionData: SCRUBBED.sessionData,
    browserWSEndpoint: SCRUBBED.browserWs,
    restartOnCrash: () => undefined,
  };
}

function clientWith(config: Record<string, unknown>) {
  return new Client(pageStub() as any, config as any, sessionInfo() as any);
}

function startCaptureServer(opts?: { failFirst?: boolean }) {
  const requests: Captured[] = [];
  let posts = 0;
  const server: Server = createServer((req, res) => {
    if (req.method === 'GET') {
      const png = Buffer.from(IMAGE.split(',')[1], 'base64');
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
      res.end(png);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      requests.push({ url: req.url || '', raw, body });
      posts += 1;
      const fn = (req.url || '').split('/').filter(Boolean).pop();
      if (opts?.failFirst && posts === 1) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'placeholder-upstream-failure' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (fn === 'convertMp4BufferToWebpDataUrl' || fn === 'emoji') {
        res.end(JSON.stringify('data:image/webp;base64,QUJDRA=='));
      } else if (fn === 'convertGroupIcon') {
        res.end(JSON.stringify('data:image/jpeg;base64,QUJDRA=='));
      } else {
        res.end(JSON.stringify({ webpBase64: 'QUJDRA==', metadata: { format: 'webp' } }));
      }
    });
  });
  return new Promise<{ server: Server; requests: Captured[]; url: string }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server, requests, url: `http://127.0.0.1:${port}` });
    });
  });
}

function assertOmitsClientConfig(captured: Captured, media: { field: string; value: string }) {
  assert.equal(typeof captured.body, 'object', 'sticker service received a JSON object');
  assert.equal(captured.body[media.field], media.value, `sticker request dropped ${media.field}`);
  assert.equal(
    Object.prototype.hasOwnProperty.call(captured.body, 'config'),
    false,
    'sticker request included the client config object'
  );
  for (const secret of secretValues) {
    assert.equal(
      captured.raw.includes(secret),
      false,
      `sticker request body contained ${secret}`
    );
  }
  for (const scrubbed of Object.values(SCRUBBED)) {
    assert.equal(captured.raw.includes(scrubbed), false, `sticker request body contained ${scrubbed}`);
  }
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

test('sendImageAsSticker posts no client config to the sticker endpoint', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.sendImageAsSticker(CHAT as any, IMAGE as any);
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/prepareWebp');
    assertOmitsClientConfig(capture.requests[0], { field: 'image', value: IMAGE });
  } finally {
    await close(capture.server);
  }
});

test('sendImageAsStickerAsReply posts no client config', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.sendImageAsStickerAsReply(CHAT as any, IMAGE as any, MESSAGE as any);
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/prepareWebp');
    assertOmitsClientConfig(capture.requests[0], { field: 'image', value: IMAGE });
  } finally {
    await close(capture.server);
  }
});

test('sendMp4AsSticker posts no client config', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.sendMp4AsSticker(CHAT as any, MP4 as any);
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/convertMp4BufferToWebpDataUrl');
    assertOmitsClientConfig(capture.requests[0], { field: 'file', value: MP4 });
  } finally {
    await close(capture.server);
  }
});

test('sendEmoji posts no client config', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.sendEmoji(CHAT as any, 'placeholderemoji');
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/emoji');
    assertOmitsClientConfig(capture.requests[0], { field: 'emojiId', value: 'placeholderemoji' });
  } finally {
    await close(capture.server);
  }
});

test('setGroupIcon posts no client config', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.setGroupIcon(GROUP as any, IMAGE as any);
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/convertGroupIcon');
    assertOmitsClientConfig(capture.requests[0], { field: 'image', value: IMAGE });
  } finally {
    await close(capture.server);
  }
});

test('setGroupIconByUrl fetches the image and still posts no client config', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.setGroupIconByUrl(GROUP as any, `${capture.url}/tiny.png`);
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/convertGroupIcon');
    assert.equal(Object.prototype.hasOwnProperty.call(capture.requests[0].body, 'config'), false);
    assert.ok(String(capture.requests[0].body.image || '').startsWith('data:image/png;base64,'));
    for (const secret of secretValues) {
      assert.equal(capture.requests[0].raw.includes(secret), false, `sticker request body contained ${secret}`);
    }
  } finally {
    await close(capture.server);
  }
});

test('sendImageAsSticker from an image URL posts no client config', async () => {
  const capture = await startCaptureServer();
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.sendImageAsSticker(CHAT as any, `${capture.url}/tiny.png`);
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/prepareWebp');
    assert.equal(Object.prototype.hasOwnProperty.call(capture.requests[0].body, 'config'), false);
    assert.ok(String(capture.requests[0].body.image || '').startsWith('data:image/png;base64,'));
    for (const secret of secretValues) {
      assert.equal(capture.requests[0].raw.includes(secret), false, `sticker request body contained ${secret}`);
    }
  } finally {
    await close(capture.server);
  }
});

test('a failed sticker attempt and its retry both omit the client config', async () => {
  const capture = await startCaptureServer({ failFirst: true });
  try {
    const client = clientWith(secretConfig(capture.url));
    await client.sendImageAsSticker(CHAT as any, IMAGE as any);
    assert.equal(capture.requests.length, 2);
    for (const captured of capture.requests) {
      assert.equal(captured.url, '/prepareWebp');
      assertOmitsClientConfig(captured, { field: 'image', value: IMAGE });
    }
  } finally {
    await close(capture.server);
  }
});

test('default sticker host receives no client config', async () => {
  const https = require('https') as typeof import('https');
  const original = https.request;
  const seen: { hostname?: string; host?: string; path?: string; raw: string }[] = [];
  https.request = function captureRequest(options: any, callback?: (res: any) => void) {
    const chunks: Buffer[] = [];
    const req = new EventEmitter() as any;
    req.destroyed = false;
    req.aborted = false;
    req.setTimeout = () => req;
    req.setHeader = () => {};
    req.removeHeader = () => {};
    req.abort = () => {
      req.destroyed = true;
    };
    req.destroy = () => {
      req.destroyed = true;
    };
    req.write = (data: any, encoding?: any, cb?: any) => {
      if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data, encoding || 'utf8'));
      if (typeof cb === 'function') cb();
      return true;
    };
    req.end = (data?: any, encoding?: any, cb?: any) => {
      if (typeof data === 'function') {
        cb = data;
        data = undefined;
      } else if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      if (data) req.write(data, encoding);
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({
        hostname: options.hostname,
        host: options.host,
        path: options.path,
        raw,
      });
      const res = new Readable({ read() {} }) as any;
      res.statusCode = 200;
      res.statusMessage = 'OK';
      res.headers = { 'content-type': 'application/json' };
      res.req = req;
      process.nextTick(() => {
        callback && callback(res);
        res.push(Buffer.from(JSON.stringify({ webpBase64: 'QUJDRA==', metadata: { format: 'webp' } })));
        res.push(null);
      });
      if (typeof cb === 'function') cb();
      return req;
    };
    return req;
  } as any;

  try {
    const client = clientWith(secretConfig(undefined));
    await client.sendImageAsSticker(CHAT as any, IMAGE as any);
    assert.equal(seen.length, 1);
    const host = seen[0].hostname || seen[0].host;
    assert.equal(host, 'sticker-api.openwa.dev');
    assert.equal(seen[0].path, '/prepareWebp');
    const body = JSON.parse(seen[0].raw);
    assert.equal(body.image, IMAGE);
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'config'), false);
    for (const secret of secretValues) {
      assert.equal(seen[0].raw.includes(secret), false, `default sticker host received ${secret}`);
    }
  } finally {
    https.request = original;
  }
});

test('Easy API sendImageAsSticker posts no CLI or cloud credentials', async () => {
  const capture = await startCaptureServer();
  const dir = mkdtempSync(join(tmpdir(), 'sticker-config-'));
  const configPath = join(dir, 'cli.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      sessionId: 'session',
      stickerServerEndpoint: capture.url,
      licenseKey: SECRETS.licenseKey,
      chatwootUrl: 'http://127.0.0.1/api/v1/accounts/1/inboxes/1',
      chatwootApiAccessToken: SECRETS.chatwootToken,
      cloudUploadOptions: {
        provider: 'AWS',
        accessKeyId: SECRETS.cloudAccessKeyId,
        secretAccessKey: SECRETS.cloudSecretAccessKey,
        bucket: 'placeholder-bucket',
      },
      sessionDataBucketAuth: SECRETS.sessionBucketAuth,
      devtools: { user: 'placeholder-devtools-user', pass: SCRUBBED.devtoolsPass },
      proxyServerCredentials: { address: '127.0.0.1', username: 'placeholder-proxy-user', password: SCRUBBED.proxyPass },
      sessionData: SCRUBBED.sessionData,
      browserWSEndpoint: SCRUBBED.browserWs,
    })
  );
  const previousArgv = process.argv;
  process.argv = [
    previousArgv[0],
    previousArgv[1],
    '--config',
    configPath,
    '--key',
    SECRETS.easyApiKey,
    '--license-key',
    SECRETS.licenseKey,
    '--chatwoot-api-access-token',
    SECRETS.chatwootToken,
    '--chatwoot-url',
    'http://127.0.0.1/api/v1/accounts/1/inboxes/1',
    '--sticker-server-endpoint',
    capture.url,
    '--port',
    '0',
    '--skip-update-check',
    '--headless',
  ];
  try {
    const { createConfig, cliConfig } = await cli();
    const client = clientWith(createConfig as any);
    setUpExpressApp();
    setupAuthenticationLayer(cliConfig);
    app.use(client.middleware(false));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const response = await axios.post(
      `http://127.0.0.1:${port}/sendImageAsSticker`,
      { args: [CHAT, IMAGE] },
      { headers: { api_key: SECRETS.easyApiKey }, validateStatus: () => true }
    );
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].url, '/prepareWebp');
    assertOmitsClientConfig(capture.requests[0], { field: 'image', value: IMAGE });
    const denied = await axios.post(
      `http://127.0.0.1:${port}/sendImageAsSticker`,
      { args: [CHAT, IMAGE] },
      { validateStatus: () => true }
    );
    assert.equal(denied.status, 401);
    assert.equal(capture.requests.length, 1);
  } finally {
    process.argv = previousArgv;
    if (server.listening) await close(server);
    await close(capture.server);
  }
});
