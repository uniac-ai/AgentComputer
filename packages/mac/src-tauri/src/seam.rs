//! The app's window: the page in `packages/mac-window`, and the seam's commands it calls. They read
//! the service on this Mac from the record it leaves in its data folder, with its control token,
//! which the page never sees.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use crate::log::log;
use crate::menu_bar::{self, Dot};
use crate::places::data;
use crate::provider::AppState;
use crate::{dashboard, macos, provider};
use std::time::Instant;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{ActivationPolicy, AppHandle, Emitter, LogicalSize, Manager, RunEvent, WebviewWindow};
use tauri::{WebviewWindowBuilder, WindowEvent};
use url::{Host, Url};

/// The window's width, as the design draws it; its height fits the page.
const WIDTH: f64 = 460.0;

/// A refusal, as the page's seam rejects with it: the service's own `{ code, message }`, or 503
/// while there is no service to answer.
#[derive(Serialize, Debug)]
struct Refusal {
    code: u16,
    message: String,
}

impl From<tauri::Error> for Refusal {
    fn from(error: tauri::Error) -> Self {
        Refusal { code: 500, message: error.to_string() }
    }
}

fn no_service() -> Refusal {
    Refusal { code: 503, message: concat!(env!("BRAND_NAME"), "'s service isn't running.").into() }
}

/// The service's address and control token. Nothing is written here: with no record, or one it
/// left when it stopped, there is no service to answer.
fn service() -> Result<(String, String), Refusal> {
    let record: Value =
        serde_json::from_slice(&fs::read(data().join("server.json")).map_err(|_| no_service())?)
            .map_err(|_| no_service())?;
    let url = record["url"].as_str().ok_or_else(no_service)?.to_owned();
    let token = fs::read_to_string(data().join("control-token")).map_err(|_| no_service())?;
    Ok((url, token.trim().to_owned()))
}

/// Whether an address is on this Mac over plain http, read with the parser the request itself
/// uses: no user information, and a host of 127.0.0.1, ::1 or localhost.
fn here(address: &str) -> bool {
    let Ok(url) = Url::parse(address) else { return false };
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && match url.host() {
            Some(Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
            Some(Host::Ipv6(ip)) => ip == Ipv6Addr::LOCALHOST,
            Some(Host::Domain(name)) => name == "localhost",
            None => false,
        }
}

/// One call to the service, answered with its JSON, or refused with its words. The token goes
/// only to an address on this Mac: a record naming any other is no service.
fn call(method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
    let (url, token) = service()?;
    let address = format!("{url}{path}");
    if !here(&address) {
        return Err(no_service());
    }
    let request = ureq::request(method, &address)
        .set("Authorization", &format!("Bearer {token}"))
        .timeout(Duration::from_secs(20));
    let answer = match body {
        Some(body) => request.send_json(body),
        None => request.call(),
    };
    match answer {
        Ok(answer) => answer
            .into_json()
            .map_err(|error| Refusal { code: 502, message: error.to_string() }),
        Err(ureq::Error::Status(code, answer)) => {
            let said: Option<Value> = answer.into_json().ok();
            let message = said.as_ref().and_then(|said| said["message"].as_str());
            Err(Refusal {
                code,
                message: message.map_or(format!("The service answered {code}."), str::to_owned),
            })
        }
        Err(_) => Err(no_service()),
    }
}

/// A part's name, as it goes into the service's path: a word, so the page reaches no other
/// endpoint with the token.
fn part(capability: &str) -> Result<&str, Refusal> {
    if !capability.is_empty() && capability.chars().all(|c| c.is_ascii_lowercase()) {
        Ok(capability)
    } else {
        Err(Refusal { code: 400, message: format!("There's no part called \"{capability}\".") })
    }
}

/// A call off the window's thread.
async fn called(
    method: &'static str,
    path: String,
    body: Option<Value>,
) -> Result<Value, Refusal> {
    let answer = tauri::async_runtime::spawn_blocking(move || call(method, &path, body))
        .await
        .unwrap_or_else(|error| Err(Refusal { code: 500, message: error.to_string() }));
    if answer.is_ok() {
        ANSWERED.store(true, Ordering::Relaxed);
    }
    answer
}

/// How a call ended, as the log says it.
fn outcome(answer: &Result<Value, Refusal>) -> String {
    match answer {
        Ok(_) => "answered".into(),
        Err(refusal) => format!("{} {}", refusal.code, refusal.message),
    }
}

/// A call off the window's thread, its answer noted in the log when it changes.
async fn read(
    what: &'static str,
    method: &'static str,
    path: String,
    body: Option<Value>,
) -> Result<Value, Refusal> {
    let answer = called(method, path, body).await;
    noted(what, outcome(&answer));
    answer
}

#[tauri::command]
async fn setup() -> Result<Value, Refusal> {
    read("setup", "GET", "/v1/setup".into(), None).await
}

/// A switch the person sets, each time in the log with its part and which way, as it is the
/// person's own act.
#[tauri::command]
async fn set_switch(capability: String, on: bool) -> Result<Value, Refusal> {
    let path = format!("/v1/setup/{}", part(&capability)?);
    let answer = called("PUT", path, Some(json!({ "on": on }))).await;
    let way = if on { "on" } else { "off" };
    log("window", &format!("set_switch {capability} {way}: {}", outcome(&answer)));
    answer
}

/// A need's own setup control, on the person's click, through the service: for a screen grant,
/// macOS's request and that grant's pane, but for the first request of one whose request may draw
/// macOS's alert. Then the provider is told to read the grants again, and soon after, as the person
/// may switch one there.
#[tauri::command]
async fn ask(capability: String, need: Option<String>) -> Result<Value, Refusal> {
    let path = format!("/v1/setup/{}/ask", part(&capability)?);
    let body = need.map_or(json!({}), |need| json!({ "need": need }));
    let answer = read("ask", "POST", path, Some(body)).await;
    if capability == "screen" && answer.is_ok() {
        provider::grants_changed();
    }
    answer
}

/// A grant's pane of System Settings, on the person's click, opened by the service. The provider
/// is told to read the grants again, and soon after, as the person may switch one there.
#[tauri::command]
async fn open_settings(need: String) -> Result<Value, Refusal> {
    let body = Some(json!({ "need": need }));
    let answer = read("open_settings", "POST", "/v1/setup/screen/settings".into(), body).await;
    if answer.is_ok() {
        provider::grants_changed();
    }
    answer
}

/// Login Items in System Settings, on the person's click, where they allow the background item.
#[tauri::command]
fn open_login_items() {
    macos::open_login_items();
    noted("open_login_items", "asked".into());
}

#[tauri::command]
async fn connection() -> Result<Value, Refusal> {
    read("connection", "GET", "/v1/connection".into(), None).await
}

/// The computers this Mac is lent to now: those running, and those starting, as one being brought
/// back is still lent to its agent.
#[tauri::command]
async fn computers() -> Result<Value, Refusal> {
    let listed = read("computers", "GET", "/v1/computers".into(), None).await?;
    let lent = listed
        .as_array()
        .into_iter()
        .flatten()
        .filter(|one| one["state"] == "running" || one["state"] == "starting");
    Ok(Value::Array(lent.cloned().collect()))
}

#[tauri::command]
async fn acting() -> Result<Value, Refusal> {
    read("acting", "GET", "/v1/acting".into(), None).await
}

/// Whether the service has answered since the app opened.
static ANSWERED: AtomicBool = AtomicBool::new(false);

/// The provider's state while one runs. Without one: turned off where macOS doesn't allow the
/// background item, and otherwise running while the service answers, starting until it first does,
/// and starting again once it has stopped answering.
#[tauri::command]
async fn app_state() -> &'static str {
    if let Some(state) = provider::state_now() {
        return state.name();
    }
    if macos::background_item_status() == Some(2) {
        return AppState::TurnedOff.name();
    }
    let state = match read("app_state", "GET", "/v1/connection".into(), None).await {
        Ok(_) => AppState::Running,
        Err(_) => without_provider(),
    };
    state.name()
}

/// With no provider and the service not answering: starting until it first answered, and starting
/// again once it has stopped.
fn without_provider() -> AppState {
    if ANSWERED.load(Ordering::Relaxed) {
        AppState::StartingAgain
    } else {
        AppState::Starting
    }
}

/// What the menu-bar item last read, kept as the window's page keeps its readings: a read that
/// fails leaves the last answer.
struct Read {
    short: Option<bool>,
    connected: bool,
    setup_at: Option<Instant>,
    /// Whether the app runs and its service answered this time, with AgentOrg connected: when
    /// "Open AgentOrg" can open the dashboard, as the design has it.
    open: bool,
}

/// How often the menu-bar item reads the setup: every 5 s while the window is open, as its page
/// does, and once a minute while it is closed, since the setup changes only on the person's own
/// steps, and each read starts programs of the service's.
fn setup_every(window_open: bool) -> Duration {
    Duration::from_secs(if window_open { 5 } else { 60 })
}

/// The menu-bar item's state now, from the reads the window makes: the app's state, the setup,
/// read as `setup_every` says and not while starting again (as the page skips it then), and the
/// connection. Blocking, off the main thread.
fn dot_now(read: &mut Read, started: Instant, window_open: bool) -> Dot {
    let connection = call("GET", "/v1/connection", None);
    if let Ok(said) = &connection {
        ANSWERED.store(true, Ordering::Relaxed);
        read.connected = said["connected"] == true;
    }
    let app = match provider::state_now() {
        Some(state) => state,
        None if macos::background_item_status() == Some(2) => AppState::TurnedOff,
        None if connection.is_ok() => AppState::Running,
        None => without_provider(),
    };
    let due = read.setup_at.is_none_or(|at| at.elapsed() >= setup_every(window_open));
    if connection.is_ok() && app != AppState::StartingAgain && due {
        if let Ok(said) = call("GET", "/v1/setup", None) {
            (read.short, read.setup_at) = (Some(menu_bar::short(&said)), Some(Instant::now()));
        }
    }
    read.open = connection.is_ok() && app == AppState::Running && read.connected;
    menu_bar::dot(app, read.short, read.connected, started.elapsed() >= menu_bar::FIRST)
}

/// The window's height to the page's, its top edge where it is.
#[tauri::command]
fn fit(window: WebviewWindow, height: f64) -> Result<(), Refusal> {
    let top = window.outer_position()?;
    window.set_size(LogicalSize::new(WIDTH, height))?;
    window.set_position(top)?;
    noted("fit", format!("{height}"));
    Ok(())
}

/// What each call answered last, so that the log has a line only when that changes.
static LAST: Mutex<BTreeMap<&str, String>> = Mutex::new(BTreeMap::new());

fn noted(what: &'static str, outcome: String) {
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if last.get(what) != Some(&outcome) {
        log("window", &format!("{what}: {outcome}"));
        last.insert(what, outcome);
    }
}

/// The window, the label tauri.conf.json gives it.
const MAIN: &str = "main";

/// Shows the window, making it where it was closed, and the app with it: a regular app, with its
/// Dock icon and menu, in front.
fn show_window(app: &AppHandle) {
    // As every open of the app has: a background item not yet registered, or refused before, is
    // registered now.
    log("window", &macos::register_background_item().words());
    let _ = app.set_activation_policy(ActivationPolicy::Regular);
    let window = match app.get_webview_window(MAIN) {
        Some(window) => Some(window),
        None => {
            let config = app.config().app.windows.iter().find(|config| config.label == MAIN);
            let made = config.and_then(|config| {
                WebviewWindowBuilder::from_config(app, config).ok()?.visible(false).build().ok()
            });
            // The window is drawn dark, as v9 draws it, but only the window: the app's other
            // parts, its menu-bar item's menu among them, follow macOS's appearance.
            if let Some(ns_window) = made.as_ref().and_then(|window| window.ns_window().ok()) {
                macos::dark_window(ns_window);
            }
            made
        }
    };
    match window {
        Some(window) => {
            let _ = window.show();
            let _ = window.set_focus();
            log("window", "opened");
        }
        None => log("window", "couldn't be made"),
    }
}

/// The app's menu: Tauri's own, but for its Quit, which here closes the window as Cmd-Q always has,
/// and lending goes on. Stopping lending is the menu-bar item's own.
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(own)) = menu.items()?.into_iter().next() {
        for item in own.items()? {
            if let MenuItemKind::Predefined(quit) = &item {
                if quit.text()?.starts_with("Quit") {
                    own.remove(quit)?;
                }
            }
        }
        let keys = Some("CmdOrCtrl+Q");
        let quit_window = concat!("Quit ", env!("BRAND_NAME"));
        let quit = MenuItem::with_id(app, "quit-window", quit_window, true, keys)?;
        own.append(&quit)?;
    }
    Ok(menu)
}

/// The app's window and its menu-bar item. The app is an agent (LSUIElement, in its Info.plist), so
/// that what else of it macOS opens has no Dock tile; with its window shown it is a regular app,
/// with its Dock icon and menu, and with the window closed an agent again, the item staying. Opened
/// by a person, it shows the window; started by the provider after a login (`with_window` false),
/// only the item. One runs at a time. Opening it registers the app's background item, and while it
/// runs, a change of the provider's state, or of whether macOS allows the background item, is sent
/// to the page as `changed`, and the item's dot and words follow the app's state.
pub fn window(with_window: bool) {
    let state = menu_bar::state();
    if let Some(pid) = menu_bar::running(&state).filter(|&pid| pid != std::process::id() as i32) {
        return log("menu bar", &format!("already held by process {pid}"));
    }
    menu_bar::say_running(&state);
    log("window", if with_window { "started" } else { "started for the menu bar item alone" });
    let built = tauri::Builder::default()
        // Started for the item alone, it takes no one's focus as it starts.
        .activate_ignoring_other_apps(with_window)
        .menu(app_menu)
        .invoke_handler(tauri::generate_handler![
            setup,
            set_switch,
            ask,
            open_settings,
            open_login_items,
            connection,
            computers,
            acting,
            app_state,
            fit
        ])
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_window(app),
            // The dashboard, off the main thread: the launcher can take a few seconds.
            "dashboard" => {
                thread::spawn(|| match dashboard::open(&crate::places::home()) {
                    Ok(()) => {
                        log("menu bar", concat!(env!("BRAND_OPEN_LABEL"), ": the dashboard opened"))
                    }
                    Err(why) => log("menu bar", &format!("{}: {why}", env!("BRAND_OPEN_LABEL"))),
                });
            }
            "quit-window" => {
                if let Some(window) = app.get_webview_window(MAIN) {
                    let _ = window.close();
                }
            }
            "quit-lending" => {
                let state = menu_bar::state();
                let unregister = macos::unregister_background_item;
                let restore = || macos::driver_restores_windows(true);
                if menu_bar::quit_lending(unregister, restore, &state) {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let none = None::<&str>;
            let heading = MenuItem::with_id(app, "heading", env!("BRAND_NAME"), false, none)?;
            let status = MenuItem::with_id(app, "status", Dot::Waiting.words(), false, none)?;
            // As the design has it: "Open AgentOrg" opens the dashboard, only while AgentOrg is
            // connected, and the window has an entry of its own.
            let open_label = env!("BRAND_OPEN_LABEL");
            let dashboard = MenuItem::with_id(app, "dashboard", open_label, false, none)?;
            let open = MenuItem::with_id(app, "open", env!("BRAND_CONTROLS_ENTRY"), true, none)?;
            let quit_words = concat!("Quit ", env!("BRAND_NAME"), " (stops lending)");
            let quit = MenuItem::with_id(app, "quit-lending", quit_words, true, none)?;
            let menu = Menu::with_items(
                app,
                &[
                    &heading,
                    &status,
                    &PredefinedMenuItem::separator(app)?,
                    &dashboard,
                    &open,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;
            let (width, height) = (menu_bar::WIDTH, menu_bar::HEIGHT);
            let picture = move |dot: Dot, dark: bool| {
                Image::new_owned(menu_bar::icon(dot, dark), width, height)
            };
            let tray = TrayIconBuilder::with_id("menu-bar")
                .icon(picture(Dot::Waiting, macos::dark_appearance()))
                .icon_as_template(false)
                .menu(&menu)
                .show_menu_on_left_click(true)
                .build(app)?;
            // Named, as the draft's button is: its picture alone says nothing to VoiceOver or to
            // the accessibility tree.
            let _ = tray.with_inner_tray_icon(|inner| {
                if let Some(item) = inner.ns_status_item() {
                    macos::name_status_item(&item, env!("BRAND_NAME"));
                }
            });
            if with_window {
                show_window(&handle);
            }
            let started = Instant::now();
            thread::spawn(move || {
                let state = || (provider::state_now(), macos::background_item_status());
                let mut said = state();
                let mut read = Read { short: None, connected: false, setup_at: None, open: false };
                let mut shown = None;
                let mut dashboard_on = false;
                // Light or dark as the menu bar itself is drawn, read on the main thread from the
                // item; macOS's own appearance where it can't be.
                let menu_bar_dark = |tray: &tauri::tray::TrayIcon| {
                    let item = tray.with_inner_tray_icon(|inner| {
                        inner.ns_status_item().and_then(|item| macos::status_item_dark(&item))
                    });
                    item.ok().flatten().unwrap_or_else(macos::dark_appearance)
                };
                loop {
                    let now = state();
                    if now != said {
                        said = now;
                        let _ = handle.emit("changed", ());
                    }
                    let window_open = handle.get_webview_window(MAIN).is_some();
                    let dot = dot_now(&mut read, started, window_open);
                    if read.open != dashboard_on {
                        dashboard_on = read.open;
                        let _ = dashboard.set_enabled(dashboard_on);
                    }
                    let dark = menu_bar_dark(&tray);
                    if shown != Some((dot, dark)) {
                        let _ = tray.set_icon(Some(picture(dot, dark)));
                        let _ = status.set_text(dot.words());
                        if shown.is_none_or(|(was, _)| was != dot) {
                            noted("menu bar", dot.words().into());
                        }
                        shown = Some((dot, dark));
                    }
                    thread::sleep(Duration::from_secs(1));
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!());
    let mut app = match built {
        Ok(app) => app,
        Err(error) => {
            menu_bar::say_gone(&state);
            return log("window", &format!("couldn't start: {error}"));
        }
    };
    // Started for the item alone, an agent from its launch: no Dock icon or menu shows as it
    // starts. Set before it runs, so that it holds from the start.
    if !with_window {
        app.set_activation_policy(ActivationPolicy::Accessory);
    }
    app.run(move |app, event| match event {
        // The window closed: the app turns back into an agent, and the item stays.
        RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } if label == MAIN => {
            let _ = app.set_activation_policy(ActivationPolicy::Accessory);
            log("window", "closed; the menu bar item stays");
        }
        // Closing the last window ends nothing: only the item's Quit does.
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        // Opening the app while it runs, from Finder or the Dock: the window.
        RunEvent::Reopen { has_visible_windows: false, .. } => show_window(app),
        RunEvent::Exit => menu_bar::say_gone(&menu_bar::state()),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread::{self, JoinHandle};

    #[test]
    fn the_menu_bar_item_reads_the_setup_every_5_s_with_the_window_open_and_every_minute_without() {
        assert_eq!(setup_every(true), Duration::from_secs(5));
        assert_eq!(setup_every(false), Duration::from_secs(60));
    }

    /// A stand-in for the service on loopback: it answers one request, and hands back what it
    /// was sent.
    fn service_answering(status: &'static str, body: &'static str) -> (String, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let heard = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let length = head
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase().strip_prefix("content-length: ")?.trim().parse().ok()
                })
                .unwrap_or(0);
            let mut sent = vec![0; length];
            reader.read_exact(&mut sent).unwrap();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            head + &String::from_utf8(sent).unwrap()
        });
        (url, heard)
    }

    /// The record is found through HOME, which every test shares, so the tests that reach it take
    /// turns, each starting as the app does: with no record, and no answer yet.
    fn the_record() -> std::sync::MutexGuard<'static, ()> {
        static TURN: Mutex<()> = Mutex::new(());
        let turn = TURN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        crate::test_home();
        let _ = fs::remove_dir_all(data());
        ANSWERED.store(false, Ordering::Relaxed);
        turn
    }

    /// The record's address, with its control token, which the page never sees.
    fn record(url: &str) {
        fs::create_dir_all(data()).unwrap();
        let kept = json!({ "url": url, "pid": 1 }).to_string();
        fs::write(data().join("server.json"), kept).unwrap();
        fs::write(data().join("control-token"), "the-token\n").unwrap();
    }

    #[test]
    fn the_commands_read_the_service_from_its_record_with_its_token() {
        let _turn = the_record();
        use tauri::async_runtime::block_on as run;

        // No record: no service to answer, and the app is starting.
        let refused = run(setup()).unwrap_err();
        let said = (refused.code, refused.message.as_str());
        assert_eq!(said, (503, "AgentOrg's service isn't running."));
        assert_eq!(run(app_state()), "starting");

        // The record's address, with its control token, which the page never sees.
        let (url, heard) = service_answering("200 OK", r#"{"capabilities":[]}"#);
        record(&url);
        assert_eq!(run(setup()).ok(), Some(json!({ "capabilities": [] })));
        let sent = heard.join().unwrap();
        assert!(sent.starts_with("GET /v1/setup HTTP/1.1\r\n"), "{sent}");
        let token = "authorization: bearer the-token\r\n";
        assert!(sent.to_ascii_lowercase().contains(token), "{sent}");

        // A refusal comes back with the service's own words.
        let words = "Chrome isn't installed on this machine.";
        let (url, heard) = service_answering(
            "409 Conflict",
            r#"{"code":409,"message":"Chrome isn't installed on this machine."}"#,
        );
        record(&url);
        let refused = run(ask("browser".into(), Some("chrome".into()))).unwrap_err();
        assert_eq!((refused.code, refused.message.as_str()), (409, words));
        let sent = heard.join().unwrap();
        assert!(sent.starts_with("POST /v1/setup/browser/ask HTTP/1.1\r\n"), "{sent}");
        assert!(sent.ends_with(r#"{"need":"chrome"}"#), "{sent}");

        // Asking with no need names none; a switch is its own.
        for (step, first, last) in [
            (0, "POST /v1/setup/screen/ask HTTP/1.1\r\n", "{}"),
            (1, "PUT /v1/setup/terminal HTTP/1.1\r\n", r#"{"on":true}"#),
        ] {
            let (url, heard) = service_answering("200 OK", "{}");
            record(&url);
            let answered = match step {
                0 => run(ask("screen".into(), None)),
                _ => run(set_switch("terminal".into(), true)),
            };
            assert!(answered.is_ok());
            let sent = heard.join().unwrap();
            assert!(sent.starts_with(first) && sent.ends_with(last), "{sent}");
        }

        // The computers lent to now: those running, and those starting.
        let (url, heard) = service_answering(
            "200 OK",
            r#"[{"name":"Research","state":"running"},{"name":"Inbox","state":"starting"},
                {"name":"Old","state":"stopped"},{"name":"Broke","state":"failed"}]"#,
        );
        record(&url);
        let lent = run(computers()).unwrap();
        let names: Vec<&Value> = lent.as_array().unwrap().iter().map(|one| &one["name"]).collect();
        assert_eq!(names, [&json!("Research"), &json!("Inbox")]);
        assert!(heard.join().unwrap().starts_with("GET /v1/computers HTTP/1.1\r\n"));

        // A record naming an address off this Mac is no service: the token isn't sent there.
        record("http://192.0.2.1:7878");
        assert_eq!(run(setup()).unwrap_err().code, 503);

        // Each switch set is in the log, with its part and which way, the same way twice too: it
        // is the person's own act. One refused says why: the contract's one refusal of a switch is
        // a 401, for a token that isn't the service's, which comes with no words.
        let lines = || fs::read_to_string(crate::places::logs().join("AgentOrg.log"));
        let before = lines().unwrap_or_default().lines().count();
        for (on, status, body) in [
            (false, "200 OK", "{}"),
            (true, "200 OK", "{}"),
            (true, "200 OK", "{}"),
            (false, "401 Unauthorized", ""),
        ] {
            let (url, heard) = service_answering(status, body);
            record(&url);
            let _ = run(set_switch("screen".into(), on));
            heard.join().unwrap();
        }
        let said: Vec<String> = lines()
            .unwrap()
            .lines()
            .skip(before)
            .filter_map(|line| line.split_once(" window: ").map(|(_, words)| words.to_owned()))
            .filter(|words| words.starts_with("set_switch "))
            .collect();
        assert_eq!(
            said,
            [
                "set_switch screen off: answered",
                "set_switch screen on: answered",
                "set_switch screen on: answered",
                "set_switch screen off: 401 The service answered 401.",
            ]
        );

        // A part that isn't one is refused before anything is sent.
        assert_eq!(run(set_switch("../computers".into(), true)).unwrap_err().code, 400);

        // A record left by a service that has stopped, on this Mac: no service to answer, and the
        // app, which has had answers, is starting again.
        let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        record(&format!("http://{gone}"));
        assert_eq!(run(acting()).unwrap_err().code, 503);
        assert_eq!(run(app_state()), "starting again");

        let _ = fs::remove_dir_all(data());
    }

    /// The contract's operations, from the table generated from openapi.yaml and checked in: each
    /// one's method, path, inputs and the schema of its answer, with every `$ref` inlined.
    fn operations() -> Vec<Value> {
        const GENERATED: &str = include_str!("../../../contract/src/generated/operations.ts");
        let marker = "export const OPERATIONS: Operation[] = ";
        let at = GENERATED.find(marker).expect("operations.ts has OPERATIONS") + marker.len();
        // The one JSON value after it: what follows, its `;`, isn't read.
        let mut values = serde_json::Deserializer::from_str(&GENERATED[at..]).into_iter::<Value>();
        let table = values.next().expect("OPERATIONS has a value").expect("OPERATIONS is JSON");
        table.as_array().expect("OPERATIONS is a list").clone()
    }

    /// The operation with this method whose path's template matches the path, and the value of
    /// each of its path's parameters.
    fn operation_of<'a>(
        table: &'a [Value],
        method: &str,
        path: &str,
    ) -> Option<(&'a Value, Vec<(String, String)>)> {
        let sent: Vec<&str> = path.split('/').collect();
        table.iter().find_map(|operation| {
            let template: Vec<&str> = operation["path"].as_str()?.split('/').collect();
            if operation["method"] != method || template.len() != sent.len() {
                return None;
            }
            let mut taken = Vec::new();
            for (part, value) in template.iter().zip(&sent) {
                match part.strip_prefix('{').and_then(|part| part.strip_suffix('}')) {
                    Some(name) => taken.push((name.to_owned(), (*value).to_owned())),
                    None if part == value => {}
                    None => return None,
                }
            }
            Some((operation, taken))
        })
    }

    /// Whether a request, as the stand-in heard it, is one the contract has: its method and path
    /// an operation's, each path parameter a value its schema allows, and a body with each input
    /// the operation requires, only inputs it has, and each a value its schema allows.
    fn against_the_contract(table: &[Value], sent: &str) -> Result<(), String> {
        // Its head's lines end in CRLF, and its body, JSON, has none.
        let (head, body) = sent.rsplit_once("\r\n").ok_or("no request line")?;
        let mut line = head.lines().next().unwrap_or_default().split(' ');
        let (method, path) = (line.next().unwrap_or_default(), line.next().unwrap_or_default());
        let (operation, parameters) = operation_of(table, method, path)
            .ok_or_else(|| format!("{method} {path} is no operation of the contract"))?;
        let inputs = &operation["input"]["properties"];
        let allowed = |name: &str, value: &Value| match inputs[name]["enum"].as_array() {
            Some(values) if !values.contains(value) => Err(format!("{value} isn't a {name}")),
            _ => Ok(()),
        };
        for (name, value) in &parameters {
            allowed(name, &json!(value))?;
        }
        let body: Value = match body {
            "" => json!({}),
            _ if operation["hasBody"] != true => return Err(format!("{path} takes no body")),
            body => serde_json::from_str(body).map_err(|_| format!("{body} isn't JSON"))?,
        };
        let body = body.as_object().ok_or("the body isn't an object")?;
        let in_path = operation["pathParameters"].as_array().cloned().unwrap_or_default();
        for name in operation["input"]["required"].as_array().into_iter().flatten() {
            let name = name.as_str().unwrap_or_default();
            if !in_path.contains(&json!(name)) && !body.contains_key(name) {
                return Err(format!("the body has no {name}"));
            }
        }
        for (name, value) in body {
            if inputs.get(name).is_none() || in_path.contains(&json!(name)) {
                return Err(format!("{name} is no input of {path}"));
            }
            allowed(name, value)?;
        }
        Ok(())
    }

    /// A field of a schema, by its path of property names, `[]` standing for a list's item.
    fn field<'a>(schema: &'a Value, path: &[&str]) -> &'a Value {
        path.iter().fold(schema, |at, &step| match step {
            "[]" => &at["items"],
            name => &at["properties"][name],
        })
    }

    #[test]
    fn what_the_app_sends_and_reads_is_the_contracts() {
        let _turn = the_record();
        use tauri::async_runtime::block_on as run;
        let table = operations();

        // Each command that reaches the service, with what the page sends it, through the
        // stand-in: what it heard is an operation of the contract's, as the contract has it.
        let commands: Vec<(&str, &'static str, Box<dyn Fn()>)> = vec![
            ("setup", "{}", Box::new(|| _ = run(setup()))),
            ("set_switch", "{}", Box::new(|| _ = run(set_switch("screen".into(), true)))),
            ("ask", "{}", Box::new(|| _ = run(ask("browser".into(), Some("chrome".into()))))),
            ("ask with no need", "{}", Box::new(|| _ = run(ask("screen".into(), None)))),
            ("open_settings", "{}", Box::new(|| _ = run(open_settings("accessibility".into())))),
            ("connection", "{}", Box::new(|| _ = run(connection()))),
            ("computers", "[]", Box::new(|| _ = run(computers()))),
            ("acting", "[]", Box::new(|| _ = run(acting()))),
            ("app_state", "{}", Box::new(|| _ = run(app_state()))),
        ];
        for (command, answer, send) in commands {
            let (url, heard) = service_answering("200 OK", answer);
            record(&url);
            send();
            let sent = heard.join().unwrap();
            if let Err(why) = against_the_contract(&table, &sent) {
                panic!("{command}: {why}\n{sent}");
            }
        }

        // The check refuses what isn't the contract's: a path it hasn't, a part it hasn't, a body
        // without an input it requires, or with one it hasn't.
        for wrong in [
            "POST /v1/setup/screen/setting HTTP/1.1\r\n{\"need\":\"accessibility\"}",
            "PUT /v1/setup/display HTTP/1.1\r\n{\"on\":true}",
            "PUT /v1/setup/screen HTTP/1.1\r\n{}",
            "POST /v1/setup/screen/ask HTTP/1.1\r\n{\"needs\":\"accessibility\"}",
        ] {
            assert!(against_the_contract(&table, wrong).is_err(), "{wrong}");
        }

        // What the app reads of the answers is in their schemas: the connection's `connected`; each
        // part's `capability`, `on` and `ready`, which the menu-bar item reads (menu_bar::short);
        // and each computer's `state`, which says which are lent to now.
        let output = |method: &str, path: &str| {
            &operation_of(&table, method, path).expect("an operation the app calls").0["output"]
        };
        assert_eq!(field(output("GET", "/v1/connection"), &["connected"])["type"], "boolean");
        let part = |name| field(output("GET", "/v1/setup"), &["capabilities", "[]", name]);
        for name in ["on", "ready"] {
            assert_eq!(part(name)["type"], "boolean", "{name}");
        }
        let state = field(output("GET", "/v1/computers"), &["[]", "state"]);
        let read = [(part("capability"), ["screen", "browser"]), (state, ["running", "starting"])];
        for (values, read) in read {
            let values = values["enum"].as_array().expect("its values");
            for value in read {
                assert!(values.contains(&json!(value)), "{value}");
            }
        }

        let _ = fs::remove_dir_all(data());
    }

    #[test]
    fn the_token_goes_only_to_this_mac() {
        for here_ in ["http://127.0.0.1:7878", "http://localhost:7878", "http://[::1]:7878"] {
            assert!(here(here_), "{here_}");
        }
        for elsewhere in [
            "http://192.0.2.1:7878",
            "https://127.0.0.1:7878",
            "http://localhost.example.com:7878",
            "http://127.0.0.1@example.com/",
            "http://127.0.0.1:7878@example.com/",
            "http://localhost:1@example.com:7878",
            "http://example.com/127.0.0.1:7878",
            "",
        ] {
            assert!(!here(elsewhere), "{elsewhere}");
        }
    }

    #[test]
    fn a_part_is_a_word() {
        assert_eq!(part("screen").ok(), Some("screen"));
        for refused in ["", "../computers", "screen/ask", "Screen"] {
            assert_eq!(part(refused).unwrap_err().code, 400, "{refused}");
        }
    }
}
