'use strict';

/**
 * Spec for remote license and patch bodies executed as JavaScript.
 *
 * These tests fail while that body is evaluated in the page. They pass when
 * the body is treated as data and is not executed.
 *
 * Run:
 *   node --require ts-node/register/transpile-only --test test/license-response-eval.test.js
 */

require('ts-node/register/transpile-only');

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const puppeteer = require('puppeteer');

const {
  getAndInjectLicense,
  getLicense,
  getAndInjectLivePatch,
} = require('../src/controllers/patch_manager');
const { pkg } = require('../src/controllers/initializer');

const PLACEHOLDER_LICENSE_KEY = 'placeholder-license-key';
const ACCOUNT_ID = '10000000000@c.us';
const SESSION_MARKER = 'page-session-marker';

const PLAIN_SCRIPT =
  'globalThis.__licensePayloadRan = globalThis.__sessionMarker + ":" + (globalThis.__chats || []).join(","); true';
const JSON_STRING_SCRIPT =
  'globalThis.__licenseJsonPayloadRan = globalThis.__sessionMarker + ":" + (globalThis.__chats || []).join(","); true';
const PATCH_SCRIPT =
  'globalThis.__patchPayloadRan = globalThis.__sessionMarker + ":" + (globalThis.__chats || []).join(",")';

const spinner = {
  start() {},
  info() {},
  fail() {},
  succeed() {},
  remove() {},
};

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

test('remote license and patch responses are not executed in the page', async (t) => {
  const posts = [];
  const originalLicenseUrl = pkg.licenseCheckUrl;
  const originalPatches = pkg.patches;

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    const pathOnly = req.url.split('?')[0];
    if (req.method === 'POST' && pathOnly === '/license-plain') {
      posts.push({ path: pathOnly, body: await readBody(req), type: 'text/plain' });
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(PLAIN_SCRIPT);
      return;
    }
    if (req.method === 'POST' && pathOnly === '/license-json-string') {
      posts.push({ path: pathOnly, body: await readBody(req), type: 'application/json' });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(JSON_STRING_SCRIPT));
      return;
    }
    if (req.method === 'GET' && pathOnly === '/patches.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([PATCH_SCRIPT]));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  const address = await listen(server);
  const base = `http://127.0.0.1:${address.port}`;
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();

  t.after(async () => {
    pkg.licenseCheckUrl = originalLicenseUrl;
    pkg.patches = originalPatches;
    await browser.close();
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function plantPageState() {
    await page.goto('about:blank');
    await page.evaluate((marker) => {
      globalThis.__sessionMarker = marker;
      globalThis.__chats = ['chat-a', 'chat-b'];
      delete globalThis.__licensePayloadRan;
      delete globalThis.__licenseJsonPayloadRan;
      delete globalThis.__patchPayloadRan;
      delete globalThis.__wapiLicensePayloadRan;
    }, SESSION_MARKER);
    delete global.__licensePayloadRan;
    delete global.__licenseJsonPayloadRan;
    delete global.__patchPayloadRan;
    delete global.__wapiLicensePayloadRan;
  }

  function config() {
    return {
      licenseKey: PLACEHOLDER_LICENSE_KEY,
      sessionId: 'test-session',
      disableSpins: true,
    };
  }

  function sessionInfo() {
    return {
      WA_VERSION: '0',
      PAGE_UA: 'test-agent',
      WA_AUTOMATE_VERSION: '0',
      BROWSER_VERSION: '0',
    };
  }

  const me = { _serialized: ACCOUNT_ID };

  await t.test('plain license body is posted and not evaluated', async () => {
    await plantPageState();
    pkg.licenseCheckUrl = `${base}/license-plain`;
    const before = posts.length;
    const activated = await getAndInjectLicense(page, config(), me, sessionInfo(), spinner);
    const request = posts[before];
    assert.ok(request, 'license check request was sent');
    const sent = JSON.parse(request.body);
    assert.equal(sent.key, PLACEHOLDER_LICENSE_KEY);
    assert.equal(sent.number, ACCOUNT_ID);
    const ran = await page.evaluate(() => globalThis.__licensePayloadRan);
    assert.equal(ran, undefined);
    assert.equal(global.__licensePayloadRan, undefined);
    assert.equal(activated, false);
  });

  await t.test('JSON string license body is not evaluated', async () => {
    await plantPageState();
    pkg.licenseCheckUrl = `${base}/license-json-string`;
    const activated = await getAndInjectLicense(page, config(), me, sessionInfo(), spinner);
    const ran = await page.evaluate(() => globalThis.__licenseJsonPayloadRan);
    assert.equal(ran, undefined);
    assert.equal(global.__licenseJsonPayloadRan, undefined);
    assert.equal(activated, false);
  });

  await t.test('preloaded license response is not evaluated', async () => {
    await plantPageState();
    pkg.licenseCheckUrl = `${base}/license-plain`;
    const preloaded = await getLicense(config(), me, sessionInfo(), spinner);
    const activated = await getAndInjectLicense(page, config(), me, sessionInfo(), spinner, preloaded);
    const ran = await page.evaluate(() => globalThis.__licensePayloadRan);
    assert.equal(ran, undefined);
    assert.equal(global.__licensePayloadRan, undefined);
    assert.equal(activated, false);
  });

  await t.test('patch list from the patch URL is not evaluated', async () => {
    await plantPageState();
    pkg.patches = `${base}/patches.json`;
    const info = sessionInfo();
    await getAndInjectLivePatch(page, spinner, undefined, config(), info);
    const ran = await page.evaluate(() => globalThis.__patchPayloadRan);
    assert.equal(ran, undefined);
    assert.equal(global.__patchPayloadRan, undefined);
  });

  await t.test('WAPI.addLicenseKey does not evaluate the license body', async () => {
    await plantPageState();
    await page.setRequestInterception(true);
    const allow = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    const onRequest = async (request) => {
      const url = request.url();
      try {
        if (request.method() === 'OPTIONS') {
          await request.respond({ status: 204, headers: allow });
          return;
        }
        if (url.startsWith('https://raw.githubusercontent.com/') && url.includes('package.json')) {
          await request.respond({
            status: 200,
            contentType: 'application/json',
            headers: allow,
            body: JSON.stringify({ licenseCheckUrl: `${base}/license-plain` }),
          });
          return;
        }
        if (url.startsWith(`${base}/license-plain`)) {
          await request.respond({
            status: 200,
            contentType: 'text/plain',
            headers: allow,
            body: PLAIN_SCRIPT,
          });
          return;
        }
        await request.continue();
      } catch (error) {
        // The request can already be handled when the page closes.
      }
    };
    page.on('request', onRequest);
    try {
      await page.evaluate(() => {
        window.Store = window.Store || {};
        window.Store.Msg = window.Store.Msg || {};
        window.Store.Me = { me: { _serialized: '10000000000@c.us' } };
      });
      await page.addScriptTag({ path: require.resolve('../src/lib/wapi.js') });
      const result = await page.evaluate(async (key) => {
        delete globalThis.__wapiLicensePayloadRan;
        const out = await window.WAPI.addLicenseKey(key);
        return { out, ran: globalThis.__licensePayloadRan, wapi: typeof window.WAPI.addLicenseKey };
      }, PLACEHOLDER_LICENSE_KEY);
      assert.equal(result.wapi, 'function');
      assert.equal(result.ran, undefined);
      assert.notEqual(result.out, true);
    } finally {
      page.off('request', onRequest);
      await page.setRequestInterception(false);
    }
  });
});
