// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusyProvider, useBusy } from "./useBusy";

function deferred() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((yes) => { resolve = yes; });
  return { promise, resolve };
}
afterEach(cleanup);

describe("keyed busy operations", () => {
  it("coalesces same-tick duplicate calls and unlocks on completion", async () => {
    const { result } = renderHook(useBusy, { wrapper: BusyProvider });
    const pending = deferred();
    const run = vi.fn(() => pending.promise);
    const duplicate = vi.fn(async () => "duplicate");
    let first!: Promise<string>;
    let second!: Promise<string>;
    await act(async () => {
      first = result.current.track("Removing demo…", run, "remove-demo");
      second = result.current.track("Removing demo…", duplicate, "remove-demo");
      expect(result.current.isRunning("remove-demo")).toBe(true);
    });
    expect(second).toBe(first);
    expect(run).toHaveBeenCalledTimes(1);
    expect(duplicate).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(true);
    await act(async () => pending.resolve("done"));
    expect(await first).toBe("done");
    expect(result.current.isRunning("remove-demo")).toBe(false);
  });

  it("releases the key on synchronous failure and allows another attempt", async () => {
    const { result } = renderHook(useBusy, { wrapper: BusyProvider });
    await act(async () => {
      await expect(result.current.track("Removing…", () => { throw new Error("failed"); }, "remove")).rejects.toThrow("failed");
    });
    expect(result.current.isRunning("remove")).toBe(false);
    await act(async () => {
      expect(await result.current.track("Retry…", async () => "retried", "remove")).toBe("retried");
    });
    expect(result.current.isRunning("remove")).toBe(false);
  });

  it("keeps independent operations active and restores the previous label", async () => {
    const { result } = renderHook(useBusy, { wrapper: BusyProvider });
    const removal = deferred();
    const refresh = deferred();
    await act(async () => {
      void result.current.track("Removing…", () => removal.promise, "remove");
      // Existing two-argument callers still work and do not coalesce.
      void result.current.track("Refreshing…", () => refresh.promise);
    });
    expect(result.current.label).toBe("Refreshing…");
    await act(async () => refresh.resolve("refreshed"));
    expect(result.current.label).toBe("Removing…");
    expect(result.current.isRunning("remove")).toBe(true);
    expect(result.current.busy).toBe(true);
    await act(async () => removal.resolve("removed"));
    expect(result.current.isRunning("remove")).toBe(false);
  });
});
