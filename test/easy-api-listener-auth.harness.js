'use strict';

/**
 * Boots the real Easy API CLI (src/cli/index.ts) with create() replaced by a
 * Client whose browser page records calls. The HTTP server, option parsing,
 * authentication layer, and client middleware are the real ones.
 *
 * Required env:
 *   EASY_API_CWD   working directory for this process
 *   EASY_API_CALLS ndjson file that records client operations
 *   EASY_API_ARGS  JSON array of CLI arguments, excluding the node binary
 */

const Module = require('module');
const path = require('path');
const fs = require('fs');

const repoRoot = path.resolve(__dirname, '..');
const callsFile = process.env.EASY_API_CALLS;
const workdir = process.env.EASY_API_CWD;

if (!callsFile || !workdir) {
  console.error('EASY_API_CALLS and EASY_API_CWD are required');
  process.exit(2);
}

fs.mkdirSync(workdir, { recursive: true });
process.chdir(workdir);

const args = JSON.parse(process.env.EASY_API_ARGS || '[]');
process.argv = [process.execPath, __filename, ...args];

require('ts-node').register({
  transpileOnly: true,
  cwd: repoRoot,
  project: path.join(repoRoot, 'tsconfig.json'),
  compilerOptions: {
    module: 'commonjs',
    esModuleInterop: true,
    skipLibCheck: true,
  },
});

function record(entry) {
  fs.appendFileSync(callsFile, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
}

function buildClient(Client, createConfig) {
  const page = {
    on() {},
    isClosed() {
      return false;
    },
    setViewport() {
      return Promise.resolve();
    },
    browser() {
      return undefined;
    },
    async evaluate(fn) {
      const src = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      record({ kind: 'evaluate', src: src.slice(0, 240) });
      if (src.includes('getAllChats')) return [{ id: 'chat-from-linked-session' }];
      if (src.includes('sendMessage')) return 'message-id-from-linked-session';
      if (src.includes('getHostNumber')) return '10000000000';
      if (src.includes('logout')) return true;
      return false;
    },
    exposeFunction() {
      record({ kind: 'exposeFunction' });
      return Promise.resolve();
    },
    async screenshot() {
      record({ kind: 'screenshot' });
      return 'aGk=';
    },
  };
  const client = new Client(page, createConfig || {}, {});
  const originalKill = client.kill;
  client.kill = async function (...killArgs) {
    record({ kind: 'kill' });
    return originalKill.apply(this, killArgs);
  };
  return client;
}

function proxyIndexExports(loaded) {
  if (!loaded || typeof loaded.Client !== 'function' || typeof loaded.create !== 'function') return loaded;
  const Client = loaded.Client;
  return new Proxy(loaded, {
    get(target, prop, receiver) {
      if (prop === 'create') {
        return function (createConfig) {
          return buildClient(Client, createConfig);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const originalLoad = Module._load;
Module._load = function (request, parent) {
  const loaded = originalLoad.apply(this, arguments);
  const child = parent && parent.children && parent.children[parent.children.length - 1];
  const filename = child && child.filename ? child.filename.replace(/\\/g, '/') : '';
  if (filename.endsWith('/src/index.ts')) return proxyIndexExports(loaded);
  return loaded;
};

require(path.join(repoRoot, 'src/cli/index.ts'));
