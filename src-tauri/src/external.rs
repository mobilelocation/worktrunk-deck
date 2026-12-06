//! "Run externally" (REQ-8) and the open-in-editor / open-URL helpers (REQ-6).
//!
//! Some people want their own terminal — their profile, their font, their tmux. Which terminals
//! exist and how each is launched lives in [`crate::terminals`]; what remains here is the
//! editor, file-manager and URL openers. Editor discovery is limited to Cursor and VS Code
//! (including Insiders); file-manager and URL launching belongs to the opener plugin.

use std::path::Path;

use crate::error::{DeckError, DeckResult};

/// Opens the OS terminal in `worktree_path`, running `dev_command` if one is configured.
///
/// `preferred` comes from `config.externalTerminal`; when it is `None` we fall back to the
/// first candidate that exists on this machine. Which terminals exist and how each one is
/// launched lives in `terminals.rs` — this function's job is only to validate the directory
/// and flatten the dev command into a single shell line.
pub fn run_external(
    worktree_path: &str,
    dev_command: Option<&str>,
    preferred: Option<&str>,
) -> DeckResult<Option<String>> {
    let dir = Path::new(worktree_path);
    if !dir.is_dir() {
        return Err(DeckError::Io(format!("{worktree_path} is not a directory")));
    }

    crate::terminals::run(preferred, worktree_path, dev_command)
}

/// Quotes each argument so a dev command with spaces survives the trip through a shell.
pub fn join_command(argv: &[String]) -> String {
    argv.iter()
        .map(|a| {
            if a.contains(' ') || a.contains('"') {
                format!("\"{}\"", a.replace('"', "\\\""))
            } else {
                a.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Opens a folder in Cursor or VS Code. Discovery runs off the UI thread.
pub async fn open_in_editor(path: &str) -> DeckResult<()> {
    open_in_editor_with(
        path.to_owned(),
        editor_candidates,
        |editor, path| async move {
            launch_editor(&editor, &path, std::time::Duration::from_secs(10)).await
        },
    )
    .await
}

async fn open_in_editor_with<F, Fut>(
    path: String,
    discover: impl FnOnce() -> Vec<std::path::PathBuf> + Send + 'static,
    mut launch: F,
) -> DeckResult<()>
where
    F: FnMut(std::path::PathBuf, std::path::PathBuf) -> Fut,
    Fut: std::future::Future<Output = DeckResult<()>>,
{
    let input = path.clone();
    let editors = tokio::task::spawn_blocking(move || {
        if !Path::new(&input).is_dir() {
            return Err(DeckError::Io(format!(
                "{input} is not a directory or no longer exists"
            )));
        }
        Ok(discover())
    })
    .await
    .map_err(|e| DeckError::Io(format!("editor discovery failed: {e}")))??;
    if let Some(editor) = editors.into_iter().next() {
        // Once selected, report that editor's failure rather than silently opening another app.
        return launch(editor, path.into()).await;
    }
    Err(DeckError::Io("No supported editor could be launched. Install Cursor or VS Code, or use Open in file manager.".into()))
}

async fn launch_editor(editor: &Path, path: &Path, timeout: std::time::Duration) -> DeckResult<()> {
    use tokio::io::AsyncReadExt;
    let mut child = crate::process::async_command(editor)
        .arg("--")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| DeckError::Io(format!("Could not launch {}: {e}", editor.display())))?;
    let mut stderr = child.stderr.take().expect("piped stderr");
    let mut retained = Vec::new();
    let status = {
        // Drain while the dispatcher runs, but retain only a small diagnostic prefix.
        let capture = async {
            let mut buffer = [0; 1024];
            loop {
                let n = stderr.read(&mut buffer).await?;
                if n == 0 {
                    break;
                }
                let keep = n.min(8192usize.saturating_sub(retained.len()));
                retained.extend_from_slice(&buffer[..keep]);
            }
            Ok::<_, std::io::Error>(())
        };
        tokio::pin!(capture);
        let mut capture_done = false;
        // CLIs dispatch and exit. Neither --wait nor inherited GUI pipes may hold this open.
        let status = tokio::time::timeout(timeout, async {
            tokio::select! {
                status = child.wait() => status,
                result = &mut capture => {
                    result?;
                    capture_done = true;
                    child.wait().await
                }
            }
        })
        .await;
        let status = match status {
            Ok(result) => result.map_err(|e| {
                DeckError::Io(format!(
                    "Could not confirm {} launch: {e}",
                    editor.display()
                ))
            })?,
            Err(_) => {
                let cleanup = match child.start_kill() {
                    Ok(()) => {
                        match tokio::time::timeout(std::time::Duration::from_secs(1), child.wait())
                            .await
                        {
                            Ok(Ok(_)) => String::new(),
                            Ok(Err(e)) => format!(" Dispatcher cleanup failed: {e}."),
                            Err(_) => " Dispatcher cleanup timed out.".to_owned(),
                        }
                    }
                    Err(e) => format!(" Dispatcher cleanup failed: {e}."),
                };
                return Err(DeckError::Io(format!(
                    "{} timed out; the editor may have opened. Check it before retrying.{}",
                    editor.display(),
                    cleanup
                )));
            }
        };
        if !capture_done {
            // A detached GUI can inherit stderr. Collect its dispatcher's tail briefly only.
            let _ = tokio::time::timeout(std::time::Duration::from_millis(100), &mut capture).await;
        }
        status
    };
    if status.success() {
        return Ok(());
    }
    Err(DeckError::Io(format!(
        "{} failed ({status}): {}",
        editor.display(),
        String::from_utf8_lossy(&retained).trim()
    )))
}

fn editor_candidates() -> Vec<std::path::PathBuf> {
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut roots = Vec::new();
    #[cfg(target_os = "macos")]
    {
        roots.push("/Applications".into());
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(std::path::PathBuf::from(home).join("Applications"));
        }
    }
    discover_editors(cfg!(windows), &roots, crate::process::which)
}

fn discover_editors(
    windows: bool,
    application_roots: &[std::path::PathBuf],
    mut which: impl FnMut(&str) -> Option<std::path::PathBuf>,
) -> Vec<std::path::PathBuf> {
    let mut candidates: Vec<_> = ["cursor", "code", "code-insiders"]
        .iter()
        .filter_map(|name| {
            let exe = if windows {
                format!("{name}.cmd")
            } else {
                name.to_string()
            };
            which(&exe)
        })
        .collect();
    for (bundle, bin) in [
        ("Cursor.app", "cursor"),
        ("Visual Studio Code.app", "code"),
        ("Visual Studio Code - Insiders.app", "code"),
    ] {
        for root in application_roots {
            let path = root
                .join(bundle)
                .join("Contents/Resources/app/bin")
                .join(bin);
            if is_editor_executable(&path) {
                candidates.push(path);
            }
        }
    }
    candidates
}

fn is_editor_executable(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Reveals a directory in the OS file manager — Explorer, Finder, or the XDG default.
pub fn open_in_file_manager(path: &str) -> DeckResult<()> {
    if !Path::new(path).exists() {
        return Err(DeckError::Io(format!("{path} no longer exists")));
    }
    spawn_file_manager(path)
}

/// Opens a directory in the OS file manager.
///
/// Delegated to `tauri-plugin-opener` rather than spawning `explorer.exe` / `open` / `xdg-open`
/// ourselves, because the per-OS details are worse than they look. worktrunk reports paths with
/// forward slashes (`C:/Workspace/repo.feat-x`); every Win32 API accepts those, but Explorer
/// parses its own argument, cannot resolve the path, and quietly opens a default folder instead
/// of failing — so "Open in Explorer" landed in the wrong directory while appearing to work. The
/// plugin normalizes the path (`std::path::absolute` + `dunce::simplified`) and then uses the
/// shell APIs directly: `SHOpenFolderAndSelectItems` on Windows, `NSWorkspace` on macOS, and
/// D-Bus `org.freedesktop.FileManager1` with an OpenURI-portal fallback on Linux, which also
/// makes this work from inside a Flatpak where `xdg-open` does not.
fn spawn_file_manager(path: &str) -> DeckResult<()> {
    tauri_plugin_opener::open_path(path, None::<&str>)
        .map_err(|e| DeckError::Io(format!("could not open {path}: {e}")))
}

/// Whether a URL is safe to hand to the OS opener. Schemes are case-insensitive per RFC 3986.
fn is_openable_url(url: &str) -> bool {
    let lowered = url.trim().to_ascii_lowercase();
    lowered.starts_with("http://") || lowered.starts_with("https://")
}

/// Opens a dev-server URL in the default browser.
///
/// Restricted to http/https (NFR-3): the URL originates from worktrunk rather than the user,
/// but "hand a string to the OS opener" is exactly the shape of bug that turns into arbitrary
/// scheme execution, so it is validated here regardless.
pub fn open_url(url: &str) -> DeckResult<()> {
    if !is_openable_url(url) {
        return Err(DeckError::Io(format!(
            "refusing to open `{url}` — only http and https URLs are allowed"
        )));
    }

    // Also delegated: the old `cmd /c start "" <url>` passed the URL through a shell that treats
    // `&` as a command separator, and dev-server URLs are the kind of string that grows query
    // parameters. The plugin hands the URL to `Start-Process` as an environment variable instead,
    // so it is never parsed as code.
    tauri_plugin_opener::open_url(url, None::<&str>)
        .map_err(|e| DeckError::Io(format!("could not open {url}: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new() -> Self {
            use std::sync::atomic::{AtomicUsize, Ordering};
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let root = std::env::temp_dir().join(format!(
                "deck-editor-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn executable(&self, relative: &str, script: &str) -> std::path::PathBuf {
            let path = self.0.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, script).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn discovers_insiders_bundle_without_path_cli() {
        let fixture = Fixture::new();
        let bin = fixture.executable(
            "Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code",
            "#!/bin/sh\nexit 0\n",
        );
        assert_eq!(
            discover_editors(false, &[fixture.0.join("Applications")], |_| None),
            vec![bin]
        );
    }

    #[tokio::test]
    async fn missing_editor_returns_actionable_error_not_file_manager() {
        let fixture = Fixture::new();
        let result = open_in_editor_with(
            fixture.0.to_string_lossy().into_owned(),
            Vec::new,
            |_, _| async { panic!("no editor should launch") },
        )
        .await;
        assert!(
            result.is_err(),
            "missing editor must not report file-manager success"
        );
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("Open in file manager"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dispatcher_nonzero_exit_is_not_launch_success() {
        let fixture = Fixture::new();
        let bin = fixture.executable(
            "reject-editor",
            "#!/bin/sh\nprintf 'dispatcher rejected folder' >&2\nexit 23\n",
        );
        let error = launch_editor(&bin, &fixture.0, std::time::Duration::from_secs(1))
            .await
            .expect_err("spawn is not acknowledgment")
            .to_string();
        assert!(error.contains("23"), "{error}");
        assert!(error.contains("dispatcher rejected folder"), "{error}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dispatcher_timeout_is_bounded_and_unconfirmed() {
        let fixture = Fixture::new();
        let bin = fixture.executable("hung-editor", "#!/bin/sh\nwhile :; do :; done\n");
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            launch_editor(&bin, &fixture.0, std::time::Duration::from_millis(40)),
        )
        .await;
        let error = result
            .expect("dispatcher must enforce its own deadline")
            .expect_err("timeout is not acknowledgment")
            .to_string();
        assert!(error.contains("timed out"), "{error}");
        assert!(error.contains("may have opened"), "{error}");
    }

    #[tokio::test]
    async fn failed_dispatch_is_preserved_without_launching_another_editor() {
        let fixture = Fixture::new();
        for message in [
            "dispatcher failed (23): refused",
            "dispatcher timed out; may have opened",
        ] {
            let mut calls = 0;
            let result = open_in_editor_with(
                fixture.0.to_string_lossy().into_owned(),
                || vec!["first-editor".into(), "second-editor".into()],
                |_, _| {
                    calls += 1;
                    std::future::ready(Err(DeckError::Io(message.into())))
                },
            )
            .await;
            assert_eq!(
                calls, 1,
                "failed or ambiguous dispatch must not launch another app"
            );
            assert_eq!(result.unwrap_err().to_string(), message);
        }
    }

    #[tokio::test]
    async fn editor_rejects_file_before_discovery_or_launch() {
        let fixture = Fixture::new();
        let file = fixture.executable("not-a-directory", "fixture only");
        let mut calls = 0;
        let result = open_in_editor_with(
            file.to_string_lossy().into_owned(),
            || panic!("invalid directory must not discover"),
            |_, _| {
                calls += 1;
                std::future::ready(Ok(()))
            },
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("not a directory"));
        assert_eq!(calls, 0);
    }

    #[test]
    fn cli_candidates_include_insiders_and_windows_cmd_shims() {
        for windows in [false, true] {
            let mut requested = Vec::new();
            let found = discover_editors(windows, &[], |name| {
                requested.push(name.to_owned());
                Some(name.into())
            });
            let expected: Vec<String> = ["cursor", "code", "code-insiders"]
                .iter()
                .map(|name| {
                    if windows {
                        format!("{name}.cmd")
                    } else {
                        name.to_string()
                    }
                })
                .collect();
            assert_eq!(requested, expected);
            assert_eq!(
                found,
                expected
                    .iter()
                    .map(std::path::PathBuf::from)
                    .collect::<Vec<_>>()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn nonexecutable_bundle_dispatcher_is_not_discovered() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new();
        let bin = fixture.executable(
            "Applications/Cursor.app/Contents/Resources/app/bin/cursor",
            "fixture only",
        );
        std::fs::set_permissions(bin, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(discover_editors(false, &[fixture.0.join("Applications")], |_| None).is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dispatcher_receives_literal_directory_after_option_separator() {
        let fixture = Fixture::new();
        let dir = fixture.0.join("--folder 空格 & $(touch injected) ' \"");
        std::fs::create_dir(&dir).unwrap();
        let bin = fixture.executable("fake editor", "#!/bin/sh\n[ \"$#\" -eq 2 ] || exit 24\nprintf '%s\\n' \"$#\" \"$1\" \"$2\" > \"$2/received-argv\"\n");
        launch_editor(&bin, &dir, std::time::Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("received-argv")).unwrap(),
            format!("2\n--\n{}\n", dir.display())
        );
        assert!(!fixture.0.join("injected").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acknowledged_dispatch_does_not_wait_for_inherited_stderr() {
        let fixture = Fixture::new();
        let bin = fixture.executable("detaching-editor", "#!/bin/sh\n/bin/sleep 0.6 &\nexit 0\n");
        let result = tokio::time::timeout(
            std::time::Duration::from_millis(400),
            launch_editor(&bin, &fixture.0, std::time::Duration::from_secs(1)),
        )
        .await;
        assert!(
            result.is_ok(),
            "acknowledgment must not wait for a detached application's pipe"
        );
        result.unwrap().unwrap();
    }

    #[test]
    fn discovers_all_supported_bundles_in_system_and_user_roots() {
        let fixture = Fixture::new();
        let roots = [
            fixture.0.join("system/Applications"),
            fixture.0.join("home/Applications"),
        ];
        let mut expected = Vec::new();
        for (bundle, bin) in [
            ("Cursor.app", "cursor"),
            ("Visual Studio Code.app", "code"),
            ("Visual Studio Code - Insiders.app", "code"),
        ] {
            for prefix in ["system", "home"] {
                expected.push(fixture.executable(
                    &format!("{prefix}/Applications/{bundle}/Contents/Resources/app/bin/{bin}"),
                    "#!/bin/sh\nexit 0\n",
                ));
            }
        }
        assert_eq!(discover_editors(false, &roots, |_| None), expected);
    }

    #[tokio::test]
    async fn directory_validation_and_discovery_do_not_block_async_executor() {
        let fixture = Fixture::new();
        let runtime_thread = std::thread::current().id();
        let (release, wait) = std::sync::mpsc::channel();
        let operation = open_in_editor_with(
            fixture.0.to_string_lossy().into_owned(),
            move || {
                assert_ne!(std::thread::current().id(), runtime_thread);
                wait.recv_timeout(std::time::Duration::from_secs(2))
                    .unwrap();
                vec!["fake-editor".into()]
            },
            |_, _| std::future::ready(Ok(())),
        );
        let heartbeat = async {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            release.send(()).unwrap();
        };
        let (result, _) = tokio::join!(operation, heartbeat);
        result.unwrap();
    }

    #[tokio::test]
    async fn missing_directory_is_rejected_without_discovery_or_launch() {
        let fixture = Fixture::new();
        let result = open_in_editor_with(
            fixture.0.join("missing").to_string_lossy().into_owned(),
            || panic!("invalid directory must not discover editors"),
            |_, _| async { panic!("invalid directory must not launch") },
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("no longer exists"));
    }

    #[tokio::test]
    async fn dispatcher_spawn_failure_names_the_editor() {
        let fixture = Fixture::new();
        let bin = fixture.0.join("missing-editor");
        let error = launch_editor(&bin, &fixture.0, std::time::Duration::from_secs(1))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("Could not launch"), "{error}");
        assert!(error.contains("missing-editor"), "{error}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn large_dispatcher_stderr_is_drained_but_diagnostics_are_bounded() {
        let fixture = Fixture::new();
        let bin = fixture.executable("noisy-editor", "#!/bin/sh\ni=0\nwhile [ \"$i\" -lt 20000 ]; do printf x >&2; i=$((i + 1)); done\nexit 25\n");
        let error = launch_editor(&bin, &fixture.0, std::time::Duration::from_secs(2))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("25"), "{error}");
        assert!(error.ends_with(&"x".repeat(8192)));
        assert!(error.len() < 9000);
    }

    #[test]
    fn non_http_urls_are_refused() {
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ftp://example.com",
            "",
        ] {
            assert!(open_url(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn only_http_schemes_are_openable() {
        assert!(is_openable_url("http://localhost:12107"));
        assert!(is_openable_url("https://localhost:12107"));
        assert!(is_openable_url("  http://localhost:12107  "));
        // Schemes are case-insensitive, so a mixed-case scheme must not slip past the check
        // in either direction.
        assert!(is_openable_url("HTTP://localhost:12107"));
        assert!(!is_openable_url("file:///etc/passwd"));
        assert!(!is_openable_url("JavaScript:alert(1)"));
        assert!(!is_openable_url("localhost:12107"));
    }

    #[test]
    fn command_joining_quotes_arguments_with_spaces() {
        let argv = vec![
            "pnpm".to_string(),
            "run".to_string(),
            "dev server".to_string(),
        ];
        assert_eq!(join_command(&argv), r#"pnpm run "dev server""#);
    }

    #[test]
    fn command_joining_leaves_simple_arguments_alone() {
        let argv = vec!["pnpm".to_string(), "dev".to_string()];
        assert_eq!(join_command(&argv), "pnpm dev");
    }

    /// The forward-slash paths worktrunk emits must reach the opener as a path that exists.
    ///
    /// There is no assertion on *where* Explorer lands — that belongs to the opener plugin, and
    /// asserting it would mean opening a real window during `cargo test`. What is ours to check
    /// is the guard: a missing path must be reported, not silently opened as something else.
    #[test]
    fn a_path_that_no_longer_exists_is_reported() {
        assert!(open_in_file_manager("C:/definitely/not/here/at/all").is_err());
    }

    #[test]
    fn run_external_rejects_a_path_that_is_not_a_directory() {
        assert!(run_external("/definitely/not/a/dir/anywhere", None, None).is_err());
    }
}
