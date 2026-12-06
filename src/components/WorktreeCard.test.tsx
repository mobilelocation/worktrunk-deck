import { TooltipProvider } from "@radix-ui/react-tooltip";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import v2 from "../../test/fixtures/list.v2.json";
import { toRepoResult } from "@/lib/adapter";
import type { Worktree } from "@/lib/types";
import { WorktreeCard } from "./WorktreeCard";

const worktree = toRepoResult({
  repo: "demo-app", repoPath: "/repos/demo-app", load: "ok",
  worktrees: v2.items, listMetadata: v2,
}).worktrees[0]!;

function render(w: Worktree) {
  return renderToStaticMarkup(<TooltipProvider><WorktreeCard worktree={w} /></TooltipProvider>);
}

afterEach(() => vi.useRealTimers());

describe("WorktreeCard last activity", () => {
  it("renders a UTC date and relative age from activity, not commit age", () => {
    const timestamp = Date.parse("2026-12-05T18:49:39Z") / 1000;
    vi.useFakeTimers();
    vi.setSystemTime((timestamp + 2 * 24 * 60 * 60) * 1000);
    const html = render({ ...worktree, lastActivity: { timestamp, source: "worktree" } });
    expect(html).toContain("Last activity");
    expect(html).toContain("2026-12-05");
    expect(html).toContain("2 days ago");
    expect(html).toContain('dateTime="2026-12-05T18:49:39.000Z"');
    expect(html).toContain("UTC");
    expect(html).not.toContain("Commit only");
  });

  it("shows unknown rather than a misleading epoch or huge age", () => {
    for (const lastActivity of [null, undefined, { timestamp: NaN, source: "worktree" as const }]) {
      const html = render({ ...worktree, lastActivity });
      expect(html).toContain("Last activity");
      expect(html).toContain("Last activity unavailable");
      expect(html).not.toContain("1970");
      expect(html).not.toContain("NaN");
    }
  });

  it("identifies legacy commit-only dates so they are not mistaken for file activity", () => {
    const html = render({ ...worktree, lastActivity: { timestamp: worktree.head.timestamp, source: "commit" } });
    expect(html).toContain("Commit only");
    expect(html).toContain("Changed-file activity is unavailable");
  });
});
