import type { DeckConfig, EditorSelection } from "./types";

/** Match Rust repository identity: separators/trailing slash, plus Windows-only case folding. */
export function editorRepoKey(path: string, windows: boolean): string {
  const key = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return windows ? key.toLowerCase() : key;
}

export function editorRepositories(config: Pick<DeckConfig, "repos" | "editorByRepo">, discovered: string[], windows: boolean): string[] {
  const groups = new Map<string, string>();
  for (const path of [...config.repos, ...discovered, ...Object.keys(config.editorByRepo ?? {})]) {
    const key = editorRepoKey(path, windows);
    if (!groups.has(key)) groups.set(key, path);
  }
  return [...groups.values()].sort();
}

export function repoEditorOverride(preferences: DeckConfig["editorByRepo"], repo: string, windows: boolean): EditorSelection | undefined {
  const key = editorRepoKey(repo, windows);
  const matches = Object.entries(preferences ?? {}).filter(([path]) => editorRepoKey(path, windows) === key);
  // Display the exact spelling if present; otherwise use a stable alias, without changing storage.
  return matches.find(([path]) => path === repo)?.[1] ?? matches.sort(([a], [b]) => a.localeCompare(b))[0]?.[1];
}

export function setRepoEditorOverride(preferences: DeckConfig["editorByRepo"], repo: string, selection: EditorSelection | undefined, windows: boolean): Record<string, EditorSelection> {
  const key = editorRepoKey(repo, windows);
  const entries = Object.entries(preferences ?? {}).filter(([path]) => editorRepoKey(path, windows) !== key);
  if (selection) entries.push([repo, selection]);
  return Object.fromEntries(entries);
}
