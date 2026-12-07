//! Editor catalogue and explicit launch policy. No preference writes or OS defaults.
use crate::config::{EditorId, EditorSelection};
use crate::error::{DeckError, DeckResult};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct EditorChoice {
    pub id: EditorId,
    pub label: &'static str,
    pub available: bool,
    pub path: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorList {
    pub editors: Vec<EditorChoice>,
    pub auto_editor_id: Option<EditorId>,
}

fn discover(
    windows: bool,
    roots: &[PathBuf],
    scripts: &[PathBuf],
    mut which: impl FnMut(&str) -> Option<PathBuf>,
) -> EditorList {
    type EditorSpec = (
        EditorId,
        &'static str,
        &'static [&'static str],
        &'static [&'static str],
        &'static [&'static str],
    );
    let specs: [EditorSpec; 5] = [
        (
            EditorId::Cursor,
            "Cursor",
            &["cursor"],
            &["cursor.cmd"],
            &["Cursor.app"],
        ),
        (
            EditorId::Vscode,
            "VS Code",
            &["code"],
            &["code.cmd"],
            &["Visual Studio Code.app"],
        ),
        (
            EditorId::VscodeInsiders,
            "VS Code Insiders",
            &["code-insiders"],
            &["code-insiders.cmd"],
            &["Visual Studio Code - Insiders.app"],
        ),
        (
            EditorId::Idea,
            "IntelliJ IDEA",
            &["idea", "idea.sh", "intellij-idea"],
            &["idea64.exe", "idea.bat"],
            &["IntelliJ IDEA.app", "IntelliJ IDEA CE.app"],
        ),
        (
            EditorId::Pycharm,
            "PyCharm",
            &[
                "pycharm",
                "pycharm.sh",
                "pycharm-professional",
                "pycharm-community",
            ],
            &["pycharm64.exe", "pycharm.bat"],
            &["PyCharm.app", "PyCharm CE.app"],
        ),
    ];
    let editors: Vec<_> = specs
        .into_iter()
        .map(|(id, label, unix, win, bundles)| {
            let names = if windows { win } else { unix };
            let path = names
                .iter()
                .find_map(|name| which(name))
                .or_else(|| {
                    scripts
                        .iter()
                        .flat_map(|root| names.iter().map(move |name| root.join(name)))
                        .find(|p| is_executable(p))
                })
                .or_else(|| {
                    bundles
                        .iter()
                        .flat_map(|bundle| roots.iter().map(move |root| root.join(bundle)))
                        .find_map(|bundle| {
                            if matches!(id, EditorId::Idea | EditorId::Pycharm) {
                                return bundle.is_dir().then_some(bundle);
                            }
                            let bin = if id == EditorId::Cursor {
                                "cursor"
                            } else {
                                "code"
                            };
                            let cli = bundle.join("Contents/Resources/app/bin").join(bin);
                            is_executable(&cli).then_some(cli)
                        })
                });
            EditorChoice {
                id,
                label,
                available: path.is_some(),
                path,
            }
        })
        .collect();
    let auto_editor_id = editors.iter().find(|e| e.available).map(|e| e.id);
    EditorList {
        editors,
        auto_editor_id,
    }
}

fn is_executable(path: &Path) -> bool {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LaunchMode {
    Dispatcher,
    Gui,
}

#[derive(Debug)]
struct LaunchPlan {
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
    mode: LaunchMode,
}

fn plan(
    selection: &EditorSelection,
    list: &EditorList,
    folder: &Path,
    macos: bool,
) -> DeckResult<LaunchPlan> {
    let (target, mode) = match selection {
        EditorSelection::Custom { path } => {
            let target = PathBuf::from(path);
            if !target.is_absolute()
                || !(is_custom_executable(&target, cfg!(windows)) || (macos && is_bundle(&target)))
            {
                return Err(DeckError::Io(format!("Custom editor must be an absolute executable path or application bundle: {path}")));
            }
            (target, LaunchMode::Gui)
        }
        _ => {
            let id = match selection {
                EditorSelection::Builtin { id } => Some(*id),
                _ => list.auto_editor_id,
            };
            let choice = list.editors.iter().find(|e| Some(e.id) == id)
                .ok_or_else(|| DeckError::Io("No supported editor is available. Choose a custom editor or use Open in file manager.".into()))?;
            let target = choice
                .path
                .clone()
                .filter(|target| {
                    choice.available && (is_executable(target) || (macos && is_bundle(target)))
                })
                .ok_or_else(|| {
                    DeckError::Io(format!(
                        "{} is unavailable. Install it or change your editor choice.",
                        choice.label
                    ))
                })?;
            let mode = if matches!(choice.id, EditorId::Idea | EditorId::Pycharm) {
                LaunchMode::Gui
            } else {
                LaunchMode::Dispatcher
            };
            (target, mode)
        }
    };
    if macos && is_bundle(&target) {
        // Launch Services acknowledges dispatch; never wait for or terminate a GUI binary.
        return Ok(LaunchPlan {
            program: "/usr/bin/open".into(),
            args: vec![
                "-a".into(),
                target.into_os_string(),
                "--".into(),
                folder.as_os_str().into(),
            ],
            mode: LaunchMode::Dispatcher,
        });
    }
    let mut args = Vec::new();
    if mode == LaunchMode::Dispatcher {
        args.push("--".into());
    }
    args.push(folder.as_os_str().into());
    Ok(LaunchPlan {
        program: target,
        args,
        mode,
    })
}

fn is_bundle(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "app") && path.is_dir()
}

fn is_custom_executable(path: &Path, windows: bool) -> bool {
    // Unlike allowlisted built-in shims, custom Windows targets must not invoke cmd.exe.
    is_executable(path)
        && (!windows
            || path.extension().is_some_and(|ext| {
                ext.to_str().is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("com")
                })
            }))
}

async fn launch(
    plan: &LaunchPlan,
    dispatcher_timeout: std::time::Duration,
    startup: std::time::Duration,
) -> DeckResult<()> {
    if plan.mode == LaunchMode::Dispatcher {
        return crate::external::launch_dispatcher(&plan.program, &plan.args, dispatcher_timeout)
            .await;
    }
    let mut child = crate::process::async_command(&plan.program)
        .args(&plan.args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        // This process may BE the GUI, not a short-lived dispatcher.
        .kill_on_drop(false)
        .spawn()
        .map_err(|e| DeckError::Io(format!("Could not launch {}: {e}", plan.program.display())))?;
    // Dropping the handle does not terminate the GUI. Tokio reaps detached children.
    match tokio::time::timeout(startup, child.wait()).await {
        Ok(result) => {
            let status = result.map_err(|e| {
                DeckError::Io(format!(
                    "Could not confirm {} startup: {e}",
                    plan.program.display()
                ))
            })?;
            if !status.success() {
                return Err(DeckError::Io(format!(
                    "{} failed during startup ({status})",
                    plan.program.display()
                )));
            }
            Ok(())
        }
        Err(_) => Ok(()),
    }
}

pub async fn list() -> DeckResult<EditorList> {
    list_with(installed).await
}

async fn list_with(
    discover: impl FnOnce() -> EditorList + Send + 'static,
) -> DeckResult<EditorList> {
    tokio::task::spawn_blocking(discover)
        .await
        .map_err(|e| DeckError::Io(format!("editor discovery failed: {e}")))
}

pub async fn open(path: String, selection: EditorSelection) -> DeckResult<()> {
    open_with(path, selection, installed, |plan| async move {
        launch(
            &plan,
            std::time::Duration::from_secs(10),
            std::time::Duration::from_millis(200),
        )
        .await
    })
    .await
}

async fn open_with<F, Fut>(
    path: String,
    selection: EditorSelection,
    discover: impl FnOnce() -> EditorList + Send + 'static,
    launch: F,
) -> DeckResult<()>
where
    F: FnOnce(LaunchPlan) -> Fut,
    Fut: std::future::Future<Output = DeckResult<()>>,
{
    let plan = tokio::task::spawn_blocking(move || {
        let input = Path::new(&path);
        if !input.is_dir() {
            return Err(DeckError::Io(format!(
                "{path} is not a directory or no longer exists"
            )));
        }
        // GUI launchers need an absolute path so a leading '-' cannot become an option.
        let folder = std::path::absolute(input)?;
        plan(&selection, &discover(), &folder, cfg!(target_os = "macos"))
    })
    .await
    .map_err(|e| DeckError::Io(format!("editor preflight failed: {e}")))??;
    launch(plan).await
}

fn installed() -> EditorList {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let mut roots = Vec::new();
    let mut scripts = Vec::new();
    if cfg!(target_os = "macos") {
        roots.push(PathBuf::from("/Applications"));
        if let Some(home) = &home {
            roots.push(home.join("Applications"));
            scripts.push(home.join("Library/Application Support/JetBrains/Toolbox/scripts"));
        }
    } else if cfg!(windows) {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            scripts.push(PathBuf::from(local).join("JetBrains/Toolbox/scripts"));
        }
    } else if let Some(home) = &home {
        scripts.push(home.join(".local/share/JetBrains/Toolbox/scripts"));
    }
    let paths: Vec<_> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    discover(cfg!(windows), &roots, &scripts, |name| {
        which_on(name, &paths)
    })
}

fn which_on(name: &str, paths: &[PathBuf]) -> Option<PathBuf> {
    paths
        .iter()
        .map(|p| p.join(name))
        .find(|p| is_executable(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> PathBuf {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "deck-selection-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).unwrap();
        root
    }
    fn executable(path: &Path, script: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }

    #[test]
    fn discovers_cli_bundle_and_toolbox_targets_by_editor_identity() {
        for windows in [false, true] {
            let list = discover(windows, &[], &[], |name| {
                Some(PathBuf::from("/fake").join(name))
            });
            assert_eq!(list.auto_editor_id, Some(EditorId::Cursor));
            let names = if windows {
                [
                    "cursor.cmd",
                    "code.cmd",
                    "code-insiders.cmd",
                    "idea64.exe",
                    "pycharm64.exe",
                ]
            } else {
                ["cursor", "code", "code-insiders", "idea", "pycharm"]
            };
            for (choice, name) in list.editors.iter().zip(names) {
                assert!(choice.available);
                assert_eq!(choice.path, Some(PathBuf::from("/fake").join(name)));
            }
        }
        let root = fixture();
        let cursor = root.join("Cursor.app/Contents/Resources/app/bin/cursor");
        executable(&cursor, "fixture");
        for bundle in ["IntelliJ IDEA CE.app", "PyCharm CE.app"] {
            std::fs::create_dir(root.join(bundle)).unwrap();
        }
        let list = discover(false, std::slice::from_ref(&root), &[], |_| None);
        assert_eq!(list.editors[0].path, Some(cursor));
        assert_eq!(
            list.editors[3].path,
            Some(root.join("IntelliJ IDEA CE.app"))
        );
        assert_eq!(list.editors[4].path, Some(root.join("PyCharm CE.app")));
        let scripts = root.join("scripts");
        executable(&scripts.join("idea"), "fixture");
        let list = discover(false, &[], std::slice::from_ref(&scripts), |_| None);
        assert_eq!(list.auto_editor_id, Some(EditorId::Idea));
        assert_eq!(list.editors[3].path, Some(scripts.join("idea")));
        let list = discover(false, &[], &[], |name| {
            (name == "pycharm-community").then(|| name.into())
        });
        assert_eq!(list.auto_editor_id, Some(EditorId::Pycharm));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn selected_target_plans_literal_argv_and_rejects_invalid_targets() {
        let root = fixture();
        let bin = root.join("editor & custom.exe");
        executable(&bin, "fixture");
        let folder = PathBuf::from("--folder space & $(not shell)");
        let list = discover(false, &[], &[], |name| {
            (name == "code").then(|| bin.clone())
        });
        let selected = plan(
            &EditorSelection::Builtin {
                id: EditorId::Vscode,
            },
            &list,
            &folder,
            true,
        )
        .unwrap();
        assert_eq!(selected.program, bin);
        assert_eq!(
            selected.args,
            vec![
                std::ffi::OsString::from("--"),
                folder.clone().into_os_string()
            ]
        );
        assert_eq!(selected.mode, LaunchMode::Dispatcher);
        assert!(plan(
            &EditorSelection::Builtin {
                id: EditorId::Cursor
            },
            &list,
            &folder,
            true
        )
        .unwrap_err()
        .to_string()
        .contains("Cursor"));
        for path in [
            "code --wait",
            "relative/editor",
            "/missing/custom",
            root.to_str().unwrap(),
        ] {
            assert!(plan(
                &EditorSelection::Custom { path: path.into() },
                &list,
                &folder,
                true
            )
            .is_err());
        }
        let custom = plan(
            &EditorSelection::Custom {
                path: bin.to_string_lossy().into(),
            },
            &list,
            &folder,
            true,
        )
        .unwrap();
        assert_eq!(custom.mode, LaunchMode::Gui);
        assert_eq!(custom.args, vec![folder.clone().into_os_string()]);
        let app = root.join("IDE ' &.app");
        std::fs::create_dir(&app).unwrap();
        let custom = plan(
            &EditorSelection::Custom {
                path: app.to_string_lossy().into(),
            },
            &list,
            &folder,
            true,
        )
        .unwrap();
        assert_eq!(custom.program, PathBuf::from("/usr/bin/open"));
        assert_eq!(
            custom.args,
            vec![
                "-a".into(),
                app.clone().into_os_string(),
                "--".into(),
                folder.clone().into_os_string()
            ]
        );
        assert_eq!(custom.mode, LaunchMode::Dispatcher);
        assert!(plan(
            &EditorSelection::Custom {
                path: app.to_string_lossy().into()
            },
            &list,
            &folder,
            false
        )
        .is_err());
        let list = discover(false, &[], &[], |name| {
            (name == "idea").then(|| bin.clone())
        });
        let idea = plan(
            &EditorSelection::Builtin { id: EditorId::Idea },
            &list,
            &folder,
            false,
        )
        .unwrap();
        assert_eq!(idea.args, vec![folder.into_os_string()]);
        assert_eq!(idea.mode, LaunchMode::Gui);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gui_acknowledgment_does_not_kill_or_wait_for_application_lifetime() {
        let root = fixture();
        let bin = root.join("fake gui");
        executable(&bin, "#!/bin/sh\nprintf '%s' \"$1\" > \"$1/received\"\nwhile [ ! -f \"$1/release\" ]; do /bin/sleep 0.02; done\nprintf alive > \"$1/survived\"\n");
        let launch_plan = LaunchPlan {
            program: bin,
            args: vec![root.as_os_str().into()],
            mode: LaunchMode::Gui,
        };
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            launch(
                &launch_plan,
                std::time::Duration::from_secs(1),
                std::time::Duration::from_millis(40),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            !root.join("survived").exists(),
            "must not wait for GUI closure"
        );
        std::fs::write(root.join("release"), "go").unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !root.join("survived").exists() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("survived")).unwrap(),
            "alive"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("received")).unwrap(),
            root.to_string_lossy()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn opening_selected_editor_uses_background_preflight_without_fallback() {
        let root = fixture();
        let runtime_thread = std::thread::current().id();
        let bin = root.join("fake dispatcher");
        executable(&bin, "fixture");
        let selected = EditorSelection::Builtin {
            id: EditorId::Vscode,
        };
        let path = root.to_string_lossy().into_owned();
        let expected = bin.clone();
        let mut launches = 0;
        let result = open_with(
            path.clone(),
            selected,
            move || {
                assert_ne!(std::thread::current().id(), runtime_thread);
                discover(false, &[], &[], |name| {
                    (name == "code").then(|| bin.clone())
                })
            },
            |plan| {
                launches += 1;
                assert_eq!(plan.program, expected);
                std::future::ready(Err(DeckError::Io("selected failed".into())))
            },
        )
        .await;
        assert_eq!(launches, 1);
        assert_eq!(result.unwrap_err().to_string(), "selected failed");
        let result = open_with(
            path.clone(),
            EditorSelection::Builtin { id: EditorId::Idea },
            || discover(false, &[], &[], |_| None),
            |_| async { panic!("unavailable must not launch") },
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("IntelliJ IDEA"));
        let result = open_with(
            path,
            EditorSelection::Custom {
                path: "code --wait".into(),
            },
            || discover(false, &[], &[], |_| None),
            |_| async { panic!("invalid custom must not launch") },
        )
        .await;
        assert!(result.is_err());
        let result = open_with(
            root.join("missing").to_string_lossy().into(),
            EditorSelection::Auto,
            || panic!("invalid directory must not discover"),
            |_| async { panic!("invalid directory must not launch") },
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("not a directory"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn listing_editor_discovery_does_not_block_async_executor() {
        let thread = std::thread::current().id();
        let (release, wait) = std::sync::mpsc::channel();
        let operation = list_with(move || {
            assert_ne!(std::thread::current().id(), thread);
            wait.recv_timeout(std::time::Duration::from_secs(2))
                .unwrap();
            discover(false, &[], &[], |_| None)
        });
        let heartbeat = async {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            release.send(()).unwrap();
        };
        let (result, _) = tokio::join!(operation, heartbeat);
        assert_eq!(result.unwrap().editors.len(), 5);
    }

    #[test]
    fn vanished_selected_editor_is_rejected_during_preflight() {
        let root = fixture();
        let missing = root.join("vanished code");
        let list = discover(false, &[], &[], |name| {
            (name == "code").then(|| missing.clone())
        });
        assert!(plan(
            &EditorSelection::Builtin {
                id: EditorId::Vscode
            },
            &list,
            &root,
            false
        )
        .unwrap_err()
        .to_string()
        .contains("unavailable"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin = root.join("not executable");
            executable(&bin, "fixture");
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o600)).unwrap();
            assert!(plan(
                &EditorSelection::Custom {
                    path: bin.to_string_lossy().into()
                },
                &list,
                &root,
                false
            )
            .is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn path_discovery_skips_nonexecutable_shadows_without_mutating_path() {
        use std::os::unix::fs::PermissionsExt;
        let root = fixture();
        let shadow = root.join("shadow/code");
        let real = root.join("real/code");
        executable(&shadow, "fixture");
        executable(&real, "fixture");
        std::fs::set_permissions(&shadow, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            which_on("code", &[root.join("shadow"), root.join("real")]),
            Some(real)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gui_early_failure_is_reported_instead_of_acknowledged() {
        let root = fixture();
        let bin = root.join("rejecting gui");
        executable(&bin, "#!/bin/sh\nexit 23\n");
        let plan = LaunchPlan {
            program: bin,
            args: vec![],
            mode: LaunchMode::Gui,
        };
        let error = launch(
            &plan,
            std::time::Duration::from_secs(2),
            std::time::Duration::from_secs(2),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("startup"), "{error}");
        assert!(error.contains("23"), "{error}");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn custom_windows_target_requires_executable_not_shell_script_or_command_string() {
        let root = fixture();
        for (name, accepted) in [
            ("custom.exe", true),
            ("custom.COM", true),
            ("custom.cmd", false),
            ("custom.bat", false),
            ("custom.txt", false),
            ("custom.exe --wait", false),
        ] {
            let file = root.join(name);
            executable(&file, "fixture");
            assert_eq!(is_custom_executable(&file, true), accepted, "{name}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalogue_retains_unavailable_choices_in_priority_order() {
        let list = discover(false, &[], &[], |_| None);
        let json = serde_json::to_value(&list).unwrap();
        assert_eq!(json["autoEditorId"], serde_json::Value::Null);
        assert_eq!(json["editors"].as_array().unwrap().len(), 5);
        for (entry, id) in json["editors"].as_array().unwrap().iter().zip([
            "cursor",
            "vscode",
            "vscode-insiders",
            "idea",
            "pycharm",
        ]) {
            assert_eq!(entry["id"], id);
            assert_eq!(entry["available"], false);
            assert_eq!(entry["path"], serde_json::Value::Null);
        }
    }
}
