//! Tantalar for macOS and Windows: an icon in the menu bar or the taskbar that
//! runs the server from this package. The interface is the usual web page in the
//! browser. packaging/launch.mjs does the work and reports each step as one
//! "@tantalar {json}" line. Closing its input stops the server.
//!
//! "Update now" in the web page: the server downloads and checks the new version,
//! then it sends {"status":"update"}. This app stops the server, replaces itself
//! and starts the new version. See apps/server/src/update-installer.ts.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use auto_launch::{AutoLaunch, AutoLaunchBuilder, WindowsEnableMode};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering::SeqCst},
        Mutex,
    },
    thread::{sleep, spawn},
    time::{Duration, Instant},
};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};
use tauri_plugin_opener::OpenerExt;

const WIDTH: f64 = 460.0;
const ICON: &str = "tantalar";
/// The start at login passes this, so that no window and no browser opens.
const BACKGROUND: &str = "--background";
const MAX_LOG_BYTES: u64 = 10_000_000;
/// The server saves its work first. After this time the app stops it.
const PATIENCE: Duration = Duration::from_secs(40);

struct Tantalar {
    home: PathBuf,
    server: Mutex<Option<Child>>,
    /// The last step from the launcher, for example {"status":"ready","url":"http://localhost:8790"}.
    step: Mutex<Value>,
    /// The user waits for Tantalar: show the progress, then open the browser.
    waiting: AtomicBool,
    quitting: AtomicBool,
    /// An update runs. A second request does nothing.
    updating: AtomicBool,
    /// The new version is ready, and the server stops for the exchange.
    exchange: AtomicBool,
    log: Mutex<()>,
    line: MenuItem<Wry>,
}

impl Tantalar {
    fn log_file(&self) -> PathBuf {
        self.home.join("logs").join("tantalar.log")
    }

    fn write_log(&self, text: &str) {
        let _one_writer = self.log.lock().unwrap();
        let path = self.log_file();
        if fs::metadata(&path).is_ok_and(|file| file.len() > MAX_LOG_BYTES) {
            let _ = fs::rename(&path, path.with_file_name("tantalar.previous.log"));
        }
        if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(file, "{text}");
        }
    }

    fn address(&self) -> Option<String> {
        let step = self.step.lock().unwrap();
        (step["status"] == "ready").then(|| step["url"].as_str().unwrap_or_default().to_owned())
    }

    /// Stop the server and do not start it again.
    fn quit_server(&self, patience: Duration) {
        self.quitting.store(true, SeqCst);
        self.stop_server(patience);
    }

    /// The server saves its work and stops when its input closes.
    fn stop_server(&self, patience: Duration) {
        let started = Instant::now();
        if let Some(server) = self.server.lock().unwrap().as_mut() {
            drop(server.stdin.take());
        }
        while self.server.lock().unwrap().is_some() {
            if started.elapsed() > patience {
                if let Some(server) = self.server.lock().unwrap().as_mut() {
                    let _ = server.kill();
                }
                return;
            }
            sleep(Duration::from_millis(100));
        }
    }
}

/// The same folders as in packaging/launch.mjs.
fn home_folder(app: &AppHandle) -> PathBuf {
    if let Some(home) = env::var_os("TANTALAR_HOME") {
        return home.into();
    }
    let paths = app.path();
    if cfg!(windows) {
        paths.local_data_dir().expect("a user folder").join("Tantalar Server")
    } else {
        paths.data_dir().expect("a user folder").join("Tantalar")
    }
}

fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main").or_else(|| {
        WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
            .title("Tantalar")
            .inner_size(WIDTH, 264.0)
            .resizable(false)
            .maximizable(false)
            .background_color(tauri::window::Color(16, 18, 26, 255))
            .center()
            .build()
            .ok()
    })
}

fn show_window(app: &AppHandle) {
    if let Some(window) = window(app) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// The user opened Tantalar: from the menu, the icon, or by starting the app again.
fn open(app: &AppHandle) {
    let tantalar = app.state::<Tantalar>();
    match tantalar.address() {
        Some(address) => {
            let _ = app.opener().open_url(address, None::<&str>);
        }
        None => {
            tantalar.waiting.store(true, SeqCst);
            // Windows cannot make a window inside a menu or tray event.
            let app = app.clone();
            spawn(move || show_window(&app));
        }
    }
}

fn report(app: &AppHandle, step: Value) {
    let tantalar = app.state::<Tantalar>();
    let status = step["status"].as_str().unwrap_or_default().to_owned();
    // For example "FFmpeg could not be installed". Tantalar works without it and tries again.
    if status == "warning" {
        return tantalar.write_log(step["message"].as_str().unwrap_or_default());
    }
    let line = match status.as_str() {
        "ready" => format!("Running at {}", step["url"].as_str().unwrap_or_default()),
        "error" => "Stopped".into(),
        _ => "Starting".into(),
    };
    let _ = tantalar.line.set_text(line);
    if let Some(message) = step["message"].as_str() {
        tantalar.write_log(message);
    }
    *tantalar.step.lock().unwrap() = step.clone();
    if status == "ready" {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.close();
        }
        if tantalar.waiting.swap(false, SeqCst) {
            open(app);
        }
    } else {
        if status == "error" || tantalar.waiting.load(SeqCst) {
            if app.get_webview_window("main").is_none() {
                show_window(app);
            }
        }
        if let Some(window) = app.get_webview_window("main") {
            // The way back after an update needs five lines.
            if status == "error" && step["message"].as_str().is_some_and(|message| message.len() > 120) {
                let _ = window.set_size(tauri::LogicalSize::new(WIDTH, 330.0));
            }
            let _ = window.eval(format!("window.show?.({step})"));
        }
    }
}

/// Run the server until it stops. Returns true when it must not start again.
fn run_server(app: &AppHandle) -> bool {
    let tantalar = app.state::<Tantalar>();
    // Windows gives the long form (\\?\C:\...), which Node.js cannot start.
    let folder = dunce::simplified(&app.path().resource_dir().expect("the app folder")).join("server");
    let node = folder.join("runtime").join(if cfg!(windows) { "node.exe" } else { "node" });
    let mut command = Command::new(node);
    command
        .arg(folder.join("packaging").join("launch.mjs"))
        .env("TANTALAR_APP", "1")
        .env("TANTALAR_HOME", &tantalar.home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let (output, errors) = {
        let mut server = tantalar.server.lock().unwrap();
        if tantalar.quitting.load(SeqCst) {
            return true;
        }
        match command.spawn() {
            Ok(mut child) => {
                let pipes = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
                *server = Some(child);
                pipes
            }
            Err(error) => {
                drop(server);
                report(app, json!({ "status": "error", "message": format!("Tantalar could not start its server: {error}. Install Tantalar again.") }));
                return true;
            }
        }
    };
    let writer = app.clone();
    let errors = spawn(move || lines(errors, |line| writer.state::<Tantalar>().write_log(line)));
    let mut finished = false;
    lines(output, |line| match line.strip_prefix("@tantalar ").map(serde_json::from_str::<Value>) {
        Some(Ok(step)) if step["status"] == "update" => prepare_update(app),
        Some(Ok(step)) => {
            // An error has a message for the user. "external" is a Tantalar that this app did not start.
            finished = finished || step["status"] == "error" || step["external"] == true;
            report(app, step);
        }
        _ => tantalar.write_log(line),
    });
    let _ = errors.join();
    loop {
        let mut server = tantalar.server.lock().unwrap();
        if server.as_mut().is_none_or(|child| !matches!(child.try_wait(), Ok(None))) {
            *server = None;
            return finished;
        }
        drop(server);
        sleep(Duration::from_millis(50));
    }
}

fn lines(source: impl Read, mut each: impl FnMut(&str)) {
    let mut source = BufReader::new(source);
    let mut line = Vec::new();
    while source.read_until(b'\n', &mut line).is_ok_and(|count| count > 0) {
        each(String::from_utf8_lossy(&line).trim_end());
        line.clear();
    }
}

/// Keep the server running. After three quick stops in a row, tell the user.
fn keep_running(app: AppHandle) {
    spawn(move || {
        let tantalar = app.state::<Tantalar>();
        update::clean();
        let mut quick_stops = 0;
        loop {
            let started = Instant::now();
            if run_server(&app) || tantalar.quitting.load(SeqCst) {
                return;
            }
            if tantalar.exchange.swap(false, SeqCst) {
                match update::exchange(&app) {
                    Ok(()) => return app.exit(0),
                    Err(reason) => update_failed(&app, &reason, ""),
                }
                report(&app, json!({ "status": "starting" }));
                continue;
            }
            quick_stops = if started.elapsed() > Duration::from_secs(120) { 1 } else { quick_stops + 1 };
            tantalar.write_log("The server stopped unexpectedly");
            if quick_stops == 3 {
                return report(&app, json!({ "status": "error", "message": "The server stopped three times. The log shows why." }));
            }
            report(&app, json!({ "status": "starting" }));
            sleep(Duration::from_secs(2));
        }
    });
}

/// The server has a new version. The old one runs until the new one is ready.
fn prepare_update(app: &AppHandle) {
    if app.state::<Tantalar>().updating.swap(true, SeqCst) {
        return;
    }
    let app = app.clone();
    spawn(move || {
        let tantalar = app.state::<Tantalar>();
        let _ = tantalar.line.set_text("Updating");
        match update::prepare(&tantalar.home) {
            Ok(()) => {
                tantalar.write_log("Stopping for the update");
                *tantalar.step.lock().unwrap() = json!({ "status": "update" });
                // The thread in keep_running continues with the exchange.
                tantalar.exchange.store(true, SeqCst);
                tantalar.stop_server(PATIENCE);
            }
            Err(reason) => {
                let message = "The new version could not be prepared. Nothing was changed. The log in the Tantalar menu shows why.";
                update_failed(&app, message, &reason);
                if let Some(address) = tantalar.address() {
                    let _ = tantalar.line.set_text(format!("Running at {address}"));
                }
            }
        }
    });
}

/// The old version continues. The server reads the reason and shows it on its page.
fn update_failed(app: &AppHandle, message: &str, detail: &str) {
    let tantalar = app.state::<Tantalar>();
    tantalar.write_log(&format!("The update did not install. {message} {detail}"));
    let file = tantalar.home.join("updates").join("error.txt");
    let _ = fs::write(file.with_extension("new"), message).and_then(|_| fs::rename(file.with_extension("new"), &file));
    tantalar.updating.store(false, SeqCst);
}

/// "--background" for the new version, unless the user waits for Tantalar. The
/// page that is open in the browser loads again by itself.
fn next_start(app: &AppHandle) -> Vec<&'static str> {
    if app.state::<Tantalar>().waiting.load(SeqCst) { vec![] } else { vec![BACKGROUND] }
}

#[cfg(not(target_os = "macos"))]
mod update {
    use super::*;

    pub fn clean() {}

    /// The installer does all the work, so there is nothing to prepare.
    pub fn prepare(_: &Path) -> Result<(), String> {
        Ok(())
    }

    /// The installer first ends this app (windows/hooks.nsh), and "/R" starts the
    /// new one. So this function returns only when the installer could not start its work.
    pub fn exchange(app: &AppHandle) -> Result<(), String> {
        let installer = app.state::<Tantalar>().home.join("updates").join("Tantalar-windows.exe");
        let mut command = Command::new(installer);
        command.args(["/S", "/R"]);
        for argument in next_start(app) {
            command.args(["/ARGS", argument]);
        }
        // Windows keeps the icon of a program that another one ends.
        let icon = app.tray_by_id(ICON);
        let _ = icon.as_ref().map(|icon| icon.set_visible(false));
        let result = command.status();
        let _ = icon.as_ref().map(|icon| icon.set_visible(true));
        Err(match result {
            Ok(status) => format!("The Tantalar installer stopped ({status}). Try again, or install the update by hand."),
            Err(error) => format!("Windows did not start the Tantalar installer: {error}"),
        })
    }
}

#[cfg(target_os = "macos")]
mod update {
    use super::*;
    use std::{ffi::OsStr, os::unix::process::CommandExt};

    /// Tantalar.app, and a work folder next to it: an exchange on one disk is a rename.
    fn places() -> Result<(PathBuf, PathBuf), String> {
        let program = env::current_exe().and_then(|path| path.canonicalize()).map_err(|error| error.to_string())?;
        // Tantalar.app/Contents/MacOS/Tantalar
        let bundle = program.ancestors().nth(3).filter(|path| path.extension().is_some_and(|end| end == "app"));
        let bundle = bundle.ok_or("Tantalar does not run from its app.")?;
        Ok((bundle.to_owned(), bundle.with_file_name(".tantalar-update")))
    }

    fn run(program: &str, arguments: &[&dyn AsRef<OsStr>]) -> Result<(), String> {
        let output = Command::new(program).args(arguments.iter().map(|argument| argument.as_ref())).output();
        match output {
            Ok(output) if output.status.success() => Ok(()),
            Ok(output) => Err(format!("{program}: {}", String::from_utf8_lossy(&output.stderr).trim())),
            Err(error) => Err(format!("{program}: {error}")),
        }
    }

    /// Remove the version before this one, or what a stopped update left.
    pub fn clean() {
        if let Ok((_, work)) = places() {
            if work.exists() {
                let _ = run("/usr/bin/hdiutil", &[&"detach", &"-quiet", &"-force", &work.join("disk")]);
                let _ = fs::remove_dir_all(work);
            }
        }
    }

    /// Copy the new app next to this one and check it. Nothing changes yet.
    pub fn prepare(home: &Path) -> Result<(), String> {
        let (_, work) = places()?;
        clean();
        let disk = work.join("disk");
        let new = work.join("Tantalar.app");
        let copy = || {
            fs::create_dir_all(&disk).map_err(|error| format!("Tantalar cannot write next to its app: {error}"))?;
            let download = home.join("updates").join("Tantalar-mac.dmg");
            run("/usr/bin/hdiutil", &[&"attach", &"-quiet", &"-nobrowse", &"-readonly", &"-noautoopen", &"-mountpoint", &disk, &download])?;
            let copied = run("/usr/bin/ditto", &[&disk.join("Tantalar.app"), &new]);
            let _ = run("/usr/bin/hdiutil", &[&"detach", &"-quiet", &"-force", &disk]);
            copied?;
            run("/usr/bin/codesign", &[&"--verify", &"--deep", &"--strict", &new])
        };
        copy().inspect_err(|_| clean())
    }

    /// Exchange the apps. The new one opens when this process is gone, because
    /// only one Tantalar can run. It then deletes the old one.
    pub fn exchange(app: &AppHandle) -> Result<(), String> {
        let (bundle, work) = places()?;
        let (new, old) = (work.join("Tantalar.app"), work.join("old"));
        let refused = |error: std::io::Error| format!("macOS did not let Tantalar replace its app: {error}");
        let result = fs::rename(&bundle, &old).and_then(|_| fs::rename(&new, &bundle)).and_then(|_| {
            Command::new("/bin/sh")
                .args(["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; app=\"$2\"; shift 2; exec open \"$app\" --args \"$@\"", "sh"])
                .arg(std::process::id().to_string())
                .arg(&bundle)
                .args(next_start(app))
                // After a start at sign-in, macOS ends each process in the group of this app.
                .process_group(0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .inspect_err(|_| {
                    let _ = fs::rename(&bundle, &new);
                })
        });
        if let Err(error) = result {
            let _ = fs::rename(&old, &bundle);
            // Never delete the only copy of the old app.
            if !old.exists() {
                clean();
            }
            return Err(refused(error));
        }
        Ok(())
    }
}

/// The window asks for the last step when its page is ready.
#[tauri::command]
fn step(app: AppHandle) -> Value {
    app.state::<Tantalar>().step.lock().unwrap().clone()
}

#[tauri::command]
fn open_log(app: AppHandle) {
    let _ = app.opener().open_path(app.state::<Tantalar>().log_file().to_string_lossy(), None::<&str>);
}

#[tauri::command]
fn try_again(app: AppHandle) {
    app.state::<Tantalar>().waiting.store(true, SeqCst);
    report(&app, json!({ "status": "starting" }));
    keep_running(app);
}

/// The start at sign-in, for this user only. By default an administrator on
/// Windows would set it for each user, and the uninstaller would not find it.
fn autostart() -> Option<AutoLaunch> {
    let program = env::current_exe().and_then(|path| path.canonicalize()).ok()?;
    AutoLaunchBuilder::new()
        .set_app_name("Tantalar")
        .set_app_path(&dunce::simplified(&program).to_string_lossy())
        .set_args(&[BACKGROUND])
        .set_windows_enable_mode(WindowsEnableMode::CurrentUser)
        .build()
        .ok()
}

fn starts_at_sign_in() -> bool {
    autostart().is_some_and(|entry| entry.is_enabled().unwrap_or(false))
}

fn setup(app: &AppHandle) -> tauri::Result<()> {
    let home = home_folder(app);
    let first_start = !home.join("config").join("tantalar.yaml").exists();
    fs::create_dir_all(home.join("logs"))?;
    if first_start {
        let _ = autostart().map(|entry| entry.enable());
    }

    let line = MenuItem::with_id(app, "line", "Starting", false, None::<&str>)?;
    let login = CheckMenuItem::with_id(app, "login", "Start when I sign in", true, starts_at_sign_in(), None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "Open Tantalar", true, None::<&str>)?,
            &line,
            &PredefinedMenuItem::separator(app)?,
            &login,
            &MenuItem::with_id(app, "log", "Open log", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit Tantalar", true, None::<&str>)?,
        ],
    )?;
    let icon: &[u8] = if cfg!(target_os = "macos") { include_bytes!("../icons/menu-bar.png") } else { include_bytes!("../icons/tray.png") };
    let tray = TrayIconBuilder::with_id(ICON)
        .icon(Image::from_bytes(icon)?)
        .icon_as_template(true)
        .tooltip("Tantalar")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => open(app),
            "log" => open_log(app.clone()),
            "login" => {
                let _ = autostart().map(|entry| if starts_at_sign_in() { entry.disable() } else { entry.enable() });
                let _ = login.set_checked(starts_at_sign_in());
            }
            "quit" => {
                let app = app.clone();
                let _ = app.state::<Tantalar>().line.set_text("Stopping");
                spawn(move || {
                    app.state::<Tantalar>().quit_server(PATIENCE);
                    app.exit(0);
                });
            }
            _ => {}
        });
    // On Windows a click on the icon opens the program, and a right click opens the menu.
    #[cfg(windows)]
    let tray = tray.show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
        use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
            open(tray.app_handle());
        }
    });
    tray.build(app)?;

    app.manage(Tantalar {
        home,
        server: Mutex::new(None),
        step: Mutex::new(json!({ "status": "starting" })),
        waiting: AtomicBool::new(!env::args().any(|argument| argument == BACKGROUND)),
        quitting: AtomicBool::new(false),
        updating: AtomicBool::new(false),
        exchange: AtomicBool::new(false),
        log: Mutex::new(()),
        line,
    });
    keep_running(app.clone());
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // First: a second start only opens the one that already runs.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| open(app)))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![step, open_log, try_again])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            Ok(setup(app.handle())?)
        })
        .build(tauri::generate_context!())
        .expect("Tantalar could not start")
        .run(|app, event| match event {
            // Closing the progress window does not stop the server.
            RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            // The computer shuts down, or the user signs out.
            RunEvent::Exit => app.state::<Tantalar>().quit_server(Duration::from_secs(10)),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => open(app),
            _ => {}
        });
}
