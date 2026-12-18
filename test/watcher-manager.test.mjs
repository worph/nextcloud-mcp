// Regression tests for the initial cursor of rooms found by a later rescan.
// Runs against the compiled output: `npm test` (builds first).
import { test, mock } from "node:test";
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
 * open (timeout > 0 with nothing to return) so tests can assert on the peak,
 * and records every room-list URL.
 */
function fakeTalk(rooms, chats) {
  const stats = { open: 0, peakOpen: 0, longPolls: 0, catchUps: 0, roomLists: 0, roomListUrls: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/cloud/user")) return ocs({ id: "bot" });
    if (u.pathname.endsWith("/api/v4/room")) {
      stats.roomLists++;
      stats.roomListUrls.push(u);
      // Like Talk, list only rooms active at or after modifiedSince (rooms
      // without a lastActivity stamp are always listed).
      const since = u.searchParams.get("modifiedSince");
      const list = rooms();
      if (since === null) return ocs(list);
      return ocs(list.filter((r) => r.lastActivity === undefined || r.lastActivity >= Number(since)));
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

const isLongPolling = (token) =>
  manager.status().watchedRooms.find((r) => r.token === token)?.longPolling;
const accepted = (token, excerpt) =>
  recent().some(
    (e) =>
      e.kind === "dm_accepted" &&
      e.conversationToken === token &&
      (excerpt === undefined || e.excerpt === excerpt),
  );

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

test("a long-poll closes once its room has been quiet for hotWindowSec", async () => {
  setWatcher({ maxLongPolls: 2, hotWindowSec: 600 });
  const chats = { hot1: [dm("hot1", 700, "old")] };
  let lastId = 700;
  const stats = fakeTalk(() => [room("hot1", lastId)], chats);

  await manager.start();
  try {
    chats.hot1.push(dm("hot1", 701, "still there?"));
    lastId = 701;
    await manager.tick();
    await waitFor(() => accepted("hot1") && stats.open === 1, 5000);
    await manager.tick();
    assert.equal(isLongPolling("hot1"), true, "a room inside the hot window keeps its long-poll");

    // Nothing happens in the room for longer than the hot window.
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 601_000 });
    try {
      await manager.tick();
    } finally {
      mock.timers.reset();
    }
    assert.equal(isLongPolling("hot1"), false, "a quiet room gives up its long-poll");
    assert.equal(stats.open, 0, "the long-poll request is closed");
  } finally {
    await manager.stop();
  }
});

test("lowering maxLongPolls keeps only the most recently active rooms long-polling", async () => {
  setWatcher({ maxLongPolls: 2, hotWindowSec: 600 });
  const chats = { cap1: [dm("cap1", 800, "old")], cap2: [dm("cap2", 800, "old")] };
  const lastIds = { cap1: 800, cap2: 800 };
  const stats = fakeTalk(() => ["cap1", "cap2"].map((t) => room(t, lastIds[t])), chats);

  await manager.start();
  try {
    chats.cap1.push(dm("cap1", 801, "first room"));
    lastIds.cap1 = 801;
    await manager.tick();
    await waitFor(() => accepted("cap1") && stats.open === 1, 5000);
    await new Promise((r) => setTimeout(r, 20));
    chats.cap2.push(dm("cap2", 801, "second room"));
    lastIds.cap2 = 801;
    await manager.tick();
    await waitFor(() => accepted("cap2") && stats.open === 2, 5000);
    assert.equal(isLongPolling("cap1"), true);
    assert.equal(isLongPolling("cap2"), true);

    setWatcher({ maxLongPolls: 1 });
    await manager.tick();
    assert.equal(isLongPolling("cap2"), true, "the most recently active room keeps its long-poll");
    assert.equal(isLongPolling("cap1"), false, "the room beyond the budget gives it up");
    assert.equal(stats.open, 1);
  } finally {
    await manager.stop();
    setWatcher({ maxLongPolls: 2 });
  }
});

test("a room that loses its long-poll slot is caught up at once", async () => {
  setWatcher({ maxLongPolls: 1, hotWindowSec: 600 });
  const chats = { evA: [dm("evA", 900, "old")], evB: [dm("evB", 900, "old")] };
  const lastIds = { evA: 900, evB: 900 };
  const stats = fakeTalk(() => ["evA", "evB"].map((t) => room(t, lastIds[t])), chats);

  await manager.start();
  try {
    chats.evA.push(dm("evA", 901, "first in A"));
    lastIds.evA = 901;
    await manager.tick();
    await waitFor(() => accepted("evA", "first in A") && stats.open === 1, 5000);
    assert.equal(isLongPolling("evA"), true);

    // A message lands in A while its long-poll request stays pending: A holds
    // the slot but is behind its cursor.
    chats.evA.push(dm("evA", 902, "second in A"));
    lastIds.evA = 902;
    await new Promise((r) => setTimeout(r, 20));
    chats.evB.push(dm("evB", 901, "first in B"));
    lastIds.evB = 901;
    await manager.tick();

    // No further tick: A's pending message must be read by the eviction itself.
    await waitFor(() => accepted("evA", "second in A"), 3000);
    await waitFor(() => accepted("evB", "first in B"), 3000);
    assert.equal(isLongPolling("evB"), true, "the newly active room takes the slot");
    assert.equal(isLongPolling("evA"), false, "the evicted room no longer long-polls");
  } finally {
    await manager.stop();
    setWatcher({ maxLongPolls: 2 });
  }
});

/**
 * Fake Talk server whose clock is 10 s behind ours: it stamps lastActivity
 * with its own clock, filters the room list on modifiedSince, and reports its
 * own time as the next modifiedSince.
 */
const serverNow = () => Math.floor(Date.now() / 1000) - 10;
function skewedTalk(token, firstId) {
  const chats = { [token]: [dm(token, firstId, "old")] };
  const state = { lastId: firstId, lastActivity: serverNow() - 60 };
  fakeTalk(() => [{ ...room(token, state.lastId), lastActivity: state.lastActivity }], chats);
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    const since = u.searchParams.get("modifiedSince");
    if (!u.pathname.endsWith("/api/v4/room") || since === null) return inner(url, init);
    const res = await inner(url, init);
    const body = await res.json();
    body.ocs.data = body.ocs.data.filter((r) => r.lastActivity >= Number(since));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Nextcloud-Talk-Modified-Before": String(serverNow()),
      },
    });
  };
  // Someone writes in the idle room.
  const write = (id, message) => {
    chats[token].push(dm(token, id, message));
    state.lastId = id;
    state.lastActivity = serverNow();
  };
  return write;
}

test("activity is found when the Nextcloud server's clock is behind the wrapper's", async () => {
  setWatcher({ maxLongPolls: 2, hotWindowSec: 600 });
  const write = skewedTalk("skew1", 1000);

  await manager.start();
  try {
    await manager.tick();
    // Someone writes in the idle room right after that check.
    write(1001, "clock skew question");
    await manager.tick();
    await waitFor(() => accepted("skew1", "clock skew question"), 3000);
  } finally {
    await manager.stop();
  }
});

test("the first check after start finds activity when the server's clock is behind", async () => {
  setWatcher({ maxLongPolls: 2, hotWindowSec: 600 });
  const write = skewedTalk("skew2", 1100);

  await manager.start();
  try {
    // Someone writes in the idle room right after the boot scan.
    write(1101, "right after start");
    await manager.tick();
    await waitFor(() => accepted("skew2", "right after start"), 3000);
  } finally {
    await manager.stop();
  }
});

test("a failed catch-up is retried by the next room-list check", async () => {
  setWatcher({ maxLongPolls: 0 });
  const token = "retry1";
  const chats = { [token]: [dm(token, 1200, "old")] };
  // The server's clock, which tests move forward to let the slack pass.
  let offset = 0;
  const serverTime = () => Math.floor(Date.now() / 1000) + offset;
  const state = { lastId: 1200, lastActivity: serverTime() - 60 };
  fakeTalk(() => [{ ...room(token, state.lastId), lastActivity: state.lastActivity }], chats);
  const inner = globalThis.fetch;
  let failNextCatchUp = false;
  let failed = 0;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith(`/chat/${token}`) && u.searchParams.get("timeout") === "0" && failNextCatchUp) {
      failNextCatchUp = false;
      failed++;
      return new Response("bad gateway", { status: 502 });
    }
    const since = u.searchParams.get("modifiedSince");
    if (!u.pathname.endsWith("/api/v4/room") || since === null) return inner(url, init);
    const res = await inner(url, init);
    const body = await res.json();
    body.ocs.data = body.ocs.data.filter((r) => r.lastActivity >= Number(since));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Nextcloud-Talk-Modified-Before": String(serverTime()),
      },
    });
  };

  await manager.start();
  try {
    await manager.tick();
    chats[token].push(dm(token, 1201, "after a 502"));
    state.lastId = 1201;
    state.lastActivity = serverTime();
    offset += 10;
    // This check sees the room, but its catch-up read fails once.
    failNextCatchUp = true;
    await manager.tick();
    await waitFor(() => failed === 1, 3000);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(accepted(token, "after a 502"), false);
    // The room has not changed since, so the next check does not list it.
    await manager.tick();
    await waitFor(() => accepted(token, "after a 502"), 1500);
  } finally {
    await manager.stop();
    setWatcher({ maxLongPolls: 2 });
  }
});

const nowSec = () => Math.floor(Date.now() / 1000);

test("the room-list check asks, in unix seconds, for rooms active since the previous check, without a status update", async () => {
  setWatcher({ maxLongPolls: 0 });
  const token = "since1";
  const chats = { [token]: [dm(token, 1300, "old")] };
  const state = { lastId: 1300, lastActivity: nowSec() - 60 };
  const stats = fakeTalk(() => [{ ...room(token, state.lastId), lastActivity: state.lastActivity }], chats);

  await manager.start();
  let firstTickFrom, secondTickFrom;
  try {
    firstTickFrom = nowSec();
    await manager.tick();
    // Someone writes in the room; only a correct modifiedSince window lists it.
    chats[token].push(dm(token, 1301, "inside the window"));
    state.lastId = 1301;
    state.lastActivity = nowSec();
    secondTickFrom = nowSec();
    await manager.tick();
    await waitFor(() => accepted(token, "inside the window"), 3000);
  } finally {
    await manager.stop();
    setWatcher({ maxLongPolls: 2 });
  }

  const checks = stats.roomListUrls.filter((u) => u.searchParams.has("modifiedSince"));
  assert.equal(checks.length, 2, `room-list checks: ${checks.map(String)}`);
  for (const u of checks) assert.equal(u.searchParams.get("noStatusUpdate"), "1", String(u));
  const since = Number(checks[1].searchParams.get("modifiedSince"));
  // The previous check's start, in seconds, minus the 2 s overlap.
  assert.ok(
    since >= firstTickFrom - 2 && since <= secondTickFrom - 2,
    `modifiedSince ${since} not in [${firstTickFrom - 2}, ${secondTickFrom - 2}]`,
  );
});

test("a room the check lists but no watcher knows triggers a full rescan", async () => {
  setWatcher({ maxLongPolls: 0 });
  const chats = { known1: [dm("known1", 1400, "old")] };
  let rooms = [room("known1", 1400)];
  const stats = fakeTalk(() => rooms, chats);

  await manager.start();
  try {
    await manager.tick();
    // A room created after the boot scan, by its first message.
    chats.fresh1 = [dm("fresh1", 1401, "new room, first message")];
    rooms = [room("known1", 1400), room("fresh1", 1401)];
    const listed = stats.roomListUrls.length;
    await manager.tick();
    const after = stats.roomListUrls.slice(listed);
    assert.ok(
      after.some((u) => !u.searchParams.has("modifiedSince")),
      `no full listing after the check: ${after.map(String)}`,
    );
    await waitFor(() => accepted("fresh1", "new room, first message"), 3000);
  } finally {
    await manager.stop();
    setWatcher({ maxLongPolls: 2 });
  }
});
