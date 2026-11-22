//! Lain I/O Desktop's core (docs/PLAN-desktop.md §1–2): the window and tray, the OS keychain for the
//! app's secrets, and lain-server, the helper process that runs your own relay, the model and the
//! plugins. The app itself is the Lain IO web build in the webview.

use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const KEYCHAIN_SERVICE: &str = "com.lainio.desktop";
/// The app is served from http://localhost:APP_PORT, not tauri://localhost: WebKit won't let a
/// tauri:// (secure) page reach lain-server and your relay over plain http/ws on this computer,
/// while http://localhost pages may, and are still a secure context (WebCrypto works).
const APP_PORT: u16 = 52463;

/// lain-server's per-launch secret, and the running process.
struct Server {
    token: String,
    child: Mutex<Option<CommandChild>>,
}

/// The webview's console, in this process's output (the window has no console you can see).
#[tauri::command]
fn app_log(app: tauri::AppHandle, level: String, message: String) {
    let line = format!("[app {level}] {}", message.chars().take(2000).collect::<String>());
    eprintln!("{line}");
    // Also in <data>/lain-app.log, since a bundled app's output isn't visible.
    if let Ok(dir) = app.path().app_data_dir() {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("lain-app.log")) {
            let _ = writeln!(f, "{line}");
        }
    }
}

#[tauri::command]
fn server_token(server: tauri::State<Server>) -> String {
    server.token.clone()
}

fn entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|e| e.to_string())
}

/// The app's SecureKV (src/db/expoPlatform.web.ts): small secrets in the macOS Keychain.
#[tauri::command]
fn secure_get(key: String) -> Result<Option<String>, String> {
    match entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn secure_set(key: String, value: String) -> Result<(), String> {
    entry(&key)?.set_password(&value).map_err(|e| e.to_string())
}

#[tauri::command]
fn secure_del(key: String) -> Result<(), String> {
    match entry(&key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn random_token() -> String {
    use rand::Rng;
    let bytes: [u8; 32] = rand::rng().random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Starts lain-server: the bundled binary, or `npx tsx server/index.ts` from the repo when a debug
/// build is started with LAIN_DEV_SERVER=1 (scripts/desktop-dev.sh), so server changes need no rebuild.
fn start_server(app: &tauri::AppHandle, token: &str) -> Result<CommandChild, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let shell = app.shell();
    let command = if cfg!(debug_assertions) && std::env::var_os("LAIN_DEV_SERVER").is_some() {
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        shell.command("npx").args(["tsx", "server/index.ts"]).current_dir(repo)
    } else {
        shell.sidecar("lain-server").map_err(|e| e.to_string())?
    };
    let (mut events, child) = command
        .env("LAIN_TOKEN", token)
        .env("LAIN_WATCH_STDIN", "1")
        .env("LAIN_DATA", data.to_string_lossy().to_string())
        .spawn()
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => eprint!("{}", String::from_utf8_lossy(&line)),
                CommandEvent::Terminated(status) => eprintln!("[lain-server] stopped: {:?}", status.code),
                _ => {}
            }
        }
    });
    Ok(child)
}

fn show_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let token = random_token();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_localhost::Builder::new(APP_PORT).build())
        .manage(Server { token: token.clone(), child: Mutex::new(None) })
        .invoke_handler(tauri::generate_handler![app_log, server_token, secure_get, secure_set, secure_del])
        .setup(move |app| {
            let url: tauri::Url = format!("http://localhost:{APP_PORT}").parse().unwrap();
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url))
                .title("Lain IO")
                .inner_size(1180.0, 820.0)
                .min_inner_size(380.0, 560.0)
                .background_color(tauri::window::Color(3, 9, 12, 255))
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .build()?;
            match start_server(app.handle(), &token) {
                Ok(child) => *app.state::<Server>().child.lock().unwrap() = Some(child),
                Err(e) => eprintln!("[lain-io] could not start lain-server: {e}"),
            }
            // The tray: Lain keeps serving your phones (relay, model, plugins) with the window closed.
            let show = MenuItem::with_id(app, "show", "Open Lain IO", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Lain IO", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::with_id("lain")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Lain IO")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {
                        show_window(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window hides it; Quit (tray) or ⌘Q ends the app.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Lain IO")
        .run(|app, event| match event {
            RunEvent::Exit => {
                if let Some(child) = app.state::<Server>().child.lock().unwrap().take() {
                    let _ = child.kill();
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_window(app),
            _ => {}
        });
}
