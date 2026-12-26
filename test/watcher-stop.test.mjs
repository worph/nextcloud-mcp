// Regression tests for stopping watchers while a message is being answered,
// and for our own sends seen by a long-poll before their POST returns.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "watcher-stop-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");
process.env.POLL_STATE_DIR = dir;
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";
process.env.NEXTCLOUD_USERNAME = "bot";
process.env.NEXTCLOUD_PASSWORD = "secret";
process.env.WATCHER_ENABLED = "true";
process.env.WATCHER_CONTEXT_MESSAGES = "0";
process.env.TARGET_MODE = "direct";
process.env.TARGET_DIRECT_URL = "http://llm.example.test/mcp";
process.env.TARGET_TOOL = "chat";

const { manager } = await import("../dist/watcher-manager.js");
const { RoomWatcher } = await import("../dist/watcher-room.js");
const { loadPollState } = await import("../dist/poll-state.js");
const { recent } = await import("../dist/activity-log.js");
const { sendMessage } = await import("../dist/talk-client.js");

const msg = (id, actorId = "alice") => ({
  id,
  actorType: "users",
  actorId,
  actorDisplayName: actorId,
  timestamp: id,
  message: `message ${id}`,
  messageType: "comment",
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(10);
  }
}

function ocs(data) {
  return new Response(
    JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200, message: "OK" }, data } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

/**
 * Stub Nextcloud with one room, and an LLM whose calls wait for `release()`
 * and then fail (the bot still posts a reply, which is all these tests need).
 */
function stub(token) {
  const s = { chat: [], llmCalls: 0, onSend: null };
  const gate = new Promise((r) => (s.release = r));
  let nextId = 100_000;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    if (u.hostname === "llm.example.test") {
      s.llmCalls++;
      await gate;
      throw new Error("llm down");
    }
    if (u.pathname.endsWith("/cloud/user")) return ocs({ id: "bot" });
    if (u.pathname.endsWith("/api/v4/room")) {
      const lastMessage = { id: s.chat.at(-1)?.id ?? 0 };
      return ocs([{ id: 1, token, type: 1, name: "alice", displayName: "Alice", lastMessage }]);
    }
    if (method !== "GET") return s.onSend ? s.onSend() : ocs(msg(nextId++, "bot"));
    const since = Number(u.searchParams.get("lastKnownMessageId"));
    const wait = Number(u.searchParams.get("timeout")) > 0;
    for (;;) {
      if (init.signal?.aborted) throw new Error("aborted");
      const data = s.chat.filter((m) => m.id > since);
      if (data.length > 0) return ocs(data);
      if (!wait) return new Response(null, { status: 304 });
      await sleep(10);
    }
  };
  return s;
}

test("a stopped watcher leaves the rest of its batch unread", async () => {
  const s = stub("batch");
  s.chat = [msg(1), msg(2), msg(3)];
  const w = new RoomWatcher("batch", "Alice", 1, { selfId: "bot" });
  w.start();
  await waitFor(() => s.llmCalls === 1);
  const stopped = w.stop();
  s.release();
  await stopped;
  assert.equal(s.llmCalls, 1, "no message is answered after stop()");
  assert.equal(loadPollState().dms.batch.lastKnownMessageId, 1);
});

test("start() during a pending stop() leaves one watcher per room, which stop() ends", async () => {
  const s = stub("overlap");
  s.chat = [msg(10)];
  await manager.start();
  try {
    s.chat.push(msg(11));
    await manager.tick();
    await waitFor(() => s.llmCalls === 1);

    const stopped = manager.stop();
    const started = manager.start();
    await sleep(50);
    s.release();
    await Promise.all([stopped, started]);
    assert.equal(manager.status().running, true);
    assert.equal(manager.status().watchedRooms.length, 1);

    s.chat.push(msg(12));
    await manager.tick();
    await waitFor(() => s.llmCalls >= 2);
    await sleep(100);
    assert.equal(s.llmCalls, 2, "one answer per message");
  } finally {
    s.release();
    await manager.stop();
  }
  s.chat.push(msg(13));
  await sleep(100);
  assert.equal(s.llmCalls, 2, "nothing is answered after stop()");
});

test("a stop() during a pending stop() cancels the start() between them", async () => {
  const s = stub("cancel");
  s.chat = [msg(20)];
  await manager.start();
  s.chat.push(msg(21));
  await manager.tick();
  await waitFor(() => s.llmCalls === 1);
  const calls = [manager.stop(), manager.start(), manager.stop()];
  s.release();
  await Promise.all(calls);
  assert.equal(manager.status().running, false);
  assert.equal(manager.status().watchedRooms.length, 0);
});

test("our own message seen before its POST returns does not mute the bot", async () => {
  const s = stub("own");
  s.onSend = async () => {
    s.chat.push(msg(31, "bot"));
    await sleep(200);
    return ocs(msg(31, "bot"));
  };
  const w = new RoomWatcher("own", "Alice", 1, { initialCursor: 30, selfId: "bot" });
  w.start();
  try {
    await sendMessage("own", "hello");
    const skipped = () =>
      recent().filter((e) => e.conversationToken === "own" && e.kind === "message_skipped");
    await waitFor(() => skipped().length > 0);
    assert.deepEqual(skipped().map((e) => e.detail), ["own_bot_message"]);
  } finally {
    await w.stop();
  }
});
