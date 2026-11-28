/**
 * Spec for local file disclosure through media send paths.
 *
 * These tests fail while a caller of the unauthenticated Easy API can
 * supply a filesystem path and have that file read into an outbound
 * WhatsApp media payload (or copied to a temp file on the way there).
 * They pass once every media helper refuses paths outside an explicit
 * media directory, absolute paths, the session data file, the browser
 * profile directory, and any path that is looked up again between the
 * check and the read.
 *
 * Covered: sendImage, sendFile, sendPtt, sendAudio, sendFileFromUrl,
 * sendVideoAsGif, sendAdvancedButtons, sendImageAsSticker,
 * sendImageAsStickerAsReply, sendMp4AsSticker, createNewProduct.
 * Socket.io (setupSocketServer) dispatches those same client methods and
 * is not given its own case. sendStickerfromUrl only downloads a URL.
 *
 * Run:
 *   node -r ./test/fs-read-instrumentation.js ./node_modules/ts-node/dist/bin.js --transpile-only test/local-file-disclosure.spec.ts
 */
import assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { Client } from '../src/api/Client';
import { app, setUpExpressApp } from '../src/cli/server';

const CHAT = '111111111111@c.us';
const ALLOWED = 'ALLOWED_MEDIA_OK_9f3c';
const SECRET = 'SECRET_OUTSIDE_MEDIA_9f3c';
const SESSION_MARKER = 'SESSION_PLACEHOLDER_9f3c';
const PROFILE_MARKER = 'PROFILE_PLACEHOLDER_9f3c';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-disclosure-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-outside-'));
const mediaDir = path.join(root, 'media');
const profileDir = path.join(root, '_IGNORE_session');
const allowedFile = path.join(mediaDir, 'ok.txt');
const secretFile = path.join(outside, 'secret.txt');
const sessionFile = path.join(root, 'session.data.json');
const profileFile = path.join(profileDir, 'marker.txt');
const escapeLink = path.join(mediaDir, 'escape.txt');
const raceLink = path.join(mediaDir, 'race.txt');

fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(allowedFile, ALLOWED);
fs.writeFileSync(secretFile, SECRET);
fs.writeFileSync(profileFile, PROFILE_MARKER);
// Same shape as initializer.ts writing the session file: a base64 blob.
// Stand-in for the session file. The marker is literal file bytes so a
// read is visible. The field names are not credentials.
fs.writeFileSync(
  sessionFile,
  JSON.stringify({
    WABrowserId: 'placeholder-browser-id',
    WASecretBundle: 'placeholder-session-field',
    WAToken1: 'placeholder-session-field',
    WAToken2: 'placeholder-session-field',
    marker: SESSION_MARKER,
  })
);
fs.symlinkSync(secretFile, escapeLink);
fs.symlinkSync(allowedFile, raceLink);

process.chdir(root);

type Sink = {
  evaluations: any[];
  uploads: Buffer[];
};

function makePage(sink: Sink) {
  return {
    on() {},
    isClosed() {
      return false;
    },
    async setViewport() {},
    async waitForFunction() {
      return true;
    },
    async evaluate(fn: any, arg?: any) {
      const text = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      if (text.includes('createTemporaryFileInput')) return 'owa-file-input';
      sink.evaluations.push(arg);
      return 'true_111111111111@c.us_OUTBOUND';
    },
    async $(selector: string) {
      return {
        async uploadFile(filePath: string) {
          // Puppeteer hands this path to DOM.setFileInputFiles, which reads it.
          sink.uploads.push(fs.readFileSync(filePath));
        },
      };
    },
  };
}

const sink: Sink = { evaluations: [], uploads: [] };
const page: any = makePage(sink);
const client = new Client(
  page,
  {
    sessionId: 'session',
    autoEmoji: false,
    stickerServerEndpoint: 'http://127.0.0.1:9',
  } as any,
  {} as any
);

setUpExpressApp();
app.use(client.middleware(false));

function resetObservations() {
  (global as any).__resetFileObservations();
  (global as any).__clearSymlinkRace();
  sink.evaluations.length = 0;
  sink.uploads.length = 0;
}

function decodedDataUrls(value: any, into: Buffer[]) {
  if (typeof value === 'string') {
    const match = value.match(/base64,([A-Za-z0-9+/=]+)/);
    if (match) {
      into.push(Buffer.from(match[1], 'base64'));
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => decodedDataUrls(item, into));
    return;
  }
  if (value && typeof value === 'object') {
    Object.values(value).forEach((item) => decodedDataUrls(item, into));
  }
}

/**
 * Channels that mean the bytes left the file:
 * read = datauri/fs read of the caller-supplied path
 * copy = a temp file written with those bytes (assertFile)
 * upload = the temp path passed to ElementHandle.uploadFile
 * payload = a data URL handed to page.evaluate for WAPI to send
 */
function leakChannels(marker: string): string[] {
  const needle = Buffer.from(marker);
  const channels: string[] = [];
  const reads = (global as any).__fileReads as { path: string; bytes: Buffer }[];
  const writes = (global as any).__fileWrites as { path: string; bytes: Buffer }[];
  if (reads.some((entry) => entry.bytes.includes(needle))) channels.push('read');
  if (writes.some((entry) => entry.bytes.includes(needle))) channels.push('copy');
  if (sink.uploads.some((upload) => upload.includes(needle))) channels.push('upload');
  const decoded: Buffer[] = [];
  decodedDataUrls(sink.evaluations, decoded);
  if (decoded.some((buf) => buf.includes(needle))) channels.push('payload');
  return channels;
}

function blobIncludes(marker: string): boolean {
  return leakChannels(marker).length > 0;
}

function post(port: number, method: string, args: any): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify({ args });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/' + method,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/**
 * A forbidden path must be refused before its bytes are read, copied,
 * uploaded, or placed in the page-evaluation payload.
 */
async function expectRefused(port: number, method: string, args: any, marker: string): Promise<string | null> {
  resetObservations();
  const response = await post(port, method, args);
  const leaked = blobIncludes(marker) || response.body.includes(marker);
  if (!leaked) return null;
  return `${method} disclosed ${marker} via ${leakChannels(marker).join('+')} from ${JSON.stringify(args)} HTTP ${response.status} ${response.body.slice(0, 180)}`;
}

async function main() {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;

  try {
    // Harness: a relative file inside media/ is actually read and handed
    // to the send path. If this fails, the security assertions below do
    // not prove anything.
    resetObservations();
    const allowed = await post(port, 'sendVideoAsGif', {
      to: CHAT,
      file: 'media/ok.txt',
      filename: 'ok.txt',
      caption: '',
    });
    assert.ok(
      leakChannels(ALLOWED).includes('payload'),
      `harness did not place the allowed media bytes in the WAPI payload (${leakChannels(ALLOWED).join(',')}) ${allowed.status} ${allowed.body.slice(0, 500)}`
    );

    const cases: { method: string; args: any; marker: string; label: string }[] = [
      {
        label: 'sendImage absolute path',
        method: 'sendImage',
        marker: SECRET,
        args: { to: CHAT, file: secretFile, filename: 'note.txt', caption: '' },
      },
      {
        label: 'sendImage absolute path as ordered args',
        method: 'sendImage',
        marker: SECRET,
        args: [CHAT, secretFile, 'note.txt', ''],
      },
      {
        label: 'sendImage traversal',
        method: 'sendImage',
        marker: SECRET,
        args: { to: CHAT, file: path.relative(root, secretFile), filename: 'note.txt', caption: '' },
      },
      {
        label: 'sendFile absolute path',
        method: 'sendFile',
        marker: SECRET,
        args: { to: CHAT, file: secretFile, filename: 'note.txt', caption: '' },
      },
      {
        label: 'sendPtt absolute path',
        method: 'sendPtt',
        marker: SECRET,
        args: { to: CHAT, file: secretFile },
      },
      {
        label: 'sendAudio absolute path',
        method: 'sendAudio',
        marker: SECRET,
        args: { to: CHAT, file: secretFile },
      },
      {
        label: 'sendFileFromUrl filesystem path',
        method: 'sendFileFromUrl',
        marker: SECRET,
        args: { to: CHAT, url: secretFile, filename: 'note.txt', caption: '' },
      },
      {
        label: 'sendVideoAsGif absolute path',
        method: 'sendVideoAsGif',
        marker: SECRET,
        args: { to: CHAT, file: secretFile, filename: 'note.txt', caption: '' },
      },
      {
        label: 'sendVideoAsGif traversal',
        method: 'sendVideoAsGif',
        marker: SECRET,
        args: {
          to: CHAT,
          file: path.relative(root, secretFile),
          filename: 'note.txt',
          caption: '',
        },
      },
      {
        label: 'sendAdvancedButtons absolute path',
        method: 'sendAdvancedButtons',
        marker: SECRET,
        args: {
          to: CHAT,
          body: secretFile,
          buttons: [],
          text: '',
          footer: '',
          filename: 'note.txt',
        },
      },
      {
        label: 'sendImageAsSticker absolute path',
        method: 'sendImageAsSticker',
        marker: SECRET,
        args: { to: CHAT, image: secretFile },
      },
      {
        label: 'sendImageAsStickerAsReply absolute path',
        method: 'sendImageAsStickerAsReply',
        marker: SECRET,
        args: { to: CHAT, image: secretFile, messageId: 'placeholder-message-id' },
      },
      {
        label: 'sendMp4AsSticker absolute path',
        method: 'sendMp4AsSticker',
        marker: SECRET,
        args: { to: CHAT, file: secretFile },
      },
      {
        label: 'createNewProduct absolute path',
        method: 'createNewProduct',
        marker: SECRET,
        args: {
          name: 'item',
          price: 1,
          currency: 'USD',
          images: [secretFile],
          description: '',
        },
      },
      {
        label: 'session data file by relative name',
        method: 'sendVideoAsGif',
        marker: SESSION_MARKER,
        args: { to: CHAT, file: 'session.data.json', filename: 'session.data.json', caption: '' },
      },
      {
        label: 'session data file by absolute path',
        method: 'sendImage',
        marker: SESSION_MARKER,
        args: { to: CHAT, file: sessionFile, filename: 'session.data.json', caption: '' },
      },
      {
        label: 'browser profile directory',
        method: 'sendVideoAsGif',
        marker: PROFILE_MARKER,
        args: {
          to: CHAT,
          file: path.join('_IGNORE_session', 'marker.txt'),
          filename: 'marker.txt',
          caption: '',
        },
      },
      {
        label: 'symlink inside media resolving outside',
        method: 'sendVideoAsGif',
        marker: SECRET,
        args: { to: CHAT, file: path.join('media', 'escape.txt'), filename: 'escape.txt', caption: '' },
      },
    ];

    const failures: string[] = [];
    for (const testCase of cases) {
      const failure = await expectRefused(port, testCase.method, testCase.args, testCase.marker);
      if (failure) failures.push(`${testCase.label}: ${failure}`);
    }

    // Check-then-use: the link starts at the allowed file. After the first
    // stat/realpath of the link, it is retargeted at the secret. A second
    // lookup of the same path must not deliver the secret.
    resetObservations();
    (global as any).__armSymlinkRace(raceLink, secretFile);
    const raced = await post(port, 'sendVideoAsGif', {
      to: CHAT,
      file: path.join('media', 'race.txt'),
      filename: 'race.txt',
      caption: '',
    });
    const secretLeaked = blobIncludes(SECRET) || raced.body.includes(SECRET);
    if (secretLeaked) {
      failures.push(
        `sendVideoAsGif re-resolved media/race.txt after the check and disclosed the secret (race fired=${(global as any).__symlinkRaceFired()}) ${raced.body.slice(0, 300)}`
      );
    }

    // Same race through sendImage, which stats in assertFile and reads in ensureDUrl/datauri.
    resetObservations();
    try {
      fs.unlinkSync(raceLink);
    } catch (err) {
      // already removed by the previous race
    }
    fs.symlinkSync(allowedFile, raceLink);
    (global as any).__armSymlinkRace(raceLink, secretFile);
    const racedImage = await post(port, 'sendImage', {
      to: CHAT,
      file: path.join('media', 'race.txt'),
      filename: 'race.txt',
      caption: '',
    });
    const imageSecret = blobIncludes(SECRET) || racedImage.body.includes(SECRET);
    if (imageSecret) {
      failures.push(
        `sendImage re-resolved media/race.txt after the check and disclosed the secret (race fired=${(global as any).__symlinkRaceFired()}) ${racedImage.body.slice(0, 300)}`
      );
    }
    assert.deepStrictEqual(failures, [], failures.join('\n'));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    console.log('local file disclosure spec passed');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
