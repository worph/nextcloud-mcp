/**
 * Fetches the upstream MCP server's `tools/list` via the streamable-HTTP transport
 * so we can publish them in our Beacon announce payload.
 *
 * Performs the standard MCP handshake: initialize → notifications/initialized → tools/list,
 * then terminates the session with DELETE so the upstream doesn't accumulate them.
 */

const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT ?? 8000);
const SESSION_DELETE_TIMEOUT_MS = 2000;

function parseSseData(text: string): unknown[] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((m): m is Record<string, unknown> => m !== null);
}

export async function fetchUpstreamTools(timeoutMs = 8000): Promise<unknown[]> {
  const base = `http://127.0.0.1:${UPSTREAM_PORT}/mcp`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let sid: string | null = null;

  try {
    // 1. initialize — captures session id from response header
    const initRes = await fetch(base, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "nextcloudmcp-wrapper", version: "0.1.0" },
        },
      }),
      signal: ctrl.signal,
    });
    if (!initRes.ok) throw new Error(`initialize ${initRes.status}`);
    sid = initRes.headers.get("mcp-session-id");
    if (!sid) throw new Error("upstream did not return mcp-session-id");
    await initRes.text(); // drain

    // 2. notifications/initialized
    const notifyRes = await fetch(base, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: ctrl.signal,
    });
    await notifyRes.body?.cancel(); // release the socket
    if (!notifyRes.ok) throw new Error(`notifications/initialized ${notifyRes.status}`);

    // 3. tools/list
    const listRes = await fetch(base, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      signal: ctrl.signal,
    });
    if (!listRes.ok) throw new Error(`tools/list ${listRes.status}`);
    const text = await listRes.text();
    const msgs = parseSseData(text);
    for (const m of msgs) {
      const r = (m as { result?: { tools?: unknown[] } }).result;
      if (r?.tools) return r.tools;
    }
    throw new Error("tools/list response contained no tools");
  } finally {
    clearTimeout(timer);
    if (sid) {
      // Best-effort session termination; own timeout since ctrl may be aborted.
      try {
        const delRes = await fetch(base, {
          method: "DELETE",
          headers: { "mcp-session-id": sid },
          signal: AbortSignal.timeout(SESSION_DELETE_TIMEOUT_MS),
        });
        await delRes.body?.cancel();
      } catch {
        // ignore — upstream idle eviction remains the fallback
      }
    }
  }
}
