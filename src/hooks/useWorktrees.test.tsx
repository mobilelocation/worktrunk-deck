// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allWorktrees } from "@/lib/adapter";
import * as ipc from "@/lib/ipc";
import type { RawSnapshot } from "@/lib/ipc";
import v2 from "../../test/fixtures/list.v2.json";
import { useWorktrees } from "./useWorktrees";

vi.mock("@/lib/ipc", () => ({ listWorktrees: vi.fn() }));
function snapshot(afterRemoval = false): RawSnapshot {
  const items = afterRemoval ? [v2.items[0]!] : [v2.items[0]!, v2.items[1]!];
  return { generatedAt: 1, repos: [{ repo: "demo-app", repoPath: "/repos/demo-app", load: "ok", worktrees: items, listMetadata: { ...v2, items } }] };
}
function deferred() {
  let resolve!: (value: RawSnapshot) => void;
  const promise = new Promise<RawSnapshot>((yes) => { resolve = yes; });
  return { promise, resolve };
}
beforeEach(() => vi.resetAllMocks());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("refresh after worktree removal", () => {
  it("reconciles 248 worktrees to 247 and updates the running count before a slow refresh settles", async () => {
    const manyItems = [v2.items[0]!, ...Array.from({ length: 247 }, (_, index) => ({
      ...v2.items[1]!,
      branch: `feature-${index}`,
      worktree: { ...v2.items[1]!.worktree, path: `/repos/demo-app.feature-${index}` },
      dev_server: { url: "http://localhost:1420", listening: index === 0 },
    }))];
    const before = snapshot();
    before.repos[0]!.worktrees = manyItems;
    before.repos[0]!.listMetadata = { ...v2, items: manyItems };
    const after = { ...before, repos: [{ ...before.repos[0]!, worktrees: manyItems.filter((r) => r.branch !== "feature-0") }] };
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(before);
    const { result } = renderHook(() => useWorktrees(0));
    await waitFor(() => expect(allWorktrees(result.current.snapshot!)).toHaveLength(248));
    const originalSnapshot = result.current.snapshot!;
    const removed = allWorktrees(originalSnapshot).find((w) => w.branch === "feature-0")!;
    expect(originalSnapshot.runningCount).toBe(1);
    const pending = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(pending.promise).mockResolvedValue(after);
    let updated!: Promise<void>;
    act(() => { updated = result.current.worktreeRemoved(removed); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(247);
    expect(result.current.snapshot!.runningCount).toBe(0);
    expect(allWorktrees(originalSnapshot)).toHaveLength(248);
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
    // Repeated acknowledgment is not another subtraction from the counter.
    act(() => { void result.current.worktreeRemoved(removed); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(247);
    await act(async () => { pending.resolve(after); await updated; });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(247);
    expect(result.current.snapshot!.runningCount).toBe(0);
    expect(result.current.isStale).toBe(false);
  });

  it("does not restore a confirmed deletion when an older read finishes before the fresh one", async () => {
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot());
    const { result } = renderHook(() => useWorktrees(0));
    await waitFor(() => expect(allWorktrees(result.current.snapshot!)).toHaveLength(2));
    const removed = allWorktrees(result.current.snapshot!)[1]!;
    const oldRead = deferred();
    const freshRead = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise);
    act(() => { void result.current.refresh(); });
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
    let updated!: Promise<void>;
    act(() => { updated = result.current.worktreeRemoved(removed); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    await act(async () => { oldRead.resolve(snapshot()); });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(3);
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    expect(allWorktrees(result.current.snapshot!).some((w) => w.path === removed.path)).toBe(false);
    await act(async () => { freshRead.resolve(snapshot(true)); await updated; });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
  });

  it("accepts a recreated worktree from a read started after removal acknowledgment", async () => {
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot());
    const { result } = renderHook(() => useWorktrees(0));
    await waitFor(() => expect(allWorktrees(result.current.snapshot!)).toHaveLength(2));
    const removed = allWorktrees(result.current.snapshot!)[1]!;
    const freshRead = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(freshRead.promise);
    let updated!: Promise<void>;
    act(() => { updated = result.current.worktreeRemoved(removed); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
    // A new worktree now exists at the same path: the new listing wins.
    await act(async () => { freshRead.resolve(snapshot()); await updated; });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(2);
  });

  it("keeps a confirmed removal applied when reconciliation fails, then recovers on retry", async () => {
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot());
    const { result } = renderHook(() => useWorktrees(0));
    await waitFor(() => expect(allWorktrees(result.current.snapshot!)).toHaveLength(2));
    const removed = allWorktrees(result.current.snapshot!)[1]!;
    vi.mocked(ipc.listWorktrees).mockRejectedValueOnce(new Error("slow repository failed"));
    await act(async () => { await result.current.worktreeRemoved(removed); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    expect(result.current.isStale).toBe(true);
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot(true));
    await act(async () => { await result.current.refresh(); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    expect(result.current.isStale).toBe(false);
  });

  it("coalesces multiple requests into one serialized follow-up", async () => {
    const first = deferred();
    const second = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useWorktrees(0, false));
    let active!: Promise<void>;
    act(() => { active = result.current.refresh(); });
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(1));
    const queued: Promise<void>[] = [];
    act(() => {
      for (let i = 0; i < 5; i++) queued.push(result.current.refresh());
    });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(snapshot()); });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(2);
    await act(async () => { second.resolve(snapshot(true)); await active; await Promise.all(queued); });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(2);
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
  });

  it("keeps the last snapshot on failure and permits a later successful retry", async () => {
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot());
    const { result } = renderHook(() => useWorktrees(0));
    await waitFor(() => expect(allWorktrees(result.current.snapshot!)).toHaveLength(2));
    const previous = result.current.snapshot;
    vi.mocked(ipc.listWorktrees).mockRejectedValueOnce(new Error("list failed"));
    await act(async () => { await result.current.refresh(); });
    expect(result.current.snapshot).toBe(previous);
    expect(result.current.isStale).toBe(true);
    expect(result.current.error).toBe("list failed");
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot(true));
    await act(async () => { await result.current.refresh(); });
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    expect(result.current.isStale).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("does not launch a queued read after unmount", async () => {
    const pending = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(() => useWorktrees(0, false));
    let active!: Promise<void>;
    act(() => { active = result.current.refresh(); });
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(1));
    act(() => { void result.current.refresh(); });
    unmount();
    await act(async () => { pending.resolve(snapshot()); await active; });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
  });

  it("skips passive timer ticks during a slow read rather than queuing forever", async () => {
    vi.useFakeTimers();
    const pending = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(pending.promise).mockResolvedValue(snapshot(true));
    const { result } = renderHook(() => useWorktrees(50));
    await act(async () => {});
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(250); });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve(snapshot()); });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(2);
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
  });

  it("does not lose a refresh in the microtask where the previous read completes", async () => {
    const oldRead = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce(snapshot(true));
    const { result } = renderHook(() => useWorktrees(0, false));
    let active!: Promise<void>;
    act(() => { active = result.current.refresh(); });
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(1));
    let afterRemoval!: Promise<void>;
    // The read continuation runs first; the mutation's callback runs immediately
    // after it, before an outer Promise.finally cleanup would release the cycle.
    void oldRead.promise.then(() => { afterRemoval = result.current.refresh(); });
    await act(async () => { oldRead.resolve(snapshot()); await active; await afterRemoval; });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(2);
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
  });

  it("waits for a fresh read rather than dropping a refresh behind a pre-removal request", async () => {
    vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot());
    const { result } = renderHook(() => useWorktrees(0));
    await waitFor(() => expect(allWorktrees(result.current.snapshot!)).toHaveLength(2));
    const oldRead = deferred();
    vi.mocked(ipc.listWorktrees).mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce(snapshot(true));
    let active!: Promise<void>;
    act(() => { active = result.current.refresh(); });
    await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
    // This is the refresh invoked by onChanged after successful removal.
    let afterRemoval!: Promise<void>;
    let settled = false;
    await act(async () => {
      afterRemoval = result.current.refresh();
      void afterRemoval.then(() => { settled = true; });
    });
    expect(settled).toBe(false);
    await act(async () => { oldRead.resolve(snapshot()); await active; await afterRemoval; });
    expect(ipc.listWorktrees).toHaveBeenCalledTimes(3);
    expect(allWorktrees(result.current.snapshot!)).toHaveLength(1);
    expect(settled).toBe(true);
  });
});
