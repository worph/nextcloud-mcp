// Regression tests for secret masking in GET /api/config and the save round-trip.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CONFIG_PATH = join(mkdtempSync(join(tmpdir(), "config-test-")), "config.json");
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";

const { loadConfig, getMaskedConfig, unmaskIncoming } = await import("../dist/config.js");

function currentConfig() {
  const current = loadConfig();
  current.nextcloud.appPassword = "Abcd-Efgh-Ijkl-Mnop-Qrst";
  current.target.directUrl = "https://llm.example.test/mcp";
  current.target.directAuthToken = "tok_1234567890abcdef";
  return current;
}

test("masked config never exposes secrets", () => {
  const current = currentConfig();
  const json = JSON.stringify(getMaskedConfig(current));
  assert.ok(!json.includes(current.nextcloud.appPassword), "appPassword leaked");
  assert.ok(!json.includes(current.server.upstreamAuthToken), "upstreamAuthToken leaked");
  assert.ok(!json.includes(current.server.apiToken), "apiToken leaked");
  assert.ok(!json.includes(current.target.directAuthToken), "directAuthToken leaked");
});

test("the mask reveals no part of a secret, and an unset secret stays empty", () => {
  const current = currentConfig();
  current.nextcloud.appPassword = "abcdefghij";
  current.target.directAuthToken = "";
  const masked = getMaskedConfig(current);
  assert.equal(masked.nextcloud.appPassword, "***redacted***");
  assert.equal(masked.server.apiToken, "***redacted***");
  assert.equal(masked.server.upstreamAuthToken, "***redacted***");
  assert.equal(masked.target.directAuthToken, "");
});

test("saving the masked config back keeps the real secrets", () => {
  const current = currentConfig();
  const saved = unmaskIncoming(getMaskedConfig(current), current);
  assert.equal(saved.nextcloud.appPassword, current.nextcloud.appPassword);
  assert.equal(saved.target.directAuthToken, current.target.directAuthToken);
  assert.equal(saved.server.upstreamAuthToken, current.server.upstreamAuthToken);
  assert.equal(saved.server.apiToken, current.server.apiToken);
});

test("a new password replaces the stored one; server tokens cannot be overwritten", () => {
  const current = currentConfig();
  const masked = getMaskedConfig(current);
  const saved = unmaskIncoming(
    {
      ...masked,
      nextcloud: { ...masked.nextcloud, appPassword: "New-Pass-0000-1111" },
      server: { ...masked.server, upstreamAuthToken: "attacker", apiToken: "attacker" },
    },
    current,
  );
  assert.equal(saved.nextcloud.appPassword, "New-Pass-0000-1111");
  assert.equal(saved.server.upstreamAuthToken, current.server.upstreamAuthToken);
  assert.equal(saved.server.apiToken, current.server.apiToken);
});

test("a masked password is not reused when the Nextcloud URL changes", () => {
  const current = currentConfig();
  const masked = getMaskedConfig(current);
  const saved = unmaskIncoming(
    { ...masked, nextcloud: { ...masked.nextcloud, url: "https://evil.example.test" } },
    current,
  );
  assert.equal(saved.nextcloud.appPassword, "");
});
