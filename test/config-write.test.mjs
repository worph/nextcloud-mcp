// Regression test: a failed config write keeps the stored config.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "config-write-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");

const { loadConfig, saveConfig } = await import("../dist/config.js");

test("a config write that fails keeps the previous file", () => {
  saveConfig(loadConfig());
  const before = readFileSync(process.env.CONFIG_PATH, "utf-8");

  // A zero file size limit makes every write fail, like a full disk.
  const configUrl = new URL("../dist/config.js", import.meta.url).href;
  const script = `
    const { loadConfig, saveConfig } = await import(${JSON.stringify(configUrl)});
    const cfg = loadConfig();
    try { saveConfig(cfg); } catch (err) { console.log("failed: " + err.code); }
  `;
  const res = spawnSync(
    "/bin/sh",
    ["-c", 'ulimit -f 0; exec "$0" --input-type=module -e "$1"', process.execPath, script],
    { encoding: "utf-8", env: process.env },
  );

  assert.match(res.stdout, /failed: EFBIG/, res.stderr);
  assert.equal(readFileSync(process.env.CONFIG_PATH, "utf-8"), before);
  assert.deepEqual(readdirSync(dir), ["config.json"], "no temporary file left behind");
});
