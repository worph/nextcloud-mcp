/**
 * Shared reply pipeline for incoming Talk messages. Called from the
 * RoomWatcher long-poll loop.
 *
 * Flow: placeholder → LLM via Beacon → edit placeholder in place.
 * Activity events are written so the Web UI surfaces what's happening.
 */

import { record as recordActivity } from "./activity-log.js";
import { loadConfig } from "./config.js";
import { callTargetLlm, type MessageContext } from "./llm-client.js";
import {
  editMessage as talkEdit,
  getMessages as talkGetMessages,
  isOwnMessageId,
  sendMessage as talkSend,
  type TalkMessage,
} from "./talk-client.js";

const THINKING_PLACEHOLDER = "⏳ _Thinking…_";

/** Max length of message/reply text kept in an activity event's `excerpt`. */
const EXCERPT_MAX_CHARS = 160;
/** Max length of error text kept in an activity event's `detail`. */
const DETAIL_MAX_CHARS = 240;

type TargetConfig = ReturnType<typeof loadConfig>["target"];

function formatTimestamp(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

async function fetchHistory(
  conversationToken: string,
  triggerMessageId: number,
  limit: number,
): Promise<TalkMessage[]> {
  // Pull a few extra — placeholders and the trigger itself get filtered out.
  // Only messages older than the trigger: later ones (still queued in the
  // same long-poll batch) are not earlier conversation.
  const fetched = await talkGetMessages(conversationToken, {
    limit: limit + 5,
    lookIntoFuture: false,
    lastKnownMessageId: triggerMessageId,
  });
  const filtered = fetched.filter((m) => {
    if (m.messageType !== "comment") return false;
    if (m.id === triggerMessageId) return false;
    // Our own "⏳ Thinking…" placeholders would confuse the LLM.
    if (isOwnMessageId(m.id) && m.message.includes("⏳")) return false;
    return true;
  });
  // getMessages returns newest-first; chronological is friendlier for the LLM.
  return filtered.slice(0, limit).reverse();
}

/**
 * Best-effort history for the prompt: an empty list when context is disabled
 * or fetching fails (the prompt then falls back to the single message).
 */
async function loadHistory(ctx: MessageContext, limit: number): Promise<TalkMessage[]> {
  if (limit <= 0) return [];
  try {
    return await fetchHistory(ctx.conversationToken, Number(ctx.messageId), limit);
  } catch (err) {
    console.warn(
      `Talk: failed to fetch conversation context for ${ctx.conversationToken}:`,
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

function composePrompt(
  ctx: MessageContext,
  history: TalkMessage[],
): string {
  const hintLine = `For more context on this conversation, call the \`talk_get_messages\` tool with token \`${ctx.conversationToken}\`.`;

  if (history.length === 0) {
    return [
      `New message in "${ctx.conversationName}" from ${ctx.actorDisplayName}:`,
      ctx.message,
      "",
      "---",
      hintLine,
    ].join("\n");
  }

  const transcript = history
    .map((m) => `[${formatTimestamp(m.timestamp)}] ${m.actorDisplayName}: ${m.message}`)
    .join("\n");

  return [
    `Recent conversation in "${ctx.conversationName}" (oldest first):`,
    transcript,
    "",
    "---",
    `New message to answer (from ${ctx.actorDisplayName}):`,
    ctx.message,
    "",
    "---",
    hintLine,
  ].join("\n");
}

/**
 * Call the target LLM and turn its result (or failure) into the reply text.
 * Records llm_call_ok / llm_call_error.
 */
async function askLlm(
  target: TargetConfig,
  llmCtx: MessageContext,
  ctx: MessageContext,
  prefix: string,
): Promise<string> {
  const t0 = Date.now();
  try {
    const result = await callTargetLlm(target, llmCtx);
    const dt = Date.now() - t0;
    console.log(
      `Talk: LLM responded in ${dt}ms, isError=${result.isError}, len=${result.text.length}`,
    );
    const reply = result.isError
      ? `${prefix}(LLM error) ${result.text || "no response"}`
      : `${prefix}${result.text || "(empty response)"}`;
    recordActivity({
      kind: result.isError ? "llm_call_error" : "llm_call_ok",
      conversationToken: ctx.conversationToken,
      durationMs: dt,
      excerpt: reply.slice(0, EXCERPT_MAX_CHARS),
    });
    return reply;
  } catch (err) {
    const dt = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Talk: LLM call failed after ${dt}ms: ${msg}`);
    recordActivity({
      kind: "llm_call_error",
      conversationToken: ctx.conversationToken,
      durationMs: dt,
      detail: msg.slice(0, DETAIL_MAX_CHARS),
    });
    return `${prefix}(failed to reach LLM: ${msg})`;
  }
}

/**
 * Deliver the reply: prefer editing the placeholder; fall back to a fresh
 * post if placeholder wasn't created or edit fails.
 */
async function deliverReply(
  ctx: MessageContext,
  placeholderId: number | null,
  reply: string,
): Promise<void> {
  try {
    if (placeholderId !== null) {
      try {
        await talkEdit(ctx.conversationToken, placeholderId, reply);
        console.log(
          `Talk: edited placeholder #${placeholderId} in ${ctx.conversationToken} (${reply.length} chars)`,
        );
        recordActivity({
          kind: "reply_posted",
          conversationToken: ctx.conversationToken,
          conversationName: ctx.conversationName,
          excerpt: reply.slice(0, EXCERPT_MAX_CHARS),
          detail: `edited placeholder #${placeholderId}`,
        });
        return;
      } catch (editErr) {
        console.warn(
          "Talk: edit failed, falling back to new post:",
          editErr instanceof Error ? editErr.message : String(editErr),
        );
      }
    }
    await talkSend(ctx.conversationToken, reply);
    console.log(`Talk: reply posted to ${ctx.conversationToken} (${reply.length} chars)`);
    recordActivity({
      kind: "reply_posted",
      conversationToken: ctx.conversationToken,
      conversationName: ctx.conversationName,
      excerpt: reply.slice(0, EXCERPT_MAX_CHARS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("Talk: failed to post reply:", msg);
    recordActivity({
      kind: "reply_failed",
      conversationToken: ctx.conversationToken,
      detail: msg.slice(0, DETAIL_MAX_CHARS),
    });
  }
}

export type DispatchKind = "dm_accepted" | "mention_accepted";

export interface DispatchInput {
  kind: DispatchKind;
  ctx: MessageContext;
}

export async function handle(input: DispatchInput): Promise<void> {
  const { kind, ctx } = input;
  const cfg = loadConfig();
  const target = cfg.target;

  recordActivity({
    kind,
    conversationToken: ctx.conversationToken,
    conversationName: ctx.conversationName,
    actorId: ctx.actorId,
    actorDisplayName: ctx.actorDisplayName,
    excerpt: ctx.message.slice(0, EXCERPT_MAX_CHARS),
  });

  // Verify target is ready before posting the placeholder — don't leave a
  // dangling "⏳ Thinking…" message when we know we can't respond.
  const endpoint = target.mode === "direct" ? target.directUrl : target.beaconUrl;
  if (target.mode === "off" || !endpoint || !target.toolName) {
    console.warn(
      `Talk: ${kind} received but target LLM is not configured (mode=${target.mode}, endpoint=${endpoint || "∅"}, tool=${target.toolName || "∅"})`,
    );
    recordActivity({
      kind: "llm_call_error",
      conversationToken: ctx.conversationToken,
      detail: `target_unconfigured (mode=${target.mode})`,
    });
    return;
  }

  console.log(
    `Talk: ${kind} in ${ctx.conversationName} (${ctx.conversationToken}) from ${ctx.actorDisplayName} — forwarding to ${target.toolName} @ ${endpoint}`,
  );

  // Fetch prior messages BEFORE posting the placeholder, so it doesn't appear
  // in our own history.
  const history = await loadHistory(ctx, cfg.watcher.contextMessages ?? 0);

  // Post a placeholder immediately so the user sees that the bot is working.
  let placeholderId: number | null = null;
  try {
    const pm = await talkSend(ctx.conversationToken, THINKING_PLACEHOLDER);
    placeholderId = pm.id;
  } catch (err) {
    console.warn(
      "Talk: failed to post placeholder (will fall back to single post):",
      err instanceof Error ? err.message : String(err),
    );
  }

  recordActivity({
    kind: "llm_call_start",
    conversationToken: ctx.conversationToken,
    conversationName: ctx.conversationName,
    actorId: ctx.actorId,
    excerpt: `→ ${target.toolName} (mode=${target.mode}, ctx=${history.length})`,
  });

  const llmCtx: MessageContext = {
    ...ctx,
    message: composePrompt(ctx, history),
  };

  const reply = await askLlm(target, llmCtx, ctx, cfg.watcher.replyPrefix ?? "");
  await deliverReply(ctx, placeholderId, reply);
}
