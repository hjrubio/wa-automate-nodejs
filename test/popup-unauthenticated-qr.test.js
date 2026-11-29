/**
 * Spec for the login-popup pairing-QR exposure.
 *
 * These tests describe the safe behavior. They fail while the popup serves
 * the live pairing image with no credential check and listens on every
 * interface. A fix should:
 * - bind the popup to a loopback address unless a public host is configured
 * - refuse the QR route and the socket handshake when the one-time token is
 *   missing or wrong
 * - stop returning the pairing image after the session is authenticated
 *
 * Run: node --test --test-concurrency=1 test/popup-unauthenticated-qr.test.js
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const test = require('node:test');

const CHILD_FLAG = 'POPUP_QR_TEST_CHILD';

if (process.env[CHILD_FLAG] === '1') {
  startPopupChild().catch((error) => {
    process.send({ error: error && error.stack ? error.stack : String(error) });
    process.exit(1);
  });
} else {
  registerTests();
}

function pairingImage() {
  const body = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    crypto.randomBytes(24),
  ]);
  return {
    bytes: body,
    dataUrl: `data:image/png;base64,${body.toString('base64')}`,
  };
}

function nonLoopbackIPv4() {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

function decodeProcAddress(hex) {
  if (hex.length === 8) {
    const bytes = Buffer.from(hex, 'hex');
    return [bytes[3], bytes[2], bytes[1], bytes[0]].join('.');
  }
  const raw = Buffer.alloc(16);
  for (let word = 0; word < 4; word += 1) {
    const part = Buffer.from(hex.slice(word * 8, word * 8 + 8), 'hex');
    raw[word * 4] = part[3];
    raw[word * 4 + 1] = part[2];
    raw[word * 4 + 2] = part[1];
    raw[word * 4 + 3] = part[0];
  }
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(raw.readUInt16BE(i).toString(16));
  return groups.join(':');
}

function isLoopbackAddress(address) {
  const value = String(address).toLowerCase();
  return value.startsWith('127.') || value === '::1' || value === '0:0:0:0:0:0:0:1';
}

function listeningAddresses(port) {
  const found = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      const local = parts[1];
      const state = parts[3];
      if (state !== '0A') continue;
      const [ipHex, portHex] = local.split(':');
      if (Number.parseInt(portHex, 16) !== port) continue;
      found.push(decodeProcAddress(ipHex));
    }
  }
  return found;
}

function httpGet(host, port, requestPath, headers) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: requestPath, headers, timeout: 2000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks),
          error: null,
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ status: 0, body: Buffer.alloc(0), error }));
  });
}

function tcpProbe(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (result) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(2000, () => finish('timeout'));
    socket.once('connect', () => finish('connected'));
    socket.once('error', (error) => finish(error.code || error.message));
  });
}

function assertCredentialDenied(result, secrets, label) {
  const delivered = secrets.filter((secret) => secret && secret.length > 0).filter((secret) => result.body.includes(secret));
  assert.equal(
    delivered.length,
    0,
    `${label} returned the pairing payload without a valid one-time token`,
  );
  const denied = result.status === 401 || result.status === 403;
  assert.ok(
    denied,
    `${label} was not rejected (status ${result.status}, error ${result.error && result.error.code})`,
  );
}

async function collectSocketMessages(host, port, auth) {
  const { io } = require('socket.io-client');
  const messages = [];
  const socket = io(`http://${host}:${port}`, {
    reconnection: false,
    timeout: 2000,
    forceNew: true,
    transports: ['websocket', 'polling'],
    auth: auth || {},
  });
  socket.on('message', (payload) => messages.push(payload));
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 800);
    socket.on('connect_error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  socket.close();
  return messages;
}

function payloadText(messages) {
  return messages.map((message) => {
    try {
      return typeof message === 'string' ? message : JSON.stringify(message);
    } catch (error) {
      return String(message);
    }
  }).join('\n');
}

function startServer(mode) {
  return new Promise((resolve, reject) => {
    const child = fork(path.resolve(__filename), [], {
      env: {
        ...process.env,
        [CHILD_FLAG]: '1',
        POPUP_MODE: mode.qrPopUpOnly ? 'qr-only' : 'page',
        POPUP_STYLE: mode.style,
        POPUP_PORT: mode.port ? String(mode.port) : '',
      },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`popup child did not become ready (${mode.style})`));
    }, 30000);
    const onMessage = (message) => {
      if (!message || message.type === 'process:msg') return;
      if (message.error) {
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(new Error(message.error));
        return;
      }
      if (message.ready) {
        clearTimeout(timer);
        child.off('exit', onExit);
        child.off('message', onMessage);
        resolve({
          child,
          port: message.port,
          url: message.url,
          emit(namespace, data, sessionId) {
            return new Promise((done, fail) => {
              const id = crypto.randomBytes(8).toString('hex');
              const wait = (reply) => {
                if (!reply || reply.id !== id) return;
                child.off('message', wait);
                if (reply.error) fail(new Error(reply.error));
                else done();
              };
              child.on('message', wait);
              child.send({ cmd: 'emit', id, namespace, data, sessionId });
            });
          },
          async stop() {
            child.kill('SIGKILL');
            await new Promise((done) => {
              if (child.exitCode != null || child.signalCode) done();
              else child.once('exit', () => done());
            });
          },
        });
      }
    };
    const onExit = (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`popup child exited early with ${signal || code}`));
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function registerTests() {
  const remoteHost = nonLoopbackIPv4();

  test('README popup:true binds loopback and refuses the pairing QR without a token', async () => {
    const server = await startServer({ style: 'boolean', qrPopUpOnly: false });
    try {
      const victim = pairingImage();
      const other = pairingImage();
      const linkCode = 'CODE12345';
      await server.emit('qr', victim.dataUrl, 'victim');
      await server.emit('qr', other.dataUrl, 'other-session');
      await server.emit('qr', linkCode, 'link-session');
      const secrets = [victim.bytes, other.bytes, Buffer.from(linkCode)];
      await assertPopupClosed(server, remoteHost, secrets, { expectSocket: true, linkCode });
      await server.emit('auth', 'Authenticated', 'victim');
      const afterAuth = await httpGet('127.0.0.1', server.port, '/qr?sessionId=victim');
      assertCredentialDenied(afterAuth, secrets, 'GET /qr after Authenticated');
    } finally {
      await server.stop();
    }
  });

  test('CLI numeric popup port binds loopback and refuses the pairing QR without a token', async () => {
    const port = await freePort();
    const server = await startServer({ style: 'number', qrPopUpOnly: false, port });
    try {
      assert.equal(server.port, port);
      const victim = pairingImage();
      await server.emit('qr', victim.dataUrl, 'victim');
      await assertPopupClosed(server, remoteHost, [victim.bytes], { expectSocket: true });
    } finally {
      await server.stop();
    }
  });

  test('qrPopUpOnly HTTP QR route binds loopback and refuses the pairing image without a token', async () => {
    const port = await freePort();
    const server = await startServer({ style: 'number', qrPopUpOnly: true, port });
    try {
      const victim = pairingImage();
      await server.emit('qr', victim.dataUrl, 'victim');
      await assertPopupClosed(server, remoteHost, [victim.bytes], { expectSocket: false });
      const page = await httpGet('127.0.0.1', server.port, '/');
      if (page.status === 200) {
        assert.equal(page.body.includes(victim.bytes), false);
      } else {
        assert.ok(page.status === 401 || page.status === 403);
      }
    } finally {
      await server.stop();
    }
  });
}

async function assertPopupClosed(server, remoteHost, secrets, options) {
  const unauthenticated = [
    ['/qr?sessionId=victim', undefined],
    ['/qr?sessionId=other-session', undefined],
    ['/qr?sessionId=link-session', undefined],
    ['/qr', undefined],
    ['/qr?token=', undefined],
    ['/qr?token=placeholder', undefined],
    ['/qr?api_key=placeholder', undefined],
    ['/qr', { api_key: 'placeholder', key: 'placeholder' }],
  ];
  for (const [requestPath, headers] of unauthenticated) {
    const result = await httpGet('127.0.0.1', server.port, requestPath, headers);
    assertCredentialDenied(result, secrets, `GET ${requestPath}`);
  }

  const addresses = listeningAddresses(server.port);
  assert.ok(addresses.length > 0, `popup port ${server.port} is not listening`);
  const exposed = addresses.filter((address) => !isLoopbackAddress(address));
  assert.deepEqual(
    exposed,
    [],
    `popup listened on ${addresses.join(', ')} instead of a loopback address`,
  );
  assert.ok(remoteHost, 'this machine has no non-loopback IPv4 address to probe');
  const probe = await tcpProbe(remoteHost, server.port);
  assert.notEqual(
    probe,
    'connected',
    `popup accepted a TCP connection on non-loopback address ${remoteHost}:${server.port}`,
  );
  const remoteQr = await httpGet(remoteHost, server.port, '/qr?sessionId=victim');
  const remoteDelivered = secrets.some((secret) => remoteQr.body.includes(secret));
  assert.equal(remoteDelivered, false, `GET /qr on ${remoteHost} returned the pairing payload`);
  assert.ok(
    remoteQr.error || remoteQr.status === 401 || remoteQr.status === 403,
    `GET /qr on ${remoteHost} was reachable without a token (status ${remoteQr.status})`,
  );

  if (!options.expectSocket) {
    const messages = await collectSocketMessages('127.0.0.1', server.port);
    assert.equal(
      secrets.some((secret) => payloadText(messages).includes(secret.toString('utf8'))),
      false,
      'qrPopUpOnly socket delivered a pairing payload',
    );
    return;
  }

  const before = await collectSocketMessages('127.0.0.1', server.port);
  const withPlaceholder = await collectSocketMessages('127.0.0.1', server.port, { token: 'placeholder' });
  const fresh = pairingImage();
  const during = collectSocketMessages('127.0.0.1', server.port);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await server.emit('qr', fresh.dataUrl, 'victim');
  const streamed = await during;
  const blobs = [payloadText(before), payloadText(withPlaceholder), payloadText(streamed)];
  for (const blob of blobs) {
    for (const secret of secrets) {
      assert.equal(blob.includes(secret.toString('base64')), false, 'socket delivered the pairing image without a valid token');
      assert.equal(blob.includes(secret.toString('utf8')), false, 'socket delivered the pairing payload without a valid token');
    }
    if (options.linkCode) {
      assert.equal(blob.includes(options.linkCode), false, 'socket delivered the link code without a valid token');
    }
    assert.equal(blob.includes(fresh.dataUrl), false, 'socket streamed a new pairing image without a valid token');
  }
}

async function startPopupChild() {
  require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'commonjs', esModuleInterop: true } });
  delete process.env.PORT;
  const { popup } = require('../src/controllers/popup/index.ts');
  const { ev } = require('../src/controllers/events.ts');
  const requestedPort = Number(process.env.POPUP_PORT);
  const config = {
    sessionId: 'victim',
    inDocker: true,
    qrPopUpOnly: process.env.POPUP_MODE === 'qr-only',
    popup: process.env.POPUP_STYLE === 'number' ? requestedPort : true,
  };
  const url = await popup(config);
  const port = Number(new URL(url).port);
  const started = Date.now();
  while (!listeningAddresses(port).length) {
    if (Date.now() - started > 5000) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.send({ ready: true, port, url });
  process.on('message', (message) => {
    if (!message || message.cmd !== 'emit') return;
    ev.emit(`${message.namespace}.${message.sessionId}`, message.data, message.sessionId, message.namespace);
    setTimeout(() => process.send({ emitted: true, id: message.id }), 50);
  });
}
