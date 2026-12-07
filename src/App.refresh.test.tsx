// @vitest-environment jsdom
import { act, cleanup, screen, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "@/lib/types";
import * as ipc from "@/lib/ipc";
import type { RawSnapshot } from "@/lib/ipc";
import v2 from "../test/fixtures/list.v2.json";
import App from "./App";

vi.mock("@/lib/ipc", () => ({
  getConfig: vi.fn(), resolveGitWt: vi.fn(), listWorktrees: vi.fn(),
  removeWorktree: vi.fn(), appVersion: vi.fn(async () => "0.1.0"),
  hostPlatform: vi.fn(async () => "macos"),
  setConfig: vi.fn(), listEditors: vi.fn(), listTerminals: vi.fn(), devAlias: vi.fn(),
}));
vi.mock("@/hooks/useTheme", () => ({ useTheme: () => undefined }));
// Terminal transport is not part of buffered removal. Keep the real App, data
// hook, adapter, header, cards, confirmation dialog, and removal action in play.
vi.mock("@/components/TerminalSidebar", () => ({
  TerminalSidebar: () => null, RunDevPromptDialog: () => null,
  useTerminalSessions: () => ({ pendingDevPrompt: null }),
}));
function snapshot(afterRemoval = false): RawSnapshot {
  const items = afterRemoval ? [v2.items[0]!] : [v2.items[0]!, v2.items[1]!];
  return { generatedAt: 1, repos: [{ repo: "demo-app", repoPath: "/repos/demo-app", load: "ok", worktrees: items, listMetadata: { ...v2, items } }] };
}
function snapshotWithAddedRepo(): RawSnapshot {
  const items = [{ ...v2.items[1]!, branch: "new-feature", worktree: { ...v2.items[1]!.worktree, path: "/repos/new-app.new-feature" } }];
  return { ...snapshot(), repos: [...snapshot().repos, { repo: "new-app", repoPath: "/repos/new-app", load: "ok", worktrees: items, listMetadata: { ...v2, items } }] };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(ipc.appVersion).mockResolvedValue("0.1.0");
  vi.mocked(ipc.hostPlatform).mockResolvedValue("macos");
  vi.mocked(ipc.setConfig).mockResolvedValue(undefined);
  vi.mocked(ipc.listEditors).mockResolvedValue({ editors: [], autoEditorId: null });
  vi.mocked(ipc.listTerminals).mockResolvedValue([]);
  vi.mocked(ipc.devAlias).mockResolvedValue(null);
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: () => false,
  })));
  vi.mocked(ipc.getConfig).mockResolvedValue({ ...DEFAULT_CONFIG, repos: ["/repos/demo-app"], autoRefreshMs: 0 });
  vi.mocked(ipc.resolveGitWt).mockResolvedValue({ ok: true, path: "/tools/wt", version: "wt v0.83.0" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("loads a repository added and saved in Settings without polling or manual Refresh", async () => {
  vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot()).mockResolvedValue(snapshotWithAddedRepo());
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.type(screen.getByPlaceholderText("Explicit repo path"), "/repos/new-app");
  await user.click(screen.getByRole("button", { name: "Add repo" }));
  expect(ipc.setConfig).not.toHaveBeenCalled();
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(ipc.setConfig).toHaveBeenCalledWith(expect.objectContaining({ repos: ["/repos/demo-app", "/repos/new-app"] })));
  await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
  await screen.findByRole("button", { name: "Actions for new-feature" });
  expect(screen.getByRole("button", { name: /^0 running\s*\/\s*3$/ })).toBeTruthy();
});

it("queues the saved repository refresh behind an older scan", async () => {
  let finishOldRead!: (value: RawSnapshot) => void;
  const oldRead = new Promise<RawSnapshot>((resolve) => { finishOldRead = resolve; });
  vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot()).mockReturnValueOnce(oldRead).mockResolvedValue(snapshotWithAddedRepo());
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.type(screen.getByPlaceholderText("Explicit repo path"), "/repos/new-app");
  await user.click(screen.getByRole("button", { name: "Add repo" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(ipc.setConfig).toHaveBeenCalledTimes(1));
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(2);
  await act(async () => { finishOldRead(snapshot()); });
  await screen.findByRole("button", { name: "Actions for new-feature" });
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("button", { name: /^0 running\s*\/\s*3$/ })).toBeTruthy();
});

it("does not refresh for a cancelled repository edit", async () => {
  vi.mocked(ipc.listWorktrees).mockResolvedValue(snapshot());
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.type(screen.getByPlaceholderText("Explicit repo path"), "/repos/new-app");
  await user.click(screen.getByRole("button", { name: "Add repo" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(ipc.setConfig).not.toHaveBeenCalled();
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
});

it("does not start a global scan when only the editor preference changes", async () => {
  vi.mocked(ipc.listWorktrees).mockResolvedValue(snapshot());
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Default editor" }), "custom");
  await user.type(screen.getByRole("textbox", { name: "Default editor path" }), "/tools/editor");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(ipc.setConfig).toHaveBeenCalledWith(expect.objectContaining({ editor: { kind: "custom", path: "/tools/editor" } })));
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
});

it("keeps the old repository snapshot when saving the new repository fails", async () => {
  vi.mocked(ipc.listWorktrees).mockResolvedValue(snapshot());
  vi.mocked(ipc.setConfig).mockRejectedValueOnce("Could not save test configuration");
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.type(screen.getByPlaceholderText("Explicit repo path"), "/repos/new-app");
  await user.click(screen.getByRole("button", { name: "Add repo" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Could not save test configuration");
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: /^0 running\s*\/\s*2$/ })).toBeTruthy();
});

it("updates the header immediately after removal acknowledgment while the full refresh is still pending", async () => {
  let finishRefresh!: (value: RawSnapshot) => void;
  const pendingRefresh = new Promise<RawSnapshot>((yes) => { finishRefresh = yes; });
  vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot()).mockReturnValueOnce(pendingRefresh);
  vi.mocked(ipc.removeWorktree).mockResolvedValue({ ok: true, stdout: "", stderr: "" });
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Actions for feature/compat" }));
  await user.click(await screen.findByRole("menuitem", { name: "Remove worktree" }));
  await user.click(screen.getByRole("button", { name: "Remove" }));
  await screen.findByText("Removed feature/compat", { exact: true });
  await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
  // Do not release the global refresh: this is the slow-workspace case.
  await screen.findByRole("button", { name: /^0 running\s*\/\s*1$/ });
  expect(screen.queryByRole("button", { name: "Actions for feature/compat" })).toBeNull();
  expect(screen.getByRole("button", { name: "Actions for main" })).toBeTruthy();
  await act(async () => { finishRefresh(snapshot(true)); });
  expect(screen.getByRole("button", { name: /^0 running\s*\/\s*1$/ })).toBeTruthy();
});

it("updates the real header count after removal even when an older refresh is pending", async () => {
  let finishOldRead!: (value: RawSnapshot) => void;
  const oldRead = new Promise<RawSnapshot>((yes) => { finishOldRead = yes; });
  vi.mocked(ipc.listWorktrees).mockResolvedValueOnce(snapshot()).mockReturnValueOnce(oldRead).mockResolvedValueOnce(snapshot(true));
  vi.mocked(ipc.removeWorktree).mockResolvedValue({ ok: true, stdout: "", stderr: "" });
  render(<App />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /^0 running\s*\/\s*2$/ });
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(ipc.listWorktrees).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole("button", { name: "Actions for feature/compat" }));
  await user.click(await screen.findByRole("menuitem", { name: "Remove worktree" }));
  await user.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(ipc.removeWorktree).toHaveBeenCalledWith("/repos/demo-app", "feature/compat", false));
  await screen.findByText("Removed feature/compat", { exact: true });
  // An old snapshot still contains the removed worktree. No timer is enabled
  // to rescue a dropped onChanged refresh — the post-removal read must do it.
  await act(async () => { finishOldRead(snapshot()); });
  await screen.findByRole("button", { name: /^0 running\s*\/\s*1$/ });
  expect(ipc.listWorktrees).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("button", { name: "Actions for feature/compat" })).toBeNull();
  expect(screen.getByRole("button", { name: "Actions for main" })).toBeTruthy();
});
