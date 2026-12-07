// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BusyProvider } from "@/hooks/useBusy";
import { DEFAULT_CONFIG, type DeckConfig } from "@/lib/types";
import { SettingsModal } from "./SettingsModal";
const mocks = vi.hoisted(() => ({ config: {} as DeckConfig, save: vi.fn(), catalog: vi.fn(), browse: vi.fn(), platform: "macos" as string | null }));
vi.mock("@/hooks/useHostPlatform", () => ({ useHostPlatform: () => mocks.platform }));
vi.mock("@/hooks/useConfig", () => ({ useConfig: () => ({ config: mocks.config, gitWt: null, save: mocks.save }) }));
vi.mock("@/lib/ipc", () => ({ listEditors: mocks.catalog, listTerminals: async () => [], devAlias: async () => null }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.browse }));
const catalog = { editors: [
  { id: "cursor", label: "Cursor", available: true, path: "/apps/cursor" },
  { id: "vscode-insiders", label: "VS Code Insiders", available: true, path: "/apps/code-insiders" },
  { id: "idea", label: "IntelliJ IDEA", available: false, path: null },
], autoEditorId: "vscode-insiders" };
beforeEach(() => { vi.resetAllMocks(); mocks.platform = "macos"; mocks.config = { ...DEFAULT_CONFIG, repos: ["/repos/demo-app"], hiddenRepos: ["/repos/hidden"] }; mocks.catalog.mockResolvedValue(catalog); mocks.save.mockResolvedValue(undefined); });
afterEach(cleanup);
it("displays and clears the repository preference saved under a trailing-slash alias", async () => {
  mocks.config.editor = { kind: "builtin", id: "vscode-insiders" };
  mocks.config.editorByRepo = { "/repos/demo-app/": { kind: "builtin", id: "cursor" }, "/repos/other": { kind: "auto" } };
  render(settings());
  const picker = await screen.findByRole("combobox", { name: "Editor for /repos/demo-app" });
  await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
  expect(picker).toHaveProperty("value", "cursor");
  expect(screen.getByRole("combobox", { name: "Repository editor target" }).querySelectorAll("option")).toHaveLength(2);
  fireEvent.change(picker, { target: { value: "inherit" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editorByRepo: { "/repos/other": { kind: "auto" } } }));
});
it("replaces all conflicting Windows aliases through the displayed repository picker", async () => {
  mocks.platform = "windows";
  mocks.config.repos = ["C:/Repos/Demo"];
  mocks.config.editorByRepo = {
    "c:\\repos\\DEMO\\": { kind: "builtin", id: "cursor" },
    "C:/Repos/Demo": { kind: "builtin", id: "vscode-insiders" },
    "/repos/other": { kind: "auto" },
  };
  render(settings());
  fireEvent.change(screen.getByRole("combobox", { name: "Repository editor target" }), { target: { value: "C:/Repos/Demo" } });
  const picker = await screen.findByRole("combobox", { name: "Editor for C:/Repos/Demo" });
  await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
  expect(picker).toHaveProperty("value", "vscode-insiders");
  fireEvent.change(picker, { target: { value: "cursor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editorByRepo: { "C:/Repos/Demo": { kind: "builtin", id: "cursor" }, "/repos/other": { kind: "auto" } } }));
});
it("does not enable repository edits before the host identity policy is known", async () => {
  mocks.platform = null;
  mocks.config.editorByRepo = { "/repos/demo-app": { kind: "custom", path: "/apps/saved" } };
  render(settings());
  await waitFor(() => expect((screen.getByRole("combobox", { name: "Default editor" }) as HTMLSelectElement).disabled).toBe(false));
  expect(screen.getByRole("combobox", { name: "Editor for /repos/demo-app" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("combobox", { name: "Repository editor target" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("textbox", { name: "Editor for /repos/demo-app path" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Browse for Editor for /repos/demo-app path" })).toHaveProperty("disabled", true);
});
it("edits one repository at a time instead of rendering hundreds of editor pickers", async () => {
  mocks.config.repos = Array.from({ length: 178 }, (_, index) => `/repos/project-${String(index).padStart(3, "0")}`);
  render(settings());
  await screen.findByRole("combobox", { name: "Default editor" });
  expect(screen.getAllByRole("combobox", { name: /^Editor for / })).toHaveLength(1);
  fireEvent.change(screen.getByRole("combobox", { name: "Repository editor target" }), { target: { value: "/repos/project-177" } });
  const picker = screen.getByRole("combobox", { name: "Editor for /repos/project-177" });
  await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(picker, { target: { value: "cursor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editorByRepo: { "/repos/project-177": { kind: "builtin", id: "cursor" } } }));
});
it("saves a repository override locally without changing the global default", async () => {
  render(settings());
  const picker = await screen.findByRole("combobox", { name: "Editor for /repos/demo-app" });
  await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
  expect((picker as HTMLSelectElement).value).toBe("inherit");
  fireEvent.change(picker, { target: { value: "cursor" } });
  expect(mocks.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editorByRepo: { "/repos/demo-app": { kind: "builtin", id: "cursor" } } }));
});
it("retains a saved unavailable editor visibly rather than replacing it", async () => {
  mocks.config.editor = { kind: "builtin", id: "idea" };
  render(settings());
  const picker = await screen.findByRole("combobox", { name: "Default editor" });
  const unavailable = await screen.findByRole("option", { name: "IntelliJ IDEA — unavailable" });
  expect((unavailable as HTMLOptionElement).disabled).toBe(true);
  expect((picker as HTMLSelectElement).value).toBe("idea");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(mocks.config));
});
it("preserves a custom absolute application path verbatim on Save", async () => {
  render(settings());
  const picker = await screen.findByRole("combobox", { name: "Default editor" });
  await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(picker, { target: { value: "custom" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Default editor path" }), { target: { value: "/Applications/My Editor.app" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editor: { kind: "custom", path: "/Applications/My Editor.app" } }));
});
it("refuses a relative custom editor command before saving", async () => {
  mocks.config.editor = { kind: "custom", path: "code --wait" };
  render(settings());
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("Enter an absolute executable or .app path.")).toBeTruthy();
});
it("shows native save validation errors while keeping the draft available for retry", async () => {
  mocks.save.mockRejectedValueOnce("Editor path does not exist");
  const close = vi.fn();
  render(settings(true, close));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Editor path does not exist");
  expect(close).not.toHaveBeenCalled();
  await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
});
it("removes a saved repo override when Use default is selected", async () => {
  mocks.config.editor = { kind: "builtin", id: "vscode-insiders" };
  mocks.config.editorByRepo = { "/repos/demo-app": { kind: "builtin", id: "cursor" }, "/repos/other": { kind: "auto" } };
  render(settings());
  const picker = await screen.findByRole("combobox", { name: "Editor for /repos/demo-app" });
  await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(picker, { target: { value: "inherit" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editorByRepo: { "/repos/other": { kind: "auto" } } }));
});
it("Cancel discards global and repository edits on reopening", async () => {
  mocks.config.editor = { kind: "custom", path: "/Applications/Saved Editor.app" };
  mocks.config.editorByRepo = { "/repos/demo-app": { kind: "builtin", id: "cursor" } };
  const close = vi.fn();
  const view = render(settings(true, close));
  await waitFor(() => expect((screen.getByRole("combobox", { name: "Default editor" }) as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByRole("combobox", { name: "Default editor" }), { target: { value: "auto" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Editor for /repos/demo-app" }), { target: { value: "inherit" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledWith(false);
  expect(mocks.save).not.toHaveBeenCalled();
  view.rerender(settings(false, close));
  view.rerender(settings(true, close));
  expect(screen.getByRole("textbox", { name: "Default editor path" })).toHaveProperty("value", "/Applications/Saved Editor.app");
  expect(screen.getByRole("combobox", { name: "Editor for /repos/demo-app" })).toHaveProperty("value", "cursor");
});
it("browses for a custom editor without saving until Save", async () => {
  mocks.config.editor = { kind: "custom", path: "/apps/old" };
  mocks.browse.mockResolvedValue("/Applications/Browsed Editor.app");
  render(settings());
  fireEvent.click(screen.getByRole("button", { name: "Browse for Default editor path" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Default editor path" })).toHaveProperty("value", "/Applications/Browsed Editor.app"));
  expect(mocks.browse).toHaveBeenCalledWith({ directory: false, multiple: false });
  expect(mocks.save).not.toHaveBeenCalled();
});
it("reports a failed custom-editor Browse without changing the saved path", async () => {
  mocks.config.editor = { kind: "custom", path: "/apps/saved-editor" };
  mocks.browse.mockRejectedValueOnce(new Error("File dialog denied"));
  render(settings());
  fireEvent.click(screen.getByRole("button", { name: "Browse for Default editor path" }));
  expect(await screen.findByText("File dialog denied")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "Default editor path" })).toHaveProperty("value", "/apps/saved-editor");
  expect(mocks.save).not.toHaveBeenCalled();
});
function settings(open = true, close = vi.fn()) { return <BusyProvider><SettingsModal open={open} onOpenChange={close} /></BusyProvider>; }
it("stages a global editor and saves only on explicit Save, preserving unrelated settings", async () => {
  render(settings());
  const picker = await screen.findByRole("combobox", { name: "Default editor" });
  await waitFor(() => expect(screen.getAllByRole("option", { name: "Auto — VS Code Insiders" })[0]).toBeTruthy());
  fireEvent.change(picker, { target: { value: "cursor" } });
  expect(mocks.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...mocks.config, editor: { kind: "builtin", id: "cursor" } }));
});
