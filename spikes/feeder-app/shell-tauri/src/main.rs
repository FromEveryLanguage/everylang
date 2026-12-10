#![windows_subsystem = "windows"]
//! Shell option B: Tauri 2.
use feeder_spike::isolation::{self, FEEDS, FeedStatus};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, menu::{Menu, MenuItem, PredefinedMenuItem}, tray::TrayIconBuilder};

#[tauri::command]
fn save(code: String) { println!("save {} chars", code.len()); }

fn settings(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("settings") { let _ = w.set_focus(); return; }
    let _ = WebviewWindowBuilder::new(app, "settings", WebviewUrl::default()).title("Feeder settings").inner_size(420.0, 260.0).build();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|a| a == "--feed") {
        tokio::runtime::Runtime::new().unwrap().block_on(isolation::child(&args[2])).unwrap();
        return;
    }
    // So the shipped binary itself can be put through the LiveKit scenarios.
    if args.get(1).is_some_and(|a| a == "abuse") {
        tokio::runtime::Runtime::new().unwrap().block_on(feeder_spike::abuse::run(args.get(2).cloned())).unwrap();
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| settings(app)))
        .plugin(tauri_plugin_autostart::Builder::new().build()) // registered, not enabled
        .invoke_handler(tauri::generate_handler![save])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let rows = FEEDS.map(|f| MenuItem::new(app, format!("{f}: starting"), false, None::<&str>).unwrap());
            let set = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&rows[0], &rows[1], &PredefinedMenuItem::separator(app)?, &set, &quit])?;
            TrayIconBuilder::new().icon(app.default_window_icon().unwrap().clone()).menu(&menu)
                .on_menu_event(|app, e| match e.id.as_ref() { "settings" => settings(app), "quit" => app.exit(0), _ => {} })
                .build(app)?;
            println!("tray up: true");
            for (feed, row) in FEEDS.into_iter().zip(rows) {
                let (tx, mut rx) = tokio::sync::watch::channel(FeedStatus::default());
                tauri::async_runtime::spawn(isolation::supervise(feed, tx));
                let app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    while rx.changed().await.is_ok() {
                        let line = format!("{feed}: {}", rx.borrow_and_update().line);
                        let _ = row.set_text(&line);
                        let _ = app.emit("status", line);
                    }
                });
            }
            if args.get(1).is_some_and(|a| a == "--settings") { settings(app.handle()); }
            Ok(())
        })
        .build(tauri::generate_context!()).unwrap()
        // Closing the settings window must not quit a tray app.
        .run(|_, e| if let tauri::RunEvent::ExitRequested { code: None, api, .. } = e { api.prevent_exit() });
}
