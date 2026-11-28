const assert = require("assert");
const { spawnSync } = require("child_process");
const path = require("path");
const test = require("node:test");

const repo = path.resolve(__dirname, "..");

function runScenario(scenario) {
  const result = spawnSync(
    process.execPath,
    [
      "--require",
      "ts-node/register/transpile-only",
      path.join("test", "getconfig-credential-disclosure.scenario.ts"),
    ],
    {
      cwd: repo,
      env: { ...process.env, SCENARIO: scenario },
      encoding: "utf8",
    }
  );
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  assert.strictEqual(
    result.status,
    0,
    `scenario ${scenario} failed (status ${result.status})\n${output}`
  );
}

test("config file secrets are not returned by unauthenticated getConfig", () => {
  runScenario("config-file");
});

test("CLI flag secrets are not returned by unauthenticated getConfig", () => {
  runScenario("cli-flags");
});

test("environment variable secrets are not returned by unauthenticated getConfig", () => {
  runScenario("env");
});

test("an API key does not authorize disclosure of other stored secrets", () => {
  runScenario("with-api-key");
});
