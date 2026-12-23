// The desktop shell around the canvas.
//
// The canvas itself is the Node server in ../src. This shell does four things
// and nothing else:
//
//   1. Starts that server, under the Node bundled with the app, on the
//      repository the person chose, and shows its page in a window.
//   2. Lets the person choose the repository: a native folder picker, a recent
//      list, or `--repo <path>` on the command line. A second launch hands its
//      `--repo` to the running app. No HTTP endpoint can change the repository,
//      which is the rule the server has always had.
//   3. Gives the server the login shell's PATH, because an app started from the
//      Dock gets a bare one and the server needs git, claude and codex.
//   4. Offers, once, to set up solumbe: its CLI and its MCP server.
//
// The page is loaded from the local server and is given no access to this
// shell: there are no commands, and the capability file grants nothing.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod projects;
mod workspaces;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use workspaces::Workspace;

use serde::{Deserialize, Serialize};
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[cfg(target_os = "macos")]
mod updates;

/// The port the prompt hook and every MCP host already post to.
const DEFAULT_PORT: u16 = 7801;
const MAX_RECENT: usize = 8;
const START_TIMEOUT: Duration = Duration::from_secs(20);

/// SOLUMBE_CANVAS_PORT overrides the port, the same variable the hooks read.
fn port() -> u16 {
    static PORT: OnceLock<u16> = OnceLock::new();
    *PORT.get_or_init(|| {
        if let Some(port) = std::env::var("SOLUMBE_CANVAS_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .filter(|port| *port > 0)
        {
            return port;
        }
        if health(DEFAULT_PORT).is_some_and(|server| !compatible_server(&server)) {
            return (DEFAULT_PORT + 1..=u16::MAX)
                .find(|port| !port_in_use(*port))
                .unwrap_or(DEFAULT_PORT);
        }
        DEFAULT_PORT
    })
}

fn compatible_server(server: &serde_json::Value) -> bool {
    server.get("version").and_then(|value| value.as_str()) == Some(env!("CARGO_PKG_VERSION"))
}

/// What the app remembers between launches.
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    projects: Workspace,
    #[serde(default)]
    last_workspace: Option<PathBuf>,
    last: Option<String>,
    #[serde(default)]
    recent: Vec<String>,
    #[serde(default)]
    setup_offered: bool,
}

#[derive(Default)]
struct Shell {
    windows: HashMap<String, WindowState>,
    focused: String,
    saved: Saved,
}

#[derive(Clone)]
struct WindowState {
    file: Option<PathBuf>,
    workspace: Workspace,
    request: u64,
    active: Option<PathBuf>,
    port: Option<u16>,
    action_key: uuid::Uuid,
    task_key: uuid::Uuid,
}
impl Default for WindowState {
    fn default() -> Self {
        Self {
            file: None,
            workspace: Workspace::default(),
            request: 0,
            active: None,
            port: None,
            action_key: uuid::Uuid::new_v4(),
            task_key: uuid::Uuid::new_v4(),
        }
    }
}
impl WindowState {
    fn projects<'a>(&'a self, saved: &'a Saved) -> &'a Workspace {
        if self.file.is_some() {
            &self.workspace
        } else {
            &saved.projects
        }
    }
}

struct Server {
    port: u16,
    child: Option<Child>,
    windows: HashSet<String>,
}

#[derive(Default)]
struct Servers(Mutex<HashMap<PathBuf, Server>>);

struct State(Mutex<Shell>);

fn next_id() -> u64 {
    static ID: AtomicU64 = AtomicU64::new(1);
    ID.fetch_add(1, Ordering::Relaxed)
}

fn saved_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("state.json"))
}

fn load_saved(app: &AppHandle) -> Saved {
    saved_path(app)
        .and_then(|file| fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn store_saved(app: &AppHandle, saved: &Saved) {
    if let Some(file) = saved_path(app) {
        if let Some(dir) = file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(saved) {
            let _ = fs::write(file, text);
        }
    }
}

/// `GET /health` on the loopback port. None when nothing answers as a canvas.
fn health(port: u16) -> Option<serde_json::Value> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    stream
        .write_all(format!("GET /health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes())
        .ok()?;
    let mut answer = String::new();
    stream.read_to_string(&mut answer).ok()?;
    let body = answer.split("\r\n\r\n").nth(1)?;
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    (value.get("ok")?.as_bool()? && value.get("repo").is_some()).then_some(value)
}

fn port_in_use(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(400),
    )
    .is_ok()
}

/// Run a command to its end, or give up after `limit`. Its output must be small.
fn run_with_timeout(mut command: Command, limit: Duration) -> Option<String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() > limit => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => return None,
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    Some(out)
}

/// PATH and TYPESAFE_API_KEY as the person's login shell has them. An app
/// started from the Dock inherits neither.
#[cfg(unix)]
fn login_env() -> Vec<(String, String)> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut command = Command::new(shell);
    command.args([
        "-ilc",
        "printf '__SC_PATH__=%s\\n__SC_KEY__=%s\\n' \"$PATH\" \"$TYPESAFE_API_KEY\"",
    ]);
    let mut found = Vec::new();
    if let Some(out) = run_with_timeout(command, Duration::from_secs(5)) {
        for line in out.lines() {
            if let Some(value) = line.strip_prefix("__SC_PATH__=") {
                if !value.is_empty() {
                    found.push(("PATH".to_string(), value.to_string()));
                }
            } else if let Some(value) = line.strip_prefix("__SC_KEY__=") {
                if !value.is_empty() {
                    found.push(("TYPESAFE_API_KEY".to_string(), value.to_string()));
                }
            }
        }
    }
    found
}

#[cfg(not(unix))]
fn login_env() -> Vec<(String, String)> {
    Vec::new()
}

/// The Node shipped beside the app's own executable.
fn node_path() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
    node.exists().then_some(node)
}

/// The canvas's own files, bundled as resources.
fn cli_path(app: &AppHandle) -> Option<PathBuf> {
    let cli = app
        .path()
        .resource_dir()
        .ok()?
        .join("app")
        .join("src")
        .join("cli.js");
    cli.exists().then_some(cli)
}

fn node_command(app: &AppHandle) -> Result<Command, String> {
    let node = node_path().ok_or("The Node runtime that ships with the app is missing.")?;
    let cli = cli_path(app).ok_or("The canvas files that ship with the app are missing.")?;
    let mut command = Command::new(node);
    command.arg(cli);
    for (key, value) in login_env() {
        command.env(key, value);
    }
    Ok(command)
}

/// Ask the server to stop by closing its stdin, then make sure it has.
fn stop_server(server: &mut Server) {
    let Some(mut child) = server.child.take() else {
        return;
    };
    drop(child.stdin.take());
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(4) {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn tell(app: &AppHandle, kind: MessageDialogKind, title: &str, message: impl Into<String>) {
    app.dialog()
        .message(message.into())
        .title(title)
        .kind(kind)
        .show(|_| {});
}

fn name_of(repo: &str) -> String {
    Path::new(repo)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo.to_string())
}

fn serves_repo(app: &AppHandle, status: &serde_json::Value, repo: &Path) -> bool {
    let expected = std::env::var_os("SOLUMBE_CANVAS_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| app.path().app_data_dir().ok())
        .and_then(|dir| fs::canonicalize(dir).ok());
    compatible_server(status)
        && expected.is_some()
        && status["projectDataDir"]
            .as_str()
            .and_then(|dir| fs::canonicalize(dir).ok())
            == expected
        && status["repo"]
            .as_str()
            .and_then(|root| fs::canonicalize(root).ok())
            .as_deref()
            == Some(repo)
}

fn start_server(app: &AppHandle, repo: &Path) -> Result<Server, String> {
    let primary = port();
    if health(primary).is_some_and(|status| serves_repo(app, &status, repo)) {
        return Ok(Server {
            port: primary,
            child: None,
            windows: HashSet::new(),
        });
    }
    let port = if port_in_use(primary) {
        std::net::TcpListener::bind(("127.0.0.1", 0))
            .and_then(|socket| socket.local_addr())
            .map_err(|err| err.to_string())?
            .port()
    } else {
        primary
    };

    let mut command = node_command(app)?;
    if std::env::var_os("SOLUMBE_CANVAS_DATA_DIR").is_none() {
        command.env(
            "SOLUMBE_CANVAS_DATA_DIR",
            app.path().app_data_dir().map_err(|err| err.to_string())?,
        );
    }
    let mut child = command
        .args(["serve", "--repo"])
        .arg(repo)
        .args(["--port", &port.to_string(), "--agents"])
        .env("SOLUMBE_CANVAS_APP", "1")
        .env("SOLUMBE_CANVAS_PORT", port.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| err.to_string())?;
    let started = Instant::now();
    while started.elapsed() < START_TIMEOUT {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        if health(port).is_some_and(|status| serves_repo(app, &status, repo)) {
            return Ok(Server {
                port,
                child: Some(child),
                windows: HashSet::new(),
            });
        }
        thread::sleep(Duration::from_millis(150));
    }
    let _ = child.kill();
    let _ = child.wait();
    Err(format!(
        "Could not start the repository server for {}.",
        repo.display()
    ))
}

fn open_repo(app: &AppHandle, label: String, repo: PathBuf) {
    let request = next_id();
    let state = app.state::<State>();
    let mut shell = state.0.lock().unwrap();
    let Some(window) = shell.windows.get_mut(&label) else {
        return;
    };
    window.request = request;
    drop(shell);
    let app = app.clone();
    thread::spawn(move || {
        let result = (|| -> Result<_, String> {
            let repo =
                fs::canonicalize(&repo).map_err(|err| format!("{}: {err}", repo.display()))?;
            if !repo.is_dir() {
                return Err(format!("{} is not a folder.", repo.display()));
            }
            let servers = app.state::<Servers>();
            let mut servers = servers.0.lock().unwrap();
            if !app
                .state::<State>()
                .0
                .lock()
                .unwrap()
                .windows
                .get(&label)
                .is_some_and(|w| w.request == request)
            {
                return Ok(None);
            }
            use std::collections::hash_map::Entry;
            let server = match servers.entry(repo.clone()) {
                Entry::Occupied(mut entry) => {
                    let server = entry.get_mut();
                    let running = match &mut server.child {
                        Some(child) => child.try_wait().map_err(|err| err.to_string())?.is_none(),
                        None => health(server.port)
                            .is_some_and(|status| serves_repo(&app, &status, &repo)),
                    };
                    if !running {
                        let mut replacement = start_server(&app, &repo)?;
                        replacement.windows = std::mem::take(&mut server.windows);
                        *server = replacement;
                    }
                    entry.into_mut()
                }
                Entry::Vacant(entry) => entry.insert(start_server(&app, &repo)?),
            };
            server.windows.insert(label.clone());
            Ok(Some((repo, server.port)))
        })();
        let handle = app.clone();
        let _ = handle.run_on_main_thread(move || {
            let state = app.state::<State>();
            let mut shell = state.0.lock().unwrap();
            let Some(view) = shell
                .windows
                .get_mut(&label)
                .filter(|view| view.request == request)
            else {
                return;
            };
            let file = view.file.clone();
            let (repo, port) = match result {
                Ok(Some(pair)) => pair,
                Ok(None) => return,
                Err(reason) => {
                    drop(shell);
                    tell(&app, MessageDialogKind::Error, "Open Repository", reason);
                    return;
                }
            };
            view.port = Some(port);
            view.active = Some(repo.clone());
            if file.is_none() {
                shell.saved.projects.add(repo.clone());
            }
            let repo = repo.to_string_lossy().into_owned();
            shell.saved.recent.retain(|entry| entry != &repo);
            shell.saved.recent.insert(0, repo.clone());
            shell.saved.recent.truncate(MAX_RECENT);
            shell.saved.last = Some(repo.clone());
            shell.saved.last_workspace = file.clone();
            store_saved(&app, &shell.saved);
            let offer = !shell.saved.setup_offered;
            drop(shell);
            if let Some(window) = app.get_webview_window(&label) {
                let title = workspace_title(file.as_deref());
                let _ = window.set_title(&format!("{title} — {}", name_of(&repo)));
                let _ = window.navigate(Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap());
            }
            if file.is_none() {
                refresh_projects(&app);
            }
            let _ = build_menu(&app);
            if offer {
                offer_setup(&app);
            }
        });
    });
}

fn workspace_title(file: Option<&Path>) -> String {
    file.and_then(Path::file_stem)
        .map(|name| format!("Solumbe IDE — {}", name.to_string_lossy()))
        .unwrap_or_else(|| "Solumbe IDE".into())
}

fn pick_repo(app: &AppHandle, label: String) {
    let handle = app.clone();
    app.dialog()
        .file()
        .set_title("Open a repository")
        .pick_folder(move |folder| {
            if let Some(path) = folder.and_then(|folder| folder.into_path().ok()) {
                open_repo(&handle, label, path);
            }
        });
}

fn refresh_projects(app: &AppHandle) {
    for window in app.webview_windows().values() {
        if let Ok(url) = window.url() {
            projects::refresh(window, &url);
        }
    }
}

fn add_repositories(app: &AppHandle, label: String) {
    let handle = app.clone();
    app.dialog()
        .file()
        .set_title("Add repositories to workspace")
        .pick_folders(move |folders| {
            let Some(folders) = folders else { return };
            let state = handle.state::<State>();
            let mut shell = state.0.lock().unwrap();
            let Some(view) = shell.windows.get(&label) else {
                return;
            };
            let mut updated = view.projects(&shell.saved).clone();
            let first = folders
                .into_iter()
                .filter_map(|folder| folder.into_path().ok())
                .collect::<Vec<_>>();
            for path in &first {
                updated.add(path.clone());
            }
            let empty_view = view.active.is_none();
            if let Some(file) = &view.file {
                if let Err(err) = updated.save(file, false) {
                    drop(shell);
                    tell(
                        &handle,
                        MessageDialogKind::Error,
                        "Save Workspace",
                        err.to_string(),
                    );
                    return;
                }
                shell.windows.get_mut(&label).unwrap().workspace = updated;
            } else {
                shell.saved.projects = updated;
                store_saved(&handle, &shell.saved);
            }
            drop(shell);
            let app = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                refresh_projects(&app);
                let _ = build_menu(&app);
                if empty_view {
                    if let Some(repo) = first.into_iter().next() {
                        open_repo(&app, label, repo);
                    }
                }
            });
        });
}

fn choose_workspace(app: &AppHandle, create: bool) {
    let handle = app.clone();
    let selected = move |file: Option<tauri_plugin_dialog::FilePath>| {
        let Some(file) = file.and_then(|f| f.into_path().ok()) else {
            return;
        };
        if create {
            if let Err(err) = Workspace::default().save(&file, true) {
                tell(
                    &handle,
                    MessageDialogKind::Error,
                    "Create Workspace",
                    err.to_string(),
                );
                return;
            }
        }
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || open_workspace(&app, file));
    };
    let dialog = app
        .dialog()
        .file()
        .add_filter("Solumbe workspace", &["solumbe-workspace"]);
    if create {
        dialog
            .set_title("Create workspace")
            .set_file_name("Untitled.solumbe-workspace")
            .save_file(selected);
    } else {
        dialog.set_title("Open workspace").pick_file(selected);
    }
}

fn open_workspace(app: &AppHandle, file: PathBuf) {
    let file = fs::canonicalize(&file).unwrap_or(file);
    let existing = app
        .state::<State>()
        .0
        .lock()
        .unwrap()
        .windows
        .iter()
        .find(|(_, view)| view.file.as_ref() == Some(&file))
        .map(|(label, _)| label.clone());
    if let Some(window) = existing.and_then(|label| app.get_webview_window(&label)) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let workspace = match Workspace::load(&file) {
        Ok(workspace) => workspace,
        Err(err) => {
            tell(
                app,
                MessageDialogKind::Error,
                "Open Workspace",
                format!("{}: {err}", file.display()),
            );
            if app.state::<State>().0.lock().unwrap().windows.is_empty() {
                new_window(app, WindowState::default());
            }
            return;
        }
    };
    let first = workspace
        .repositories
        .iter()
        .find(|path| path.is_dir())
        .cloned();
    if let Some(label) = new_window(
        app,
        WindowState {
            file: Some(file.clone()),
            workspace,
            ..WindowState::default()
        },
    ) {
        let state = app.state::<State>();
        let mut shell = state.0.lock().unwrap();
        shell.saved.last_workspace = Some(file);
        store_saved(app, &shell.saved);
        drop(shell);
        if let Some(repo) = first {
            open_repo(app, label, repo);
        } else {
            add_repositories(app, label);
        }
    }
}

/// Offer to install the solumbe CLI and register its MCP server. Asked once on
/// its own; always available from the menu. Nothing is changed without a yes.
fn offer_setup(app: &AppHandle) {
    {
        let state = app.state::<State>();
        let mut shell = state.0.lock().unwrap();
        shell.saved.setup_offered = true;
        store_saved(app, &shell.saved);
    }
    let handle = app.clone();
    app.dialog()
        .message(
            "Set up solumbe on this computer?\n\n\
             • Installs the solumbe command with npm, if it is not installed.\n\
             • Registers the solumbe MCP server with Claude Code, Claude Desktop, Codex, Cursor, VS Code and Gemini, where it is not registered.\n\n\
             Anything already set up is left exactly as it is. You can run this later from File ▸ Set Up Solumbe…",
        )
        .title("Solumbe IDE")
        .buttons(MessageDialogButtons::OkCancelCustom("Set Up".into(), "Not Now".into()))
        .show(move |yes| {
            if yes {
                run_setup(&handle);
            }
        });
}

fn run_setup(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let mut command = match node_command(&app) {
            Ok(command) => command,
            Err(reason) => {
                tell(&app, MessageDialogKind::Error, "Solumbe setup", reason);
                return;
            }
        };
        command.args(["setup", "--yes", "--json", "--port", &port().to_string()]);
        let answer = run_with_timeout(command, Duration::from_secs(360))
            .and_then(|out| serde_json::from_str::<serde_json::Value>(&out).ok());
        let Some(answer) = answer else {
            tell(
                &app,
                MessageDialogKind::Error,
                "Solumbe setup",
                "Setup did not finish. Nothing may have been changed.",
            );
            return;
        };
        let lines: Vec<String> = answer
            .get("summary")
            .and_then(|summary| summary.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let ok = answer
            .get("ok")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        tell(
            &app,
            if ok {
                MessageDialogKind::Info
            } else {
                MessageDialogKind::Warning
            },
            "Solumbe setup",
            if lines.is_empty() {
                "Nothing to set up.".to_string()
            } else {
                lines.join("\n")
            },
        );
    });
}

fn build_menu(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<State>();
    let shell = state.0.lock().unwrap();
    let recent = shell.saved.recent.clone();
    let view = shell
        .windows
        .get(&shell.focused)
        .cloned()
        .unwrap_or_default();
    let members = view.projects(&shell.saved).repositories.clone();
    drop(shell);
    let mut workspace = SubmenuBuilder::new(app, "Workspace")
        .item(
            &MenuItemBuilder::with_id("new-workspace", "New Workspace…")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(app)?,
        )
        .item(&MenuItemBuilder::with_id("open-workspace", "Open Workspace…").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("add-repos", "Add Repositories…").build(app)?);
    for repo in &members {
        let path = repo.to_string_lossy();
        workspace = workspace
            .item(&MenuItemBuilder::with_id(format!("member:{path}"), path.as_ref()).build(app)?);
    }
    let mut recents = SubmenuBuilder::new(app, "Open Recent");
    if recent.is_empty() {
        recents = recents.item(
            &MenuItemBuilder::with_id("recent:none", "No Recent Repositories")
                .enabled(false)
                .build(app)?,
        );
    }
    for (index, repo) in recent.iter().enumerate() {
        recents =
            recents.item(&MenuItemBuilder::with_id(format!("recent:{index}"), repo).build(app)?);
    }
    let file = SubmenuBuilder::new(app, "File")
        .item(
            &MenuItemBuilder::with_id("new-window", "New Window")
                .accelerator("CmdOrCtrl+N")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("open", "Open Repository…")
                .accelerator("CmdOrCtrl+O")
                .build(app)?,
        )
        .item(&recents.build()?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("reload", "Reload")
                .accelerator("CmdOrCtrl+R")
                .build(app)?,
        )
        .separator()
        .item(&MenuItemBuilder::with_id("setup", "Set Up Solumbe…").build(app)?)
        .separator()
        .close_window()
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .fullscreen()
        .build()?;

    let menu = MenuBuilder::new(app);
    // macOS puts the app's own menu first; the other systems have none.
    #[cfg(target_os = "macos")]
    let menu = {
        let about = SubmenuBuilder::new(app, "Solumbe IDE")
            .about(None)
            .item(&MenuItemBuilder::with_id("check-updates", "Check for Updates…").build(app)?)
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        menu.item(&about)
    };
    let menu = menu
        .item(&file)
        .item(&edit)
        .item(&workspace.build()?)
        .item(&window)
        .build()?;
    app.set_menu(menu)?;
    Ok(())
}

/// `--repo <path>` or `--repo=<path>` among a launch's arguments.
fn repo_arg(args: &[String], cwd: &Path) -> Option<PathBuf> {
    let mut found = None;
    let mut index = 0;
    while index < args.len() {
        if let Some(value) = args[index].strip_prefix("--repo=") {
            found = Some(value.to_string());
        } else if args[index] == "--repo" {
            found = args.get(index + 1).cloned();
            index += 1;
        }
        index += 1;
    }
    found.filter(|value| !value.is_empty()).map(|value| {
        let path = PathBuf::from(value);
        if path.is_absolute() {
            path
        } else {
            cwd.join(path)
        }
    })
}

fn new_window(app: &AppHandle, view: WindowState) -> Option<String> {
    let label = format!("ide-{}", next_id());
    let nav_handle = app.clone();
    let nav_label = label.clone();
    if let Err(err) = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title(workspace_title(view.file.as_deref()))
        .inner_size(1440.0, 900.0)
        .min_inner_size(720.0, 480.0)
        .disable_drag_drop_handler()
        .on_navigation(move |url| projects::navigation(&nav_handle, &nav_label, url))
        .on_page_load(|window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                projects::refresh(&window, payload.url());
            }
        })
        .on_new_window(|url, _features| {
            if matches!(url.scheme(), "https" | "http") {
                let _ = open::that_detached(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .build()
    {
        tell(app, MessageDialogKind::Error, "New Window", err.to_string());
        return None;
    }
    let state = app.state::<State>();
    let mut shell = state.0.lock().unwrap();
    shell.windows.insert(label.clone(), view);
    shell.focused = label.clone();
    drop(shell);
    let _ = build_menu(app);
    Some(label)
}

fn stop_servers(app: &AppHandle) {
    for (_, mut server) in app.state::<Servers>().0.lock().unwrap().drain() {
        stop_server(&mut server);
    }
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let repo = repo_arg(&args, Path::new(&cwd));
            if let Some(label) = new_window(app, WindowState::default()) {
                if let Some(repo) = repo {
                    open_repo(app, label, repo);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(State(Mutex::new(Shell::default())))
        .manage(Servers::default())
        .setup(|app| {
            let handle = app.handle().clone();
            let saved = load_saved(&handle);
            let last = saved.last.clone();
            let file = saved.last_workspace.clone().filter(|file| file.is_file());
            handle.state::<State>().0.lock().unwrap().saved = saved;
            let args: Vec<String> = std::env::args().skip(1).collect();
            let repo = repo_arg(&args, &std::env::current_dir().unwrap_or_default());
            if let Some(file) = file.filter(|_| repo.is_none()) {
                open_workspace(&handle, file);
            } else if let Some(label) = new_window(&handle, WindowState::default()) {
                if let Some(repo) = repo.or_else(|| last.map(PathBuf::from).filter(|p| p.is_dir()))
                {
                    open_repo(&handle, label, repo);
                } else {
                    pick_repo(&handle, label);
                }
            }
            #[cfg(target_os = "macos")]
            updates::check(&handle, false);
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            let state = app.state::<State>();
            let shell = state.0.lock().unwrap();
            let label = shell.focused.clone();
            let named = shell
                .windows
                .get(&label)
                .is_some_and(|view| view.file.is_some());
            drop(shell);
            match id.as_str() {
                "new-window" => {
                    new_window(app, WindowState::default());
                }
                "new-workspace" => choose_workspace(app, true),
                "open-workspace" => choose_workspace(app, false),
                "add-repos" => add_repositories(app, label),
                "open" if named => {
                    if let Some(label) = new_window(app, WindowState::default()) {
                        pick_repo(app, label);
                    }
                }
                "open" => pick_repo(app, label),
                other if other.starts_with("member:") => {
                    let path = PathBuf::from(&other[7..]);
                    let shell = state.0.lock().unwrap();
                    let member = shell
                        .windows
                        .get(&label)
                        .is_some_and(|w| w.projects(&shell.saved).repositories.contains(&path));
                    drop(shell);
                    if member {
                        open_repo(app, label, path);
                    }
                }
                "setup" => offer_setup(app),
                #[cfg(target_os = "macos")]
                "check-updates" => updates::check(app, true),
                "reload" => {
                    if let Some(window) = app.get_webview_window(&label) {
                        let _ = window.eval("window.location.reload()");
                    }
                }
                other => {
                    if let Some(index) = other
                        .strip_prefix("recent:")
                        .and_then(|index| index.parse::<usize>().ok())
                    {
                        let repo = app
                            .state::<State>()
                            .0
                            .lock()
                            .unwrap()
                            .saved
                            .recent
                            .get(index)
                            .cloned();
                        if let Some(repo) = repo {
                            if let Some(label) = if named {
                                new_window(app, WindowState::default())
                            } else {
                                Some(label)
                            } {
                                open_repo(app, label, PathBuf::from(repo));
                            }
                        }
                    }
                }
            }
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            let state = app.state::<State>();
            let label = window.label();
            match event {
                tauri::WindowEvent::Focused(true) => {
                    let mut shell = state.0.lock().unwrap();
                    if shell.focused != label && shell.windows.contains_key(label) {
                        shell.focused = label.into();
                        drop(shell);
                        let _ = build_menu(app);
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    if let Some(view) = state.0.lock().unwrap().windows.remove(label) {
                        if let Some(file) = projects::scope_file(app, &view) {
                            let _ = std::fs::remove_file(file);
                        }
                    }
                    let handle = app.clone();
                    let label = label.to_string();
                    thread::spawn(move || {
                        handle
                            .state::<Servers>()
                            .0
                            .lock()
                            .unwrap()
                            .retain(|_, server| {
                                server.windows.remove(&label);
                                if server.windows.is_empty() {
                                    stop_server(server);
                                    return false;
                                }
                                true
                            });
                    });
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("the Solumbe IDE shell could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            stop_servers(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_attach_to_the_bundled_canvas_version() {
        assert!(compatible_server(
            &serde_json::json!({"version": env!("CARGO_PKG_VERSION")})
        ));
        assert!(!compatible_server(&serde_json::json!({"version":"0.1.0"})));
        assert!(!compatible_server(&serde_json::json!({})));
    }

    #[test]
    fn repo_arg_reads_both_spellings_and_resolves_against_the_launch_directory() {
        let cwd = Path::new("/work");
        let args = |list: &[&str]| list.iter().map(|item| item.to_string()).collect::<Vec<_>>();
        assert_eq!(
            repo_arg(&args(&["--repo", "/a/b"]), cwd),
            Some(PathBuf::from("/a/b"))
        );
        assert_eq!(
            repo_arg(&args(&["--repo=/a/b"]), cwd),
            Some(PathBuf::from("/a/b"))
        );
        assert_eq!(
            repo_arg(&args(&["--repo", "here"]), cwd),
            Some(PathBuf::from("/work/here"))
        );
        assert_eq!(repo_arg(&args(&["--other", "x"]), cwd), None);
        assert_eq!(repo_arg(&args(&["--repo"]), cwd), None);
        assert_eq!(repo_arg(&args(&["--repo="]), cwd), None);
    }

    #[test]
    fn name_of_is_the_last_part_of_a_path() {
        assert_eq!(name_of("/Users/me/dev/solumbe-canvas"), "solumbe-canvas");
        assert_eq!(name_of("solo"), "solo");
    }

    #[test]
    fn nothing_listening_is_not_a_canvas() {
        // Port 9 (discard) is not a canvas on any machine these tests run on.
        assert!(health(9).is_none());
    }
}
