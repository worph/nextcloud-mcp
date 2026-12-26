/**
 * Per-room watcher. Used for every type of conversation the bot cares about —
 * 1-on-1 DMs (type=1) and group / public chats (type=2, 3).
 *
 * Dispatch rule by room type:
 *   - DM (type=1)   → any non-self `comment` message from another user.
 *   - Group (type=2/3) → only messages that contain a `{mention-USER}`
 *                        placeholder in `messageParameters` with id==self
 *                        (direct @Mael, not @all / @here / @group).
 *
 * A watcher holds the room's cursor and has two ways to read new messages:
 *   - `setLongPoll(true)`: hold one request open against Talk's chat endpoint
 *     (`lookIntoFuture=1`, up to `watcher.longPollTimeoutSec`), for near-instant
 *     replies. The manager grants this only to the few most recently active
 *     rooms, because every open long-poll pins one Nextcloud web worker.
 *   - `catchUp()`: one non-blocking read of everything after the cursor, used
 *     when the manager's room-list poll shows the room has moved on.
 * Both go through the same lock, so a room is never read twice at once.
 * Either way works regardless of the user's presence/read state — unlike
 * notification-feed polling, which Nextcloud silently suppresses for
 * conversations the user is actively viewing.
 */

import { record as recordActivity } from "./activity-log.js";
import { backoffDelay } from "./backoff.js";
import { loadConfig } from "./config.js";
import { handle as handleMessage } from "./message-handler.js";
import { loadPollState, updateDm } from "./poll-state.js";
import {
  isOwnMessageId,
  longPollMessages,
  pendingSendsSettled,
  type TalkMessage,
} from "./talk-client.js";

export interface RoomWatcherOptions {
  /**
   * Starting cursor if no saved state exists for this room. Typically the
   * room's current lastMessage.id so first boot doesn't replay history.
   */
  initialCursor?: number;
  /**
   * Canonical Nextcloud uid of the bot account, as Talk reports it in
   * `actorId`. A function is read for every message, so a uid resolved after
   * the watcher was created applies. Defaults to the configured login name.
   */
  selfId?: string | (() => string | undefined);
}

/**
 * Returns true iff the message carries a `{mention-*}` placeholder whose
 * `type` is "user" and whose `id` matches `selfId`. Locale-independent —
 * uses structured parameters, not subject text.
 *
 * @all / @here use `type=call` and are therefore excluded.
 */
function isDirectMentionOfSelf(msg: TalkMessage, selfId: string): boolean {
  const params = (msg as unknown as { messageParameters?: Record<string, unknown> })
    .messageParameters;
  if (!params || typeof params !== "object") return false;
  for (const key of Object.keys(params)) {
    if (!key.startsWith("mention-")) continue;
    const p = params[key] as { type?: string; id?: string };
    if (p?.type === "user" && p?.id === selfId) return true;
  }
  return false;
}

export class RoomWatcher {
  readonly token: string;
  readonly displayName: string;
  /** 1 = one-to-one, 2 = group, 3 = public, etc. */
  readonly roomType: number;

  // Aborted by stop(): ends a catch-up in flight.
  private readonly stopCtrl = new AbortController();
  private active = false;
  private cursor = 0;
  // Epoch ms of the room's last known activity; drives which rooms long-poll.
  private lastActiveAt = 0;
  // Set while a long-poll loop runs; aborting it ends that loop.
  private longPollCtrl: AbortController | null = null;
  private longPollLoop: Promise<void> | null = null;
  // Serialises reads, so a catch-up and a long-poll never overlap.
  private lock: Promise<unknown> = Promise.resolve();
  // The pending catch-up, if any: at most one is queued per room.
  private catchUpRun: Promise<void> | null = null;
  // Set when catchUp() is called during a pending run: read once more after it.
  private catchUpAgain = false;
  private readonly initialCursor: number;
  private readonly selfId: RoomWatcherOptions["selfId"];
  // When a human posts from another client (same userId but not our own id),
  // we suppress auto-response for `watcher.suppressAfterHumanSendSec` seconds.
  private suppressUntil = 0;

  /** Poll-error backoff: 3 s doubling to a 5 min cap, with jitter. */
  private static readonly RETRY_BASE_MS = 3000;
  private static readonly RETRY_MAX_MS = 5 * 60 * 1000;

  constructor(
    token: string,
    displayName: string,
    roomType: number,
    options: RoomWatcherOptions = {},
  ) {
    this.token = token;
    this.displayName = displayName;
    this.roomType = roomType;
    this.initialCursor = options.initialCursor ?? 0;
    this.selfId = options.selfId;
  }

  /** Load the room's cursor and start tracking it. Holds no request open. */
  activate(): void {
    if (this.active) return;
    this.active = true;
    this.cursor = this.loadCursor();
    updateDm(this.token, {
      lastKnownMessageId: this.cursor,
      displayName: this.displayName,
      lastPollAt: Date.now(),
    });
    recordActivity({
      kind: "poll_started",
      conversationToken: this.token,
      conversationName: this.displayName,
      detail: this.isDirect() ? "dm" : "group",
    });
  }

  /** Activate and long-poll: a watcher that follows its room on its own. */
  start(): void {
    this.activate();
    this.setLongPoll(true);
  }

  /** Id of the last message this watcher has read (or skipped past). */
  get knownMessageId(): number {
    return this.cursor;
  }

  /** Epoch ms of the room's last known activity (0 = none seen). */
  get lastActivity(): number {
    return this.lastActiveAt;
  }

  get isLongPolling(): boolean {
    return this.longPollCtrl !== null;
  }

  /** Record activity in the room, keeping it eligible for a long-poll. */
  markActive(at = Date.now()): void {
    if (at > this.lastActiveAt) this.lastActiveAt = at;
  }

  /** Open or close this room's long-poll. Idempotent. */
  setLongPoll(on: boolean): void {
    if (!this.active) return;
    if (on && !this.longPollCtrl) {
      const ctrl = new AbortController();
      this.longPollCtrl = ctrl;
      this.longPollLoop = this.runLongPoll(ctrl).catch((err) => {
        console.warn(
          `RoomWatcher[${this.token}] loop exited with error:`,
          err instanceof Error ? err.message : String(err),
        );
      });
    } else if (!on && this.longPollCtrl) {
      this.longPollCtrl.abort();
      this.longPollCtrl = null;
    }
  }

  /**
   * Read everything after the cursor once, without waiting for more. A no-op
   * while the room long-polls (that loop picks the messages up itself).
   * While a catch-up is pending, further calls share it instead of queueing
   * another read, and ask it to read once more when it is done, so messages
   * posted during the run are not left for the next rescan.
   * Errors are logged; the next room-list poll or rescan tries again.
   */
  catchUp(): Promise<void> {
    if (!this.active || this.longPollCtrl) return Promise.resolve();
    if (this.catchUpRun) {
      this.catchUpAgain = true;
      return this.catchUpRun;
    }
    const run = this.runCatchUps().finally(() => {
      if (this.catchUpRun === run) this.catchUpRun = null;
    });
    this.catchUpRun = run;
    return run;
  }

  private async runCatchUps(): Promise<void> {
    do {
      this.catchUpAgain = false;
      await this.runCatchUp();
    } while (this.catchUpAgain && this.active && !this.longPollCtrl);
    this.catchUpAgain = false;
  }

  private async runCatchUp(): Promise<void> {
    try {
      await this.read(0, this.stopCtrl.signal);
    } catch (err) {
      if (this.stopCtrl.signal.aborted) return;
      console.warn(
        `RoomWatcher[${this.token}] catch-up failed:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async stop(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    this.stopCtrl.abort();
    this.setLongPollOff();
    try {
      await this.longPollLoop;
      await this.lock;
    } catch {
      /* already logged */
    }
    recordActivity({
      kind: "poll_stopped",
      conversationToken: this.token,
      conversationName: this.displayName,
      detail: this.isDirect() ? "dm" : "group",
    });
  }

  private setLongPollOff(): void {
    this.longPollCtrl?.abort();
    this.longPollCtrl = null;
  }

  private isDirect(): boolean {
    return this.roomType === 1;
  }

  private loadCursor(): number {
    const state = loadPollState();
    const dm = state.dms[this.token];
    const saved = dm?.lastKnownMessageId ?? 0;
    return saved > 0 ? saved : this.initialCursor;
  }

  private async runLongPoll(ctrl: AbortController): Promise<void> {
    let failures = 0;
    while (this.active && !ctrl.signal.aborted) {
      const timeoutSec = loadConfig().watcher.longPollTimeoutSec;
      try {
        await this.read(timeoutSec, ctrl.signal);
        failures = 0;
      } catch (err) {
        if (ctrl.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        const delay = backoffDelay(
          RoomWatcher.RETRY_BASE_MS,
          failures,
          RoomWatcher.RETRY_MAX_MS,
        );
        failures++;
        console.warn(
          `RoomWatcher[${this.token}] poll error (retry in ${delay} ms):`,
          msg,
        );
        await this.sleep(delay, ctrl.signal);
      }
    }
  }

  /** One read after the cursor, under the lock. */
  private read(timeoutSec: number, signal: AbortSignal): Promise<void> {
    const run = this.lock.then(() => this.readUnlocked(timeoutSec, signal));
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async readUnlocked(timeoutSec: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const result = await longPollMessages(this.token, this.cursor, timeoutSec, signal);
    if (!result.idle) {
      this.markActive();
      // At-most-once per message: persist each message's id just before
      // handling it, so a crash or throw mid-batch drops only the message
      // in flight, not the unhandled rest of the batch.
      for (const msg of result.messages) {
        // Stopped mid-batch: leave the rest unread, for the next start. Checks
        // `active`, not `signal`: a room that only lost its long-poll slot
        // still finishes the batch it has read.
        if (!this.active) return;
        updateDm(this.token, {
          lastKnownMessageId: msg.id,
          lastPollAt: Date.now(),
        });
        this.cursor = msg.id;
        await this.handleMessage(msg);
      }
    }
    updateDm(this.token, {
      lastKnownMessageId: result.nextCursor,
      lastPollAt: Date.now(),
    });
    this.cursor = result.nextCursor;
  }

  private async handleMessage(msg: TalkMessage): Promise<void> {
    const cfg = loadConfig();
    const uid = typeof this.selfId === "function" ? this.selfId() : this.selfId;
    const selfId = uid || cfg.nextcloud.username;

    // Skip system messages (edits, deletes, joins). Only regular chat.
    if (msg.messageType !== "comment") return;

    // A self message we don't know may be one of ours whose POST response has
    // not arrived yet: wait for its id before deciding who wrote it.
    const fromSelf = msg.actorType === "users" && msg.actorId === selfId;
    if (fromSelf && !isOwnMessageId(msg.id)) await pendingSendsSettled(this.token);

    // We posted it (id is in our ownMessageIds set): skip silently, whatever
    // the actorId says, so a self-id mismatch can never make us answer
    // our own replies.
    if (isOwnMessageId(msg.id)) {
      recordActivity({
        kind: "message_skipped",
        conversationToken: this.token,
        conversationName: this.displayName,
        actorId: msg.actorId,
        detail: "own_bot_message",
      });
      return;
    }

    // Self-actor but not our id: the user from another client. Skip AND
    // open a suppression window so we don't butt in while they're typing.
    if (fromSelf) {
      this.suppressUntil =
        Date.now() + cfg.watcher.suppressAfterHumanSendSec * 1000;
      recordActivity({
        kind: "message_skipped",
        conversationToken: this.token,
        conversationName: this.displayName,
        actorId: msg.actorId,
        detail: "self_message_suppress",
      });
      return;
    }

    // Filter out anything posted as a Talk bot actor.
    if (msg.actorType === "bots") return;

    if (Date.now() < this.suppressUntil) {
      recordActivity({
        kind: "message_skipped",
        conversationToken: this.token,
        conversationName: this.displayName,
        actorId: msg.actorId,
        detail: `suppressed_after_human_send (${Math.round((this.suppressUntil - Date.now()) / 1000)}s left)`,
      });
      return;
    }

    // Group rooms: only respond if we were directly @mentioned. @all/@here
    // (type=call) and messages without a mention at all are skipped. DMs
    // are always "for us" so we don't require a mention.
    if (!this.isDirect() && !isDirectMentionOfSelf(msg, selfId)) {
      recordActivity({
        kind: "message_skipped",
        conversationToken: this.token,
        conversationName: this.displayName,
        actorId: msg.actorId,
        detail: "not_direct_mention_of_self",
      });
      return;
    }

    await handleMessage({
      kind: this.isDirect() ? "dm_accepted" : "mention_accepted",
      ctx: {
        message: msg.message,
        actorId: msg.actorId,
        actorDisplayName: msg.actorDisplayName,
        conversationToken: this.token,
        conversationName: this.displayName,
        messageId: msg.id,
        rawPayload: msg,
      },
    });
  }


  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(t);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
