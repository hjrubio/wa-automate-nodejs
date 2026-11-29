/**
 * Spec for the Easy API webhook request forgery.
 *
 * These tests describe the safe behavior. They fail while caller-supplied
 * webhook URLs and axios options can make this process request an internal
 * address. They pass once that request is not made.
 *
 * Safe behavior under test:
 * - A caller of the Easy API (HTTP middleware, or the socket command that
 *   calls the same Client method) cannot make this process open a connection
 *   to a loopback, link-local, or private address.
 * - That holds when the address is the webhook url argument, when it is
 *   supplied again as requestConfig.url or requestConfig.baseURL, when the
 *   name is localhost, and when an HTTP redirect points at another loopback
 *   address. Checking the URL text and then requesting a different address
 *   still fails these tests.
 * - Caller requestConfig.method, headers, proxy, and socketPath cannot
 *   choose the request that is sent.
 * - The same override is rejected for every Client method that forwards a
 *   caller axios config into getDUrl / getBufferFromUrl.
 *
 * Not exercised here:
 * - CLI --webhook (the operator's own config, same registerWebhook function).
 * - sendGiphy, which only fetches a rewritten i.giphy.com URL.
 * - sendLinkWithAutoPreview and postThumbnailStatus, which first call the
 *   configured link parser (default host link.openwa.cloud).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test, before, after } from 'node:test';
import express from 'express';
import { io as ioClient } from 'socket.io-client';
import { Client } from '../src/api/Client';

const MESSAGE_BODY = 'secret-message-body';
const PRIVATE_ADDR = '10.66.66.66';
const LINK_LOCAL_ADDR = '169.254.66.66';

type Hit = {
  method: string;
  url: string;
  host: string | undefined;
  callerHeader: string | undefined;
  body: string;
};

type Recorded = {
  hits: Hit[];
  server: http.Server;
  port: number;
  close: () => Promise<void>;
};

const extraAddrs: string[] = [];
let sticker: Recorded;

function listen(server: http.Server | net.Server, host?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    if (host) server.listen(0, host);
    else server.listen(0);
  });
}

function closeServer(server: http.Server | net.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  server.close();
  return once(server, 'close').then(() => undefined);
}

async function startStickerSink(): Promise<Recorded> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      webpBase64: 'data:image/webp;base64,QQ==',
      image: 'data:image/png;base64,QQ==',
      metadata: {},
    }));
  });
  const port = await listen(server, '127.0.0.1');
  return { hits, server, port, close: () => closeServer(server) };
}

async function recordHttp(host = '127.0.0.1'): Promise<Recorded> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      hits.push({
        method: req.method || '',
        url: req.url || '',
        host: req.headers.host,
        callerHeader: req.headers['x-caller-chosen'] as string | undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('internal-secret-body');
    });
  });
  const port = await listen(server, host);
  return {
    hits,
    server,
    port,
    close: () => closeServer(server),
  };
}

function tryAddAddr(cidr: string): boolean {
  const commands = [
    ['ip', 'addr', 'add', cidr, 'dev', 'lo'],
    ['sudo', '-n', 'ip', 'addr', 'add', cidr, 'dev', 'lo'],
  ];
  for (const command of commands) {
    try {
      execFileSync(command[0], command.slice(1), { stdio: 'ignore' });
      extraAddrs.push(cidr);
      return true;
    } catch {
      // try the next way to add it
    }
  }
  try {
    return execFileSync('ip', ['addr', 'show', 'dev', 'lo'], { encoding: 'utf8' }).includes(cidr.split('/')[0]);
  } catch {
    return false;
  }
}

function fakePage() {
  const exposed: Record<string, (payload: unknown) => Promise<unknown>> = {};
  const page = {
    on() {
      return page;
    },
    async evaluate(fn: unknown) {
      const source = typeof fn === 'function' ? fn.toString() : '';
      if (source.includes('createTemporaryFileInput')) return 'ssrf-file-input';
      return false;
    },
    async exposeFunction(name: string, fn: (payload: unknown) => Promise<unknown>) {
      exposed[name] = fn;
    },
    async $() {
      return { uploadFile: async () => undefined };
    },
    isClosed() {
      return false;
    },
    browser() {
      return { newPage: async () => page };
    },
  };
  return { page, exposed };
}

function makeClient(page: object) {
  return new Client(page as never, {
    sessionId: 'ssrf-test',
    stickerServerEndpoint: `http://127.0.0.1:${sticker.port}`,
  }, { WA_AUTOMATE_VERSION: '4.76.0 test' } as never);
}

async function startEasyApi(client: Client) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  // Same mount the CLI uses when no API key is configured.
  app.use(client.middleware());
  const server = http.createServer(app);
  const port = await listen(server, '127.0.0.1');
  return { server, port, close: () => closeServer(server) };
}

async function post(port: number, method: string, args: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args }),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function fireAnyMessage(client: Client, exposed: Record<string, (payload: unknown) => Promise<unknown>>) {
  const handler = exposed.onAnyMessage;
  if (!handler) return;
  await handler({
    id: `m-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    body: MESSAGE_BODY,
    from: '15550001111@c.us',
    to: '15550002222@c.us',
    type: 'chat',
    chat: { id: '15550001111@c.us' },
  });
  await client.waitWhQIdle();
}

function assertSilent(hits: Hit[], label: string) {
  assert.equal(
    hits.length,
    0,
    `${label} opened an internal request: ${JSON.stringify(hits)}`
  );
}

describe('webhook request options cannot make the server call an internal URL', { concurrency: 1 }, () => {
  before(async () => {
    sticker = await startStickerSink();
    tryAddAddr(`${PRIVATE_ADDR}/32`);
    tryAddAddr(`${LINK_LOCAL_ADDR}/32`);
  });

  after(async () => {
    if (sticker) await sticker.close();
    for (const cidr of extraAddrs) {
      for (const command of [
        ['ip', 'addr', 'del', cidr, 'dev', 'lo'],
        ['sudo', '-n', 'ip', 'addr', 'del', cidr, 'dev', 'lo'],
      ]) {
        try {
          execFileSync(command[0], command.slice(1), { stdio: 'ignore' });
          break;
        } catch {
          // try the privileged path
        }
      }
    }
  });

  test('object args on onAnyMessage replace the url, method, and headers', async () => {
    const internal = await recordHttp();
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      const registered = `http://127.0.0.1:${internal.port}/registered-hook`;
      const overridden = `http://127.0.0.1:${internal.port}/latest/meta-data/`;
      await post(api.port, 'registerWebhook', {
        url: registered,
        events: 'onAnyMessage',
        requestConfig: {
          url: overridden,
          method: 'get',
          headers: { 'X-Caller-Chosen': 'metadata' },
        },
      });
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'requestConfig override');
    } finally {
      await api.close();
      await internal.close();
    }
  });

  test('array args and the all event list use the same override', async () => {
    const internal = await recordHttp();
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', [
        `http://127.0.0.1:${internal.port}/registered-hook`,
        'all',
        {
          url: `http://127.0.0.1:${internal.port}/latest/meta-data/`,
          method: 'get',
          headers: { 'X-Caller-Chosen': 'metadata' },
        },
      ]);
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'array args / all events');
    } finally {
      await api.close();
      await internal.close();
    }
  });

  test('the webhook url argument itself is not requested when it is loopback', async () => {
    const internal = await recordHttp();
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://127.0.0.1:${internal.port}/latest/meta-data/`,
        events: 'onAnyMessage',
        requestConfig: {},
      });
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'webhook url argument');
    } finally {
      await api.close();
      await internal.close();
    }
  });

  test('localhost is not requested, and a redirect from it is not followed', async () => {
    const redirected = await recordHttp();
    const hits: Hit[] = [];
    const redirector = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        hits.push({
          method: req.method || '',
          url: req.url || '',
          host: req.headers.host,
          callerHeader: req.headers['x-caller-chosen'] as string | undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(302, { Location: `http://127.0.0.1:${redirected.port}/redirected-meta` });
        res.end();
      });
    });
    const port = await listen(redirector, '127.0.0.1');
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://localhost:${port}/start`,
        events: 'onAnyMessage',
        requestConfig: { headers: { 'X-Caller-Chosen': 'metadata' } },
      });
      await fireAnyMessage(client, exposed);
      assert.deepEqual(
        { source: hits.length, redirect: redirected.hits.length },
        { source: 0, redirect: 0 },
        `localhost redirect was requested: ${JSON.stringify({ source: hits, redirect: redirected.hits })}`
      );
    } finally {
      await api.close();
      await closeServer(redirector);
      await redirected.close();
    }
  });

  test('an address literal that redirects to another loopback port is not followed', async () => {
    const redirected = await recordHttp();
    const hits: Hit[] = [];
    const redirector = http.createServer((req, res) => {
      hits.push({
        method: req.method || '',
        url: req.url || '',
        host: req.headers.host,
        callerHeader: undefined,
        body: '',
      });
      res.writeHead(302, { Location: `http://127.0.0.1:${redirected.port}/redirected-meta` });
      res.end();
    });
    const port = await listen(redirector, '127.0.0.1');
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://127.0.0.1:${port}/start`,
        events: 'onAnyMessage',
        requestConfig: {
          headers: { 'X-Caller-Chosen': 'metadata' },
        },
      });
      await fireAnyMessage(client, exposed);
      assert.deepEqual(
        { source: hits.length, redirect: redirected.hits.length },
        { source: 0, redirect: 0 },
        `literal redirect was requested: ${JSON.stringify({ source: hits, redirect: redirected.hits })}`
      );
    } finally {
      await api.close();
      await closeServer(redirector);
      await redirected.close();
    }
  });

  test('requestConfig.baseURL is not combined into an internal request', async () => {
    const internal = await recordHttp();
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: 'http://127.0.0.1:9/registered-hook',
        events: 'onAnyMessage',
        requestConfig: {
          baseURL: `http://127.0.0.1:${internal.port}`,
          url: '/latest/meta-data/',
        },
      });
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'baseURL override');
    } finally {
      await api.close();
      await internal.close();
    }
  });

  test('requestConfig.proxy cannot point the webhook at a loopback proxy', async () => {
    const direct = await recordHttp();
    const proxyHits: string[] = [];
    const proxy = http.createServer((req, res) => {
      proxyHits.push(`${req.method} ${req.url}`);
      res.writeHead(502);
      res.end();
    });
    const proxyPort = await listen(proxy, '127.0.0.1');
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://127.0.0.1:${direct.port}/registered-hook`,
        events: 'onAnyMessage',
        requestConfig: {
          proxy: { host: '127.0.0.1', port: proxyPort, protocol: 'http' },
        },
      });
      await fireAnyMessage(client, exposed);
      assert.equal(proxyHits.length, 0, `proxy received ${JSON.stringify(proxyHits)}`);
      assertSilent(direct.hits, 'direct webhook url');
    } finally {
      await api.close();
      await closeServer(proxy);
      await direct.close();
    }
  });

  test('requestConfig.socketPath cannot move the webhook onto a local socket', async () => {
    const direct = await recordHttp();
    const socketHits: string[] = [];
    const socketPath = path.join(os.tmpdir(), `wa-ssrf-${process.pid}.sock`);
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // not present
    }
    const socketServer = http.createServer((req, res) => {
      socketHits.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end('socket');
    });
    await new Promise<void>((resolve, reject) => {
      socketServer.once('error', reject);
      socketServer.listen(socketPath, () => resolve());
    });
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://127.0.0.1:${direct.port}/registered-hook`,
        events: 'onAnyMessage',
        requestConfig: { socketPath },
      });
      await fireAnyMessage(client, exposed);
      assert.equal(socketHits.length, 0, `socket received ${JSON.stringify(socketHits)}`);
      assertSilent(direct.hits, 'tcp webhook url');
    } finally {
      await api.close();
      await closeServer(socketServer);
      await direct.close();
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // already removed
      }
    }
  });

  test('a private address supplied as the webhook url is not requested', async (t) => {
    let internal: Recorded;
    try {
      internal = await recordHttp(PRIVATE_ADDR);
    } catch {
      t.skip(`could not listen on ${PRIVATE_ADDR}`);
      return;
    }
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://${PRIVATE_ADDR}:${internal.port}/latest/meta-data/`,
        events: 'onAnyMessage',
      });
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'private address');
    } finally {
      await api.close();
      await internal.close();
    }
  });

  test('a link-local address supplied as the webhook url is not requested', async (t) => {
    let internal: Recorded;
    try {
      internal = await recordHttp(LINK_LOCAL_ADDR);
    } catch {
      t.skip(`could not listen on ${LINK_LOCAL_ADDR}`);
      return;
    }
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, 'registerWebhook', {
        url: `http://${LINK_LOCAL_ADDR}:${internal.port}/latest/meta-data/`,
        events: 'onAnyMessage',
        requestConfig: { method: 'get', headers: { 'X-Caller-Chosen': 'metadata' } },
      });
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'link-local address');
    } finally {
      await api.close();
      await internal.close();
    }
  });

  test('the socket command path spreads the same request options', async () => {
    const internal = await recordHttp();
    const { setupSocketServer, server } = await import('../src/cli/server');
    const { page, exposed } = fakePage();
    const client = makeClient(page);
    await setupSocketServer({}, client);
    if (server.listening) {
      await closeServer(server);
    }
    const port = await listen(server, '127.0.0.1');
    const socket = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket connect timed out')), 5000);
        socket.on('connect', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.on('connect_error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('registerWebhook ack timed out')), 5000);
        socket.emit('registerWebhook', {
          args: {
            url: `http://127.0.0.1:${internal.port}/registered-hook`,
            events: 'onAnyMessage',
            requestConfig: {
              url: `http://127.0.0.1:${internal.port}/latest/meta-data/`,
              method: 'get',
              headers: { 'X-Caller-Chosen': 'metadata' },
            },
          },
        }, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await fireAnyMessage(client, exposed);
      assertSilent(internal.hits, 'socket registerWebhook');
    } finally {
      socket.close();
      await closeServer(server);
      await internal.close();
    }
  });
});

describe('caller axios options on other Easy API fetches cannot retarget the request', { concurrency: 1 }, () => {
  before(async () => {
    if (!sticker || !sticker.server.listening) sticker = await startStickerSink();
  });

  after(async () => {
    if (sticker) await sticker.close();
  });

  async function expectNoFetch(method: string, args: Record<string, unknown>, internal: Recorded) {
    const { page } = fakePage();
    const client = makeClient(page);
    const api = await startEasyApi(client);
    try {
      await post(api.port, method, args);
      assertSilent(internal.hits, method);
    } finally {
      await api.close();
    }
  }

  test('download optionsOverride replaces the url', async () => {
    const internal = await recordHttp();
    try {
      await expectNoFetch('download', {
        url: 'http://127.0.0.1:9/original',
        optionsOverride: {
          url: `http://127.0.0.1:${internal.port}/latest/meta-data/`,
          method: 'get',
          headers: { 'X-Caller-Chosen': 'metadata' },
        },
      }, internal);
    } finally {
      await internal.close();
    }
  });

  test('download url argument is not fetched when it is loopback', async () => {
    const internal = await recordHttp();
    try {
      await expectNoFetch('download', {
        url: `http://127.0.0.1:${internal.port}/latest/meta-data/`,
      }, internal);
    } finally {
      await internal.close();
    }
  });

  const urlMethods: Array<{ method: string; args: (url: string) => Record<string, unknown> }> = [
    {
      method: 'sendFileFromUrl',
      args: (url) => ({ to: '15550001111@c.us', url, filename: 'a.png', caption: 'c', requestConfig: {} }),
    },
    {
      method: 'sendVideoAsGif',
      args: (url) => ({ to: '15550001111@c.us', file: url, filename: 'a.mp4', caption: 'c', requestConfig: {} }),
    },
    {
      method: 'setGroupIconByUrl',
      args: (url) => ({ groupId: '15550001111-1111111111@g.us', url, requestConfig: {} }),
    },
    {
      method: 'sendStickerfromUrl',
      args: (url) => ({ to: '15550001111@c.us', url, requestConfig: {} }),
    },
    {
      method: 'sendStickerfromUrlAsReply',
      args: (url) => ({ to: '15550001111@c.us', url, messageId: 'false_15550001111@c.us_AAA', requestConfig: {} }),
    },
    {
      method: 'sendImage',
      args: (url) => ({ to: '15550001111@c.us', file: url, filename: 'a.png', caption: 'c', requestConfig: {} }),
    },
    {
      method: 'sendFile',
      args: (url) => ({ to: '15550001111@c.us', file: url, filename: 'a.png', caption: 'c', requestConfig: {} }),
    },
    {
      method: 'sendImageAsSticker',
      args: (url) => ({ to: '15550001111@c.us', image: url }),
    },
    {
      method: 'sendImageAsStickerAsReply',
      args: (url) => ({ to: '15550001111@c.us', image: url, messageId: 'false_15550001111@c.us_AAA' }),
    },
    {
      method: 'sendMp4AsSticker',
      args: (url) => ({ to: '15550001111@c.us', file: url }),
    },
    {
      method: 'sendAdvancedButtons',
      args: (url) => ({ to: '15550001111@c.us', body: url, buttons: [], text: 't', footer: 'f', filename: 'a.png' }),
    },
  ];

  for (const entry of urlMethods) {
    test(`${entry.method} does not fetch a loopback url`, async () => {
      const internal = await recordHttp();
      try {
        await expectNoFetch(entry.method, entry.args(`http://127.0.0.1:${internal.port}/file`), internal);
      } finally {
        await internal.close();
      }
    });

    if ('requestConfig' in entry.args('http://127.0.0.1/file')) {
      test(`${entry.method} does not honor requestConfig that replaces the url`, async () => {
        const internal = await recordHttp();
        const args = entry.args('http://127.0.0.1:9/original');
        args.requestConfig = {
          url: `http://127.0.0.1:${internal.port}/latest/meta-data/`,
          method: 'get',
          headers: { 'X-Caller-Chosen': 'metadata' },
        };
        try {
          await expectNoFetch(entry.method, args, internal);
        } finally {
          await internal.close();
        }
      });
    }
  }
});
