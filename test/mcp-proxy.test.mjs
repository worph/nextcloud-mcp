// Regression test for /mcp requests whose client leaves before the upstream
// has answered. Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");
process.env.POLL_STATE_DIR = dir;

const { createMcpProxy } = await import("../dist/mcp-proxy.js");

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function waitFor(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("the upstream request is closed when the client leaves before any reply", async () => {
  // Accepts every request and never answers.
  let received = 0;
  let open = 0;
  const upstream = createServer((req, res) => {
    received++;
    open++;
    req.resume();
    res.on("close", () => open--);
  });
  const upstreamPort = await listen(upstream);
  const app = express();
  app.use("/mcp", express.json(), createMcpProxy(() => ({ server: { upstreamPort } })));
  const proxy = createServer(app);
  const url = `http://127.0.0.1:${await listen(proxy)}/mcp`;

  const post = (method, params) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const cases = {
    "tools/list": post("tools/list"),
    "tools/call": post("tools/call", { name: "nc_upstream_tool", arguments: {} }),
    GET: { method: "GET" },
  };
  try {
    for (const [name, init] of Object.entries(cases)) {
      const before = received;
      const ctrl = new AbortController();
      const reply = fetch(url, { ...init, signal: ctrl.signal });
      reply.catch(() => {});
      await waitFor(() => received === before + 1, `${name} reaches the upstream`);
      assert.equal(open, 1);
      ctrl.abort();
      await assert.rejects(reply);
      await waitFor(() => open === 0, `${name} is closed upstream`);
    }
  } finally {
    for (const s of [proxy, upstream]) {
      s.closeAllConnections();
      s.close();
    }
  }
});
