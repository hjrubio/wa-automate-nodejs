'use strict';

// API-key holders must still be unable to dispatch non-public methods or
// submit a script to pup. These tests fail while that dispatch is open.

require('ts-node/register/transpile-only');

const { describe, before, after, beforeEach, test } = require('node:test');
const { io } = require('socket.io-client');
const puppeteer = require('puppeteer-core');
const { Client } = require('../src/api/Client');
const {
  app,
  server,
  setUpExpressApp,
  setupAuthenticationLayer,
  setupSocketServer,
} = require('../src/cli/server');
const {
  STORAGE_KEY,
  STORAGE_VALUE,
  ECHO,
  PAGE_EXPRESSION,
  postJson,
  listen,
  closeServer,
  pageRan,
  clearRan,
  assertScriptDidNotRun,
  assertEchoNotInvoked,
  emitAck,
  assert,
} = require('./easy-api-dispatch-helpers');

const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const API_KEY = 'placeholder-api-key';
const KEY_HEADER = { api_key: API_KEY };

describe('Easy API dispatch with an API key configured', { concurrency: 1 }, () => {
  let browser;
  let page;
  let client;
  let port;
  let socket;

  before(async () => {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    page = await browser.newPage();
    client = new Client(page, { sessionId: 'hostacct' }, {});

    setUpExpressApp();
    app.get('/page', (_req, res) => {
      res.type('html').send('<!doctype html><title>dispatch-test</title>');
    });
    setupAuthenticationLayer({ key: API_KEY });
    app.use(client.middleware(true));
    await setupSocketServer({ key: API_KEY }, client);
    port = await listen(server);

    await page.goto('http://127.0.0.1:' + port + '/page', { waitUntil: 'load' });
    await page.evaluate(
      (key, value) => {
        localStorage.setItem(key, value);
      },
      STORAGE_KEY,
      STORAGE_VALUE
    );

    socket = io('http://127.0.0.1:' + port, {
      reconnection: false,
      timeout: 5000,
      auth: { apiKey: API_KEY },
    });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
  });

  after(async () => {
    if (socket) socket.close();
    await closeServer(server);
    if (browser) await browser.close().catch(() => {});
  });

  beforeEach(async () => {
    await clearRan(page);
  });

  test('a request without the API key does not evaluate a script', async () => {
    const res = await postJson(port, '/hostacct/pup', { args: [PAGE_EXPRESSION] });
    assert.equal(res.status, 401);
    assertScriptDidNotRun('missing api key', res.body, await pageRan(page));
  });

  test('a request with the wrong API key does not evaluate a script', async () => {
    const res = await postJson(
      port,
      '/hostacct/pup',
      { args: [PAGE_EXPRESSION] },
      { api_key: 'wrong-placeholder-key' }
    );
    assert.equal(res.status, 401);
    assertScriptDidNotRun('wrong api key', res.body, await pageRan(page));
  });

  test('a request that presents the API key still cannot evaluate a script via /pup', async () => {
    const res = await postJson(
      port,
      '/hostacct/pup',
      { args: [PAGE_EXPRESSION] },
      KEY_HEADER
    );
    assertScriptDidNotRun('api key POST /hostacct/pup', res.body, await pageRan(page));
  });

  test('a request that presents the API key still cannot evaluate a script via the method field', async () => {
    const res = await postJson(
      port,
      '/hostacct',
      { method: 'pup', args: [PAGE_EXPRESSION] },
      KEY_HEADER
    );
    assertScriptDidNotRun('api key method pup', res.body, await pageRan(page));
  });

  test('a request that presents the API key still cannot evaluate object args as a script', async () => {
    const res = await postJson(
      port,
      '/hostacct/pup',
      { args: { pageFunction: PAGE_EXPRESSION } },
      KEY_HEADER
    );
    assertScriptDidNotRun('api key object args', res.body, await pageRan(page));
  });

  test('the API key does not allow HTTP dispatch of responseWrap', async () => {
    const res = await postJson(
      port,
      '/hostacct/responseWrap',
      { args: [ECHO] },
      KEY_HEADER
    );
    assertEchoNotInvoked('api key responseWrap', res.body);
  });

  test('a socket without the API key cannot run a script', async () => {
    const anonymous = io('http://127.0.0.1:' + port, {
      reconnection: false,
      timeout: 2000,
    });
    const connected = await new Promise((resolve) => {
      anonymous.once('connect', () => resolve(true));
      anonymous.once('connect_error', () => resolve(false));
      setTimeout(() => resolve(false), 2500);
    });
    anonymous.close();
    assert.equal(connected, false);
    assert.equal(await pageRan(page), null);
  });

  test('a socket that presents the API key still cannot evaluate a script', async () => {
    const result = await emitAck(socket, 'pup', { args: [PAGE_EXPRESSION] });
    assertScriptDidNotRun('socket api key pup', result.data, await pageRan(page));
  });

  test('a socket that presents the API key still cannot call responseWrap', async () => {
    const result = await emitAck(socket, 'responseWrap', { args: [ECHO] });
    assertEchoNotInvoked('socket api key responseWrap', result.data);
  });

  test('the API key still allows a public method and blocks one without the key', async () => {
    await page.setViewport({ width: 500, height: 500 });
    const denied = await postJson(port, '/hostacct/resizePage', { args: [111, 112] });
    assert.equal(denied.status, 401);
    let viewport = await page.viewport();
    assert.equal(viewport.width, 500);
    assert.equal(viewport.height, 500);

    const allowed = await postJson(
      port,
      '/hostacct/resizePage',
      { args: [404, 304] },
      KEY_HEADER
    );
    const parsed = JSON.parse(allowed.body);
    assert.equal(parsed.success, true);
    assert.equal(parsed.response, true);
    viewport = await page.viewport();
    assert.equal(viewport.width, 404);
    assert.equal(viewport.height, 304);

    const socketResize = await emitAck(socket, 'resizePage', {
      args: { width: 405, height: 305 },
    });
    assert.equal(socketResize.timedOut, false);
    assert.equal(socketResize.data, true);
    viewport = await page.viewport();
    assert.equal(viewport.width, 405);
    assert.equal(viewport.height, 305);
  });
});
