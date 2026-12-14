// Regression tests for the Beacon discovery wire format (ack mode, 38549a4).
// Runs against the compiled output: `npm test` (builds first).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";

const { createMultiDiscoveryResponder } = await import("../dist/mcp-announce.js");

const announcement = { name: "nextcloud", description: "test server", tools: [{ name: "t" }], port: 9650, path: "/mcp" };
const manifest = JSON.stringify({
  type: "announce",
  name: announcement.name,
  description: announcement.description,
  tools: announcement.tools,
  port: announcement.port,
  path: announcement.path,
});

// Reference FNV-1a 32-bit, written independently of the code under test.
function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(str)) {
    h ^= b;
    h = Number((BigInt(h) * 0x01000193n) & 0xffffffffn);
  }
  return h;
}

const responder = createMultiDiscoveryResponder([announcement], { listenPort: 0 });
await once(responder, "listening");
const port = responder.address().port;
const client = createSocket("udp4");
after(() => {
  responder.close();
  client.close();
});

async function ask(msg) {
  const reply = once(client, "message", { signal: AbortSignal.timeout(2000) });
  client.send(JSON.stringify(msg), port, "127.0.0.1");
  return (await reply)[0];
}

test("fnv1a32 reference matches the published test vector", () => {
  assert.equal(fnv1a32("a"), 0xe40c292c);
});

test("discovery with ack gets an 8-byte BCNA + FNV-1a(manifest) big-endian reply", async () => {
  const ack = await ask({ type: "discovery", ack: true });
  assert.equal(ack.length, 8);
  assert.equal(ack.subarray(0, 4).toString(), "BCNA");
  assert.equal(ack.readUInt32BE(4), fnv1a32(manifest));
});

test("manifest request with the ack's rev returns the full manifest", async () => {
  const rev = fnv1a32(manifest).toString(16).padStart(8, "0");
  const reply = await ask({ type: "manifest", rev });
  assert.equal(reply.toString(), manifest);
});

test("discovery without ack (older Beacon) gets the full manifest", async () => {
  const reply = await ask({ type: "discovery" });
  assert.equal(reply.toString(), manifest);
});
