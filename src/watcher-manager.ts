/**
 * Owns the full set of Talk watchers. One `RoomWatcher` per conversation
 * the bot cares about (DMs + groups + public rooms).
 *
 * We read each eligible room's chat directly instead of relying on
 * Nextcloud's notifications feed, because the notifications API suppresses
 * events for conversations the user is actively viewing — which is the exact
 * case where an AI assistant *should* still respond. See
 * `docs/design-decisions.md` ADR-001.
 *
 * Adaptive polling (ADR-004): every `watcher.roomPollSec` one cheap request
 * lists the rooms modified since the last check. A room that moved on is
 * caught up with one short read, and the few most recently active rooms
 * (`watcher.maxLongPolls`) hold a long-poll for near-instant replies until
 * they have been quiet for `watcher.hotWindowSec`. Idle rooms hold nothing
 * open, so the bot pins at most `maxLongPolls` Nextcloud web workers instead
 * of one per room. While the check keeps failing, it backs off.
 *
 * Rescans the full conversation list every 5 minutes (and whenever a tick
 * sees a room it does not know) to pick up newly-created rooms and drop rooms
 * the user has left.
 */

import { record as recordActivity } from "./activity-log.js";
import { backoffDelay } from "./backoff.js";
import { loadConfig } from "./config.js";
import { loadPollState } from "./poll-state.js";
import {
  getCurrentUserId,
  getMessages,
  listConversations,
  listConversationsModifiedSince,
} from "./talk-client.js";
import { RoomWatcher } from "./watcher-room.js";

const RESCAN_INTERVAL_MS = 5 * 60 * 1000;
/** Longest wait between room-list checks while they keep failing. */
const TICK_BACKOFF_MAX_MS = 5 * 60 * 1000;
/** Overlap between room-list checks, so activity on a boundary is not missed. */
const TICK_SLACK_SEC = 2;

/**
 * Nextcloud Talk room types we watch:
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

function lastMessageIdOf(r: Conversation): number {
  return (r as unknown as { lastMessage?: { id?: number } }).lastMessage?.id ?? 0;
}

/** Target set: every room whose type we watch, keyed by token. */
function desiredRooms(rooms: Conversation[]): Map<string, Desired> {
  const desired = new Map<string, Desired>();
  for (const r of rooms) {
    if (!WATCHED_ROOM_TYPES.has(r.type)) continue;
    desired.set(r.token, {
      displayName: r.displayName || r.name,
      type: r.type,
      lastMessageId: lastMessageIdOf(r),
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
  tickTimer: NodeJS.Timeout | null;
}

class WatcherManager {
  private rooms = new Map<string, RoomWatcher>();
  private state: ManagerState = { running: false, rescanTimer: null, tickTimer: null };
  // Unix seconds at which the last successful room-list check started.
  private lastTickAt: number | null = null;
  private ticking = false;
  // Room-list checks failed in a row; lengthens the wait before the next one.
  private tickFailures = 0;
  // Bumped by every stop(). An in-flight rescan()/start() captures the value
  // before awaiting and bails out if it changed, so a stop always wins over
  // work that was already in progress when it was called.
  private generation = 0;
  // Set while stop() waits for its watchers to finish. start() waits for it,
  // so the old and new watchers of a room never overlap.
  private stopping: Promise<void> | null = null;
  // Unix seconds at which the last successful scan listed the rooms. Null
  // until the first scan after start(), whose rooms skip existing history.
  private lastScanAt: number | null = null;
  // Canonical uid of the bot account (Talk's actorId). Holds the login name
  // until a rescan has resolved it; watchers read the current value.
  private selfId: string | undefined;
  private selfIdResolved = false;
  // Newest lastMessage.id seen per room. A room whose cursor is still behind
  // it (a failed catch-up, or one cut short by the read limit) is read again
  // at the next check, even when the room list no longer shows it.
  private latestMessageId = new Map<string, number>();

  async start(): Promise<void> {
    const generation = this.generation;
    while (this.stopping) await this.stopping;
    if (generation !== this.generation || this.state.running) return;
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
    this.lastTickAt = null;
    this.tickFailures = 0;
    this.latestMessageId.clear();
    this.selfId = cfg.nextcloud.username;
    this.selfIdResolved = false;
    console.log("WatcherManager: starting");
    await this.rescan();
    if (generation !== this.generation) return;
    this.state.rescanTimer = setInterval(
      () => void this.rescan().catch((err) => console.warn("rescan failed:", err)),
      RESCAN_INTERVAL_MS,
    );
    this.scheduleTick(generation);
  }

  /**
   * The login name may differ from the uid Talk reports (email login, letter
   * case, LDAP). Look the uid up; on failure keep the login name for now, and
   * the next rescan tries again.
   */
  private async resolveSelfId(): Promise<void> {
    const generation = this.generation;
    try {
      const uid = await getCurrentUserId();
      if (generation !== this.generation) return;
      this.selfId = uid;
      this.selfIdResolved = true;
    } catch (err) {
      console.warn(
        "WatcherManager: could not resolve Nextcloud user id, using login name until the next rescan:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Next room-list check, re-reading the interval so a config change applies.
   * After failed checks (server down, app password revoked) the wait grows.
   */
  private scheduleTick(generation: number): void {
    if (generation !== this.generation || !this.state.running) return;
    const pollMs = loadConfig().watcher.roomPollSec * 1000;
    const ms =
      this.tickFailures === 0
        ? pollMs
        : Math.max(pollMs, backoffDelay(pollMs, this.tickFailures, TICK_BACKOFF_MAX_MS));
    this.state.tickTimer = setTimeout(() => {
      void this.tick()
        .catch((err) => console.warn("WatcherManager: tick failed:", err))
        .finally(() => this.scheduleTick(generation));
    }, ms);
  }

  /**
   * One room-list check: catch up (or long-poll) every room with messages
   * past its cursor, retire long-polls in rooms gone quiet, and rescan when
   * a room shows up that no watcher covers yet.
   */
  async tick(): Promise<void> {
    if (!this.state.running || this.ticking) return;
    this.ticking = true;
    const generation = this.generation;
    try {
      const startedAt = Math.floor(Date.now() / 1000);
      // Until a check has returned the server's own time, list every room:
      // a base from our clock would hide activity when the server's lags.
      const since = this.lastTickAt === null ? 0 : this.lastTickAt - TICK_SLACK_SEC;
      let rooms: Conversation[];
      // Next check's base. Talk compares `modifiedSince` with room activity
      // stamped by the server's clock, so prefer the server's own time.
      let nextSince = startedAt;
      try {
        const res = await listConversationsModifiedSince(since);
        rooms = res.rooms;
        if (res.modifiedBefore !== null) nextSince = res.modifiedBefore;
      } catch (err) {
        if (generation === this.generation) this.tickFailures++;
        console.warn(
          "WatcherManager: room-list check failed:",
          err instanceof Error ? err.message : String(err),
        );
        return;
      }
      if (generation !== this.generation || !this.state.running) return;
      this.tickFailures = 0;
      this.lastTickAt = nextSince;

      let unknownRoom = false;
      for (const r of rooms) {
        if (!WATCHED_ROOM_TYPES.has(r.type)) continue;
        const w = this.rooms.get(r.token);
        if (!w) {
          unknownRoom = true;
          continue;
        }
        this.noteLatest(r.token, lastMessageIdOf(r));
        if (lastMessageIdOf(r) > w.knownMessageId) this.onActivity(w);
      }
      this.retryBehind(new Set(rooms.map((r) => r.token)));
      this.retireLongPolls();
      if (unknownRoom) await this.rescan();
    } finally {
      this.ticking = false;
    }
  }

  private noteLatest(token: string, id: number): void {
    if (id > (this.latestMessageId.get(token) ?? 0)) this.latestMessageId.set(token, id);
  }

  /**
   * Catch up rooms the room list did not show this time but whose cursor is
   * still behind their last known message: an earlier catch-up failed or
   * stopped at the read limit. Long-polling rooms retry on their own.
   */
  private retryBehind(listed: Set<string>): void {
    for (const [token, latest] of this.latestMessageId) {
      const w = this.rooms.get(token);
      if (!w || latest <= w.knownMessageId) {
        this.latestMessageId.delete(token);
        continue;
      }
      if (!listed.has(token) && !w.isLongPolling) void w.catchUp();
    }
  }

  /**
   * The room has messages past the watcher's cursor: give it a long-poll if
   * the budget allows (it reads them at once), else catch it up with one read.
   */
  private onActivity(w: RoomWatcher): void {
    w.markActive();
    if (w.isLongPolling) return;
    const max = loadConfig().watcher.maxLongPolls;
    if (max > 0) {
      const polling = [...this.rooms.values()].filter((x) => x.isLongPolling);
      if (polling.length >= max) {
        // Hand the slot of the least recently active room to this one. The
        // evicted room may have had messages its long-poll had not read yet:
        // catch it up now rather than at the next check.
        polling.sort((a, b) => a.lastActivity - b.lastActivity);
        const evicted = polling[0];
        evicted.setLongPoll(false);
        void evicted.catchUp();
      }
      w.setLongPoll(true);
      return;
    }
    void w.catchUp();
  }

  /**
   * Close the long-poll of rooms quiet for `hotWindowSec`, and of any beyond
   * `maxLongPolls` (the least recently active first), e.g. after a lowered
   * setting.
   */
  private retireLongPolls(): void {
    const { hotWindowSec, maxLongPolls } = loadConfig().watcher;
    const cutoff = Date.now() - hotWindowSec * 1000;
    const polling = [...this.rooms.values()]
      .filter((x) => x.isLongPolling)
      .sort((a, b) => b.lastActivity - a.lastActivity);
    polling.forEach((w, i) => {
      if (i >= maxLongPolls || w.lastActivity < cutoff) w.setLongPoll(false);
    });
  }

  /** Stop every watcher; resolves once they are done, also for repeated calls. */
  async stop(): Promise<void> {
    // Bumped even when not running: cancels a start() waiting for `stopping`.
    this.generation++;
    if (!this.state.running) {
      await this.stopping;
      return;
    }
    this.state.running = false;
    console.log("WatcherManager: stopping");
    if (this.state.rescanTimer) {
      clearInterval(this.state.rescanTimer);
      this.state.rescanTimer = null;
    }
    if (this.state.tickTimer) {
      clearTimeout(this.state.tickTimer);
      this.state.tickTimer = null;
    }
    const stops = [...this.rooms.values()].map((w) => w.stop());
    this.rooms.clear();
    this.latestMessageId.clear();
    this.stopping = Promise.all(stops)
      .then(() => undefined)
      .finally(() => {
        this.stopping = null;
      });
    await this.stopping;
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
   * Resolves the bot's uid first if that has not succeeded yet.
   * Idempotent; safe to call any time.
   */
  async rescan(): Promise<void> {
    if (!this.state.running) return;
    const generation = this.generation;
    const superseded = (): boolean => generation !== this.generation || !this.state.running;
    if (!this.selfIdResolved) {
      await this.resolveSelfId();
      if (superseded()) return;
    }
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
          `WatcherManager: watching ${meta.displayName} (${roomTypeLabel(meta.type)}, token=${token}) — initial cursor ${initialCursor}`,
        );
        const w = new RoomWatcher(token, meta.displayName, meta.type, {
          initialCursor,
          selfId: () => this.selfId,
        });
        this.rooms.set(token, w);
        w.activate();
      }
    }

    this.readBehind(desired);

    recordActivity({
      kind: "poll_started",
      detail: `rescan complete — watching ${this.rooms.size} room(s)`,
    });
  }

  /**
   * Read every room past its cursor: messages sent while the wrapper was
   * down, a room that just appeared, or activity a failed tick missed.
   */
  private readBehind(desired: Map<string, Desired>): void {
    for (const [token, meta] of desired) {
      const w = this.rooms.get(token);
      if (!w) continue;
      this.noteLatest(token, meta.lastMessageId);
      if (meta.lastMessageId > w.knownMessageId) this.onActivity(w);
    }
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
      longPolling: boolean;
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
        longPolling: w.isLongPolling,
      };
    });
    return {
      running: this.state.running,
      watchedRooms,
    };
  }
}

export const manager = new WatcherManager();
