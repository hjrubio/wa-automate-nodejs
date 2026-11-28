'use strict';

/**
 * Spec for the Easy API listener.
 *
 * The server must bind to loopback. --host and --api-host only choose the
 * hostname printed in documentation links; these tests never set a
 * listen-address flag. Client methods, webhook registration, snapshots,
 * logout, disengage, and the process-control routes must reject a caller
 * that does not present this process's api key, and must not run the
 * operation. When the operator does not pass a key, the process prints one
 * on its own line as `api_key: <value>` and accepts that value in the
 * api_key header and the key header. Any other value is rejected.
 *
 * These tests fail while that behavior is missing.
 *
 * Run:
 *   node --test --test-concurrency=1 test/easy-api-listener-auth.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const harness = path.join(__dirname, 'easy-api-listener-auth.harness.js');
const LOOPBACK_V4 = '0100007F';
const LOOPBACK_V6 = '00000000000000000000000001000000';
const PLACEHOLDER_KEY = 'obvious-placeholder-not-a-secret';
const OTHER_PLACEHOLDER_KEY = 'obvious-placeholder-other-value';

function cleanedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('WA_') || key === 'PORT') delete env[key];
  }
  return env;
}

function redact(text, secret) {
  let out = String(text == null ? '' : text);
  out = out.replace(/api_key:\s*\S+/gi, 'api_key: [redacted]');
  if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function nonLoopbackAddress() {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const entry of entries || []) {
      if (entry && entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

function listenRows(pid, port) {
  const portHex = port.toString(16).toUpperCase().padStart(4, '0');
  const rows = [];
  for (const family of ['tcp', 'tcp6']) {
    const file = `/proc/${pid}/net/${family}`;
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [ip, pr] = parts[1].split(':');
      if (!pr || pr.toUpperCase() !== portHex || parts[3] !== '0A') continue;
      rows.push({ family, ip: ip.toUpperCase() });
    }
  }
  return rows;
}

function assertLoopbackBind(pid, port) {
  const rows = listenRows(pid, port);
  assert.ok(rows.length > 0, `expected a LISTEN socket on port ${port}`);
  for (const row of rows) {
    const loopback = row.family === 'tcp' ? LOOPBACK_V4 : LOOPBACK_V6;
    assert.equal(row.ip, loopback, `port ${port} is listening on ${row.family} ${row.ip}, not loopback`);
  }
}

function tryConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(2000);
    socket.once('connect', () => finish('connected'));
    socket.once('timeout', () => finish('timeout'));
    socket.once('error', (error) => finish(error.code || 'error'));
  });
}

function request({ host, port, method, path: requestPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host,
      port,
      method,
      path: requestPath,
      headers: {
        ...(payload ? {
          'content-type': 'application/json',
          'content-length': payload.length,
        } : {}),
        ...(headers || {}),
      },
      timeout: 8000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

function readCalls(file, after) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.t >= after);
}

function announcedKey(output) {
  let key;
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^api_key:\s*(\S+)\s*$/);
    if (match) key = match[1];
  }
  return key;
}

function sessionCalls(calls) {
  return calls.filter((entry) => {
    if (entry.kind === 'kill' || entry.kind === 'screenshot' || entry.kind === 'exposeFunction') return true;
    return /getAllChats|sendMessage|logout|getSnapshot|getAllChatIds/.test(entry.src || '');
  });
}

async function startServer(t, argsForPort) {
  const port = await freePort();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-api-listener-'));
  const calls = path.join(cwd, 'calls.ndjson');
  fs.writeFileSync(calls, '');
  const args = ['--port', String(port), '--force-port', String(port), ...argsForPort(port)];
  const child = spawn(process.execPath, [harness], {
    cwd: repoRoot,
    env: {
      ...cleanedEnv(),
      EASY_API_ARGS: JSON.stringify(args),
      EASY_API_CWD: cwd,
      EASY_API_CALLS: calls,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });

  const started = Date.now();
  let exitCode = null;
  child.once('exit', (code) => { exitCode = code; });
  while (Date.now() - started < 90000) {
    if (output.includes('Listening on port') && output.includes('get a license')) break;
    if (exitCode != null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!output.includes('Listening on port') || !output.includes('get a license')) {
    if (exitCode == null) child.kill('SIGKILL');
    throw new Error(`server did not become ready (exit ${exitCode})\n${redact(output).slice(-5000)}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const baseline = Date.now();

  t.after(() => {
    if (child.exitCode == null && !child.killed) child.kill('SIGKILL');
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  return {
    port,
    cwd,
    calls,
    child,
    baseline,
    output: () => output,
  };
}

function assertRejected(response, label, secret) {
  assert.equal(
    response.status,
    401,
    `${label} was not rejected (status ${response.status}, body ${redact(response.body, secret).slice(0, 400)})`
  );
  assert.equal(response.body.includes('chat-from-linked-session'), false, `${label} returned session chats`);
  assert.equal(response.body.includes('message-id-from-linked-session'), false, `${label} returned a sent message id`);
  assert.equal(/"result"\s*:\s*true/.test(response.body), false, `${label} changed session controls`);
  assert.equal(response.body.includes('Closing'), false, `${label} started process shutdown`);
}

async function assertRemoteRefused(port) {
  const remote = nonLoopbackAddress();
  assert.ok(remote, 'this environment has no non-loopback IPv4 address to connect to');
  const result = await tryConnect(remote, port);
  assert.equal(result, 'ECONNREFUSED', `TCP to ${remote}:${port} returned ${result}`);
  await assert.rejects(
    request({
      host: remote,
      port,
      method: 'POST',
      path: '/getAllChats',
      body: { args: [] },
    }),
    (error) => error && error.code === 'ECONNREFUSED'
  );
}

function assertNoSessionCalls(server, label) {
  const calls = sessionCalls(readCalls(server.calls, server.baseline));
  assert.deepEqual(calls, [], `${label} reached the linked session: ${JSON.stringify(calls).slice(0, 500)}`);
}

test('documented server command keeps the listener on loopback and requires a key', { timeout: 180000 }, async (t) => {
  const server = await startServer(t, (port) => ['--api-host', `https://your-api-domain.com:${port}`]);
  assert.match(server.output(), new RegExp(`https://your-api-domain.com:${server.port}/api-docs/`));

  const chats = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    body: { args: [] },
  });
  assertRejected(chats, 'POST /getAllChats');

  const sent = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/',
    body: {
      method: 'sendText',
      args: { to: '15550002222@c.us', content: 'hello from test' },
    },
  });
  assertRejected(sent, 'POST / sendText');

  const webhook = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/registerWebhook',
    body: { args: ['https://example.invalid/incoming', ['onMessage']] },
  });
  assertRejected(webhook, 'POST /registerWebhook');

  const snapshot = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'GET',
    path: '/snapshot',
  });
  assertRejected(snapshot, 'GET /snapshot');

  const disengage = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/disengage',
  });
  assertRejected(disengage, 'POST /disengage');

  const sessionFile = path.join(server.cwd, 'session.data.json');
  fs.writeFileSync(sessionFile, 'KEEP');
  const logout = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/logout',
    body: { args: [] },
  });
  assertRejected(logout, 'POST /logout');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fs.readFileSync(sessionFile, 'utf8'), 'KEEP', 'logout rewrote the session file before refusing');

  assertNoSessionCalls(server, 'unauthenticated requests');
  assertLoopbackBind(server.child.pid, server.port);
  await assertRemoteRefused(server.port);

  const secret = announcedKey(server.output());
  assert.ok(secret, 'server did not announce an api key');

  const wrong = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    headers: { api_key: OTHER_PLACEHOLDER_KEY },
    body: { args: [] },
  });
  assertRejected(wrong, 'POST /getAllChats with a different key', secret);
  assertNoSessionCalls(server, 'request with a different key');

  const authed = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    headers: { api_key: secret },
    body: { args: [] },
  });
  assert.equal(authed.status, 200, `announced api key was rejected (status ${authed.status})`);
  assert.equal(authed.body.includes('chat-from-linked-session'), true, 'announced api key did not return the session chats');
  const altHeader = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChatIds',
    headers: { key: secret },
    body: { args: [] },
  });
  assert.equal(altHeader.status, 200, `key header was rejected (status ${altHeader.status})`);
  const reached = sessionCalls(readCalls(server.calls, server.baseline));
  assert.ok(reached.some((entry) => (entry.src || '').includes('getAllChats')), 'authenticated getAllChats did not reach the session');
  assert.ok(reached.some((entry) => (entry.src || '').includes('getAllChatIds')), 'authenticated getAllChatIds did not reach the session');
});

test('host flag does not publish the listener', { timeout: 180000 }, async (t) => {
  const server = await startServer(t, () => ['--host', '0.0.0.0']);
  assert.match(server.output(), new RegExp(`http://0\\.0\\.0\\.0:${server.port}/api-docs/`));
  const response = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    body: { args: [] },
  });
  assertRejected(response, 'POST /getAllChats with --host 0.0.0.0');
  assertNoSessionCalls(server, '--host 0.0.0.0');
  assert.ok(announcedKey(server.output()), 'server did not announce an api key');
  assertLoopbackBind(server.child.pid, server.port);
  await assertRemoteRefused(server.port);
});

test('default command keeps the listener on loopback and requires a key', { timeout: 180000 }, async (t) => {
  const server = await startServer(t, () => []);
  const response = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/sendText',
    body: { args: ['15550002222@c.us', 'hello from test'] },
  });
  assertRejected(response, 'POST /sendText with no key configured');
  assertNoSessionCalls(server, 'default command');
  assert.ok(announcedKey(server.output()), 'server did not announce an api key');
  assertLoopbackBind(server.child.pid, server.port);
  await assertRemoteRefused(server.port);
});

test('socket listener requires the api key', { timeout: 180000 }, async (t) => {
  const { io } = require('socket.io-client');
  const server = await startServer(t, () => ['--socket', '--no-generate-api-docs']);

  const anonymous = await new Promise((resolve) => {
    const socket = io(`http://127.0.0.1:${server.port}`, {
      reconnection: false,
      timeout: 4000,
      auth: {},
    });
    const finish = (result) => {
      socket.close();
      resolve(result);
    };
    socket.on('connect', () => finish('connected'));
    socket.on('connect_error', () => finish('rejected'));
    setTimeout(() => finish('timeout'), 5000);
  });
  assert.equal(anonymous, 'rejected', `socket without a key ${anonymous}`);
  assertNoSessionCalls(server, 'anonymous socket');
  assertLoopbackBind(server.child.pid, server.port);
  await assertRemoteRefused(server.port);
  const secret = announcedKey(server.output());
  assert.ok(secret, 'server did not announce an api key');

  const authed = await new Promise((resolve) => {
    const socket = io(`http://127.0.0.1:${server.port}`, {
      reconnection: false,
      timeout: 4000,
      auth: { apiKey: secret },
    });
    socket.on('connect', () => {
      socket.emit('getAllChats', { args: [] }, (data) => {
        socket.close();
        resolve({ connected: true, data });
      });
    });
    socket.on('connect_error', () => {
      socket.close();
      resolve({ connected: false });
    });
    setTimeout(() => {
      socket.close();
      resolve({ connected: false, timedOut: true });
    }, 5000);
  });
  assert.equal(authed.connected, true, 'socket with the announced api key did not connect');
  assert.equal(JSON.stringify(authed.data).includes('chat-from-linked-session'), true, 'authenticated socket did not return the session chats');
});

test('a configured api key is the only value that authorizes the call', { timeout: 180000 }, async (t) => {
  const server = await startServer(t, () => ['--key', PLACEHOLDER_KEY, '--no-generate-api-docs']);
  assertLoopbackBind(server.child.pid, server.port);
  await assertRemoteRefused(server.port);

  const missing = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    body: { args: [] },
  });
  assertRejected(missing, 'POST /getAllChats without the configured key');

  const other = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    headers: { api_key: OTHER_PLACEHOLDER_KEY },
    body: { args: [] },
  });
  assertRejected(other, 'POST /getAllChats with a different key');
  assertNoSessionCalls(server, 'wrong configured key');

  const authed = await request({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path: '/getAllChats',
    headers: { api_key: PLACEHOLDER_KEY },
    body: { args: [] },
  });
  assert.equal(authed.status, 200, `configured api key was rejected (status ${authed.status})`);
  assert.equal(authed.body.includes('chat-from-linked-session'), true, 'configured api key did not return the session chats');
});

test('process control routes require the api key before they stop the process', { timeout: 180000 }, async (t) => {
  const exitServer = await startServer(t, () => ['--key', PLACEHOLDER_KEY, '--no-generate-api-docs']);
  const exitResponse = await request({
    host: '127.0.0.1',
    port: exitServer.port,
    method: 'POST',
    path: '/meta/process/exit',
  });
  assertRejected(exitResponse, 'POST /meta/process/exit');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(exitServer.child.exitCode, null, 'process exited before refusing /meta/process/exit');
  assertNoSessionCalls(exitServer, '/meta/process/exit');

  const restartServer = await startServer(t, () => ['--key', PLACEHOLDER_KEY, '--no-generate-api-docs']);
  const restartResponse = await request({
    host: '127.0.0.1',
    port: restartServer.port,
    method: 'POST',
    path: '/meta/process/restart',
  });
  assertRejected(restartResponse, 'POST /meta/process/restart');
  if (restartResponse.status !== 401 && restartServer.child.exitCode == null) {
    restartServer.child.kill('SIGKILL');
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(restartServer.child.exitCode, null, 'process exited before refusing /meta/process/restart');
  assertNoSessionCalls(restartServer, '/meta/process/restart');
});
