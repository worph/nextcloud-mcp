import crypto from "crypto";
import type { RequestHandler } from "express";

function safeEqual(a: string, b: string): boolean {
  // Hash first so the comparison is constant-time regardless of length.
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Require `Authorization: Bearer <server.apiToken>` on /mcp, /talk-mcp and
 * /api. Fails closed when no token is configured. A header credential also
 * defeats DNS-rebinding and cross-site requests, which cannot know the token.
 */
export function requireApiToken(getToken: () => string): RequestHandler {
  return (req, res, next) => {
    const expected = getToken();
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    const given = match ? match[1].trim() : "";
    if (expected && given && safeEqual(given, expected)) return next();
    res
      .status(401)
      .set("WWW-Authenticate", 'Bearer realm="nextcloud-mcp"')
      .json({ error: "unauthorized" });
  };
}
