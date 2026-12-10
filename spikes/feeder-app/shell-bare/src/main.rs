#![windows_subsystem = "windows"]
//! Shell option A: the pieces Tauri is made of, without Tauri.
use feeder_spike::isolation::{self, FEEDS, FeedStatus};
use tao::{event::{Event, WindowEvent}, event_loop::{ControlFlow, EventLoopBuilder}, window::{Window, WindowBuilder}};
use tray_icon::{Icon, TrayIconBuilder, menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem}};
use wry::{WebView, WebViewBuilder};

enum Ui { Status(usize, FeedStatus), Menu(MenuEvent), Save(String) }

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let rt = tokio::runtime::Runtime::new()?;
    if args.get(1).is_some_and(|a| a == "--feed") { return rt.block_on(isolation::child(&args[2])); }
    // So the shipped binary itself can be put through the LiveKit scenarios.
    if args.get(1).is_some_and(|a| a == "abuse") { return rt.block_on(feeder_spike::abuse::run(args.get(2).cloned())); }

    let mut event_loop = EventLoopBuilder::<Ui>::with_user_event().build();
    #[cfg(target_os = "macos")]
    { use tao::platform::macos::*; event_loop.set_activation_policy(ActivationPolicy::Accessory); }
    #[cfg(not(target_os = "macos"))]
    let _ = &mut event_loop;

    for (i, feed) in FEEDS.into_iter().enumerate() {
        let (tx, mut rx) = tokio::sync::watch::channel(FeedStatus::default());
        rt.spawn(isolation::supervise(feed, tx));
        let proxy = event_loop.create_proxy();
        rt.spawn(async move { while rx.changed().await.is_ok() { let s = rx.borrow_and_update().clone(); let _ = proxy.send_event(Ui::Status(i, s)); } });
    }
    let proxy = event_loop.create_proxy();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e| { let _ = proxy.send_event(Ui::Menu(e)); })));
    let proxy = event_loop.create_proxy();

    let rows = FEEDS.map(|f| MenuItem::new(format!("{f}: starting"), false, None));
    let (settings, quit) = (MenuItem::new("Settings…", true, None), MenuItem::new("Quit", true, None));
    let menu = Menu::with_items(&[&rows[0], &rows[1], &PredefinedMenuItem::separator(), &settings, &quit])?;
    let mut tray = None;
    let mut window: Option<(WebView, Window)> = None;
    let mut lines = FEEDS.map(String::from);
    let open_now = args.get(1).is_some_and(|a| a == "--settings");

    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::Wait;
        let mut open = || {
            let w = WindowBuilder::new().with_title("Feeder settings").with_inner_size(tao::dpi::LogicalSize::new(420.0, 260.0)).build(target).unwrap();
            let proxy = proxy.clone();
            let v = WebViewBuilder::new().with_html(include_str!("../../ui/index.html"))
                .with_ipc_handler(move |r| { let _ = proxy.send_event(Ui::Save(r.body().clone())); }).build(&w).unwrap();
            w.set_focus();
            window = Some((v, w));
        };
        match event {
            Event::NewEvents(tao::event::StartCause::Init) => {
                let icon = Icon::from_rgba([40, 160, 90, 255].repeat(32 * 32), 32, 32).unwrap();
                tray = Some(TrayIconBuilder::new().with_menu(Box::new(menu.clone())).with_icon(icon).with_tooltip("Feeder spike").build().unwrap());
                println!("tray up: {}", tray.is_some());
                if open_now { open(); }
            }
            Event::UserEvent(Ui::Status(i, s)) => {
                lines[i] = format!("{}: {}", FEEDS[i], s.line);
                rows[i].set_text(&lines[i]);
                if let Some((v, _)) = &window { let _ = v.evaluate_script(&format!("show({:?})", lines.join("\n"))); }
            }
            Event::UserEvent(Ui::Menu(e)) if e.id == *settings.id() => open(),
            Event::UserEvent(Ui::Menu(e)) if e.id == *quit.id() => *flow = ControlFlow::Exit,
            Event::UserEvent(Ui::Save(code)) => println!("save {} chars", code.len()),
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => window = None,
            _ => {}
        }
    })
}
