// Regression tests for the Beacon scan route: a config saved while a scan is
// running is kept, and announced credentials are not returned.
// Runs against the compiled output: `npm test` (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CONFIG_PATH = join(mkdtempSync(join(tmpdir(), "beacon-scan-test-")), "config.json");
process.env.NEXTCLOUD_HOST = "https://old.example.test";
process.env.NEXTCLOUD_USERNAME = "old";
process.env.TARGET_MODE = "auto";
process.env.TARGET_TOOL = "";

// Stub UDP socket: one LLM server answers the probe; `onProbe` runs mid-scan.
let onProbe = () => {};
dgram.createSocket = () => {
  const socket = new EventEmitter();
  let probed = false;
  return Object.assign(socket, {
    bind: (_port, cb) => setImmediate(cb),
    setBroadcast() {},
    setMulticastTTL() {},
    close() {},
    send() {
      if (probed) return;
      probed = true;
      setImmediate(() => {
        const announce = {
          type: "announce",
          name: "claude",
          port: 1,
          tools: [{ name: "chat" }],
          auth: { type: "bearer", token: "SIBLING-CANARY" },
        };
        socket.emit("message", Buffer.from(JSON.stringify(announce)), { address: "192.0.2.1" });
        onProbe();
      });
    },
  });
};
syncBuiltinESMExports();

const { createApi } = await import("../dist/api.js");
const { loadConfig, saveConfig } = await import("../dist/config.js");

async function scan() {
  const updates = [];
  const app = createApi({
    getConfig: loadConfig,
    onConfigUpdated: async (cfg) => void updates.push(cfg),
    getWatcherStatus: () => ({ running: false, watchedRooms: [] }),
    rescanWatchers: async () => {},
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(
      `http://127.0.0.1:${server.address().port}/api/beacon/scan?autoSave=1`,
      { method: "POST", headers: { Authorization: `Bearer ${loadConfig().server.apiToken}` } },
    );
    assert.equal(res.status, 200);
    return { body: await res.json(), updates };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("credentials saved during a scan are kept", async () => {
  onProbe = () => {
    const cfg = loadConfig();
    cfg.nextcloud.url = "https://new.example.test";
    cfg.nextcloud.username = "new";
    saveConfig(cfg);
  };
  const { body, updates } = await scan();
  assert.equal(body.saved, true);
  const stored = loadConfig();
  assert.equal(stored.nextcloud.url, "https://new.example.test");
  assert.equal(stored.nextcloud.username, "new");
  assert.equal(stored.target.toolName, "claude__chat");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].nextcloud.url, "https://new.example.test");
});

test("a target mode changed during a scan is not overwritten", async () => {
  onProbe = () => {
    const cfg = loadConfig();
    cfg.target.mode = "off";
    cfg.target.toolName = "";
    saveConfig(cfg);
  };
  const { body, updates } = await scan();
  assert.equal(body.saved, false);
  assert.equal(loadConfig().target.mode, "off");
  assert.equal(loadConfig().target.toolName, "");
  assert.equal(updates.length, 0);
});

test("a scan does not return the credentials a server announces", async () => {
  onProbe = () => {};
  const { body } = await scan();
  assert.equal(body.servers.length, 1);
  assert.equal(body.candidates.length, 1);
  assert.ok(!JSON.stringify(body).includes("SIBLING-CANARY"), "announced token leaked");
});
