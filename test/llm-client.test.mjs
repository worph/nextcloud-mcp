// Regression tests for ending the MCP session after each LLM call.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

const { callTargetLlm } = await import("../dist/llm-client.js");

/** Minimal MCP server that issues session ids and records the DELETEs. */
async function startServer({ hangOnDelete = false } = {}) {
  const deleted = [];
  let sessions = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      deleted.push(req.headers["mcp-session-id"]);
      if (!hangOnDelete) res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    if (rpc.id === undefined) return void res.writeHead(202).end();
    const headers = { "Content-Type": "application/json" };
    let result = { content: [{ type: "text", text: "hello" }] };
    if (rpc.method === "initialize") {
      headers["Mcp-Session-Id"] = `s${++sessions}`;
      result = {
        protocolVersion: rpc.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "stub", version: "1" },
      };
    }
    res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, deleted, close };
}

const call = (url) =>
  callTargetLlm(
    { mode: "direct", directUrl: url, toolName: "chat", paramTemplate: { prompt: "{{message}}" } },
    { message: "hi" },
  );

test("each LLM call ends its MCP session", async () => {
  const s = await startServer();
  try {
    assert.equal((await call(s.url)).text, "hello");
    await call(s.url);
    assert.deepEqual(s.deleted, ["s1", "s2"]);
  } finally {
    s.close();
  }
});

test("a target that never answers the DELETE does not hold the reply", async () => {
  const s = await startServer({ hangOnDelete: true });
  try {
    const t0 = Date.now();
    assert.equal((await call(s.url)).text, "hello");
    assert.equal(s.deleted.length, 1);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  } finally {
    s.close();
  }
});
