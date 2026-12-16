// Regression tests for RoomWatcher cursor handling when a batch fails partway.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "watcher-test-"));
process.env.CONFIG_PATH = join(dir, "config.json");
process.env.POLL_STATE_DIR = dir;
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";
process.env.NEXTCLOUD_USERNAME = "bot";
process.env.TARGET_MODE = "off";

const { RoomWatcher } = await import("../dist/watcher-room.js");
const { loadPollState } = await import("../dist/poll-state.js");
const { recent } = await import("../dist/activity-log.js");
const { sendMessage } = await import("../dist/talk-client.js");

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

async function waitFor(pred, ms = 10_000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a throw mid-batch does not skip the rest of the batch", async () => {
  // Message 101 makes handle() throw (message is not a string).
  const batch = [msg(101, null), msg(102, "two"), msg(103, "three")];
  const polls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const since = Number(u.searchParams.get("lastKnownMessageId"));
    polls.push({ since, saved: loadPollState().dms.tok?.lastKnownMessageId });
    if (polls.length >= 3) {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    const data = batch.filter((m) => m.id > since);
    const headers = { "Content-Type": "application/json", "X-Chat-Last-Given": "103" };
    if (data.length === 0) return new Response(null, { status: 304, headers });
    return new Response(JSON.stringify({ ocs: { data } }), { status: 200, headers });
  };

  const w = new RoomWatcher("tok", "Alice", 1, { initialCursor: 100 });
  w.start();
  try {
    await waitFor(() => polls.length >= 3);
  } finally {
    await w.stop();
  }

  assert.equal(polls[0].since, 100);
  assert.equal(polls[1].since, 101, "next poll resumes after the failed message");
  assert.equal(polls[1].saved, 101, "persisted cursor does not skip unhandled messages");
  const handled = recent().filter((e) => e.kind === "dm_accepted").map((e) => e.excerpt);
  assert.ok(handled.includes("two") && handled.includes("three"), `handled: ${handled}`);
  assert.equal(loadPollState().dms.tok.lastKnownMessageId, 103);
});

test("own message is skipped even when its actorId differs from the login name", async () => {
  // Login name is "bot" (NEXTCLOUD_USERNAME) but Talk reports the uid "Bot".
  const own = { ...msg(201, "reply"), token: "tok2", actorId: "Bot" };
  let polls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if ((init.method ?? "GET") === "POST") {
      return new Response(
        JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200, message: "OK" }, data: own } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    polls++;
    const since = Number(u.searchParams.get("lastKnownMessageId"));
    if (since >= 201) {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return new Response(JSON.stringify({ ocs: { data: [own] } }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Chat-Last-Given": "201" },
    });
  };

  // The bot posts a reply; Talk echoes it back on the next long-poll.
  await sendMessage("tok2", "reply");
  const w = new RoomWatcher("tok2", "Alice", 1, { initialCursor: 200 });
  w.start();
  try {
    await waitFor(() => polls >= 2);
  } finally {
    await w.stop();
  }

  const events = recent().filter((e) => e.conversationToken === "tok2");
  assert.ok(!events.some((e) => e.kind === "dm_accepted"), "bot must not answer its own reply");
  assert.ok(
    events.some((e) => e.kind === "message_skipped" && e.detail === "own_bot_message"),
    `events: ${JSON.stringify(events)}`,
  );
});

test("a catch-up and a long-poll of one room never read at once", async () => {
  const batch = [{ ...msg(301, "only once"), token: "lk" }];
  const fetches = [];
  let releaseFirst;
  const firstGate = new Promise((r) => (releaseFirst = r));
  let firstResolved = false;
  const reply = (since) => {
    const data = batch.filter((m) => m.id > since);
    return new Response(JSON.stringify({ ocs: { data } }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Chat-Last-Given": "301" },
    });
  };
  globalThis.fetch = async (url, init = {}) => {
    const since = Number(new URL(String(url)).searchParams.get("lastKnownMessageId"));
    fetches.push({ since, afterFirst: firstResolved });
    if (fetches.length === 1) {
      await firstGate;
      firstResolved = true;
      return reply(since);
    }
    if (since < 301) return reply(since);
    return new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };

  const w = new RoomWatcher("lk", "Alice", 1, { initialCursor: 300 });
  w.activate();
  const caught = w.catchUp();
  w.setLongPoll(true);
  try {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fetches.length, 1, "the long-poll waits for the catch-up to finish");
    releaseFirst();
    await caught;
    await waitFor(() => fetches.length >= 2, 3000);
  } finally {
    await w.stop();
  }

  assert.equal(fetches[0].since, 300);
  assert.equal(fetches[1].afterFirst, true, "second read starts after the first resolved");
  assert.equal(fetches[1].since, 301, "second read uses the advanced cursor");
  const handled = recent().filter((e) => e.kind === "dm_accepted" && e.conversationToken === "lk");
  assert.equal(handled.length, 1, `handled: ${JSON.stringify(handled)}`);
});
