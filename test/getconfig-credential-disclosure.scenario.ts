/**
 * Exercises the Easy API getConfig path.
 *
 * These checks describe the intended behavior: a caller of getConfig must not
 * receive secret material that was stored from the CLI, a config file, or
 * WA_* environment variables. They fail while that material is still serialized
 * into the response.
 */
import assert from "assert";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { io as ioClient } from "socket.io-client";
import { Client } from "../src/api/Client";
import * as cliServer from "../src/cli/server";
import { cli } from "../src/cli/setup";

const placeholders = {
  licenseKey: "placeholder-license-key",
  chatwootApiAccessToken: "placeholder-chatwoot-token",
  sessionDataBucketAuth: "placeholder-session-bucket-auth",
  accessKeyId: "placeholder-access-key-id",
  secretAccessKey: "placeholder-secret-access-key",
  apiKey: "placeholder-api-key",
  sessionData: "placeholder-session-data",
  proxyPassword: "placeholder-proxy-password",
  devtoolsPass: "placeholder-devtools-pass",
  browserWSEndpoint: "ws://127.0.0.1:9/placeholder-browser",
  webhookPassword: "placeholder-webhook-password",
  webhookUrl: "https://example.invalid/hook",
  bucket: "placeholder-bucket",
};

const secretFields: Array<[string, string]> = [
  ["licenseKey", placeholders.licenseKey],
  ["chatwootApiAccessToken", placeholders.chatwootApiAccessToken],
  ["sessionDataBucketAuth", placeholders.sessionDataBucketAuth],
  ["cloudUploadOptions.accessKeyId", placeholders.accessKeyId],
  ["cloudUploadOptions.secretAccessKey", placeholders.secretAccessKey],
  ["key", placeholders.apiKey],
  ["sessionData", placeholders.sessionData],
  ["proxyServerCredentials.password", placeholders.proxyPassword],
  ["devtools.pass", placeholders.devtoolsPass],
  ["browserWSEndpoint", placeholders.browserWSEndpoint],
  ["webhook.requestConfig.auth.password", placeholders.webhookPassword],
];

function cloudUploadOptions() {
  return {
    provider: "AWS",
    accessKeyId: placeholders.accessKeyId,
    secretAccessKey: placeholders.secretAccessKey,
    bucket: placeholders.bucket,
    region: "us-east-1",
  };
}

function webhookConfig() {
  return [
    {
      url: placeholders.webhookUrl,
      events: ["onMessage"],
      requestConfig: {
        auth: {
          username: "placeholder-webhook-user",
          password: placeholders.webhookPassword,
        },
      },
    },
  ];
}

function baseConfigFile() {
  return {
    sessionId: "session",
    licenseKey: placeholders.licenseKey,
    chatwootApiAccessToken: placeholders.chatwootApiAccessToken,
    sessionDataBucketAuth: placeholders.sessionDataBucketAuth,
    cloudUploadOptions: cloudUploadOptions(),
    sessionData: placeholders.sessionData,
    proxyServerCredentials: {
      address: "127.0.0.1:9",
      username: "placeholder-proxy-user",
      password: placeholders.proxyPassword,
    },
    devtools: {
      user: "placeholder-devtools-user",
      pass: placeholders.devtoolsPass,
    },
    browserWSEndpoint: placeholders.browserWSEndpoint,
    webhook: webhookConfig(),
  };
}

function valuesOf(node: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) {
    for (const item of node) valuesOf(item, out);
    return out;
  }
  if (node && typeof node === "object") {
    for (const value of Object.values(node as Record<string, unknown>)) valuesOf(value, out);
    return out;
  }
  out.push(node);
  return out;
}

function leakedSecrets(payload: unknown): string[] {
  const present = new Set(valuesOf(payload).filter((value) => typeof value === "string") as string[]);
  return secretFields.filter(([, secret]) => present.has(secret)).map(([name]) => name);
}

function postJson(port: number, urlPath: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": payload.length,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: any = raw;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = raw;
          }
          resolve({ status: res.statusCode || 0, json });
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function assertNoSecrets(payload: unknown, label: string) {
  const leaked = leakedSecrets(payload);
  assert.deepStrictEqual(leaked, [], `${label} serialized secret fields: ${leaked.join(", ")}`);
}

function assertOperationalConfig(response: any, label: string) {
  assert.strictEqual(response && response.sessionId, "session", `${label} dropped operational sessionId`);
  assert.strictEqual(response && response.webhook && response.webhook[0] && response.webhook[0].url, placeholders.webhookUrl, `${label} dropped operational webhook url`);
  assert.ok(response && response.port, `${label} dropped operational port`);
}

async function callGetConfig(port: number, headers: Record<string, string> = {}) {
  const byPath = await postJson(port, "/getConfig", {}, headers);
  const byMethod = await postJson(port, "/", { method: "getConfig" }, headers);
  const byNamedArgs = await postJson(port, "/getConfig", { args: {} }, headers);
  return { byPath, byMethod, byNamedArgs };
}

function assertSuccessfulGetConfig(result: { status: number; json: any }, label: string) {
  assert.strictEqual(result.status, 200, `${label} status`);
  assert.strictEqual(result.json && result.json.success, true, `${label} success`);
  assertNoSecrets(result.json, label);
  assertOperationalConfig(result.json && result.json.response, label);
}

async function socketGetConfig(port: number, auth?: Record<string, string>): Promise<unknown> {
  const socket = ioClient(`http://127.0.0.1:${port}`, {
    auth,
    reconnection: false,
    timeout: 4000,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("socket connect timeout")), 4000);
      socket.on("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.on("connect_error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("socket getConfig timeout")), 4000);
      socket.emit("getConfig", {}, (data: unknown) => {
        clearTimeout(timer);
        resolve(data);
      });
    });
  } finally {
    socket.close();
  }
}

async function boot(argv: string[]) {
  process.argv = ["node", "wa-automate", ...argv];
  const { cliConfig, createConfig, PORT } = await cli();
  assert.strictEqual(cliConfig.noApi, false, "precondition: Easy API is enabled by default");
  const page = { on() { return this; } };
  const client = new Client(page as any, createConfig, {} as any);
  cliServer.setUpExpressApp();
  await cliServer.setupHttpServer(cliConfig);
  if (!cliConfig.noApi) {
    if (cliConfig.key) cliServer.setupAuthenticationLayer(cliConfig);
    cliServer.app.use(client.middleware(Boolean(cliConfig.useSessionIdInPath), PORT));
    if (cliConfig.socket) await cliServer.setupSocketServer(cliConfig, client);
  }
  await new Promise<void>((resolve) => {
    cliServer.server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = cliServer.server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind a port");
  return { cliConfig, createConfig, port: address.port };
}

async function stop() {
  await new Promise<void>((resolve) => cliServer.server.close(() => resolve()));
}

async function scenarioConfigFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owa-getconfig-"));
  const configPath = path.join(dir, "cli.config.json");
  fs.writeFileSync(configPath, JSON.stringify(baseConfigFile()));
  const { createConfig, cliConfig, port } = await boot(["--config", configPath, "--socket"]);
  try {
    assert.strictEqual(cliConfig.key, undefined, "precondition: no API key configured");
    assert.strictEqual(createConfig.licenseKey, placeholders.licenseKey, "precondition: config file licenseKey stored");
    assert.strictEqual(createConfig.chatwootApiAccessToken, placeholders.chatwootApiAccessToken, "precondition: config file chatwoot token stored");
    assert.strictEqual(createConfig.sessionDataBucketAuth, placeholders.sessionDataBucketAuth, "precondition: config file bucket auth stored");
    assert.strictEqual(createConfig.cloudUploadOptions.accessKeyId, placeholders.accessKeyId, "precondition: config file cloud access key stored");
    assert.strictEqual(createConfig.cloudUploadOptions.secretAccessKey, placeholders.secretAccessKey, "precondition: config file cloud secret stored");

    const socketPayload = await socketGetConfig(port);
    assertNoSecrets(socketPayload, "socket getConfig");
    assertOperationalConfig(socketPayload, "socket getConfig");

    const calls = await callGetConfig(port);
    assertSuccessfulGetConfig(calls.byPath, "POST /getConfig");
    assertSuccessfulGetConfig(calls.byMethod, "POST / method getConfig");
    assertSuccessfulGetConfig(calls.byNamedArgs, "POST /getConfig named args");
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioCliFlags() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owa-getconfig-"));
  const configPath = path.join(dir, "cli.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    cloudUploadOptions: cloudUploadOptions(),
    webhook: webhookConfig(),
    sessionData: placeholders.sessionData,
    proxyServerCredentials: {
      address: "127.0.0.1:9",
      username: "placeholder-proxy-user",
      password: placeholders.proxyPassword,
    },
    devtools: { user: "placeholder-devtools-user", pass: placeholders.devtoolsPass },
    browserWSEndpoint: placeholders.browserWSEndpoint,
  }));
  const { createConfig, cliConfig, port } = await boot([
    "--config", configPath,
    "--license-key", placeholders.licenseKey,
    "--chatwoot-api-access-token", placeholders.chatwootApiAccessToken,
    "--session-data-bucket-auth", placeholders.sessionDataBucketAuth,
  ]);
  try {
    assert.strictEqual(cliConfig.key, undefined, "precondition: no API key configured");
    assert.strictEqual(createConfig.licenseKey, placeholders.licenseKey, "precondition: CLI licenseKey stored");
    assert.strictEqual(createConfig.chatwootApiAccessToken, placeholders.chatwootApiAccessToken, "precondition: CLI chatwoot token stored");
    assert.strictEqual(createConfig.sessionDataBucketAuth, placeholders.sessionDataBucketAuth, "precondition: CLI bucket auth stored");
    const calls = await callGetConfig(port);
    assertSuccessfulGetConfig(calls.byPath, "CLI POST /getConfig");
    assertSuccessfulGetConfig(calls.byMethod, "CLI POST / method getConfig");
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioEnv() {
  process.env.WA_LICENSE_KEY = placeholders.licenseKey;
  process.env.WA_CHATWOOT_API_ACCESS_TOKEN = placeholders.chatwootApiAccessToken;
  process.env.WA_SESSION_DATA_BUCKET_AUTH = placeholders.sessionDataBucketAuth;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owa-getconfig-"));
  const configPath = path.join(dir, "cli.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    cloudUploadOptions: cloudUploadOptions(),
    webhook: webhookConfig(),
  }));
  const { createConfig, port } = await boot(["--config", configPath]);
  try {
    assert.strictEqual(createConfig.licenseKey, placeholders.licenseKey, "precondition: env licenseKey stored");
    assert.strictEqual(createConfig.chatwootApiAccessToken, placeholders.chatwootApiAccessToken, "precondition: env chatwoot token stored");
    assert.strictEqual(createConfig.sessionDataBucketAuth, placeholders.sessionDataBucketAuth, "precondition: env bucket auth stored");
    const calls = await callGetConfig(port);
    assertSuccessfulGetConfig(calls.byPath, "env POST /getConfig");
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioWithApiKey() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owa-getconfig-"));
  const configPath = path.join(dir, "cli.config.json");
  fs.writeFileSync(configPath, JSON.stringify(baseConfigFile()));
  const { createConfig, cliConfig, port } = await boot([
    "--config", configPath,
    "--key", placeholders.apiKey,
    "--socket",
  ]);
  try {
    assert.strictEqual(cliConfig.key, placeholders.apiKey, "precondition: API key configured");
    assert.strictEqual(createConfig.key, placeholders.apiKey, "precondition: API key stored on client config");
    assert.strictEqual(createConfig.licenseKey, placeholders.licenseKey, "precondition: licenseKey stored alongside API key");

    const anonymous = await postJson(port, "/getConfig", {});
    assert.strictEqual(anonymous.status, 401, "missing API key must be rejected");
    assertNoSecrets(anonymous.json, "anonymous getConfig");

    await assert.rejects(() => socketGetConfig(port), /Authentication error|socket connect timeout/);
    const socketPayload = await socketGetConfig(port, { apiKey: placeholders.apiKey });
    assertNoSecrets(socketPayload, "authed socket getConfig");
    assertOperationalConfig(socketPayload, "authed socket getConfig");

    const authed = await callGetConfig(port, { api_key: placeholders.apiKey });
    assertSuccessfulGetConfig(authed.byPath, "authed POST /getConfig");
    assertSuccessfulGetConfig(authed.byMethod, "authed POST / method getConfig");
    assertSuccessfulGetConfig(authed.byNamedArgs, "authed POST /getConfig named args");
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const scenarios: Record<string, () => Promise<void>> = {
  "config-file": scenarioConfigFile,
  "cli-flags": scenarioCliFlags,
  env: scenarioEnv,
  "with-api-key": scenarioWithApiKey,
};

const name = process.env.SCENARIO || "";
const run = scenarios[name];
if (!run) {
  console.error(`Unknown SCENARIO ${name}`);
  process.exit(2);
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
