/**
 * The live-data hook (REQ-11).
 *
 * Polls `list_worktrees` on an interval, on window focus, and on demand. The load-bearing rule:
 * **a failed or slow poll never blanks the view.** We keep the last good snapshot and raise
 * `isStale` instead, because worktrunk momentarily unavailable (mid-`git-wt merge`, laptop
 * waking up) is normal and an empty dashboard would read as "all your worktrees are gone".
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { toDeckSnapshot } from "@/lib/adapter";
import * as ipc from "@/lib/ipc";
import type { DeckSnapshot, Worktree } from "@/lib/types";
import { messageOf } from "./useConfig";

/** After this long hidden, stop polling entirely; we refetch on focus anyway. */
const HIDDEN_PAUSE_MS = 30_000;

type RemovedWorktree = Pick<Worktree, "repoPath" | "path">;
const worktreeKey = (w: RemovedWorktree) => JSON.stringify([w.repoPath, w.path]);

/** Reconcile a confirmed mutation using display-model fields, not raw CLI JSON. */
function withoutWorktrees(snapshot: DeckSnapshot, removed: ReadonlySet<string>): DeckSnapshot {
  if (removed.size === 0) return snapshot;
  const repos = snapshot.repos.map((repo) => ({
    ...repo,
    worktrees: repo.worktrees.filter((w) => !removed.has(worktreeKey(w))),
  }));
  return {
    ...snapshot,
    repos,
    runningCount: repos.reduce((n, r) => n + r.worktrees.filter((w) => w.urlActive).length, 0),
  };
}

export interface UseWorktrees {
  snapshot: DeckSnapshot | null;
  /** True when the newest poll failed but we are still showing an older snapshot. */
  isStale: boolean;
  /** True only for the very first load, when there is nothing to show yet. */
  isLoading: boolean;
  /** The most recent poll error, kept alongside the stale data. */
  error: string | null;
  refresh: () => Promise<void>;
  /** Call only after foreground removal succeeds; reconcile now and refetch in background. */
  worktreeRemoved: (w: RemovedWorktree) => Promise<void>;
}

export function useWorktrees(autoRefreshMs: number, enabled = true, repositoryKey = ""): UseWorktrees {
  const [snapshot, setSnapshot] = useState<DeckSnapshot | null>(null);
  const [isStale, setIsStale] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /** One serialized refresh cycle, including any requested follow-up read. */
  const inFlight = useRef<Promise<void> | null>(null);
  const refreshQueued = useRef(false);
  const removalEpoch = useRef(0);
  const confirmedRemovals = useRef(new Map<string, number>());
  /** Set on unmount so a late response cannot call setState on a dead component. */
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback((): Promise<void> => {
    if (inFlight.current) {
      // A read started before a mutation cannot satisfy its post-mutation refresh.
      // Coalesce requests into one follow-up instead of dropping them or overlapping IPC.
      refreshQueued.current = true;
      return inFlight.current;
    }
    const cycle = Promise.resolve().then(async () => {
      try {
        do {
          refreshQueued.current = false;
          try {
            const readEpoch = removalEpoch.current;
            const listed = toDeckSnapshot(await ipc.listWorktrees(false));
            if (!alive.current) return;
            // An older read must not resurrect a worktree whose removal was acknowledged
            // while it was in flight. A read started after that acknowledgment is authoritative
            // again, including if a worktree has since been recreated at the same path.
            const removedSinceStart = new Set<string>();
            for (const [key, epoch] of confirmedRemovals.current) {
              if (epoch > readEpoch) removedSinceStart.add(key);
              else confirmedRemovals.current.delete(key);
            }
            const next = withoutWorktrees(listed, removedSinceStart);
            setSnapshot(next);
            setIsStale(false);
            setError(null);
          } catch (e) {
            if (!alive.current) return;
            // Keep the previous snapshot on screen — this is the whole point of the hook.
            setError(messageOf(e));
            setIsStale(true);
          } finally {
            if (alive.current) setIsLoading(false);
          }
        } while (refreshQueued.current && alive.current);
      } finally {
        // Release inside the worker: an outer Promise.finally leaves a microtask
        // gap where a new refresh can be queued after the worker has already exited.
        inFlight.current = null;
      }
    });
    // Register before invoking IPC so same-tick requests also share the cycle.
    inFlight.current = cycle;
    return cycle;
  }, []);

  const worktreeRemoved = useCallback((w: RemovedWorktree): Promise<void> => {
    if (!alive.current) return Promise.resolve();
    const key = worktreeKey(w);
    confirmedRemovals.current.set(key, ++removalEpoch.current);
    // The successful foreground command is the authority for this change. Do not make
    // the card/count wait for every other repository's status query to finish.
    setSnapshot((previous) => previous ? withoutWorktrees(previous, new Set([key])) : previous);
    return refresh();
  }, [refresh]);

  // Initial load, saved repository-list changes, and interval. `enabled` is false
  // while the first-run gate is up, so we do not hammer an unconfigured backend.
  useEffect(() => {
    if (!enabled) {
      setIsLoading(false);
      return;
    }
    void refresh();

    if (autoRefreshMs <= 0) return;

    let timer: number | undefined;
    let hiddenSince: number | null = null;

    const tick = () => {
      // Pause once the window has been hidden a while; focus will bring us back.
      if (document.hidden) {
        hiddenSince ??= Date.now();
        if (Date.now() - hiddenSince > HIDDEN_PAUSE_MS) return;
      } else {
        hiddenSince = null;
      }
      // Passive ticks do not queue more work behind a slow cycle. Explicit refreshes
      // (especially after removal) still get a follow-up read.
      if (!inFlight.current) void refresh();
    };

    timer = window.setInterval(tick, autoRefreshMs);
    return () => window.clearInterval(timer);
  }, [autoRefreshMs, enabled, repositoryKey, refresh]);

  // Refresh on focus regardless of the interval setting (REQ-11), including when auto-refresh
  // is switched off entirely.
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void refresh();
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, refresh]);

  return { snapshot, isStale, isLoading, error, refresh, worktreeRemoved };
}
