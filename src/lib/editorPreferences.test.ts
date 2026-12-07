import { describe, expect, it } from "vitest";
import { editorRepoKey, editorRepositories, repoEditorOverride, setRepoEditorOverride } from "./editorPreferences";
import type { EditorSelection } from "./types";

const cursor: EditorSelection = { kind: "builtin", id: "cursor" };
const insiders: EditorSelection = { kind: "builtin", id: "vscode-insiders" };

describe("repository editor identity", () => {
  it.each([
    ["/repos/demo/", false, "/repos/demo"],
    ["/repos/Demo/", false, "/repos/Demo"],
    ["C:\\Repos\\Demo\\", true, "c:/repos/demo"],
    ["\\\\Server\\Share\\Demo\\", true, "//server/share/demo"],
  ] as const)("normalizes %s with Windows=%s", (path, windows, expected) => {
    expect(editorRepoKey(path, windows)).toBe(expected);
  });

  it("keeps distinct case-sensitive POSIX repositories", () => {
    expect(editorRepositories({ repos: ["/repos/Demo", "/repos/demo"] }, [], false)).toHaveLength(2);
  });

  it("groups aliases while preserving the configured display spelling", () => {
    const editorByRepo = { "c:\\REPOS\\demo\\": cursor, "C:/repos/demo/": insiders };
    expect(editorRepositories({ repos: ["C:/Repos/Demo"], editorByRepo }, ["c:/repos/demo"], true)).toEqual(["C:/Repos/Demo"]);
  });

  it("reads a matching alias and prefers the exact key deterministically", () => {
    expect(repoEditorOverride({ "/repos/demo/": cursor }, "/repos/demo", false)).toEqual(cursor);
    expect(repoEditorOverride({ "/repos/demo/": cursor, "/repos/demo": insiders }, "/repos/demo", false)).toEqual(insiders);
  });

  it("replaces or deletes all equivalent keys without mutating unrelated preferences", () => {
    const preferences = { "C:/repos/demo/": cursor, "c:\\REPOS\\DEMO": insiders, "/repos/other": cursor };
    const before = structuredClone(preferences);
    const custom: EditorSelection = { kind: "custom", path: "/tools/my editor;literal" };
    expect(setRepoEditorOverride(preferences, "C:/Repos/Demo", custom, true)).toEqual({ "C:/Repos/Demo": custom, "/repos/other": cursor });
    expect(setRepoEditorOverride(preferences, "C:/Repos/Demo", undefined, true)).toEqual({ "/repos/other": cursor });
    expect(preferences).toEqual(before);
  });
});
