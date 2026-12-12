// Regression tests for talk_send_to_user user resolution.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CONFIG_PATH = join(mkdtempSync(join(tmpdir(), "talk-test-")), "config.json");
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";

const { callTalkTool } = await import("../dist/talk-mcp.js");

function ocs(data) {
  return new Response(JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200, message: "OK" }, data } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function stubFetch(sharees) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url: String(url), body: init.body });
    if (String(url).includes("/sharees?")) return ocs({ exact: { users: sharees }, users: [] });
    if (method === "POST" && String(url).endsWith("/api/v4/room")) {
      const { invite } = JSON.parse(init.body);
      return ocs({ id: 1, token: `room-${invite}`, type: 1, displayName: invite });
    }
    if (method === "POST" && String(url).includes("/api/v1/chat/")) {
      return ocs({ id: 42, timestamp: 1, token: "t" });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };
  return calls;
}

const user = (id, label) => ({ label, value: { shareType: 0, shareWith: id } });

test("does not send when several users share the exact display name", async () => {
  const calls = stubFetch([user("jsmith", "John Smith"), user("jsmith2", "John Smith")]);
  const res = await callTalkTool("talk_send_to_user", { user: "John Smith", message: "hi" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Multiple users match/);
  assert.match(res.content[0].text, /jsmith2/);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no room created or message sent");
});

test("sends to the unique exact display-name match", async () => {
  stubFetch([user("jsmith", "John Smith"), user("jsmithson", "John Smithson")]);
  const res = await callTalkTool("talk_send_to_user", { user: "John Smith", message: "hi" });
  assert.notEqual(res.isError, true);
  assert.equal(JSON.parse(res.content[0].text).resolvedUser.userId, "jsmith");
});

test("exact userId wins even when display names collide", async () => {
  stubFetch([user("jsmith", "John Smith"), user("jsmith2", "John Smith")]);
  const res = await callTalkTool("talk_send_to_user", { user: "jsmith2", message: "hi" });
  assert.notEqual(res.isError, true);
  assert.equal(JSON.parse(res.content[0].text).resolvedUser.userId, "jsmith2");
});
