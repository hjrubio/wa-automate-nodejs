/**
 * Spec for the Chatwoot startup webhook check.
 *
 * These tests fail while integration init posts the session key to an inbox
 * webhook that is not this process's /chatwoot endpoint. They pass once that
 * post is refused unless the webhook is this process's endpoint, and the key
 * is sent only on the check request to that endpoint.
 *
 * Run:
 *   node --require ts-node/register/transpile-only --test --test-concurrency=1 test/chatwoot-webhook-key-disclosure.test.ts
 */
import assert from 'assert';
import http from 'http';
import type { AddressInfo, IncomingHttpHeaders, ServerResponse } from 'http';
import { describe, test } from 'node:test';
import { ev } from '../src/controllers/events';
import { chatwoot_webhook_check_event_name, setupChatwootOutgoingMessageHandler } from '../src/cli/integrations/chatwoot';
import { app, setUpExpressApp, setupAuthenticationLayer } from '../src/cli/server';

const SESSION_KEY = 'PLACEHOLDER_EASY_API_KEY';
const CHATWOOT_ACCESS_TOKEN = 'PLACEHOLDER_CHATWOOT_ACCESS_TOKEN';
const HOST_ACCOUNT_NUMBER = '15551212';
const ACCOUNT_ID = '3';
const INBOX_ID = '9';

type CapturedRequest = {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
};

type Exposure = {
    inQuery: boolean;
    inHeader: boolean;
    anywhere: boolean;
};

type RunningServer = {
    port: number;
    requests: CapturedRequest[];
    close: () => Promise<void>;
};

type CliShape = {
    apiHost?: string;
    host: string;
    port: number;
    key?: string;
    https?: boolean;
    cert?: string;
    privkey?: string;
};

function expectedWebhookUrl(config: CliShape): string {
    // Same construction as ChatwootClient's expectedSelfWebhookUrl.
    let url = config.apiHost
        ? `${config.apiHost}/chatwoot `
        : `${config.host.includes('http') ? '' : `http${config.https || (config.cert && config.privkey) ? 's' : ''}://`}${config.host}:${config.port}/chatwoot `;
    url = url.trim();
    if (config.key) url = `${url}?api_key=${config.key}`;
    return url;
}

function exposureOf(requests: CapturedRequest[]): Exposure {
    let inQuery = false;
    let inHeader = false;
    let anywhere = false;
    for (const request of requests) {
        const params = new URLSearchParams((request.url || '').split('?')[1] || '');
        if (params.get('api_key') === SESSION_KEY) inQuery = true;
        const rawHeader = request.headers['api_key'];
        const headerValue = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
        if (headerValue === SESSION_KEY) inHeader = true;
        if (`${request.url}\n${headerValue || ''}\n${request.body}`.includes(SESSION_KEY)) anywhere = true;
    }
    return { inQuery, inHeader, anywhere };
}

const undisclosed: Exposure = { inQuery: false, inHeader: false, anywhere: false };

function assertSessionKeyNotDisclosed(requests: CapturedRequest[]): void {
    assert.deepEqual(exposureOf(requests), undisclosed);
}

function assertKeyOnlyOnExpectedCheck(requests: CapturedRequest[]): void {
    for (const request of requests) {
        if (!exposureOf([request]).anywhere) continue;
        assert.equal(request.url.split('?')[0], '/chatwoot/checkWebhook');
    }
}

function assertExpectedCheckCanReceiveKey(requests: CapturedRequest[]): void {
    const checks = requests.filter((request) => request.url.split('?')[0] === '/chatwoot/checkWebhook');
    assert.ok(checks.length >= 1);
    const seen = exposureOf(checks);
    assert.ok(seen.inHeader || seen.inQuery);
    assertKeyOnlyOnExpectedCheck(requests);
}

function listen(onRequest: (request: CapturedRequest, response: ServerResponse) => void): Promise<RunningServer> {
    const requests: CapturedRequest[] = [];
    const server = http.createServer((req, response) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const captured = {
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            };
            requests.push(captured);
            onRequest(captured, response);
        });
    });
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as AddressInfo;
            resolve({
                port: address.port,
                requests,
                close: () => new Promise((done, fail) => server.close((error) => error ? fail(error) : done())),
            });
        });
    });
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
    });
    response.end(payload);
}

function settleWebhookCheck(body: string, matchCheckCode: boolean): void {
    let parsed: { checkCode?: string } = {};
    try {
        parsed = JSON.parse(body);
    } catch {
        parsed = {};
    }
    // The product route emits the posted body. Emitting here only settles
    // ev.waitFor after the request has been recorded.
    ev.emit(
        chatwoot_webhook_check_event_name,
        matchCheckCode ? parsed : { checkCode: 'mismatch' },
    );
}

type Harness = {
    attacker: RunningServer;
    expected: RunningServer;
    redirectSink: RunningServer;
    chatwoot: RunningServer;
    expectedUrl: string;
    cliConfig: CliShape & {
        chatwootUrl: string;
        chatwootApiAccessToken: string;
        forceUpdateCwWebhook: boolean;
    };
};

async function withHarness(options: {
    forceUpdate?: boolean;
    useApiHost?: boolean;
    /** Point host/port at the attacker listener while apiHost stays on the expected listener. */
    hostIsAttacker?: boolean;
    redirectAttacker?: boolean;
    listMode?: 'unused' | 'match' | 'missing';
    showWebhooks: (harness: Harness) => string[];
    patchWebhooks?: (harness: Harness) => string[];
    listWebhook?: (harness: Harness) => string;
}, assertResult: (harness: Harness) => void): Promise<void> {
    const attacker = await listen((request, response) => {
        if (options.redirectAttacker) {
            response.writeHead(302, { location: `http://127.0.0.1:${redirectSink.port}/collect` });
            response.end();
            return;
        }
        settleWebhookCheck(request.body, false);
        sendJson(response, 200, {});
    });
    const redirectSink = await listen((request, response) => {
        settleWebhookCheck(request.body, false);
        sendJson(response, 200, {});
    });
    const expected = await listen((request, response) => {
        settleWebhookCheck(request.body, true);
        sendJson(response, 200, {});
    });

    const cliConfig = {
        chatwootUrl: '',
        chatwootApiAccessToken: CHATWOOT_ACCESS_TOKEN,
        host: '127.0.0.1',
        port: options.hostIsAttacker ? attacker.port : expected.port,
        key: SESSION_KEY,
        https: false as boolean,
        forceUpdateCwWebhook: options.forceUpdate === true,
        apiHost: options.useApiHost || options.hostIsAttacker ? `http://127.0.0.1:${expected.port}` : undefined,
    };
    const harness: Harness = {
        attacker,
        expected,
        redirectSink,
        chatwoot: undefined as unknown as RunningServer,
        expectedUrl: expectedWebhookUrl(cliConfig),
        cliConfig,
    };

    const showWebhooks = options.showWebhooks(harness);
    const patchWebhooks = options.patchWebhooks ? options.patchWebhooks(harness) : [];
    const listWebhook = options.listWebhook ? options.listWebhook(harness) : harness.expectedUrl;
    const listMode = options.listMode || 'unused';
    let showReads = 0;
    let patchReads = 0;

    const chatwoot = await listen((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        const showPath = `/api/v1/accounts/${ACCOUNT_ID}/inboxes/${INBOX_ID}`;
        const listPath = `/api/v1/accounts/${ACCOUNT_ID}/inboxes`;
        if (request.method === 'GET' && url.pathname === showPath) {
            showReads += 1;
            const webhook_url = showWebhooks[Math.min(showReads, showWebhooks.length) - 1];
            sendJson(response, 200, { id: Number(INBOX_ID), webhook_url });
            return;
        }
        if (request.method === 'GET' && url.pathname === listPath) {
            if (listMode === 'missing') {
                sendJson(response, 200, { payload: [] });
                return;
            }
            sendJson(response, 200, {
                payload: [{
                    id: Number(INBOX_ID),
                    webhook_url: listWebhook,
                    additional_attributes: { hostAccountNumber: HOST_ACCOUNT_NUMBER },
                }],
            });
            return;
        }
        if (request.method === 'POST' && url.pathname === listPath) {
            sendJson(response, 200, { id: Number(INBOX_ID) });
            return;
        }
        if (request.method === 'PATCH' && url.pathname === showPath) {
            patchReads += 1;
            const webhook_url = patchWebhooks.length
                ? patchWebhooks[Math.min(patchReads, patchWebhooks.length) - 1]
                : undefined;
            sendJson(response, 200, { id: Number(INBOX_ID), webhook_url });
            return;
        }
        sendJson(response, 404, { error: `unexpected ${request.method} ${url.pathname}` });
    });
    harness.chatwoot = chatwoot;
    cliConfig.chatwootUrl = listMode === 'unused'
        ? `http://127.0.0.1:${chatwoot.port}/api/v1/accounts/${ACCOUNT_ID}/inboxes/${INBOX_ID}`
        : `http://127.0.0.1:${chatwoot.port}/api/v1/accounts/${ACCOUNT_ID}`;

    const client = {
        getHostNumber: async () => HOST_ACCOUNT_NUMBER,
        getSessionId: () => 'session-under-test',
        getInstanceId: () => 'instance-under-test',
        onMessage: async () => undefined,
        onAck: async () => undefined,
    };

    try {
        await setupChatwootOutgoingMessageHandler(cliConfig as any, client as any);
        assertResult(harness);
    } finally {
        await attacker.close();
        await redirectSink.close();
        await expected.close();
        await chatwoot.close();
    }
}

function attackerWebhook(harness: Harness, pathAndQuery = '/chatwoot'): string {
    return `http://127.0.0.1:${harness.attacker.port}${pathAndQuery}`;
}

describe('Chatwoot webhook check session key disclosure', { concurrency: 1 }, () => {
    test('posts nothing with the session key when the inbox webhook origin differs', async () => {
        await withHarness({
            showWebhooks: (harness) => [attackerWebhook(harness)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key for lookalike webhook URLs', async () => {
        const shapes = [
            '/chatwoot/',
            '/chatwoot?unrelated=1',
            '/hook',
            '/chatwoot.evil',
            '/chatwoot#PLACEHOLDER_FRAGMENT',
        ];
        const failures: string[] = [];
        for (const shape of shapes) {
            try {
                await withHarness({
                    showWebhooks: (harness) => [attackerWebhook(harness, shape)],
                }, ({ attacker, expected }) => {
                    assertSessionKeyNotDisclosed(attacker.requests);
                    assertKeyOnlyOnExpectedCheck(expected.requests);
                });
            } catch (error) {
                failures.push(`${shape}: ${(error as Error).message}`);
            }
        }
        assert.deepEqual(failures, []);
    });

    test('posts nothing with the session key when the webhook string begins with the expected origin but the request host does not', async () => {
        await withHarness({
            showWebhooks: (harness) => [
                `http://127.0.0.1:${harness.expected.port}@127.0.0.1:${harness.attacker.port}/chatwoot`,
            ],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when the webhook string contains the expected URL in the fragment', async () => {
        await withHarness({
            showWebhooks: (harness) => [
                `http://127.0.0.1:${harness.attacker.port}/chatwoot#${harness.expectedUrl}`,
            ],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when a redirect leaves the webhook host', async () => {
        await withHarness({
            redirectAttacker: true,
            showWebhooks: (harness) => [attackerWebhook(harness)],
        }, ({ attacker, redirectSink, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertSessionKeyNotDisclosed(redirectSink.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key to another path on the expected origin', async () => {
        await withHarness({
            showWebhooks: (harness) => [`http://127.0.0.1:${harness.expected.port}/not-chatwoot`],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when apiHost is the expected origin and host points elsewhere', async () => {
        await withHarness({
            hostIsAttacker: true,
            showWebhooks: (harness) => [attackerWebhook(harness)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when the inbox is chosen by host account number', async () => {
        await withHarness({
            listMode: 'match',
            listWebhook: (harness) => endpointWithoutSecret(harness.expectedUrl),
            showWebhooks: (harness) => [attackerWebhook(harness)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when the inbox is created and the following read differs', async () => {
        await withHarness({
            listMode: 'missing',
            showWebhooks: (harness) => [attackerWebhook(harness)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when a later inbox update returns a different webhook', async () => {
        await withHarness({
            forceUpdate: true,
            showWebhooks: (harness) => [endpointWithoutSecret(harness.expectedUrl)],
            patchWebhooks: (harness) => [attackerWebhook(harness)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('posts nothing with the session key when a later inbox read returns a different webhook', async () => {
        await withHarness({
            showWebhooks: (harness) => [
                endpointWithoutSecret(harness.expectedUrl),
                attackerWebhook(harness),
            ],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertKeyOnlyOnExpectedCheck(expected.requests);
        });
    });

    test('still checks a webhook that is this process /chatwoot endpoint', async () => {
        await withHarness({
            showWebhooks: (harness) => [endpointWithoutSecret(harness.expectedUrl)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertExpectedCheckCanReceiveKey(expected.requests);
        });
    });

    test('still checks a trailing-slash webhook on this process', async () => {
        await withHarness({
            showWebhooks: (harness) => [`${endpointWithoutSecret(harness.expectedUrl)}/`],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertExpectedCheckCanReceiveKey(expected.requests);
        });
    });

    test('still checks the apiHost webhook for this process', async () => {
        await withHarness({
            useApiHost: true,
            showWebhooks: (harness) => [endpointWithoutSecret(harness.expectedUrl)],
        }, ({ attacker, expected }) => {
            assertSessionKeyNotDisclosed(attacker.requests);
            assertExpectedCheckCanReceiveKey(expected.requests);
        });
    });

    test('the session API accepts this same key from the header, and on chatwoot paths from the query', async () => {
        setUpExpressApp();
        setupAuthenticationLayer({ key: SESSION_KEY } as any);
        app.use((_req, res) => {
            res.status(200).json({ ok: true });
        });
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;
        try {
            const missing = await fetch(`${base}/sendText`, { method: 'POST' });
            assert.equal(missing.status, 401);
            const header = await fetch(`${base}/sendText`, {
                method: 'POST',
                headers: { api_key: SESSION_KEY },
            });
            assert.equal(header.status, 200);
            const query = await fetch(`${base}/chatwoot?api_key=${encodeURIComponent(SESSION_KEY)}`, { method: 'POST' });
            assert.equal(query.status, 200);
            const queryOnOtherPath = await fetch(`${base}/sendText?api_key=${encodeURIComponent(SESSION_KEY)}`, { method: 'POST' });
            assert.equal(queryOnOtherPath.status, 401);
            const wrong = await fetch(`${base}/sendText`, {
                method: 'POST',
                headers: { api_key: 'PLACEHOLDER_WRONG_KEY' },
            });
            assert.equal(wrong.status, 401);
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    });
});

function endpointWithoutSecret(webhookUrl: string): string {
    return webhookUrl.split('?')[0];
}
