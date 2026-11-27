use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

const REPO: &str = "BASHBOP/solumbe-canvas";
const FEED_NAME: &str = "solumbe-update.json";
const ASSETS: &str = "https://api.github.com/repos/BASHBOP/solumbe-canvas/releases/assets/";
static CHECKING: AtomicBool = AtomicBool::new(false);

fn github(args: &[&str]) -> Option<String> {
    let mut command = Command::new("gh");
    command.args(args).env("GH_PROMPT_DISABLED", "1");
    for (key, value) in super::login_env() {
        if key == "PATH" {
            command.env(key, value);
        }
    }
    super::run_with_timeout(command, Duration::from_secs(10))
        .filter(|output| !output.trim().is_empty())
}

fn asset_id(url: &Url) -> Option<u64> {
    url.as_str().strip_prefix(ASSETS)?.parse().ok()
}

async fn install_available(app: &AppHandle, manual: bool) -> Result<(), &'static str> {
    let token = github(&["auth", "token", "--hostname", "github.com"]).ok_or(
        "Sign in to GitHub CLI with an account that can read the Solumbe Canvas repository.",
    )?;
    let query = format!(".[0].assets[]? | select(.name == \"{FEED_NAME}\") | .id");
    let listing = format!("repos/{REPO}/releases?per_page=30");
    let filter = format!("map(select((.draft or .prerelease) | not) | select(any(.assets[]; .name == \"{FEED_NAME}\"))) | {query}");
    let Some(id) = github(&["api", "--hostname", "github.com", &listing, "--jq", &filter])
        .and_then(|output| output.trim().parse::<u64>().ok())
    else {
        return Err(
            "The private update feed could not be found. Check your GitHub access and try again.",
        );
    };
    let endpoint = Url::parse(&format!("{ASSETS}{id}")).expect("valid GitHub asset URL");
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .and_then(|builder| builder.header("Authorization", format!("Bearer {}", token.trim())))
        .and_then(|builder| builder.header("Accept", "application/octet-stream"))
        .and_then(|builder| builder.build())
        .map_err(|_| "The updater could not be configured.")?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|_| "The update feed could not be read from GitHub.")?
    else {
        if manual {
            app.dialog()
                .message("Solumbe is up to date.")
                .title("Solumbe updates")
                .show(|_| {});
        }
        return Ok(());
    };
    if asset_id(&update.download_url).is_none() {
        return Err("The update did not point to a Solumbe Canvas release asset.");
    }
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "The download failed or its signature could not be verified.")?;
    if !app
        .dialog()
        .message(format!(
            "Solumbe {} is ready to install. Finish any running tasks before restarting.",
            update.version
        ))
        .title("Solumbe update")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install and Restart".into(),
            "Later".into(),
        ))
        .blocking_show()
    {
        return Ok(());
    }
    update
        .install(&bytes)
        .map_err(|_| "The signed update could not be installed.")?;
    super::stop_server(&mut app.state::<super::State>().0.lock().unwrap());
    app.restart();
}

pub fn check(app: &AppHandle, manual: bool) {
    if CHECKING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(message) = install_available(&app, manual).await {
            if manual {
                app.dialog()
                    .message(message)
                    .title("Solumbe updates")
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        }
        CHECKING.store(false, Ordering::Release);
    });
}
