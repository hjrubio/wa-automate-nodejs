'use strict';

// These tests describe the fixed behavior. They fail while Easy API method
// dispatch will call non-public client methods and while pup() evaluates a
// caller-supplied string inside the page.

require('ts-node/register/transpile-only');

const express = require('express');
const { describe, before, after, beforeEach, test } = require('node:test');
const { io } = require('socket.io-client');
const puppeteer = require('puppeteer-core');
const { Client } = require('../src/api/Client');
const {
  app,
  server,
  setUpExpressApp,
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
  assertSessionId,
  emitAck,
  assert,
} = require('./easy-api-dispatch-helpers');

const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

describe('Easy API dispatch without an API key', { concurrency: 1 }, () => {
  let browser;
  let page;
  let client;
  let port;
  let sessionClient;
  let sessionServer;
  let sessionPort;
  let socket;

  before(async () => {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    page = await browser.newPage();
    client = new Client(page, { sessionId: 'test-session' }, {});
    sessionClient = new Client(page, { sessionId: 'hostacct' }, {});

    setUpExpressApp();
    app.get('/page', (_req, res) => {
      res.type('html').send('<!doctype html><title>dispatch-test</title>');
    });
    app.use(client.middleware(false));
    await setupSocketServer({}, client);
    port = await listen(server);

    await page.goto('http://127.0.0.1:' + port + '/page', { waitUntil: 'load' });
    await page.evaluate(
      (key, value) => {
        localStorage.setItem(key, value);
      },
      STORAGE_KEY,
      STORAGE_VALUE
    );
    const stored = await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);
    assert.equal(stored, STORAGE_VALUE);

    const sessionApp = express();
    sessionApp.use(express.json({ limit: '99mb' }));
    sessionApp.use(sessionClient.middleware(true));
    sessionServer = require('http').createServer(sessionApp);
    sessionPort = await listen(sessionServer);

    socket = io('http://127.0.0.1:' + port, { reconnection: false, timeout: 5000 });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
  });

  after(async () => {
    if (socket) socket.close();
    await closeServer(sessionServer);
    await closeServer(server);
    if (browser) await browser.close().catch(() => {});
  });

  beforeEach(async () => {
    await clearRan(page);
  });

  test('POST /pup does not evaluate the supplied script or return page storage', async () => {
    const res = await postJson(port, '/pup', { args: [PAGE_EXPRESSION] });
    assertScriptDidNotRun('POST /pup', res.body, await pageRan(page));
  });

  test('POST / with method pup does not evaluate the supplied script', async () => {
    const res = await postJson(port, '/', {
      method: 'pup',
      args: [PAGE_EXPRESSION],
    });
    assertScriptDidNotRun('POST / method pup', res.body, await pageRan(page));
  });

  test('object args for pup are not evaluated as a page script', async () => {
    const res = await postJson(port, '/', {
      method: 'pup',
      args: { pageFunction: PAGE_EXPRESSION },
    });
    assertScriptDidNotRun('object args pup', res.body, await pageRan(page));
  });

  test('session-prefixed POST does not evaluate the supplied script', async () => {
    const res = await postJson(sessionPort, '/hostacct/pup', {
      args: [PAGE_EXPRESSION],
    });
    assertScriptDidNotRun('POST /hostacct/pup', res.body, await pageRan(page));
  });

  test('session-prefixed POST with method pup does not evaluate the supplied script', async () => {
    const res = await postJson(sessionPort, '/hostacct', {
      method: 'pup',
      args: [PAGE_EXPRESSION],
    });
    assertScriptDidNotRun('POST /hostacct method pup', res.body, await pageRan(page));
  });

  test('socket event pup does not evaluate the supplied script', async () => {
    const result = await emitAck(socket, 'pup', { args: [PAGE_EXPRESSION] });
    assertScriptDidNotRun('socket pup', result.data, await pageRan(page));
  });

  test('socket object args for pup are not evaluated as a page script', async () => {
    const result = await emitAck(socket, 'pup', {
      args: { pageFunction: PAGE_EXPRESSION },
    });
    assertScriptDidNotRun('socket object args pup', result.data, await pageRan(page));
  });

  test('HTTP dispatch does not call the non-public responseWrap method', async () => {
    const res = await postJson(port, '/responseWrap', { args: [ECHO] });
    assertEchoNotInvoked('POST /responseWrap', res.body);
    const sessionRes = await postJson(sessionPort, '/hostacct/responseWrap', {
      args: [ECHO],
    });
    assertEchoNotInvoked('POST /hostacct/responseWrap', sessionRes.body);
  });

  test('socket dispatch does not call the non-public responseWrap method', async () => {
    const result = await emitAck(socket, 'responseWrap', { args: [ECHO] });
    assertEchoNotInvoked('socket responseWrap', result.data);
  });

  test('pup rejects a caller-supplied string instead of evaluating it', async () => {
    let returned;
    try {
      returned = await client.pup(PAGE_EXPRESSION);
    } catch (error) {
      returned = error && error.message ? error.message : String(error);
    }
    assertScriptDidNotRun('client.pup string', returned, await pageRan(page));
  });

  test('pup still evaluates a real function', async () => {
    const value = await client.pup(() => 40 + 2);
    assert.equal(value, 42);
  });

  test('public methods still receive HTTP and socket arguments', async () => {
    const httpRes = await postJson(port, '/resizePage', { args: [401, 301] });
    const httpJson = JSON.parse(httpRes.body);
    assert.equal(httpJson.success, true);
    assert.equal(httpJson.response, true);
    let viewport = await page.viewport();
    assert.equal(viewport.width, 401);
    assert.equal(viewport.height, 301);

    const objectRes = await postJson(port, '/resizePage', {
      args: { width: 402, height: 302 },
    });
    assert.equal(JSON.parse(objectRes.body).response, true);
    viewport = await page.viewport();
    assert.equal(viewport.width, 402);
    assert.equal(viewport.height, 302);

    const sessionRes = await postJson(sessionPort, '/hostacct/getSessionId', {
      args: [],
    });
    assertSessionId(sessionRes.body, 'hostacct');

    const idRes = await postJson(port, '/getSessionId', { args: [] });
    assertSessionId(idRes.body, 'test-session');

    const socketResize = await emitAck(socket, 'resizePage', { args: [403, 303] });
    assert.equal(socketResize.timedOut, false);
    assert.equal(socketResize.data, true);
    viewport = await page.viewport();
    assert.equal(viewport.width, 403);
    assert.equal(viewport.height, 303);

    const socketId = await emitAck(socket, 'getSessionId', { args: [] });
    assert.equal(socketId.timedOut, false);
    assert.equal(socketId.data, 'test-session');
  });
});
