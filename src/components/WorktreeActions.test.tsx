// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusyProvider } from "@/hooks/useBusy";
import { toRepoResult } from "@/lib/adapter";
import type { CliResult } from "@/lib/types";
import v2 from "../../test/fixtures/list.v2.json";
import { BusyBar } from "./BusyBar";
import { WorktreeActions } from "./WorktreeActions";

const mocks = vi.hoisted(() => ({ remove: vi.fn(), openEditor: vi.fn(), success: vi.fn(), error: vi.fn(), confirm: true, catalog: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ removeWorktree: mocks.remove, openInEditor: mocks.openEditor, listEditors: mocks.catalog }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock("@/hooks/useConfig", () => ({ useConfig: () => ({ config: { confirmDestructive: mocks.confirm }, save: mocks.save }) }));
vi.mock("@/hooks/useHostPlatform", () => ({ useHostPlatform: () => "macos", fileManagerLabel: () => "Finder" }));
const worktree = toRepoResult({ repo: "demo-app", repoPath: "/repos/demo-app", load: "ok", worktrees: v2.items, listMetadata: v2 }).worktrees[1]!;
const changed = vi.fn();
const merged = vi.fn();
function tree(show = true) {
  return <BusyProvider><BusyBar />{show && <WorktreeActions worktree={worktree} onChanged={changed} onMerge={merged} />}</BusyProvider>;
}
function deferred() {
  let resolve!: (result: CliResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<CliResult>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function startRemove(user: ReturnType<typeof userEvent.setup>) {
  fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
  await user.click(await screen.findByRole("menuitem", { name: "Remove worktree" }));
  if (mocks.confirm) {
    expect(mocks.remove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Remove" }));
  }
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(1));
}
beforeEach(() => { vi.resetAllMocks(); mocks.confirm = true; mocks.catalog.mockResolvedValue({ editors: [{ id: "cursor", label: "Cursor", available: true, path: "/apps/cursor" }, { id: "idea", label: "IntelliJ IDEA", available: false, path: null }], autoEditorId: "cursor" }); });
afterEach(cleanup);

describe("open in editor feedback", () => {
  it("shares the pending lock between Open with and default launch, releasing it on native failure", async () => {
    let reject!: (error: string) => void;
    mocks.openEditor.mockReturnValueOnce(new Promise<void>((_, no) => { reject = no; })).mockResolvedValueOnce(undefined);
    const view = render(tree());
    const user = userEvent.setup();
    const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
    openMenu();
    await user.click(await screen.findByRole("menuitem", { name: "Open with…" }));
    await user.click(await screen.findByRole("button", { name: "Open" }));
    await waitFor(() => expect(mocks.openEditor).toHaveBeenCalledTimes(1));
    view.rerender(tree(false));
    view.rerender(tree());
    openMenu();
    const defaultItem = await screen.findByRole("menuitem", { name: "Opening editor…" });
    const oneTimeItem = screen.getByRole("menuitem", { name: "Open with…" });
    expect(defaultItem.hasAttribute("data-disabled")).toBe(true);
    expect(oneTimeItem.hasAttribute("data-disabled")).toBe(true);
    await user.click(defaultItem);
    await user.click(oneTimeItem);
    expect(mocks.openEditor).toHaveBeenCalledTimes(1);
    await act(async () => reject("Custom editor unavailable"));
    expect(mocks.error).toHaveBeenCalledWith(`Could not open editor for ${worktree.branch}`, { description: "Custom editor unavailable" });
    await user.click(screen.getByRole("menuitem", { name: "Open in editor" }));
    await waitFor(() => expect(mocks.openEditor).toHaveBeenLastCalledWith(worktree.path, worktree.repoPath));
    expect(mocks.save).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
  it("requires confirmation of a one-time custom path without saving it", async () => {
    render(tree());
    const user = userEvent.setup();
    fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
    await user.click(await screen.findByRole("menuitem", { name: "Open with…" }));
    const picker = await screen.findByRole("combobox", { name: "One-time editor" });
    await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(picker, { target: { value: "custom" } });
    expect((screen.getByRole("button", { name: "Open" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "One-time editor path" }), { target: { value: "/Applications/Other Editor.app" } });
    expect(mocks.openEditor).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(mocks.openEditor).toHaveBeenCalledWith(worktree.path, worktree.repoPath, { kind: "custom", path: "/Applications/Other Editor.app" }));
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("opens once with an available builtin without saving preferences", async () => {
    render(tree());
    expect(mocks.catalog).not.toHaveBeenCalled();
    const user = userEvent.setup();
    fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
    await user.click(await screen.findByRole("menuitem", { name: "Open with…" }));
    const picker = await screen.findByRole("combobox", { name: "One-time editor" });
    await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
    expect(screen.queryByRole("option", { name: "IntelliJ IDEA" })).toBeNull();
    fireEvent.change(picker, { target: { value: "cursor" } });
    expect(mocks.openEditor).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(mocks.openEditor).toHaveBeenCalledWith(worktree.path, worktree.repoPath, { kind: "builtin", id: "cursor" }));
    expect(mocks.save).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
  it("shows the launch error instead of silently discarding it", async () => {
    const failure = Promise.reject(new Error("Editor launcher failed"));
    // Avoid an unhandled test-runner rejection; the UI still has to report the failure.
    void failure.catch(() => {});
    mocks.openEditor.mockReturnValue(failure);
    render(tree());
    const user = userEvent.setup();
    fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
    await user.click(await screen.findByRole("menuitem", { name: "Open in editor" }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(`Could not open editor for ${worktree.branch}`, { description: "Editor launcher failed" }));
    expect(mocks.openEditor).toHaveBeenCalledWith(worktree.path, worktree.repoPath);
    expect(mocks.success).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("shows launch progress, blocks a duplicate request, and acknowledges successful dispatch", async () => {
    let finish!: () => void;
    mocks.openEditor.mockReturnValue(new Promise<void>((yes) => { finish = yes; }));
    render(tree());
    const user = userEvent.setup();
    const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
    openMenu();
    await user.click(await screen.findByRole("menuitem", { name: "Open in editor" }));
    expect(screen.getByText(`Opening editor for ${worktree.branch}…`)).toBeTruthy();
    expect(mocks.success).not.toHaveBeenCalled();
    openMenu();
    const opening = await screen.findByRole("menuitem", { name: "Opening editor…" });
    expect(opening.hasAttribute("data-disabled")).toBe(true);
    await user.click(opening);
    expect(mocks.openEditor).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(mocks.success).toHaveBeenCalledWith(`Sent ${worktree.branch} to your editor`);
    expect(mocks.error).not.toHaveBeenCalled();
    expect(screen.getByRole("menuitem", { name: "Open in editor" }).hasAttribute("data-disabled")).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it("reports native string errors and permits a successful retry", async () => {
    mocks.openEditor.mockRejectedValueOnce("No supported editor found").mockResolvedValueOnce(undefined);
    render(tree());
    const user = userEvent.setup();
    const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${worktree.branch}` }), { key: "Enter" });
    openMenu();
    await user.click(await screen.findByRole("menuitem", { name: "Open in editor" }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(`Could not open editor for ${worktree.branch}`, { description: "No supported editor found" }));
    openMenu();
    await user.click(await screen.findByRole("menuitem", { name: "Open in editor" }));
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith(`Sent ${worktree.branch} to your editor`));
    expect(mocks.openEditor).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("worktree removal feedback", () => {
  it.each([true, false])("shows persistent progress and disables retry (confirmation %s)", async (confirm) => {
    mocks.confirm = confirm;
    const pending = deferred();
    mocks.remove.mockReturnValue(pending.promise);
    render(tree());
    const user = userEvent.setup();
    await startRemove(user);
    const button = screen.getByRole("button", { name: `Removing ${worktree.branch}` });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Removing…")).toBeTruthy();
    expect(screen.getByText(`Removing ${worktree.branch}…`)).toBeTruthy();
    expect(changed).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    await user.click(button);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ ok: true, stdout: "", stderr: "" }));
    expect(mocks.success).toHaveBeenCalledWith(`Removed ${worktree.branch}`);
    expect(changed).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: `Actions for ${worktree.branch}` }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps a removal locked across a card unmount and remount", async () => {
    const pending = deferred();
    mocks.remove.mockReturnValue(pending.promise);
    const view = render(tree());
    const user = userEvent.setup();
    await startRemove(user);
    view.rerender(tree(false));
    expect(screen.getByText(`Removing ${worktree.branch}…`)).toBeTruthy();
    view.rerender(tree());
    const button = screen.getByRole("button", { name: `Removing ${worktree.branch}` });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await user.click(button);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ ok: true, stdout: "", stderr: "" }));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("shows refusal verbatim and requires a separate explicit force retry", async () => {
    const pending = deferred();
    mocks.remove.mockReturnValueOnce(pending.promise);
    render(tree());
    const user = userEvent.setup();
    await startRemove(user);
    await act(async () => pending.resolve({ ok: false, stdout: "", stderr: "Uncommitted changes would be lost" }));
    expect(screen.getByText("Uncommitted changes would be lost")).toBeTruthy();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    const force = deferred();
    mocks.remove.mockReturnValueOnce(force.promise);
    await user.click(screen.getByRole("button", { name: "Force remove" }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(2));
    expect(mocks.remove).toHaveBeenLastCalledWith(worktree.repoPath, worktree.branch, true);
    expect(screen.getByText(`Removing ${worktree.branch}…`)).toBeTruthy();
    await act(async () => force.resolve({ ok: false, stdout: "", stderr: "Permission denied" }));
    expect(mocks.error).toHaveBeenCalledWith(`Force-remove failed for ${worktree.branch}`, { description: "Permission denied" });
    expect(changed).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: `Actions for ${worktree.branch}` }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reports IPC errors and releases the removal lock", async () => {
    const pending = deferred();
    mocks.remove.mockReturnValue(pending.promise);
    render(tree());
    await startRemove(userEvent.setup());
    await act(async () => pending.reject(new Error("IPC disconnected")));
    expect(mocks.error).toHaveBeenCalledWith(`Remove failed for ${worktree.branch}`, { description: "IPC disconnected" });
    expect(changed).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: `Actions for ${worktree.branch}` }) as HTMLButtonElement).disabled).toBe(false);
  });
});
