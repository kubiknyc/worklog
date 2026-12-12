/**
 * Publishes queue counts as `SyncState` for the sync status pill. The M2
 * producer is an injected `QueueCounter` (a COUNT over `sync_mutations`),
 * recounted on every repo `nudge`; M3's engine replaces the counter as the
 * producer through this same surface and `setCounter` is retired then.
 *
 * This module is the sanctioned stateful exception in `src/sync/`: mutable
 * module-level subscription state, but still zero IO — the counter is
 * injected, so the hub stays device-free testable. `createSyncStatusHub` is
 * exported so tests get isolated instances; the app uses the singleton.
 */
import { IDLE_SYNC_STATE } from './engineApi';
import type { SyncEngineApi, SyncState, UnsentReader, UnsentWork } from './engineApi';
import type { QueueCounter } from './types';

/**
 * Hub-owned published shape. `countError` is the hub's "the COUNT query
 * failed" flag — deliberately distinct from `SyncState.lastError`, which is
 * reserved for the M3 engine's last *sync* error.
 *
 * In M2 `online` and `completedPulls` are inherited idle placeholders
 * (`true` / `0`) — no consumer may read them until the engine produces them.
 */
export type HubSyncState = SyncState & { readonly countError: boolean };

export interface SyncStatusHub {
  /** Stable snapshot ref between notifications (useSyncExternalStore contract). */
  getState(): HubSyncState;
  subscribe(fn: () => void): () => void;
  /**
   * Swap the counts producer. Bumps the epoch (discarding any in-flight
   * count), resets published state to idle (notifying subscribers so a
   * sign-out/fallback is visible immediately), then refreshes if non-null.
   * Pass a null `readUnsent` when the counter can't see the whole queue.
   */
  setCounter(counter: QueueCounter | null, readUnsent?: null): void;
  /** Recount and publish. Serialized + coalesced; never rejects. No-ops while an engine is attached. */
  refresh(): Promise<void>;
  /**
   * The work a change of account would delete, counted NOW in the queue itself.
   * Guards must use this, never the published counts (spec A5): those are 0
   * before anything has counted, and an attached engine keeps its last figures
   * through a pull and after a failed read. Null means nobody can say, so
   * assume there is some.
   */
  readUnsent(): Promise<UnsentWork | null>;
  /**
   * M3: swap the producer to the sync engine. Bumps the epoch (discarding any
   * in-flight `setCounter` count and superseding a later-resolving stale
   * result), publishes `{...engine.getState(), countError: false}`
   * immediately, then mirrors every subsequent engine publish verbatim
   * (`countError` is always false — the engine has no COUNT query to fail).
   * Returns a detach function: unsubscribes from the engine and resets
   * published state to idle. `readUnsent` reads the engine's queue directly.
   */
  attachEngine(
    engine: Pick<SyncEngineApi, 'getState' | 'subscribe'>,
    readUnsent?: UnsentReader,
  ): () => void;
}

const IDLE_HUB_STATE: HubSyncState = { ...IDLE_SYNC_STATE, countError: false };

export function createSyncStatusHub(): SyncStatusHub {
  let counter: QueueCounter | null = null;
  let epoch = 0;
  let state: HubSyncState = IDLE_HUB_STATE;
  let cycle: Promise<void> | null = null;
  let dirty = false;
  let warned = false;
  let attached = false;
  let unsentReader: UnsentReader | null = null;
  const listeners = new Set<() => void>();

  function publish(next: HubSyncState): void {
    state = next;
    for (const fn of listeners) {
      try {
        fn();
      } catch (error: unknown) {
        // A subscriber must never break the hub or refresh()'s never-rejects
        // contract; surface it and keep notifying the rest.
        console.warn('[sync] status subscriber threw during notify', error);
      }
    }
  }

  /**
   * One counter run under the epoch captured at its own entry. The coalesced
   * re-run in `refresh` calls this again fresh, so it re-reads the CURRENT
   * counter and epoch — a `setCounter` racing an in-flight count ends with
   * the new counter's counts published, never a stale result and never
   * pinned idle.
   */
  async function runOnce(): Promise<void> {
    const c = counter;
    if (!c) return;
    const startedEpoch = epoch;
    // `next` is computed inside the try, published OUTSIDE it: a throwing
    // subscriber must not be misattributed as a count failure.
    let next: HubSyncState;
    try {
      const counts = await c();
      if (epoch !== startedEpoch) return; // stale — a newer setCounter owns the state now
      warned = false; // successful count re-arms the one-shot warning
      next = { ...state, pending: counts.pending, parked: counts.parked, countError: false };
    } catch (error: unknown) {
      if (epoch !== startedEpoch) return;
      if (!warned) {
        warned = true;
        console.warn('[sync] Queue count failed — sync pill may be stale', error);
      }
      // Keep last-known counts; flag the failure so the pill never falsely
      // claims "All saved" over unsent work (AC-O6).
      next = { ...state, countError: true };
    }
    publish(next);
  }

  function refresh(): Promise<void> {
    if (attached) return Promise.resolve(); // the engine drives publishes, not a pull-based recount
    if (!counter) return Promise.resolve(); // no producer (web, fallback) — nothing to touch
    if (cycle) {
      // Coalesce: the running cycle re-runs once more before finishing, and
      // callers awaiting this refresh observe that completion.
      dirty = true;
      return cycle;
    }
    cycle = (async () => {
      try {
        do {
          dirty = false;
          await runOnce();
        } while (dirty);
      } finally {
        cycle = null;
      }
    })();
    return cycle;
  }

  return {
    getState: () => state,
    async readUnsent() {
      try {
        return unsentReader ? await unsentReader() : null;
      } catch (error: unknown) {
        console.warn('[sync] Could not read the queue', error);
        return null;
      }
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    setCounter(next, readUnsent) {
      epoch += 1;
      counter = next;
      unsentReader =
        next && readUnsent !== null
          ? async () => {
              const { pending, parked } = await next();
              return { count: pending + parked, ownerUserId: null };
            }
          : null;
      warned = false;
      publish(IDLE_HUB_STATE);
      if (next) void refresh();
    },
    refresh,
    attachEngine(engine, readUnsent) {
      epoch += 1; // discard any in-flight/stale counter run — the engine owns state now
      counter = null;
      attached = true;
      unsentReader = readUnsent ?? null;
      publish({ ...engine.getState(), countError: false });
      const unsubscribe = engine.subscribe((next) => {
        publish({ ...next, countError: false });
      });
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        unsubscribe();
        attached = false;
        unsentReader = null;
        publish(IDLE_HUB_STATE);
      };
    },
  };
}

/** App-wide instance — installed by RepositoryProvider, read by useSyncStatus. */
export const syncStatusHub: SyncStatusHub = createSyncStatusHub();
