// Regression tests for the conversation context sent to the LLM.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "handler-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");
process.env.POLL_STATE_DIR = dir;
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";
process.env.NEXTCLOUD_USERNAME = "bot";
process.env.TARGET_MODE = "direct";
process.env.TARGET_DIRECT_URL = "http://llm.example.test/mcp";
process.env.TARGET_TOOL = "chat";
process.env.WATCHER_CONTEXT_MESSAGES = "20";

const { handle } = await import("../dist/message-handler.js");
const { recent } = await import("../dist/activity-log.js");

const msg = (id, message) => ({
  id,
  token: "tok",
  actorType: "users",
  actorId: "alice",
  actorDisplayName: "Alice",
  timestamp: id,
  message,
  messageType: "comment",
});

function ocs(data) {
  return new Response(
    JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200, message: "OK" }, data } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("context excludes messages sent after the trigger", async () => {
  // Room holds A (100), the trigger B (101) and a later message C (102).
  const room = [msg(100, "earlier"), msg(101, "weather in Paris?"), msg(102, "make that Lyon")];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    if (u.hostname === "llm.example.test") throw new Error("llm unreachable in test");
    if (method === "GET" && u.pathname.includes("/api/v1/chat/")) {
      // Emulate Talk: lookIntoFuture=0 + lastKnownMessageId → older messages
      // only; without a cursor → the latest messages. Newest first.
      const last = u.searchParams.get("lastKnownMessageId");
      const future = u.searchParams.get("lookIntoFuture") === "1";
      let data = [...room];
      if (last !== null) {
        const id = Number(last);
        data = data.filter((m) => (future ? m.id > id : m.id < id));
      }
      return ocs(data.reverse());
    }
    if (u.pathname.includes("/api/v1/chat/")) return ocs({ id: 999, timestamp: 1, token: "tok" });
    throw new Error(`unexpected fetch ${method} ${url}`);
  };

  await handle({
    kind: "dm_accepted",
    ctx: {
      message: "weather in Paris?",
      actorId: "alice",
      actorDisplayName: "Alice",
      conversationToken: "tok",
      conversationName: "Alice",
      messageId: 101,
    },
  });

  const start = recent().find((e) => e.kind === "llm_call_start");
  assert.ok(start, "LLM call was attempted");
  assert.match(start.excerpt, /ctx=1\)/, `only message 100 is earlier context: ${start.excerpt}`);
});
