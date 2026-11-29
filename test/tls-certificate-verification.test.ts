/**
 * Session browser must reject an untrusted certificate for WhatsApp Web.
 *
 * The default launch (create() -> initPage() -> initBrowser()) is what operators
 * run. These tests drive that launch. A local HTTPS server stands in for an
 * on-path attacker: it presents a self-signed certificate for web.whatsapp.com
 * and is reached only through Chromium's host-mapping rule, which the test adds
 * as an extra chromium argument. That rule is routing for the harness. It does
 * not disable certificate checks.
 *
 * The assertions fail while the default argument list still causes Chrome to
 * complete TLS to that server, and pass once certificate verification stays on.
 *
 * Run:
 *   npx ts-node --transpile-only test/tls-certificate-verification.test.ts
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import puppeteer, { executablePath } from 'puppeteer';
import { initPage } from '../src/controllers/browser';

const HOST = 'web.whatsapp.com';
const NAV_URL = `https://${HOST}/`;
const NAV_TIMEOUT_MS = 20000;

interface Hit {
  host: string | undefined;
  url: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function makeCertificate(dir: string): { cert: string; key: string } {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-nodes',
      '-subj',
      `/CN=${HOST}`,
      '-addext',
      `subjectAltName=DNS:${HOST}`,
    ],
    { stdio: 'ignore' }
  );
  return { cert, key };
}

function listen(cert: string, key: string, hits: Hit[]): Promise<{ server: https.Server; port: number }> {
  const server = https.createServer(
    { cert: fs.readFileSync(cert), key: fs.readFileSync(key) },
    (req, res) => {
      hits.push({ host: req.headers.host, url: req.url || '/' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>impostor</title></head><body>impostor</body></html>');
    }
  );
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('test server did not bind a TCP port'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function hostRule(port: number): string {
  // Mapped by Chrome's host-mapping rules (MAP pattern replacement:port).
  // Keeps the navigation on the loopback impostor instead of the public site.
  return `--host-resolver-rules=MAP ${HOST}:443 127.0.0.1:${port}`;
}

function isCertificateRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ERR_CERT_/.test(message);
}

async function closeQuietly(closer: (() => Promise<unknown>) | undefined): Promise<void> {
  if (!closer) return;
  await closer().catch(() => undefined);
}

function killBrowsersUsing(dir: string): void {
  try {
    const listing = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
    for (const line of listing.split('\n')) {
      if (!line.includes(dir) || !line.includes('chrome')) continue;
      const pid = Number(line.trim().split(/\s+/, 1)[0]);
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  } catch {
    // ps unavailable
  }
}

async function controlBrowserRejectsUntrustedCert(rule: string): Promise<void> {
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: executablePath(),
    args: ['--no-sandbox', '--disable-setuid-sandbox', rule],
  });
  try {
    const page = await browser.newPage();
    let error: unknown;
    try {
      await page.goto(NAV_URL, { timeout: NAV_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
    } catch (caught) {
      error = caught;
    }
    assert(
      isCertificateRejection(error),
      `harness control: Chrome ${executablePath()} accepted or failed for a non-certificate reason: ${
        error instanceof Error ? error.message : error
      }`
    );
  } finally {
    await browser.close();
  }
}

async function sessionLaunchMustRejectUntrustedCert(rule: string, sessionDir: string): Promise<void> {
  // create() defaults that reach initBrowser. skipUpdateCheck is not read by
  // initPage; multiDevice is set by create() before it calls initPage.
  const config: Record<string, unknown> = {
    sessionId: 'tls-cert-test',
    sessionDataPath: sessionDir,
    multiDevice: true,
    eventMode: true,
    waitForRipeSession: true,
    deleteSessionDataOnLogout: true,
    disableSpins: true,
    chromiumArgs: [rule],
  };
  const spinner = {
    info() {},
    succeed() {},
    fail() {},
    start() {},
    emit() {},
    remove() {},
  };
  const qrManager = {
    async waitFirstQr() {},
  };

  let page: Awaited<ReturnType<typeof initPage>> | undefined;
  let error: unknown;
  try {
    page = await initPage(
      'tls-cert-test',
      config as never,
      qrManager as never,
      undefined,
      spinner as never
    );
  } catch (caught) {
    error = caught;
  } finally {
    await closeQuietly(page ? () => page!.browser().close() : undefined);
    killBrowsersUsing(sessionDir);
  }

  assert(
    isCertificateRejection(error),
    `default session launch completed or failed without a certificate error: ${
      error instanceof Error ? error.message : error === undefined ? 'navigation succeeded' : error
    }`
  );
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cert-'));
  const { cert, key } = makeCertificate(root);
  const hits: Hit[] = [];
  const { server, port } = await listen(cert, key, hits);
  const rule = hostRule(port);
  const sessionDir = path.join(root, 'session');
  fs.mkdirSync(sessionDir, { recursive: true });
  let failed = false;
  try {
    const beforeControl = hits.length;
    await controlBrowserRejectsUntrustedCert(rule);
    assert(
      hits.length === beforeControl,
      `harness control: Chrome sent an HTTP request to the untrusted server (${JSON.stringify(hits)})`
    );

    const beforeProduct = hits.length;
    await sessionLaunchMustRejectUntrustedCert(rule, sessionDir);
    assert(
      hits.length === beforeProduct,
      `default session launch sent an HTTP request over the untrusted certificate: ${JSON.stringify(
        hits.slice(beforeProduct)
      )}`
    );
    console.log('PASS: default session launch rejected the untrusted certificate');
  } catch (error) {
    failed = true;
    console.error(error instanceof Error ? error.stack || error.message : error);
    if (hits.length) {
      console.error(`impostor server received: ${JSON.stringify(hits)}`);
    }
    process.exitCode = 1;
  } finally {
    killBrowsersUsing(sessionDir);
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
    if (failed) {
      // exitCode is already set
    }
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
