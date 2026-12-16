/**
 * Owns the full set of Talk watchers. One `RoomWatcher` per conversation
 * the bot cares about (DMs + groups + public rooms).
 *
 * We long-poll every eligible room directly instead of relying on Nextcloud's
 * notifications feed, because the notifications API suppresses events for
 * conversations the user is actively viewing — which is the exact case where
 * an AI assistant *should* still respond. See `docs/design-decisions.md`
 * ADR-001 for the full rationale.
 *
 * Rescans conversation list every 5 minutes to pick up newly-created rooms
 * and drop rooms the user has left.
 */

import { record as recordActivity } from "./activity-log.js";
import { loadConfig } from "./config.js";
import { loadPollState } from "./poll-state.js";
import { getCurrentUserId, getMessages, listConversations } from "./talk-client.js";
import { RoomWatcher } from "./watcher-room.js";

const RESCAN_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Nextcloud Talk room types we long-poll:
 *   1 = one-to-one DM
 *   2 = group conversation
 *   3 = public conversation
 * Skipped:
 *   4 = changelog / system (read-only)
 *   5 = former one-to-one
 *   6 = note-to-self (the user's own reminders — don't auto-respond)
 */
const WATCHED_ROOM_TYPES = new Set([1, 2, 3]);

type Conversation = Awaited<ReturnType<typeof listConversations>>[number];

interface Desired {
  displayName: string;
  type: number;
  lastMessageId: number;
}

/** Target set: every room whose type we watch, keyed by token. */
function desiredRooms(rooms: Conversation[]): Map<string, Desired> {
  const desired = new Map<string, Desired>();
  for (const r of rooms) {
    if (!WATCHED_ROOM_TYPES.has(r.type)) continue;
    const lastMessageId =
      (r as unknown as { lastMessage?: { id?: number } }).lastMessage?.id ?? 0;
    desired.set(r.token, {
      displayName: r.displayName || r.name,
      type: r.type,
      lastMessageId,
    });
  }
  return desired;
}

/** Short label for a room type, for logs. */
function roomTypeLabel(type: number): string {
  return type === 1 ? "DM" : type === 2 ? "group" : `type=${type}`;
}

interface ManagerState {
  running: boolean;
  rescanTimer: NodeJS.Timeout | null;
}

class WatcherManager {
  private rooms = new Map<string, RoomWatcher>();
  private state: ManagerState = { running: false, rescanTimer: null };
  // Bumped by every stop(). An in-flight rescan()/start() captures the value
  // before awaiting and bails out if it changed, so a stop always wins over
  // work that was already in progress when it was called.
  private generation = 0;
  // Unix seconds at which the last successful scan listed the rooms. Null
  // until the first scan after start(), whose rooms skip existing history.
  private lastScanAt: number | null = null;
  // Canonical uid of the bot account (Talk's actorId), resolved at start().
  private selfId: string | undefined;

  async start(): Promise<void> {
    if (this.state.running) return;
    const cfg = loadConfig();
    if (!cfg.watcher.enabled) {
      console.log("WatcherManager: watcher.enabled=false, staying dormant");
      return;
    }
    if (!cfg.nextcloud.url || !cfg.nextcloud.username || !cfg.nextcloud.appPassword) {
      console.log("WatcherManager: Nextcloud creds missing, can't start");
      return;
    }
    this.state.running = true;
    this.lastScanAt = null;
    const generation = this.generation;
    console.log("WatcherManager: starting");
    // The login name may differ from the uid Talk reports (email login,
    // letter case, LDAP). Resolve it once; fall back to the login name.
    try {
      this.selfId = await getCurrentUserId();
    } catch (err) {
      console.warn(
        "WatcherManager: could not resolve Nextcloud user id, using login name:",
        err instanceof Error ? err.message : String(err),
      );
      this.selfId = cfg.nextcloud.username;
    }
    if (generation !== this.generation) return;
    await this.rescan();
    if (generation !== this.generation) return;
    this.state.rescanTimer = setInterval(
      () => void this.rescan().catch((err) => console.warn("rescan failed:", err)),
      RESCAN_INTERVAL_MS,
    );
  }

  async stop(): Promise<void> {
    if (!this.state.running) return;
    this.state.running = false;
    this.generation++;
    console.log("WatcherManager: stopping");
    if (this.state.rescanTimer) {
      clearInterval(this.state.rescanTimer);
      this.state.rescanTimer = null;
    }
    const stops: Promise<void>[] = [];
    for (const w of this.rooms.values()) stops.push(w.stop());
    await Promise.all(stops);
    this.rooms.clear();
  }

  /**
   * Cursor for a room first seen after the boot scan: just before the oldest
   * message sent at or after `sinceSec` (the previous scan), so messages that
   * created the room are handled. Falls back to `lastMessageId` on error.
   */
  private async cursorSince(
    token: string,
    sinceSec: number,
    lastMessageId: number,
  ): Promise<number> {
    try {
      const recentMsgs = await getMessages(token, { limit: 100, lookIntoFuture: false });
      let cursor = lastMessageId;
      for (const m of recentMsgs) {
        if (m.timestamp >= sinceSec && m.id - 1 < cursor) cursor = m.id - 1;
      }
      return Math.max(cursor, 0);
    } catch (err) {
      console.warn(
        `WatcherManager: could not fetch recent messages for ${token}, starting after last message:`,
        err instanceof Error ? err.message : String(err),
      );
      return lastMessageId;
    }
  }

  /**
   * Reconcile the watcher set against the user's current room list. Starts
   * watchers for new rooms, stops watchers for rooms the user has left.
   * Idempotent; safe to call any time.
   */
  async rescan(): Promise<void> {
    if (!this.state.running) return;
    const generation = this.generation;
    const superseded = (): boolean => generation !== this.generation || !this.state.running;
    const scanStartedAt = Math.floor(Date.now() / 1000);
    let rooms;
    try {
      rooms = await listConversations();
    } catch (err) {
      console.warn(
        "WatcherManager: listConversations failed, keeping existing watchers:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    if (superseded()) return;
    // Rooms new since the previous scan replay messages sent after it.
    const since = this.lastScanAt;
    this.lastScanAt = scanStartedAt;

    const desired = desiredRooms(rooms);

    // Drop gone rooms.
    for (const [token, watcher] of this.rooms) {
      if (!desired.has(token)) {
        console.log(`WatcherManager: stopping RoomWatcher for gone room ${token}`);
        await watcher.stop();
        if (superseded()) return;
        this.rooms.delete(token);
      }
    }

    // Start new rooms.
    for (const [token, meta] of desired) {
      if (!this.rooms.has(token)) {
        // Boot scan: start after the last message so old history isn't
        // replayed. Later scans: the room appeared since the previous scan,
        // so its recent messages are new and must be handled.
        let initialCursor = meta.lastMessageId;
        if (since !== null) {
          initialCursor = await this.cursorSince(token, since, meta.lastMessageId);
          if (superseded()) return;
          if (this.rooms.has(token)) continue;
        }
        console.log(
          `WatcherManager: starting RoomWatcher for ${meta.displayName} (${roomTypeLabel(meta.type)}, token=${token}) — initial cursor ${initialCursor}`,
        );
        const w = new RoomWatcher(token, meta.displayName, meta.type, {
          initialCursor,
          selfId: this.selfId,
        });
        this.rooms.set(token, w);
        w.start();
      }
    }

    recordActivity({
      kind: "poll_started",
      detail: `rescan complete — watching ${this.rooms.size} room(s)`,
    });
  }

  /** Snapshot for the Web UI and `/api/status`. */
  status(): {
    running: boolean;
    watchedRooms: {
      token: string;
      displayName: string;
      roomType: number;
      lastKnownMessageId: number;
      lastPollAt?: number;
    }[];
  } {
    const state = loadPollState();
    const watchedRooms = [...this.rooms.entries()].map(([token, w]) => {
      const dm = state.dms[token];
      return {
        token,
        displayName: w.displayName,
        roomType: w.roomType,
        lastKnownMessageId: dm?.lastKnownMessageId ?? 0,
        lastPollAt: dm?.lastPollAt,
      };
    });
    return {
      running: this.state.running,
      watchedRooms,
    };
  }
}

export const manager = new WatcherManager();
