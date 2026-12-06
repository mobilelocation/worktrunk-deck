/**
 * Raw worktrunk JSON → the normalized types the UI renders (plan §3.1 → §3.2).
 *
 * This is the single place that understands `git-wt`'s wire format (NFR-6). It is a pure
 * function with no imports from Tauri, so it is tested directly against recorded fixtures in
 * `test/fixtures/` (TASK-3).
 *
 * **It must never throw.** worktrunk is a separate program on its own release cadence; a field
 * we did not expect must degrade one card, not blank the dashboard (REQ-11, REQ-15, spec Q3).
 * Every read below is defensive for that reason, and `list.malformed.json` exists to prove it.
 */
import type { RawRepoResult, RawSnapshot } from "./ipc";
import type {
  DeckSnapshot,
  GitState,
  RepoResult,
  WorkingTreeChanges,
  Worktree,
} from "./types";

/* ------------------------------------------------------- defensive readers */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

/** Coerces to a finite number; anything else (null, "many", NaN) becomes `fallback`. */
function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  // Note: the string "true" is *not* accepted — a type change like that is drift we would
  // rather see as a wrong-looking card than silently paper over.
  return typeof v === "boolean" ? v : fallback;
}

function obj(v: unknown): Record<string, unknown> {
  return isRecord(v) ? v : {};
}

function aheadBehind(v: unknown): { ahead: number; behind: number } {
  const o = obj(v);
  return { ahead: num(o.ahead), behind: num(o.behind) };
}

/* ------------------------------------------------------------- the mapping */

/**
 * A row is usable only if it identifies a worktree. Without a branch there is nothing to label
 * a card with or to pass to `git-wt merge`/`remove`, so such rows are dropped.
 */
function isUsableRow(raw: unknown): raw is Record<string, unknown> {
  return isRecord(raw) && typeof raw.branch === "string" && raw.branch.length > 0;
}

/**
 * Maps one worktrunk row onto {@link Worktree}.
 *
 * Field notes from real output (see `test/fixtures/README.md`):
 * - Schema 2 is selected by the validated envelope, never by guessing a row's fields.
 * - Its head time is RFC 3339; the UI still receives Unix seconds.
 * - Schema 1 `main` is **absent on the main worktree** — there is nothing to compare against, so 0/0.
 * - `remote` is absent when the branch has no upstream; that is `null`, not 0/0, because
 *   "no upstream" and "in sync with upstream" must render differently (REQ-2).
 * - `url` may be missing; only a string is a URL.
 */
export function toWorktree(
  raw: Record<string, unknown>,
  repo: string,
  repoPath: string,
  schema2 = false,
): Worktree {
  const worktree = obj(raw.worktree);
  const workingTree = obj(schema2 ? worktree.changes : raw.working_tree);
  const commit = obj(schema2 ? raw.head : raw.commit);
  const diff = obj(workingTree.diff);
  const changes = toChanges(workingTree);
  const devServer = obj(raw.dev_server);
  const url = schema2 ? devServer.url : raw.url;
  // Do not substitute commit age for unresolved native last activity: changed
  // files may be newer. Schema 1 has no equivalent, so label its fallback.
  const activityTimestamp = schema2
    ? (typeof worktree.modified_at === "string" ? Date.parse(worktree.modified_at) / 1000 : NaN)
    : (typeof commit.timestamp === "number" ? commit.timestamp : NaN);
  const lastActivity: Worktree["lastActivity"] = Number.isFinite(activityTimestamp)
    && activityTimestamp > 0 && Number.isFinite(new Date(activityTimestamp * 1000).getTime())
    ? { timestamp: activityTimestamp, source: schema2 ? "worktree" : "commit" }
    : null;

  return {
    repo,
    repoPath,
    branch: str(raw.branch),
    path: str(schema2 ? worktree.path : raw.path),
    isMain: bool(schema2 ? worktree.main : raw.is_main),
    git: schema2 && bool(workingTree.conflicted) ? "dirty" : gitState(changes),
    changes,
    diff: { added: num(diff.added), deleted: num(diff.deleted) },
    main: aheadBehind(schema2 ? raw.default_branch : raw.main),
    remote: isRecord(schema2 ? raw.upstream : raw.remote)
      ? aheadBehind(schema2 ? raw.upstream : raw.remote)
      : null,
    head: {
      shortSha: str(commit.short_sha),
      message: str(schema2 ? commit.subject : commit.message),
      timestamp: schema2
        ? num(typeof commit.committed_at === "string" ? Date.parse(commit.committed_at) / 1000 : 0)
        : num(commit.timestamp),
    },
    lastActivity,
    url: typeof url === "string" && url.length > 0 ? url : null,
    urlActive: bool(schema2 ? devServer.listening : raw.url_active),
  };
}

function toChanges(workingTree: Record<string, unknown>): WorkingTreeChanges {
  return {
    staged: bool(workingTree.staged),
    modified: bool(workingTree.modified),
    untracked: bool(workingTree.untracked),
    renamed: bool(workingTree.renamed),
    deleted: bool(workingTree.deleted),
  };
}

/**
 * Collapses the five flags into the three states the card renders (REQ-2).
 *
 * Untracked-only is its own state rather than "dirty". In practice a great many worktrees are
 * untracked-only — a `.config/` directory, build output, a stray scratch file — and reporting
 * those identically to real edits trains people to ignore the indicator entirely.
 */
function gitState(changes: WorkingTreeChanges): GitState {
  const tracked =
    changes.staged || changes.modified || changes.renamed || changes.deleted;
  if (tracked) return "dirty";
  return changes.untracked ? "untracked" : "clean";
}

/**
 * Maps one repo's raw result. An `unreadable` repo keeps its error for the inline error row
 * (REQ-15); an `ok` repo yields its usable worktrees, skipping rows we cannot render.
 *
 * The display name prefers worktrunk's own `repo.name` (schema 1) or envelope
 * `repo.forge.name` (schema 2) over the directory name, so a repo checked out under a
 * different folder name still reads correctly.
 */
export function toRepoResult(rawRepo: RawRepoResult): RepoResult {
  const rows = Array.isArray(rawRepo.worktrees) ? rawRepo.worktrees : [];
  const metadata = obj(rawRepo.listMetadata);
  const schema2 = metadata.schema === 2;
  const repoName = (schema2
    ? str(obj(obj(metadata.repo).forge).name) || undefined
    : repoDisplayName(rows)) ?? rawRepo.repo;

  if (rawRepo.load === "unreadable") {
    return {
      repo: repoName,
      repoPath: rawRepo.repoPath,
      load: "unreadable",
      error: rawRepo.error ?? "worktrunk could not read this repository.",
      worktrees: [],
    };
  }

  return {
    repo: repoName,
    repoPath: rawRepo.repoPath,
    load: "ok",
    worktrees: rows
      .filter(isUsableRow)
      .filter((row) => !schema2 || str(obj(row.worktree).path).length > 0)
      .map((row) => toWorktree(row, repoName, rawRepo.repoPath, schema2)),
  };
}

function repoDisplayName(rows: unknown[]): string | undefined {
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const name = obj(row.repo).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  return undefined;
}

/** Normalizes a whole poll cycle and derives the header's running count (REQ-2, TASK-18). */
export function toDeckSnapshot(raw: RawSnapshot): DeckSnapshot {
  const repos = raw.repos.map(toRepoResult);
  return {
    repos,
    generatedAt: raw.generatedAt,
    runningCount: repos.reduce(
      (n, r) => n + r.worktrees.filter((w) => w.urlActive).length,
      0,
    ),
  };
}

/** Flattens a snapshot to a single worktree list — what the aggregated view renders (REQ-3). */
export function allWorktrees(snapshot: DeckSnapshot): Worktree[] {
  return snapshot.repos.flatMap((r) => r.worktrees);
}
