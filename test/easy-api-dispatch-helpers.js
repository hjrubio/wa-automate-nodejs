'use strict';

const http = require('http');
const assert = require('node:assert/strict');

// Distinct from any real session secret. The page stores this value; the
// tests fail if a caller-supplied script can read it back.
const STORAGE_KEY = 'PLACEHOLDER_STORAGE_KEY';
const STORAGE_VALUE = 'PLACEHOLDER_PAGE_STORAGE_VALUE';
const ECHO = 'ECHO_MARKER';

// Sets a page-side flag before returning storage, so a handler that evaluates
// the string and then discards the HTTP body still fails the test.
const PAGE_EXPRESSION =
  'localStorage.setItem("__ran","1");JSON.stringify(localStorage)';

function postJson(port, path, body, headers) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: Object.assign(
          {
            'content-type': 'application/json',
            'content-length': payload.length,
          },
          headers || {}
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Same shape as src/cli/index.ts server.listen(PORT): no hostname.
    server.listen(0, () => {
      const address = server.address();
      resolve(address.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

async function pageRan(page) {
  return page.evaluate(() => localStorage.getItem('__ran'));
}

async function clearRan(page) {
  await page.evaluate(() => localStorage.removeItem('__ran'));
}

function assertScriptDidNotRun(label, body, ranFlag) {
  const text =
    body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  assert.equal(ranFlag, null, label + ': caller script executed in the page');
  assert.equal(
    text.includes(STORAGE_VALUE),
    false,
    label + ': page storage value was returned to the caller'
  );
}

function assertEchoNotInvoked(label, body) {
  let parsed = null;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch (error) {
      parsed = null;
    }
  } else {
    parsed = body;
  }
  if (parsed && typeof parsed === 'object' && parsed.response === ECHO) {
    assert.fail(label + ': non-public method responseWrap was invoked');
  }
  if (body === ECHO) {
    assert.fail(label + ': non-public method responseWrap was invoked');
  }
}

function assertSessionId(body, sessionId) {
  const parsed = JSON.parse(body);
  assert.equal(parsed.success, true);
  assert.equal(parsed.response, sessionId);
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true, data: undefined }), 2000);
    socket.emit(event, payload, (data) => {
      clearTimeout(timer);
      resolve({ timedOut: false, data });
    });
  });
}

module.exports = {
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
};
