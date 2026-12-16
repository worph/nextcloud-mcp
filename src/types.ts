import { z } from "zod";
import { DEFAULT_DISCOVERY_PORT } from "./mcp-announce.js";
import { DEFAULT_UPSTREAM_PORT } from "./upstream.js";

const DEFAULT_PARAM_TEMPLATE: Record<string, string> = {
  // Most LLM MCPs (claude-code-container, OpenAI-style wrappers, telegram-mcp's
  // echo helpers) accept `prompt`. If your downstream expects a different arg
  // name, edit this in the Web UI or POST /api/target with your own template.
  prompt: "[Nextcloud Talk — {{conversationName}}] {{actorDisplayName}}: {{message}}",
};

const DEFAULT_LLM_TOOL_NAMES = [
  "query_claude",
  "chat",
  "ask",
  "send_prompt",
  "llm_chat",
];

// Values written to the shell-sourced upstream env file (see upstream.ts).
const SingleLine = z.string().regex(/^[^\n\0]*$/, "must not contain newline or NUL characters");

const TargetSchema = z
  .object({
    /**
     * - "auto"   → route LLM calls through the Beacon aggregator using `call`
     *              on `beaconUrl`; `toolName` is the namespaced name (e.g.
     *              "claude-code-container__query_claude"). Selected at scan time.
     * - "direct" → call `directUrl` directly. Escape hatch for non-Beacon setups
     *              or specific pinning.
     * - "off"    → disable LLM forwarding entirely.
     */
    mode: z.enum(["auto", "direct", "off"]).default("auto"),
    beaconUrl: z.string().default("http://beacon:9300/mcp/"),
    toolName: z.string().default(""),
    directUrl: z.string().default(""),
    directAuthToken: z.string().default(""),
    paramTemplate: z.record(z.string(), z.string()).default(DEFAULT_PARAM_TEMPLATE),
    llmToolNames: z.array(z.string()).default(DEFAULT_LLM_TOOL_NAMES),
  })
  .default({
    mode: "auto",
    beaconUrl: "http://beacon:9300/mcp/",
    toolName: "",
    directUrl: "",
    directAuthToken: "",
    paramTemplate: DEFAULT_PARAM_TEMPLATE,
    llmToolNames: DEFAULT_LLM_TOOL_NAMES,
  });

/**
 * Polling-based "respond as me" auto-responder. When enabled, the wrapper
 * polls the room list for activity and long-polls only the few most recently
 * active rooms. See docs/design-decisions.md ADR-001 for why we chose polling
 * over webhooks, and ADR-004 for the adaptive scheme.
 */
const WatcherSchema = z
  .object({
    enabled: z.boolean().default(true),
    /**
     * Prepended to every auto-reply so humans can tell AI answers from real
     * ones. Empty string to disable.
     */
    replyPrefix: z.string().default("🤖 "),
    /**
     * How long each long-poll call blocks on the server. Applies to DMs and
     * groups alike. Keep ≤60 — that's Nextcloud's server-side cap.
     */
    longPollTimeoutSec: z.number().int().min(5).max(60).default(30),
    /**
     * If the human user posts in a conversation from another client (phone,
     * browser, desktop), skip auto-responding in that conversation for this
     * many seconds — keeps the bot out of the way when the user is actively
     * chatting.
     */
    suppressAfterHumanSendSec: z.number().int().min(0).max(3600).default(60),
    /**
     * Number of prior messages injected as transcript context before the
     * triggering message, so each turn doesn't feel like a goldfish. Applies
     * to both DMs and group @mentions. 0 disables — fully stateless turns.
     */
    contextMessages: z.number().int().min(0).max(100).default(20),
    /**
     * How often the room list is polled for new activity. Rooms that are not
     * long-polled are noticed (and caught up) within this interval.
     */
    roomPollSec: z.number().int().min(2).max(60).default(5),
    /**
     * At most this many rooms hold an open long-poll at once: the most
     * recently active ones. Each open long-poll pins one Nextcloud web worker
     * for up to `longPollTimeoutSec`. 0 = never long-poll, room-list only.
     */
    maxLongPolls: z.number().int().min(0).max(20).default(2),
    /**
     * A room keeps its long-poll for this long after its last message, then
     * falls back to room-list polling.
     */
    hotWindowSec: z.number().int().min(30).max(86400).default(600),
  })
  .default({
    enabled: true,
    replyPrefix: "🤖 ",
    longPollTimeoutSec: 30,
    suppressAfterHumanSendSec: 60,
    contextMessages: 20,
    roomPollSec: 5,
    maxLongPolls: 2,
    hotWindowSec: 600,
  });

export const ConfigSchema = z.object({
  nextcloud: z.object({
    url: SingleLine,
    username: SingleLine,
    appPassword: SingleLine,
  }),
  target: TargetSchema,
  watcher: WatcherSchema,
  server: z
    .object({
      port: z.number().default(9650),
      discoveryPort: z.number().default(DEFAULT_DISCOVERY_PORT),
      upstreamPort: z.number().default(DEFAULT_UPSTREAM_PORT),
      upstreamAuthToken: z.string(),
      /** Bearer token required on /mcp, /talk-mcp and /api. */
      apiToken: z.string().default(""),
    })
    .default({
      port: 9650,
      discoveryPort: DEFAULT_DISCOVERY_PORT,
      upstreamPort: DEFAULT_UPSTREAM_PORT,
      upstreamAuthToken: "",
      apiToken: "",
    }),
});

export type Config = z.infer<typeof ConfigSchema>;
export type TargetConfig = z.infer<typeof TargetSchema>;
export type WatcherConfig = z.infer<typeof WatcherSchema>;

export interface StatusResponse {
  configured: boolean;
  upstreamHealthy: boolean;
  nextcloudUrl: string;
  username: string;
  watcher: {
    enabled: boolean;
    running: boolean;
    watchedRoomCount: number;
  };
  target: {
    mode: string;
    beaconUrl: string;
    directUrl: string;
    toolName: string;
    configured: boolean;
  };
  lastError?: string;
}
