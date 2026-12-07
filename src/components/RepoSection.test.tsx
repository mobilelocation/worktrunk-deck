// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { RepoResult } from "@/lib/types";
import { RepoSection } from "./RepoSection";

const repo: RepoResult = { repo: "demo-app", repoPath: "/repos/demo-app", load: "ok", worktrees: [] };
afterEach(cleanup);

it("renders an opaque colored repository header inside a complete outlined panel", () => {
  const html = renderToStaticMarkup(<RepoSection repo={repo} worktrees={[]} />);
  const header = html.match(/<header\b[^>]*>/)?.[0];
  const panel = html.match(/<section\b[^>]*>/)?.[0];
  expect(header).toContain("background-color:oklch(");
  expect(header).toContain("color:var(--repo-header-foreground)");
  expect(panel).toContain("border-color:oklch(");
  expect(panel).toContain("border-2");
});

it("keeps header selection instead of collapsing the worktree content", () => {
  const select = vi.fn();
  const view = render(<RepoSection repo={repo} worktrees={[]} onSelectRepo={select} />);
  fireEvent.click(screen.getByRole("button", { name: /demo-app/ }));
  expect(select).toHaveBeenCalledWith(repo.repoPath);
  expect(screen.getByText("No worktrees match.")).toBeTruthy();
  view.rerender(<RepoSection repo={repo} worktrees={[]} onSelectRepo={select} selected />);
  expect(screen.getByRole("button", { name: /demo-app/ }).getAttribute("aria-pressed")).toBe("true");
});

it("does not report an unreadable repository as an empty loaded repository", () => {
  render(<RepoSection repo={{ ...repo, load: "unreadable", error: "Not a repository" }} worktrees={[]} />);
  expect(screen.getByText("Unavailable")).toBeTruthy();
  expect(screen.queryByText("0 worktrees")).toBeNull();
  expect(screen.getByRole("alert")).toBeTruthy();
});
