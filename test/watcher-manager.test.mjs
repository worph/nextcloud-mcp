// Regression tests for the initial cursor of rooms found by a later rescan.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "manager-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");
process.env.POLL_STATE_DIR = dir;
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";
process.env.NEXTCLOUD_USERNAME = "bot";
process.env.NEXTCLOUD_PASSWORD = "secret";
process.env.WATCHER_ENABLED = "true";
process.env.TARGET_MODE = "off";

const { manager } = await import("../dist/watcher-manager.js");
const { recent } = await import("../dist/activity-log.js");

const msg = (id, message, timestamp) => ({
  id,
  token: "newdm",
  actorType: "users",
  actorId: "alice",
  actorDisplayName: "Alice",
  timestamp,
  message,
  messageType: "comment",
});

function ocs(data) {
  return new Response(
    JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200, message: "OK" }, data } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

async function waitFor(pred, ms = 10_000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("first message of a room found by a later rescan is handled", async () => {
  let rooms = [];
  let chat = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/api/v4/room")) return ocs(rooms);
    if (u.pathname.includes("/api/v1/chat/")) {
      // History read (lookIntoFuture=0, no cursor): latest messages, newest first.
      if (u.searchParams.get("lookIntoFuture") !== "1") return ocs([...chat].reverse());
      const since = Number(u.searchParams.get("lastKnownMessageId"));
      const data = chat.filter((m) => m.id > since);
      if (data.length === 0) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      const last = String(data[data.length - 1].id);
      return new Response(JSON.stringify({ ocs: { data } }), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-Chat-Last-Given": last },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  // Boot scan: the bot has no rooms yet.
  await manager.start();
  try {
    // Someone DMs the bot for the first time; the next rescan finds the room.
    const now = Math.floor(Date.now() / 1000);
    chat = [msg(50, "hi, can you help?", now + 1)];
    rooms = [
      { id: 1, token: "newdm", type: 1, name: "alice", displayName: "Alice", lastMessage: { id: 50 } },
    ];
    await manager.rescan();
    await waitFor(() => recent().some((e) => e.kind === "dm_accepted"), 3000).catch(() => {});
  } finally {
    await manager.stop();
  }

  const handled = recent().filter((e) => e.kind === "dm_accepted").map((e) => e.excerpt);
  assert.deepEqual(handled, ["hi, can you help?"]);
});

test("self detection uses the canonical uid, not the login name", async () => {
  // Login name is "bot" (NEXTCLOUD_USERNAME); Nextcloud reports the uid "mael".
  const now = Math.floor(Date.now() / 1000);
  let rooms = [];
  const chats = {
    selfdm: [{ ...msg(70, "typed on my phone", now + 1), token: "selfdm", actorId: "mael" }],
    grp: [
      {
        ...msg(80, "@mael can you look?", now + 1),
        token: "grp",
        messageParameters: { "mention-user1": { type: "user", id: "mael", name: "Mael" } },
      },
    ],
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/cloud/user")) return ocs({ id: "mael", displayname: "Mael" });
    if (u.pathname.endsWith("/api/v4/room")) return ocs(rooms);
    const m = u.pathname.match(/\/api\/v1\/chat\/([^/]+)$/);
    if (m) {
      const chat = chats[m[1]] ?? [];
      if (u.searchParams.get("lookIntoFuture") !== "1") return ocs([...chat].reverse());
      const since = Number(u.searchParams.get("lastKnownMessageId"));
      const data = chat.filter((x) => x.id > since);
      if (data.length === 0) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      const last = String(data[data.length - 1].id);
      return new Response(JSON.stringify({ ocs: { data } }), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-Chat-Last-Given": last },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  await manager.start();
  try {
    rooms = [
      { id: 2, token: "selfdm", type: 1, name: "alice", displayName: "Alice", lastMessage: { id: 70 } },
      { id: 3, token: "grp", type: 2, name: "team", displayName: "Team", lastMessage: { id: 80 } },
    ];
    await manager.rescan();
    await waitFor(
      () =>
        recent().some((e) => e.conversationToken === "grp" && e.kind !== "poll_started") &&
        recent().some((e) => e.conversationToken === "selfdm" && e.kind !== "poll_started"),
      3000,
    ).catch(() => {});
  } finally {
    await manager.stop();
  }

  const self = recent().filter((e) => e.conversationToken === "selfdm");
  assert.ok(!self.some((e) => e.kind === "dm_accepted"), "own message from another client is not answered");
  assert.ok(
    self.some((e) => e.kind === "message_skipped" && e.detail === "self_message_suppress"),
    `selfdm events: ${JSON.stringify(self)}`,
  );
  const grp = recent().filter((e) => e.conversationToken === "grp");
  assert.ok(grp.some((e) => e.kind === "mention_accepted"), `grp events: ${JSON.stringify(grp)}`);
});

// --- Adaptive polling (ADR-002) ------------------------------------------

const { loadConfig, saveConfig } = await import("../dist/config.js");

/**
 * Fake Talk server for the adaptive-polling tests. Tracks the long-polls held
 * open (timeout > 0 with nothing to return) so tests can assert on the peak.
 */
function fakeTalk(rooms, chats) {
  const stats = { open: 0, peakOpen: 0, longPolls: 0, catchUps: 0, roomLists: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/cloud/user")) return ocs({ id: "bot" });
    if (u.pathname.endsWith("/api/v4/room")) {
      stats.roomLists++;
      return ocs(rooms());
    }
    const m = u.pathname.match(/\/api\/v1\/chat\/([^/]+)$/);
    if (!m) throw new Error(`unexpected fetch ${url}`);
    const chat = chats[m[1]] ?? [];
    if (u.searchParams.get("lookIntoFuture") !== "1") return ocs([...chat].reverse());
    const since = Number(u.searchParams.get("lastKnownMessageId"));
    const timeout = Number(u.searchParams.get("timeout"));
    if (timeout > 0) stats.longPolls++;
    else stats.catchUps++;
    const data = chat.filter((x) => x.id > since);
    if (data.length === 0) {
      if (timeout === 0) return new Response(null, { status: 304 });
      stats.open++;
      stats.peakOpen = Math.max(stats.peakOpen, stats.open);
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          stats.open--;
          reject(new Error("aborted"));
        });
      });
    }
    const last = String(data[data.length - 1].id);
    return new Response(JSON.stringify({ ocs: { data } }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Chat-Last-Given": last },
    });
  };
  return stats;
}

const dm = (token, id, message) => ({ ...msg(id, message, Math.floor(Date.now() / 1000)), token });
const room = (token, lastId) => ({
  id: lastId,
  token,
  type: 1,
  name: token,
  displayName: token,
  lastMessage: { id: lastId },
});

function setWatcher(patch) {
  const cfg = loadConfig();
  cfg.watcher = { ...cfg.watcher, ...patch };
  saveConfig(cfg);
}

test("idle rooms hold no request open", async () => {
  setWatcher({ maxLongPolls: 2 });
  const tokens = ["idle1", "idle2", "idle3", "idle4", "idle5"];
  const chats = Object.fromEntries(tokens.map((t, i) => [t, [dm(t, 100 + i, "old")]]));
  const stats = fakeTalk(() => tokens.map((t, i) => room(t, 100 + i)), chats);

  await manager.start();
  try {
    await manager.tick();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(stats.peakOpen, 0, "no long-poll for rooms without new messages");
    assert.ok(manager.status().watchedRooms.every((r) => !r.longPolling));
  } finally {
    await manager.stop();
  }
});

test("activity seen by the room-list check is answered within the long-poll budget", async () => {
  setWatcher({ maxLongPolls: 2 });
  const tokens = ["act1", "act2", "act3", "act4"];
  const chats = Object.fromEntries(tokens.map((t) => [t, [dm(t, 300, "old")]]));
  let lastIds = Object.fromEntries(tokens.map((t) => [t, 300]));
  const stats = fakeTalk(() => tokens.map((t) => room(t, lastIds[t])), chats);

  await manager.start();
  try {
    // New DMs land in three rooms; the next check finds them.
    for (const [i, t] of ["act1", "act2", "act3"].entries()) {
      chats[t].push(dm(t, 301 + i, `question in ${t}`));
      lastIds[t] = 301 + i;
    }
    await manager.tick();
    await waitFor(
      () =>
        ["act1", "act2", "act3"].every((t) =>
          recent().some((e) => e.kind === "dm_accepted" && e.conversationToken === t),
        ),
      5000,
    );
    await new Promise((r) => setTimeout(r, 100));
    const polling = manager.status().watchedRooms.filter((r) => r.longPolling);
    assert.ok(polling.length <= 2, `long-polling: ${JSON.stringify(polling)}`);
    assert.ok(stats.peakOpen <= 2, `peak open long-polls ${stats.peakOpen}`);
    assert.ok(
      !manager.status().watchedRooms.find((r) => r.token === "act4").longPolling,
      "the quiet room does not long-poll",
    );
  } finally {
    await manager.stop();
  }
  assert.equal(stats.open, 0, "stop() closes every long-poll");
});

test("with maxLongPolls 0 the room-list check alone answers messages", async () => {
  setWatcher({ maxLongPolls: 0 });
  const chats = { cold1: [dm("cold1", 500, "old")] };
  let lastId = 500;
  const stats = fakeTalk(() => [room("cold1", lastId)], chats);

  await manager.start();
  try {
    chats.cold1.push(dm("cold1", 501, "anyone there?"));
    lastId = 501;
    await manager.tick();
    await waitFor(
      () => recent().some((e) => e.kind === "dm_accepted" && e.conversationToken === "cold1"),
      5000,
    );
  } finally {
    await manager.stop();
    setWatcher({ maxLongPolls: 2 });
  }
  assert.equal(stats.longPolls, 0, "no long-poll at all");
  assert.ok(stats.catchUps >= 1);
});
