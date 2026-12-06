//! The **only** place that knows how to talk to worktrunk (plan §3.5, NFR-6).
//!
//! Two rules hold everywhere in this module:
//!
//! 1. **Allowlist.** Only `list`, `switch`, `merge` and `remove` may ever be spawned. The
//!    webview cannot spawn processes at all, and even the Rust callers go through
//!    [`Subcommand`], so a future command cannot quietly widen the surface (NFR-3).
//! 2. **Explicit `-C <repo>`.** We never rely on the process working directory — the deck runs
//!    from wherever the OS launched it, which is not any repo.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::task::JoinSet;

use crate::config::DeckConfig;
use crate::error::{DeckError, DeckResult};
use crate::process::async_command;

/// The complete set of worktrunk subcommands the deck may invoke.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Subcommand {
    List,
    Switch,
    Merge,
    Remove,
    /// `config alias show` — reports the repo's alias templates and runs none of them.
    ///
    /// Deliberately *not* a general `config` variant. That subcommand also reaches
    /// `approvals add`, `state` and `create`, which write; this one names the whole read-only
    /// invocation so no caller can widen it by passing different args (see [`Self::fixed_args`]).
    ConfigAliasShow,
    /// `config alias dry-run` — expands an alias's template without running it.
    ConfigAliasDryRun,
}

impl Subcommand {
    pub fn as_str(self) -> &'static str {
        match self {
            Subcommand::List => "list",
            Subcommand::Switch => "switch",
            Subcommand::Merge => "merge",
            Subcommand::Remove => "remove",
            Subcommand::ConfigAliasShow | Subcommand::ConfigAliasDryRun => "config",
        }
    }

    /// Args baked into the variant, placed before any caller args. This is what lets a variant
    /// mean one specific invocation rather than a whole subcommand tree.
    fn fixed_args(self) -> &'static [&'static str] {
        match self {
            Subcommand::ConfigAliasShow => &["alias", "show"],
            Subcommand::ConfigAliasDryRun => &["alias", "dry-run"],
            // The UI must report completion, not just a background job being accepted.
            Subcommand::Remove => &["--foreground"],
            _ => &[],
        }
    }

    /// Parses a subcommand name, rejecting anything outside the allowlist (NFR-3).
    ///
    /// Currently unused in production, and deliberately so: the command surface takes a
    /// [`Subcommand`] value rather than a string, which makes the allowlist a *type-level*
    /// guarantee that cannot be bypassed at all. This function exists as the guard for any
    /// future entry point where a subcommand does arrive as a string — and the tests below
    /// pin the rejection behaviour so that guard is already proven when it is needed.
    #[allow(dead_code)]
    pub fn parse(name: &str) -> DeckResult<Self> {
        match name {
            "list" => Ok(Subcommand::List),
            "switch" => Ok(Subcommand::Switch),
            "merge" => Ok(Subcommand::Merge),
            "remove" => Ok(Subcommand::Remove),
            // `config` is intentionally absent: `ConfigAliasShow` is constructible only in Rust,
            // so a bare "config" arriving as a string stays rejected along with everything else.
            other => Err(DeckError::NotAllowed(other.to_string())),
        }
    }
}

/// Builds the full argv for a worktrunk invocation: `-C <repo> <subcommand> <args…>`.
pub fn build_args(repo: &Path, sub: Subcommand, args: &[String]) -> Vec<String> {
    let mut all = vec![
        "-C".to_string(),
        repo.to_string_lossy().into_owned(),
        sub.as_str().to_string(),
    ];
    all.extend(sub.fixed_args().iter().map(|a| a.to_string()));
    all.extend_from_slice(args);
    all
}

/// Result of a buffered invocation, surfaced verbatim to the UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliResult {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs a worktrunk subcommand to completion and returns its output.
///
/// A non-zero exit is *not* an error here — callers such as `remove` want to show worktrunk's
/// refusal text to the user rather than a generic failure (TASK-10).
pub async fn run(
    bin: &Path,
    repo: &Path,
    sub: Subcommand,
    args: &[String],
) -> DeckResult<CliResult> {
    let argv = build_args(repo, sub, args);
    let output =
        async_command(bin).args(&argv).output().await.map_err(|e| {
            DeckError::GitWtMissing(format!("cannot execute {}: {e}", bin.display()))
        })?;

    Ok(CliResult {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// Like [`run`], but a non-zero exit becomes a `DeckError` carrying worktrunk's stderr. Used
/// where there is nothing sensible to render from a failed run (e.g. `list`).
pub async fn run_checked(
    bin: &Path,
    repo: &Path,
    sub: Subcommand,
    args: &[String],
) -> DeckResult<String> {
    let result = run(bin, repo, sub, args).await?;
    if result.ok {
        return Ok(result.stdout);
    }
    let detail = if result.stderr.trim().is_empty() {
        result.stdout.trim().to_string()
    } else {
        result.stderr.trim().to_string()
    };
    Err(DeckError::GitWtFailed {
        args: build_args(repo, sub, args).join(" "),
        code: "non-zero".into(),
        stderr: detail,
    })
}

/* ----------------------------------------------------------------- aliases */

/// The repo's `dev` alias template, or `None` when it has none.
///
/// A repo that configures `[aliases] dev` in `.config/wt.toml` has already answered both
/// questions the deck would otherwise ask: *which* directory the server lives in, and *which*
/// port this worktree gets. cw-rag-core's is
/// `pnpm --filter web dev -- --port {{ branch | hash_port }}` — the subdirectory and the port
/// in one line, versioned with the repo. Reading it beats duplicating it in deck settings, and
/// keeps worktrunk the single source of truth for a worktree's port (plan §3.5).
///
/// Returned **unexpanded**, template braces and all: it is display text for Settings, never
/// something to run. Running it is worktrunk's job — see `dev_argv`.
pub async fn dev_alias(bin: &Path, repo: &Path) -> Option<String> {
    let result = run(bin, repo, Subcommand::ConfigAliasShow, &[])
        .await
        .ok()?;
    if !result.ok {
        return None;
    }
    parse_dev_alias(&result.stdout)
}

/// Pulls the `dev` template out of `git-wt config alias show`, whose output looks like:
///
/// ```text
/// ○ Alias dev (project):
///   pnpm --filter web dev -- --port {{ branch | hash_port }}
/// ○ Alias url (project):
///   echo http://localhost:{{ branch | hash_port }}
/// ```
///
/// The template is the line *after* its header, so this is a two-line scan rather than a regex
/// over the whole blob. Anything that does not match that shape yields `None` — an unreadable
/// alias must look like "no alias" and fall back to the deck's own setting, never like an
/// empty command.
fn parse_dev_alias(stdout: &str) -> Option<String> {
    let mut lines = stdout.lines();
    while let Some(line) = lines.next() {
        let header = line.trim_start_matches(['○', '●', '✓', ' ']).trim();
        // `(project)` or `(user)` — the scope is irrelevant, only that this is the dev alias.
        if !header.starts_with("Alias dev ") && header != "Alias dev:" {
            continue;
        }
        let template = lines.next()?.trim();
        return (!template.is_empty()).then(|| template.to_string());
    }
    None
}

/// The `dev` alias **expanded for this worktree** — the real command line, ready to run.
///
/// Running `git-wt dev` instead would be the obvious move and is a trap. `dev` is an alias, not
/// a subcommand: the binary answers "unrecognized subcommand 'dev'", and only the wrapper
/// worktrunk installs in the shell profile expands it. That wrapper is not in every shell —
/// on Windows it lives in the PowerShell 7 profile, so `powershell.exe` (5.1), `cmd.exe` and
/// Git Bash all fail — which makes "which shell did we happen to launch?" load-bearing.
///
/// Asking worktrunk to expand the template removes the shell from the equation entirely: the
/// result runs anywhere. It must be expanded against the **worktree**, not the repo, because
/// `hash_port` is derived from the branch — `main` expands to 12107 where
/// `fix/coach-memory-write-loss` expands to 10766.
pub async fn dev_command_line(bin: &Path, worktree: &Path) -> Option<String> {
    let result = run(
        bin,
        worktree,
        Subcommand::ConfigAliasDryRun,
        &["dev".to_string()],
    )
    .await
    .ok()?;
    if !result.ok {
        return None;
    }
    parse_dry_run(&result.stdout)
}

/// Fills a `dev` alias template in for a worktree worktrunk will not expand itself.
///
/// `.config/wt.toml` is versioned content and worktrunk reads it from *inside* the worktree, so
/// a branch created before the alias was committed has no alias at all — `dry-run` there fails
/// with "unrecognized alias". The repo's other worktrees still have the template, and the
/// worktree's port is already known from `git-wt list`, so the two can be combined rather than
/// making the user merge main before they can start a dev server.
///
/// `{{ branch | hash_port }}` is substituted from `port` — worktrunk's own reported value, not
/// a re-derivation of its hash. Any *other* template expression means this is a template we do
/// not understand, and `None` is returned rather than a command with `{{ … }}` still in it.
pub fn fill_dev_template(template: &str, port: u16) -> Option<String> {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        let end = rest[start..].find("}}")? + start;
        let expr: String = rest[start + 2..end]
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        if expr != "branch|hash_port" {
            return None;
        }
        out.push_str(&rest[..start]);
        out.push_str(&port.to_string());
        rest = &rest[end + 2..];
    }
    out.push_str(rest);
    (!out.trim().is_empty()).then_some(out)
}

/// Pulls the expanded command out of `git-wt config alias dry-run dev`:
///
/// ```text
/// ○ Alias dev (project) would run:
///   pnpm --filter web dev -- --port 12107
/// ```
fn parse_dry_run(stdout: &str) -> Option<String> {
    let mut lines = stdout.lines();
    while let Some(line) = lines.next() {
        if !line.contains("would run") {
            continue;
        }
        let command = lines.next()?.trim();
        return (!command.is_empty()).then(|| command.to_string());
    }
    None
}

#[cfg(test)]
mod alias_tests {
    use super::parse_dev_alias;

    /// Verbatim from `git-wt v0.60.0 -C C:\Workspace\cw-rag-core config alias show`.
    const REAL_OUTPUT: &str = "\
○ Alias dev (project):
  pnpm --filter web dev -- --port {{ branch | hash_port }}
○ Alias url (project):
  echo http://localhost:{{ branch | hash_port }}
";

    #[test]
    fn reads_the_dev_template_from_real_output() {
        assert_eq!(
            parse_dev_alias(REAL_OUTPUT).as_deref(),
            Some("pnpm --filter web dev -- --port {{ branch | hash_port }}")
        );
    }

    /// `dev` is not always first, and `url`'s template must not be mistaken for it.
    #[test]
    fn picks_dev_rather_than_whichever_alias_comes_first() {
        let reordered = "\
○ Alias url (project):
  echo http://localhost:{{ branch | hash_port }}
○ Alias dev (user):
  pnpm dev
";
        assert_eq!(parse_dev_alias(reordered).as_deref(), Some("pnpm dev"));
    }

    /// worktrunk-deck's own repo. No alias must read as "none" so the deck's setting is used.
    #[test]
    fn a_repo_without_aliases_has_no_dev_command() {
        assert_eq!(parse_dev_alias("○ No aliases configured\n"), None);
        assert_eq!(parse_dev_alias(""), None);
    }

    /// A name that merely starts with "dev" is a different alias.
    #[test]
    fn a_similarly_named_alias_is_not_the_dev_alias() {
        let other = "○ Alias devtools (project):\n  echo nope\n";
        assert_eq!(parse_dev_alias(other), None);
    }

    /// A header with nothing under it would otherwise yield an empty command, which reads as
    /// "run nothing" — the exact silent failure this whole change is about.
    #[test]
    fn a_header_with_no_template_is_not_an_empty_command() {
        assert_eq!(parse_dev_alias("○ Alias dev (project):\n"), None);
        assert_eq!(parse_dev_alias("○ Alias dev (project):\n\n"), None);
    }

    use super::parse_dry_run;

    /// Verbatim from `git-wt v0.60.0 -C <worktree> config alias dry-run dev`.
    #[test]
    fn reads_the_expanded_command_from_real_dry_run_output() {
        let out = "○ Alias dev (project) would run:\n  pnpm --filter web dev -- --port 12107\n";
        assert_eq!(
            parse_dry_run(out).as_deref(),
            Some("pnpm --filter web dev -- --port 12107")
        );
    }

    /// The port comes from the branch, so two worktrees must not expand to the same thing.
    /// Recorded from dryll's `main` (12107) and `fix/coach-memory-write-loss` (10766).
    #[test]
    fn the_expansion_carries_the_worktrees_own_port() {
        let main = "○ Alias dev (project) would run:\n  pnpm --filter web exec next dev -p 12107\n";
        let branch =
            "○ Alias dev (project) would run:\n  pnpm --filter web exec next dev -p 10766\n";
        assert_ne!(parse_dry_run(main), parse_dry_run(branch));
        assert!(parse_dry_run(branch).unwrap().ends_with("10766"));
    }

    use super::fill_dev_template;

    /// The real templates from cw-rag-core and dryll, filled for a worktree worktrunk would
    /// refuse to expand because that branch has no `.config/wt.toml`.
    #[test]
    fn fills_the_port_into_a_real_template() {
        assert_eq!(
            fill_dev_template(
                "pnpm --filter web dev -- --port {{ branch | hash_port }}",
                12760
            )
            .as_deref(),
            Some("pnpm --filter web dev -- --port 12760")
        );
        assert_eq!(
            fill_dev_template(
                "pnpm --filter web exec next dev -p {{branch|hash_port}}",
                10766
            )
            .as_deref(),
            Some("pnpm --filter web exec next dev -p 10766")
        );
    }

    /// A template with no placeholder at all is still a usable command.
    #[test]
    fn a_template_without_a_placeholder_is_left_alone() {
        assert_eq!(
            fill_dev_template("pnpm dev", 12760).as_deref(),
            Some("pnpm dev")
        );
    }

    /// Anything beyond the one expression we understand must produce nothing rather than a
    /// command with `{{ … }}` left in it — running that would be worse than asking the user.
    #[test]
    fn an_unfamiliar_template_expression_is_refused() {
        for template in [
            "pnpm dev --name {{ branch }}",
            "pnpm dev --port {{ branch | hash_port | plus(1) }}",
            "pnpm dev --root {{ worktree_path }}",
            // Unterminated: must not silently truncate the command.
            "pnpm dev --port {{ branch | hash_port",
        ] {
            assert_eq!(fill_dev_template(template, 12760), None, "{template}");
        }
    }

    #[test]
    fn an_empty_template_is_not_a_command() {
        assert_eq!(fill_dev_template("", 12760), None);
        assert_eq!(fill_dev_template("   ", 12760), None);
    }

    /// A repo with no `dev` alias makes dry-run fail; nothing parseable must reach the terminal.
    #[test]
    fn an_unrecognized_alias_yields_nothing() {
        assert_eq!(parse_dry_run("error: unrecognized alias 'dev'\n"), None);
        assert_eq!(parse_dry_run(""), None);
        assert_eq!(parse_dry_run("○ Alias dev (project) would run:\n"), None);
    }
}

/* ------------------------------------------------------------- list fan-out */

/// One repo's worth of `git-wt list` output, **unnormalized**.
///
/// The rows stay as raw JSON on purpose: the mapping to the UI's `Worktree` type lives in
/// `src/lib/adapter.ts`, where it is a pure function tested against recorded worktrunk fixtures
/// (plan §8, TASK-6). Rust's job is fan-out and error isolation, not interpretation.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawRepoResult {
    pub repo: String,
    pub repo_path: String,
    /// `"ok"` or `"unreadable"` (REQ-15).
    pub load: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub worktrees: Vec<serde_json::Value>,
    /// Opaque list-envelope context; only the frontend adapter interprets its fields.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list_metadata: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawSnapshot {
    pub repos: Vec<RawRepoResult>,
    pub generated_at: u64,
}

impl RawRepoResult {
    fn unreadable(repo_path: &Path, error: String) -> Self {
        Self {
            repo: display_name(repo_path),
            repo_path: repo_path.to_string_lossy().into_owned(),
            load: "unreadable",
            error: Some(error),
            worktrees: Vec::new(),
            list_metadata: None,
        }
    }
}

fn display_name(repo_path: &Path) -> String {
    repo_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo_path.to_string_lossy().into_owned())
}

/// Lists every configured repo **in parallel** and returns one entry per repo.
///
/// A repo that fails — bad path, not a git repo, worktrunk error — becomes an `unreadable`
/// entry carrying its stderr. It never aborts or delays the others (REQ-15, NFR-4/5).
pub async fn list_all(config: &DeckConfig, bin: PathBuf, full: bool) -> RawSnapshot {
    let repos = config.effective_repos();

    let mut set: JoinSet<(usize, RawRepoResult)> = JoinSet::new();
    for (index, repo) in repos.into_iter().enumerate() {
        let bin = bin.clone();
        set.spawn(async move { (index, list_one(&bin, &repo, full).await) });
    }

    let mut collected: Vec<(usize, RawRepoResult)> = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(pair) => collected.push(pair),
            // A panicking task must not take the whole refresh down with it.
            Err(e) => log::error!("git-wt list task failed to join: {e}"),
        }
    }
    // Restore configured order — completion order is nondeterministic and the list must not
    // reshuffle itself on every refresh.
    collected.sort_by_key(|(i, _)| *i);

    RawSnapshot {
        repos: collected.into_iter().map(|(_, r)| r).collect(),
        generated_at: now_ms(),
    }
}

async fn list_one(bin: &Path, repo: &Path, full: bool) -> RawRepoResult {
    if !repo.exists() {
        return RawRepoResult::unreadable(repo, format!("{} does not exist.", repo.display()));
    }

    let mut args = vec!["--format".to_string(), "json".to_string()];
    if full {
        args.push("--full".to_string());
    }

    let stdout = match run_checked(bin, repo, Subcommand::List, &args).await {
        Ok(s) => s,
        Err(e) => return RawRepoResult::unreadable(repo, e.to_string()),
    };

    parse_list_output(repo, &stdout)
}

fn parse_list_output(repo: &Path, stdout: &str) -> RawRepoResult {
    match serde_json::from_str::<serde_json::Value>(stdout) {
        Ok(serde_json::Value::Array(rows)) => RawRepoResult {
            repo: display_name(repo),
            repo_path: repo.to_string_lossy().into_owned(),
            load: "ok",
            error: None,
            worktrees: rows,
            list_metadata: None,
        },
        Ok(serde_json::Value::Object(mut envelope))
            if envelope.get("schema").and_then(serde_json::Value::as_u64) == Some(2)
                && envelope.get("items").is_some_and(serde_json::Value::is_array) =>
        {
            let serde_json::Value::Array(rows) = envelope.remove("items").unwrap() else {
                unreachable!("items was validated as an array");
            };
            RawRepoResult {
                repo: display_name(repo),
                repo_path: repo.to_string_lossy().into_owned(),
                load: "ok",
                error: None,
                worktrees: rows,
                list_metadata: Some(serde_json::Value::Object(envelope)),
            }
        }
        Ok(serde_json::Value::Object(envelope)) => {
            let error = if envelope.get("schema").and_then(serde_json::Value::as_u64) != Some(2) {
                format!(
                    "unsupported or missing schema in `worktrunk list --format json`: {}; expected schema 2 or a schema-1 array",
                    envelope.get("schema").map(serde_json::Value::to_string).unwrap_or_else(|| "missing".into())
                )
            } else {
                "expected an items array in schema-2 `worktrunk list --format json` output".into()
            };
            RawRepoResult::unreadable(repo, error)
        }
        Ok(other) => RawRepoResult::unreadable(
            repo,
            format!(
                "expected a schema-1 JSON array or schema-2 envelope from `worktrunk list --format json`, got {}",
                kind_of(&other)
            ),
        ),
        Err(e) => RawRepoResult::unreadable(repo, DeckError::BadJson(e.to_string()).to_string()),
    }
}

fn kind_of(v: &serde_json::Value) -> &'static str {
    match v {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "a boolean",
        serde_json::Value::Number(_) => "a number",
        serde_json::Value::String(_) => "a string",
        serde_json::Value::Array(_) => "an array",
        serde_json::Value::Object(_) => "an object",
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_waits_for_completion_without_adding_destructive_flags() {
        for force in [false, true] {
            let mut args = vec!["feature".to_string()];
            if force {
                args.push("--force".to_string());
            }
            let argv = build_args(Path::new("/repos/demo"), Subcommand::Remove, &args);
            let mut expected = vec!["-C", "/repos/demo", "remove", "--foreground", "feature"];
            if force {
                expected.push("--force");
            }
            assert_eq!(argv, expected);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn buffered_remove_returns_only_after_foreground_operation_finishes() {
        use std::os::unix::fs::PermissionsExt;
        // Own only a newly created test directory; never point the shim at a real repo.
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let path = std::env::temp_dir().join(format!(
            "wtdeck-remove-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&path).unwrap();
        let dir = Scratch(path);
        let bin = dir.0.join("fake-wt");
        std::fs::write(
            &bin,
            r#"#!/bin/sh
marker="$2/completed"
foreground=0
for arg in "$@"; do
  if [ "$arg" = --foreground ]; then foreground=1; fi
done
complete() {
  sleep 0.05
  printf done > "$marker"
  printf 'complete\n'
}
if [ "$foreground" = 1 ]; then
  complete
else
  (complete >/dev/null 2>&1 </dev/null) &
  printf 'started\n'
fi
"#,
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let result = run(&bin, &dir.0, Subcommand::Remove, &["feature".to_string()])
            .await
            .unwrap();
        assert!(result.ok);
        assert_eq!(result.stdout, "complete\n");
        assert!(dir.0.join("completed").is_file());
    }

    #[test]
    fn allowlist_accepts_exactly_the_four_documented_subcommands() {
        for name in ["list", "switch", "merge", "remove"] {
            assert!(Subcommand::parse(name).is_ok(), "{name} should be allowed");
        }
    }

    #[test]
    fn allowlist_rejects_everything_else() {
        for name in [
            "",
            "exec",
            "config",
            "rm",
            "List",
            "list;rm -rf /",
            "--version",
        ] {
            assert!(
                matches!(Subcommand::parse(name), Err(DeckError::NotAllowed(_))),
                "{name} must be rejected"
            );
        }
    }

    /// The alias probe must stay pinned to `config alias show`. Widening it to a bare `config`
    /// would put `approvals add` and `state` — both of which write — inside the allowlist.
    #[test]
    fn the_alias_probe_is_pinned_to_one_read_only_invocation() {
        let argv = build_args(Path::new("/repo"), Subcommand::ConfigAliasShow, &[]);
        assert_eq!(argv, ["-C", "/repo", "config", "alias", "show"]);
    }

    #[test]
    fn args_always_lead_with_dash_c_and_the_repo() {
        let argv = build_args(
            Path::new("/repos/demo"),
            Subcommand::List,
            &["--format".into(), "json".into()],
        );
        assert_eq!(argv[0], "-C");
        assert_eq!(argv[1], "/repos/demo");
        assert_eq!(argv[2], "list");
        assert_eq!(&argv[3..], &["--format".to_string(), "json".to_string()]);
    }

    /// Opt-in integration coverage uses a real installed CLI, never a schema override.
    #[cfg(feature = "gitwt-integration")]
    #[tokio::test]
    async fn real_worktrunk_lists_repository() {
        let repo = std::env::var_os("WTDECK_TEST_REPO")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .unwrap()
                    .to_path_buf()
            });
        let config = DeckConfig::default();
        let bin = crate::config::locate_gitwt(&config)
            .expect("install wt or git-wt for integration tests");
        for full in [false, true] {
            let r = list_one(&bin, &repo, full).await;
            assert_eq!(r.load, "ok", "{:?}", r.error);
            assert!(!r.worktrees.is_empty());
        }
    }

    #[test]
    fn schema_one_arrays_are_unchanged_and_have_no_envelope_metadata() {
        for fixture in [include_str!("../../test/fixtures/list.basic.json"), "[]"] {
            let r = parse_list_output(Path::new("/repos/demo-app"), fixture);
            assert_eq!(r.load, "ok");
            assert!(r.error.is_none());
            assert_eq!(
                serde_json::to_value(&r.worktrees).unwrap(),
                serde_json::from_str::<serde_json::Value>(fixture).unwrap()
            );
            assert!(serde_json::to_value(&r)
                .unwrap()
                .get("listMetadata")
                .is_none());
        }
    }

    #[test]
    fn invalid_json_and_non_container_roots_are_unreadable() {
        for input in ["{", "null", "true", "42", "\"unexpected\""] {
            let r = parse_list_output(Path::new("/repos/demo-app"), input);
            assert_eq!(r.load, "unreadable", "{input}");
            assert!(r.error.is_some());
            assert!(r.worktrees.is_empty());
        }
    }

    #[test]
    fn malformed_envelopes_report_schema_or_items_instead_of_blank_success() {
        for input in [
            r#"{"items":[]}"#,
            r#"{"schema":"2","items":[]}"#,
            r#"{"schema":3,"items":[]}"#,
            r#"{"schema":1,"items":[]}"#,
        ] {
            let r = parse_list_output(Path::new("/repos/demo-app"), input);
            assert_eq!(r.load, "unreadable", "{input}");
            assert!(r.error.unwrap().contains("schema"), "{input}");
        }
        for input in [
            r#"{"schema":2}"#,
            r#"{"schema":2,"items":null}"#,
            r#"{"schema":2,"items":{}}"#,
        ] {
            let r = parse_list_output(Path::new("/repos/demo-app"), input);
            assert_eq!(r.load, "unreadable", "{input}");
            assert!(r.worktrees.is_empty());
            assert!(r.error.unwrap().contains("items"), "{input}");
        }
    }

    #[test]
    fn native_schema_two_preserves_items_and_envelope_metadata() {
        let fixture = include_str!("../../test/fixtures/list.v2.json");
        let r = parse_list_output(Path::new("/repos/demo-app"), fixture);
        assert_eq!(r.load, "ok", "{:?}", r.error);
        let expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
        assert_eq!(r.worktrees, expected["items"].as_array().unwrap().clone());
        let wire = serde_json::to_value(&r).unwrap();
        assert_eq!(wire["listMetadata"]["schema"], 2);
        assert_eq!(wire["listMetadata"]["repo"], expected["repo"]);
    }

    #[tokio::test]
    async fn a_missing_repo_directory_is_unreadable_not_a_panic() {
        let r = list_one(
            Path::new("git-wt"),
            Path::new("/definitely/not/a/repo/anywhere"),
            false,
        )
        .await;
        assert_eq!(r.load, "unreadable");
        assert!(r.error.is_some());
        assert!(r.worktrees.is_empty());
    }
}
