// Regression tests for how the watcher manager recovers from Nextcloud errors:
// a failed uid lookup at startup, and room-list checks that keep failing.
// Runs against the compiled output: `npm test` (builds first).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "watcher-recovery-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");
process.env.POLL_STATE_DIR = dir;
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";
process.env.NEXTCLOUD_USERNAME = "bot@mail.test";
process.env.NEXTCLOUD_PASSWORD = "secret";
process.env.WATCHER_ENABLED = "true";
process.env.WATCHER_ROOM_POLL_SEC = "5";
process.env.TARGET_MODE = "off";

const { manager } = await import("../dist/watcher-manager.js");
const { recent } = await import("../dist/activity-log.js");

function ocs(data) {
  return new Response(
    JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200, message: "OK" }, data } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("a uid lookup that failed at startup is retried and reaches existing watchers", async () => {
  let userUp = false;
  const chat = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/cloud/user")) {
      return userUp ? ocs({ id: "bot" }) : new Response("unavailable", { status: 503 });
    }
    if (u.pathname.endsWith("/api/v4/room")) {
      const lastMessage = { id: chat.at(-1)?.id ?? 10 };
      return ocs([{ id: 1, token: "grp", type: 2, name: "team", displayName: "Team", lastMessage }]);
    }
    const since = Number(u.searchParams.get("lastKnownMessageId"));
    const data = chat.filter((m) => m.id > since);
    if (data.length > 0) return ocs(data);
    if (!(Number(u.searchParams.get("timeout")) > 0)) return new Response(null, { status: 304 });
    return new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };

  const events = () => recent().filter((e) => e.conversationToken === "grp" && e.kind !== "poll_started");
  await manager.start();
  try {
    assert.equal(manager.status().watchedRooms.length, 1, "the room is watched before the uid is known");
    userUp = true;
    await manager.rescan();
    chat.push({
      id: 11,
      token: "grp",
      actorType: "users",
      actorId: "alice",
      actorDisplayName: "Alice",
      timestamp: Math.floor(Date.now() / 1000),
      message: "@bot can you look?",
      messageType: "comment",
      messageParameters: { "mention-user1": { type: "user", id: "bot", name: "Bot" } },
    });
    await manager.tick();
    const end = Date.now() + 3000;
    while (events().length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.ok(
      events().some((e) => e.kind === "mention_accepted"),
      `events: ${JSON.stringify(events())}`,
    );
  } finally {
    await manager.stop();
  }
});

test("failing room-list checks back off, and a success restores the normal rate", async () => {
  let checks = 0;
  let up = false;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/cloud/user")) return ocs({ id: "bot" });
    if (!u.searchParams.has("modifiedSince")) return ocs([]);
    checks++;
    return up ? ocs([]) : new Response("unauthorized", { status: 401 });
  };
  mock.method(Math, "random", () => 1); // no jitter: the longest delay
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const advance = async (ms) => {
    mock.timers.tick(ms);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  try {
    await manager.start();
    await advance(5_000);
    assert.equal(checks, 1);
    await advance(9_999);
    assert.equal(checks, 1, "10 s wait after the first failure");
    await advance(1);
    assert.equal(checks, 2);
    await advance(19_999);
    assert.equal(checks, 2, "20 s wait after the second failure");
    up = true;
    await advance(1);
    assert.equal(checks, 3);
    await advance(5_000);
    assert.equal(checks, 4, "normal interval after a success");
  } finally {
    await manager.stop();
    mock.timers.reset();
    mock.restoreAll();
  }
});
