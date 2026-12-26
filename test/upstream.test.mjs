// Regression tests for reporting a failed upstream restart.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { restart } = await import("../dist/upstream.js");

async function withPath(path, fn) {
  const saved = process.env.PATH;
  process.env.PATH = path;
  try {
    await fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("a failed restart is reported with supervisorctl's own message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "upstream-test-"));
  writeFileSync(
    join(dir, "supervisorctl"),
    "#!/bin/sh\necho 'nextcloud-mcp-upstream: ERROR (spawn error)'\nexit 7\n",
    { mode: 0o755 },
  );
  await withPath(dir, () => assert.rejects(restart(), /restart failed: .*ERROR \(spawn error\)/));
});

test("a missing supervisorctl (local development) is not an error", async () => {
  await withPath(mkdtempSync(join(tmpdir(), "upstream-test-")), () => restart());
});
