/**
 * One worktree, one card (REQ-3) — the default and leanest representation.
 *
 * Everything shown here comes from worktrunk verbatim (REQ-2). In particular the port and its
 * live/not-live dot are `url` / `url_active` from `git-wt list`; the deck never probes ports or
 * computes them itself (spec Non-goals).
 */
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useState } from "react";

import { CommitList } from "@/components/CommitList";
import { GitStatusModal } from "@/components/GitStatusModal";
import { StatusDot, type DotTone } from "@/components/StatusDot";
import { Tooltip } from "@/components/ui/tooltip";
import { useCommits } from "@/hooks/useCommits";
import { relativeTime } from "@/lib/relativeTime";
import type { Worktree } from "@/lib/types";
import { cn } from "@/lib/utils";

export function WorktreeCard({
  worktree,
  actions,
  onSelect,
}: {
  worktree: Worktree;
  /** Action affordances are injected so M1 can render the card with none (TASK-8 → TASK-11). */
  actions?: ReactNode;
  /** Called on activation so the surrounding list can mark this worktree's repo as current. */
  onSelect?: (worktree: Worktree) => void;
}) {
  const w = worktree;
  const [expanded, setExpanded] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  // Lives at this level (not inside CommitList) so collapsing and re-expanding reuses the
  // already-fetched pages instead of refetching — CommitList only ever mounts while expanded.
  const commits = useCommits(w.path);

  const toggle = () => {
    // Touching a worktree also makes its repo the current one — otherwise selecting a repo
    // then opening one of its worktrees would appear to deselect it.
    onSelect?.(w);
    const next = !expanded;
    setExpanded(next);
    if (next) commits.ensureLoaded();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Enter/Space activate the card like a button (NFR-7); Space's default is page scroll, so
    // it must be prevented here rather than left to the browser.
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      onClick={toggle}
      onKeyDown={onKeyDown}
      className={cn(
        "border-border bg-card group rounded-lg border px-3 py-2",
        "hover:border-ring/40 cursor-pointer transition-colors",
      )}
    >
      <div
        className={cn(
          "grid items-center gap-x-4 gap-y-1",
          "grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(12rem,2fr)_5.5rem_5rem_7.5rem_minmax(0,3fr)_auto_auto]",
        )}
      >
        <BranchCell worktree={w} />
        <GitCell worktree={w} onInspect={() => setStatusOpen(true)} />
        <AheadBehindCell worktree={w} />
        <LastActivityCell worktree={w} />
        <HeadCell worktree={w} />
        <PortCell worktree={w} />
        {/* Actions live inside their own click-stopping wrapper — the menu and any links must
            act on the worktree, not toggle the card's expansion out from under the user. */}
        <div
          className="flex items-center justify-end gap-0.5"
          onClick={(e: MouseEvent) => e.stopPropagation()}
        >
          {actions}
        </div>
      </div>

      {expanded && (
        <CommitList
          state={commits}
          emptyLabel={
            w.isMain ? "No commits yet." : "No commits on this branch yet."
          }
        />
      )}

      {/* Rendered inside the card but portalled by Radix, so the dialog is not affected by the
          card's own click handling. Mounted only once opened — one dialog per card otherwise. */}
      {statusOpen && (
        <div onClick={(e: MouseEvent) => e.stopPropagation()}>
          <GitStatusModal worktree={w} open={statusOpen} onOpenChange={setStatusOpen} />
        </div>
      )}
    </div>
  );
}

/** Uses Worktrunk's activity fact; never probes the filesystem or starts Git. */
function LastActivityCell({ worktree: w }: { worktree: Worktree }) {
  const activity = w.lastActivity;
  const date = activity ? new Date(activity.timestamp * 1000) : null;
  const valid = activity && Number.isFinite(activity.timestamp)
    && activity.timestamp > 0 && date && Number.isFinite(date.getTime());
  if (!valid) {
    return (
      <div className="text-muted-foreground text-right md:text-left" title="Last activity unavailable">
        <div className="text-[10px]">Last activity</div>
        <span className="text-[12px]" aria-label="Last activity unavailable">—</span>
      </div>
    );
  }
  const iso = date.toISOString();
  const commitOnly = activity.source === "commit";
  const description = commitOnly
    ? `Last commit: ${iso}. Changed-file activity is unavailable in legacy Worktrunk output.`
    : `Last activity: ${iso}. Later of the latest commit and changed-file times reported by Worktrunk; not the creation date.`;
  return (
    <div className="min-w-0 text-right md:text-left" title={description}>
      <div className="text-muted-foreground text-[10px]">{commitOnly ? "Commit only" : "Last activity"}</div>
      <time dateTime={iso} className="block text-[12px]">{relativeTime(activity.timestamp)}</time>
      <span className="text-muted-foreground block font-mono text-[10px]">{iso.slice(0, 10)} UTC</span>
    </div>
  );
}

function BranchCell({ worktree: w }: { worktree: Worktree }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5">
        <span className="truncate font-mono text-[13px] font-medium" title={w.branch}>
          {w.branch}
        </span>
        {w.isMain && (
          <span className="text-muted-foreground border-border rounded border px-1 text-[10px] leading-4">
            main
          </span>
        )}
      </div>
      <div className="text-muted-foreground truncate font-mono text-[11px]" title={w.path}>
        {w.path}
      </div>
    </div>
  );
}

const GIT_LABEL: Record<Worktree["git"], string> = {
  clean: "clean",
  untracked: "untracked",
  dirty: "dirty",
};

const GIT_TONE: Record<Worktree["git"], DotTone> = {
  clean: "ok",
  untracked: "untracked",
  dirty: "dirty",
};

/** Spells out exactly which kinds of change are present, in git's own vocabulary. */
function describeChanges(w: Worktree): string {
  const parts: string[] = [];
  if (w.changes.staged) parts.push("staged");
  if (w.changes.modified) parts.push("modified");
  if (w.changes.deleted) parts.push("deleted");
  if (w.changes.renamed) parts.push("renamed");
  if (w.changes.untracked) parts.push("untracked");
  if (parts.length === 0) return "Nothing to commit — the working tree is clean.";

  const listed = `${parts.join(", ")} file${parts.length > 1 ? "s" : ""}`;
  // The diff counts cover tracked changes only, so quoting them next to an untracked-only
  // worktree would be misleading — that is exactly the confusion this cell had before.
  const counts =
    w.git === "dirty" ? ` · +${w.diff.added} / −${w.diff.deleted}` : "";
  const nuance =
    w.git === "untracked"
      ? " — nothing committed here has been edited, these are new files git is not tracking."
      : "";
  return `${listed}${counts}${nuance}`;
}

function GitCell({ worktree: w, onInspect }: { worktree: Worktree; onInspect: () => void }) {
  const clean = w.git === "clean";
  return (
    <Tooltip content={clean ? describeChanges(w) : `${describeChanges(w)} · click for details`}>
      <button
        type="button"
        // The card's own click toggles expansion; this opens the status modal instead.
        onClick={(e) => {
          e.stopPropagation();
          onInspect();
        }}
        disabled={clean}
        aria-label={clean ? "Working tree is clean" : `Show changed files in ${w.branch}`}
        className={cn(
          "hidden items-center gap-1.5 rounded px-1 py-0.5 text-left md:flex",
          clean ? "cursor-default" : "hover:bg-accent cursor-pointer",
        )}
      >
        <StatusDot tone={GIT_TONE[w.git]} />
        <span className="text-[12px]">{GIT_LABEL[w.git]}</span>
      </button>
    </Tooltip>
  );
}

/**
 * Ahead/behind the default branch, with the tracking branch on the second line.
 * `remote: null` means the branch has no upstream at all — rendered as `—`, which is a
 * different fact from "0/0 in sync" (REQ-2).
 */
function AheadBehindCell({ worktree: w }: { worktree: Worktree }) {
  return (
    <Tooltip
      content={
        <div className="space-y-0.5">
          <div>
            vs main: {w.main.ahead} ahead, {w.main.behind} behind
          </div>
          <div>
            {w.remote
              ? `vs remote: ${w.remote.ahead} ahead, ${w.remote.behind} behind`
              : "No upstream branch"}
          </div>
        </div>
      }
    >
      <div className="hidden font-mono text-[12px] md:block">
        <div className={cn(isZero(w.main) && "text-muted-foreground")}>
          {w.main.ahead}/{w.main.behind}
        </div>
        <div className="text-muted-foreground text-[11px]">
          {w.remote ? `${w.remote.ahead}/${w.remote.behind}` : "—"}
        </div>
      </div>
    </Tooltip>
  );
}

function isZero(ab: { ahead: number; behind: number }) {
  return ab.ahead === 0 && ab.behind === 0;
}

function HeadCell({ worktree: w }: { worktree: Worktree }) {
  if (!w.head.shortSha) {
    return <div className="text-muted-foreground hidden text-[12px] md:block">—</div>;
  }
  return (
    <div className="hidden min-w-0 items-baseline gap-2 md:flex">
      <span className="text-muted-foreground shrink-0 font-mono text-[12px]">
        {w.head.shortSha}
      </span>
      <span className="text-muted-foreground truncate text-[12px]" title={w.head.message}>
        {w.head.message}
      </span>
    </div>
  );
}

/**
 * worktrunk assigns each branch a stable port; the dot says whether anything is listening on
 * it right now. Dimmed-with-no-dot means "assigned but idle" — the same convention as
 * `git-wt list` (REQ-2).
 */
function PortCell({ worktree: w }: { worktree: Worktree }) {
  if (!w.url) {
    return <span className="text-muted-foreground font-mono text-[12px]">—</span>;
  }
  const port = portOf(w.url);
  return (
    <Tooltip content={w.urlActive ? `${w.url} — listening` : `${w.url} — not listening`}>
      <div className="flex items-center gap-1.5">
        <StatusDot tone={w.urlActive ? "live" : "idle"} pulse={w.urlActive} />
        <span
          className={cn(
            "font-mono text-[12px]",
            w.urlActive ? "text-foreground" : "text-muted-foreground",
          )}
        >
          :{port}
        </span>
      </div>
    </Tooltip>
  );
}

/** `http://localhost:12107` → `12107`; falls back to the whole URL if it is not parseable. */
export function portOf(url: string): string {
  try {
    return new URL(url).port || url;
  } catch {
    return url;
  }
}
