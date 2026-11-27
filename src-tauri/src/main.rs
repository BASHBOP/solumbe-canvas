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

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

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
    last: Option<String>,
    #[serde(default)]
    recent: Vec<String>,
    #[serde(default)]
    setup_offered: bool,
}

#[derive(Default)]
struct Shell {
    /// The server this app started. None while attached to one it did not start.
    child: Option<Child>,
    /// True when port 7801 already had a canvas that something else started.
    attached: bool,
    saved: Saved,
}

struct State(Mutex<Shell>);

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
fn stop_server(shell: &mut Shell) {
    shell.attached = false;
    let Some(mut child) = shell.child.take() else {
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

fn show_page(app: &AppHandle, title: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(title);
        if let Ok(url) = Url::parse(&format!("http://127.0.0.1:{}/", port())) {
            let _ = window.navigate(url);
        }
    }
}

fn name_of(repo: &str) -> String {
    Path::new(repo)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo.to_string())
}

/// Start the canvas on `repo` and show it. Runs off the main thread: starting
/// the server takes a moment and the window should stay responsive.
fn open_repo(app: &AppHandle, repo: PathBuf) {
    let app = app.clone();
    thread::spawn(move || {
        let repo = fs::canonicalize(&repo).unwrap_or(repo);
        if !repo.is_dir() {
            tell(
                &app,
                MessageDialogKind::Error,
                "Solumbe IDE",
                format!("{} is not a folder.", repo.display()),
            );
            return;
        }
        let repo_text = repo.to_string_lossy().into_owned();
        let state = app.state::<State>();
        let mut shell = state.0.lock().unwrap();

        if shell.attached {
            tell(
                &app,
                MessageDialogKind::Warning,
                "Solumbe IDE",
                format!("A canvas that this app did not start is using port {}. Stop it, then open the repository again.", port()),
            );
            return;
        }
        stop_server(&mut shell);

        // Something else may already hold the port: a canvas a hook started, or another program.
        if let Some(existing) = health(port()) {
            if !compatible_server(&existing) {
                tell(
                    &app,
                    MessageDialogKind::Error,
                    "Solumbe IDE",
                    format!(
                        "Another Canvas version is using port {}. Choose a free port for this app.",
                        port()
                    ),
                );
                return;
            }
            let theirs = existing
                .get("repo")
                .and_then(|value| value.as_str())
                .unwrap_or("another repository");
            shell.attached = true;
            show_page(
                &app,
                &format!(
                    "Solumbe IDE — attached to a running canvas ({})",
                    name_of(theirs)
                ),
            );
            return;
        }
        if port_in_use(port()) {
            tell(
                &app,
                MessageDialogKind::Error,
                "Solumbe IDE",
                format!("Port {} is in use by another program, so the canvas cannot start. Quit that program and try again.", port()),
            );
            return;
        }

        let mut command = match node_command(&app) {
            Ok(command) => command,
            Err(reason) => {
                tell(&app, MessageDialogKind::Error, "Solumbe IDE", reason);
                return;
            }
        };
        command.args([
            "serve",
            "--repo",
            &repo_text,
            "--port",
            &port().to_string(),
            "--agents",
        ]);
        if std::env::var_os("SOLUMBE_CANVAS_DATA_DIR").is_none() {
            match app.path().app_data_dir() {
                Ok(directory) => {
                    command.env("SOLUMBE_CANVAS_DATA_DIR", directory);
                }
                Err(reason) => {
                    tell(
                        &app,
                        MessageDialogKind::Error,
                        "Solumbe IDE",
                        reason.to_string(),
                    );
                    return;
                }
            }
        }
        // The server stops when this pipe closes, so it can never outlive the app.
        command
            .env("SOLUMBE_CANVAS_APP", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                tell(
                    &app,
                    MessageDialogKind::Error,
                    "Solumbe IDE",
                    format!("The canvas server could not start: {error}"),
                );
                return;
            }
        };
        let started = Instant::now();
        let mut up = false;
        while started.elapsed() < START_TIMEOUT {
            if health(port()).is_some() {
                up = true;
                break;
            }
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            thread::sleep(Duration::from_millis(150));
        }
        if !up {
            let _ = child.kill();
            let _ = child.wait();
            tell(
                &app,
                MessageDialogKind::Error,
                "Solumbe IDE",
                format!("The canvas server did not come up for {}.", repo.display()),
            );
            return;
        }
        shell.child = Some(child);

        shell.saved.recent.retain(|entry| entry != &repo_text);
        shell.saved.recent.insert(0, repo_text.clone());
        shell.saved.recent.truncate(MAX_RECENT);
        shell.saved.last = Some(repo_text.clone());
        store_saved(&app, &shell.saved);
        let recent = shell.saved.recent.clone();
        let offer = !shell.saved.setup_offered;
        drop(shell);

        show_page(&app, &format!("Solumbe IDE — {}", name_of(&repo_text)));
        let _ = build_menu(&app, &recent);
        if offer {
            offer_setup(&app);
        }
    });
}

fn pick_repo(app: &AppHandle) {
    let handle = app.clone();
    app.dialog()
        .file()
        .set_title("Open a repository")
        .pick_folder(move |folder| {
            if let Some(path) = folder.and_then(|folder| folder.into_path().ok()) {
                open_repo(&handle, path);
            }
        });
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

fn build_menu(app: &AppHandle, recent: &[String]) -> tauri::Result<()> {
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
    let menu = menu.item(&file).item(&edit).item(&window).build()?;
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

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        // A second launch does not open a second app: its --repo retargets this one.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Some(repo) = repo_arg(&args, Path::new(&cwd)) {
                open_repo(app, repo);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(State(Mutex::new(Shell::default())))
        .setup(|app| {
            let handle = app.handle().clone();
            let saved = load_saved(&handle);
            let recent = saved.recent.clone();
            let last = saved.last.clone();
            handle.state::<State>().0.lock().unwrap().saved = saved;

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Solumbe IDE")
                .inner_size(1440.0, 900.0)
                .min_inner_size(720.0, 480.0)
                .disable_drag_drop_handler()
                .on_new_window(|url, _features| {
                    if matches!(url.scheme(), "https" | "http") {
                        let _ = open::that_detached(url.as_str());
                    }
                    NewWindowResponse::Deny
                })
                .build()?;
            build_menu(&handle, &recent)?;

            let args: Vec<String> = std::env::args().skip(1).collect();
            let cwd = std::env::current_dir().unwrap_or_default();
            match repo_arg(&args, &cwd)
                .or_else(|| last.map(PathBuf::from).filter(|path| path.is_dir()))
            {
                Some(repo) => open_repo(&handle, repo),
                None => pick_repo(&handle),
            }
            #[cfg(target_os = "macos")]
            updates::check(&handle, false);
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            match id.as_str() {
                "open" => pick_repo(app),
                "setup" => offer_setup(app),
                #[cfg(target_os = "macos")]
                "check-updates" => updates::check(app, true),
                "reload" => {
                    if let Some(window) = app.get_webview_window("main") {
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
                            open_repo(app, PathBuf::from(repo));
                        }
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("the Solumbe IDE shell could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            stop_server(&mut app.state::<State>().0.lock().unwrap());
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
