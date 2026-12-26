// Regression tests for talk_get_messages long-polling (lookIntoFuture).
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CONFIG_PATH = join(mkdtempSync(join(tmpdir(), "talk-client-test-")), "config.json");
process.env.NEXTCLOUD_HOST = "https://cloud.example.test";

const { getMessages } = await import("../dist/talk-client.js");

test("a long-poll that ends without a message returns an empty list", async () => {
  let requested;
  globalThis.fetch = async (url) => {
    requested = new URL(String(url));
    return new Response(null, { status: 304 });
  };
  assert.deepEqual(await getMessages("tok", { lookIntoFuture: true, lastKnownMessageId: 5 }), []);
  assert.equal(requested.searchParams.get("timeout"), "30", "the server's wait is explicit");
});

test("a long-poll outlives the default 10 s request timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  let answer;
  globalThis.fetch = (_url, init) => {
    signal = init.signal;
    return new Promise((resolve) => (answer = resolve));
  };
  const pending = getMessages("tok", { lookIntoFuture: true, lastKnownMessageId: 5 });
  t.mock.timers.tick(30_000);
  assert.equal(signal.aborted, false, "not aborted while the server may still wait");
  answer(new Response(null, { status: 304 }));
  assert.deepEqual(await pending, []);
});
