import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vitest";
import { getConfig, listEditors, listWorktrees, openInEditor } from "./ipc";
import { DEFAULT_CONFIG } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("editor preferences IPC validation", () => {
  it("preserves user default and local repository overrides", async () => {
    const config = {
      ...DEFAULT_CONFIG,
      editor: { kind: "builtin", id: "idea" },
      editorByRepo: { "/repos/demo-app": { kind: "builtin", id: "vscode-insiders" } },
    };
    vi.mocked(invoke).mockResolvedValueOnce(config);
    expect(await getConfig()).toEqual(config);
  });

  it("rejects an automatic editor that is not available in the catalog", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      editors: [{ id: "idea", label: "IntelliJ IDEA", available: false, path: null }],
      autoEditorId: "idea",
    });
    await expect(listEditors()).rejects.toThrow();
  });

  it("retains legacy config shape without editor preferences", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(DEFAULT_CONFIG);
    expect(await getConfig()).toEqual(DEFAULT_CONFIG);
  });

  it("preserves custom paths and unrelated saved configuration", async () => {
    const config = {
      ...DEFAULT_CONFIG,
      repos: ["/repos/demo-app"],
      hiddenRepos: ["/repos/hidden"],
      devByRepo: { "/repos/demo-app": { command: ["pnpm", "dev"] } },
      editor: { kind: "custom", path: "/Applications/Editors/Custom tool.app" },
      editorByRepo: { "/repos/demo-app": { kind: "auto" } },
    };
    vi.mocked(invoke).mockResolvedValueOnce(config);
    expect(await getConfig()).toEqual(config);
  });

  it.each([
    { kind: "builtin", id: "unknown-editor" },
    { kind: "custom", path: "   " },
    { kind: "custom", path: "/tools/editor", command: "unexpected shell command" },
  ])("rejects invalid explicit preferences instead of replacing them with Auto: %j", async (editor) => {
    vi.mocked(invoke).mockResolvedValueOnce({ ...DEFAULT_CONFIG, editor });
    await expect(getConfig()).rejects.toThrow();
  });

  it("requests the native editor catalog", async () => {
    const catalog = {
      editors: [{ id: "vscode-insiders", label: "VS Code Insiders", available: true, path: "/tools/code" }],
      autoEditorId: "vscode-insiders",
    };
    vi.mocked(invoke).mockResolvedValueOnce(catalog);
    expect(await listEditors()).toEqual(catalog);
    expect(invoke).toHaveBeenLastCalledWith("list_editors", undefined);
  });

  it("keeps the old path-only opening payload compatible", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    await openInEditor("/repos/demo-app");
    expect(invoke).toHaveBeenLastCalledWith("open_in_editor", { path: "/repos/demo-app" });
  });

  it("passes repository context without a one-time preference", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    await openInEditor("/worktrees/demo-app-feature", "/repos/demo-app");
    expect(invoke).toHaveBeenLastCalledWith("open_in_editor", { path: "/worktrees/demo-app-feature", repoPath: "/repos/demo-app" });
  });

  it.each([
    { kind: "builtin", id: "idea" } as const,
    { kind: "builtin", id: "vscode-insiders" } as const,
    { kind: "custom", path: "/tools/my editor;literal" } as const,
  ])("passes a literal one-time editor selection: %j", async (editor) => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const path = "/worktrees/demo app;literal";
    await openInEditor(path, "/repos/demo-app", editor);
    expect(invoke).toHaveBeenLastCalledWith("open_in_editor", { path, repoPath: "/repos/demo-app", editor });
  });
});

describe("listWorktrees IPC validation", () => {
  it("retains opaque envelope metadata for the adapter", async () => {
    const repo = {
      repo: "demo-app", repoPath: "/repos/demo-app", load: "ok",
      worktrees: [{ opaque: "row" }], listMetadata: { opaque: "context" },
    };
    vi.mocked(invoke).mockResolvedValueOnce({ repos: [repo], generatedAt: 123 });
    expect(await listWorktrees(true)).toEqual({ repos: [repo], generatedAt: 123 });
    expect(invoke).toHaveBeenLastCalledWith("list_worktrees", { full: true });
  });

  it("still accepts legacy results without metadata", async () => {
    const repo = { repo: "demo-app", repoPath: "/repos/demo-app", load: "ok", worktrees: [] };
    vi.mocked(invoke).mockResolvedValueOnce({ repos: [repo], generatedAt: 123 });
    expect(await listWorktrees()).toEqual({ repos: [repo], generatedAt: 123 });
  });
});
