//! Project navigation belongs to the desktop window. The repository HTTP server
//! never accepts a path or a request to switch projects.
use super::{add_repositories, open_repo, State, WindowState};
use tauri::{AppHandle, Manager, Url, WebviewWindow};

const ACTION_HOST: &str = "projects.solumbe.invalid";

pub(super) fn scope_file(app: &AppHandle, view: &WindowState) -> Option<std::path::PathBuf> {
    let root = std::env::var_os("SOLUMBE_CANVAS_DATA_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| app.path().app_data_dir().ok())?;
    Some(root.join(format!("scope-{}.json", view.task_key)))
}

pub fn refresh(window: &WebviewWindow, url: &Url) {
    let state = window.state::<State>();
    let shell = state.0.lock().unwrap();
    let Some(view) = shell.windows.get(window.label()) else {
        return;
    };
    let repository_page = url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == view.port
        && url.path() == "/";
    let splash = matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    ) && matches!(url.path(), "" | "/" | "/index.html");
    if !(repository_page || splash) {
        return;
    }
    let workspace = view.projects(&shell.saved);
    let scope = scope_file(window.app_handle(), view).and_then(|file| {
        if !repository_page || workspace.repositories.len() < 2 {
            let _ = std::fs::remove_file(&file);
            return None;
        }
        workspace.save(&file, false).ok().map(|_| view.task_key)
    });
    let rows: Vec<_> = workspace
        .repositories
        .iter()
        .map(|path| {
            serde_json::json!({
                "name": path.file_name().unwrap_or_default().to_string_lossy(),
                "path": path.to_string_lossy(),
                "active": view.active.as_ref() == Some(path)
            })
        })
        .collect();
    let model = serde_json::json!({
        "projects": rows,
        "scope": scope,
        "origin": url.origin().ascii_serialization(),
        "protocol": url.scheme(),
        "host": url.host_str(),
        "action": format!("https://{ACTION_HOST}/{}/", view.action_key)
    });
    drop(shell);
    let _ = window.eval(format!("({})({model})", include_str!("projects.js")));
}

pub fn navigation(app: &AppHandle, label: &str, url: &Url) -> bool {
    if url.host_str() != Some(ACTION_HOST) {
        return true;
    }
    let state = app.state::<State>();
    let shell = state.0.lock().unwrap();
    let Some(view) = shell.windows.get(label) else {
        return false;
    };
    let Some(action) = action(url, view) else {
        return false;
    };
    let folder = action
        .parse::<usize>()
        .ok()
        .and_then(|i| view.projects(&shell.saved).repositories.get(i))
        .cloned();
    let add = action == "add";
    drop(shell);
    let handle = app.clone();
    let label = label.to_owned();
    // Schedule after the webview has cancelled this navigation.
    tauri::async_runtime::spawn(async move {
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if add {
                add_repositories(&app, label);
            } else if let Some(repo) = folder {
                open_repo(&app, label, repo);
            }
        });
    });
    false
}

fn action<'a>(url: &'a Url, view: &WindowState) -> Option<&'a str> {
    let mut parts = url.path_segments()?;
    if parts.next()? != view.action_key.to_string() {
        return None;
    }
    let value = parts.next()?;
    parts.next().is_none().then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn named_and_standalone_windows_use_their_own_project_collections() {
        let mut saved: super::super::Saved = serde_json::from_str(r#"{"last":"web"}"#).unwrap();
        let standalone = WindowState::default();
        assert!(standalone.projects(&saved).repositories.is_empty());
        saved.projects.add("web".into());
        let mut named = WindowState {
            file: Some("Product.solumbe-workspace".into()),
            ..Default::default()
        };
        named.workspace.add("api".into());
        assert_eq!(
            standalone.projects(&saved).repositories,
            saved.projects.repositories
        );
        assert_eq!(
            named.projects(&saved).repositories,
            named.workspace.repositories
        );
        assert_ne!(
            standalone.projects(&saved).repositories,
            named.projects(&saved).repositories
        );
    }

    #[test]
    fn action_is_scoped_to_its_window() {
        let view = WindowState::default();
        let url = Url::parse(&format!("https://{ACTION_HOST}/{}/3", view.action_key)).unwrap();
        assert_eq!(action(&url, &view), Some("3"));
        assert_eq!(action(&url, &WindowState::default()), None);
    }
}
