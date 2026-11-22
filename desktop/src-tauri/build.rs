fn main() {
    // The app's own commands, declared so the capability can grant them to the page
    // (served from http://localhost, which Tauri treats as a remote origin).
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["app_log", "server_token", "secure_get", "secure_set", "secure_del"]),
        ),
    )
    .expect("failed to run tauri-build");
}
