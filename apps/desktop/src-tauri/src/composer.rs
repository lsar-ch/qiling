//! Independent, activatable interaction window. Widget remains the only business owner.
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Input,
    Menu,
}

/// Compact input bar: one-line field + send button + light shadow padding.
const INPUT_PANEL_LOGICAL: [f64; 2] = [360.0, 56.0];
/// Right-click menu card: fixed width; height adapts to its content within these bounds.
/// The frontend reports its measured content height via `composer_menu_height`;
/// `follow()` clamps it to [MIN, MAX] so the panel never clips or grows unbounded.
const MENU_PANEL_LOGICAL: [f64; 2] = [260.0, 420.0];
const MENU_MIN_HEIGHT: f64 = 300.0;
const MENU_MAX_HEIGHT: f64 = MENU_PANEL_LOGICAL[1];

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct View {
    pub visible: bool,
    pub open_token: u64,
    pub mode: Mode,
    pub connected: bool,
    pub busy: bool,
    pub auto_hide: bool,
    pub scale: f64,
    pub review: bool,
    pub review_enabled: bool,
    pub session: String,
    pub version: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub request_id: String,
    pub action: String,
    pub text: Option<String>,
    pub value: Option<f64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ack {
    pub request_id: String,
    pub accepted: bool,
    pub clear_draft: bool,
}
#[derive(Default)]
struct Broker {
    view: View,
    epoch: u64,
    last_sequence: u64,
    closed_token: u64,
    acks: BTreeMap<u64, Ack>,
    requests: BTreeMap<u64, Request>,
    claimed: BTreeSet<u64>,
}
impl Broker {
    fn new_session(&mut self) {
        self.epoch += 1;
        self.last_sequence = 0;
        self.acks.clear();
        self.requests.clear();
        self.claimed.clear();
        self.view.session = format!(
            "{}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
            self.epoch
        );
        self.view.version += 1;
    }
    fn sequence(&self, id: &str) -> Result<u64, String> {
        if id.len() > 160 {
            return Err("Invalid request ID".into());
        }
        let (session, seq) = id.rsplit_once(':').ok_or("Invalid request ID")?;
        let seq = seq.parse::<u64>().map_err(|_| "Invalid request sequence")?;
        if session != self.view.session || seq == 0 {
            return Err("Expired composer session".into());
        }
        Ok(seq)
    }
    fn accept(&mut self, request: &Request) -> Result<(bool, Option<Ack>), String> {
        let seq = self.sequence(&request.request_id)?;
        if seq <= self.last_sequence {
            return Ok((
                self.requests.contains_key(&seq) && !self.claimed.contains(&seq),
                self.acks.get(&seq).cloned(),
            ));
        }
        if !self.view.visible {
            return Err("Interaction window is closed".into());
        }
        match request.action.as_str() {
            "submit"
                if self.view.mode == Mode::Input
                    && request
                        .text
                        .as_ref()
                        .is_some_and(|s| !s.trim().is_empty() && s.len() <= 16000) => {}
            "close" | "input" | "main" | "autoHide" | "review" | "quit" => {}
            "scale"
                if request
                    .value
                    .is_some_and(|n| n.is_finite() && (0.75..=2.0).contains(&n)) => {}
            _ => return Err("Invalid composer action or payload".into()),
        }
        if self.requests.len() >= 128 {
            return Err("Too many unacknowledged interaction requests".into());
        }
        self.last_sequence = seq;
        self.requests.insert(seq, request.clone());
        Ok((true, None))
    }
    fn claim(&mut self, id: &str) -> Result<Option<Request>, String> {
        let seq = self.sequence(id)?;
        if self.claimed.contains(&seq) {
            return Ok(None);
        }
        let request = self.requests.get(&seq).cloned();
        if request.is_some() {
            self.claimed.insert(seq);
        }
        Ok(request)
    }
    fn acknowledge(&mut self, ack: Ack) -> Result<(), String> {
        let seq = self.sequence(&ack.request_id)?;
        if seq > self.last_sequence {
            return Err("Unknown request".into());
        }
        self.requests.remove(&seq);
        self.claimed.remove(&seq);
        self.acks.insert(seq, ack);
        while self.acks.len() > 128 {
            self.acks.pop_first();
        }
        Ok(())
    }
}
pub struct Runtime {
    broker: Mutex<Broker>,
    ready: AtomicBool,
    /// Measured menu content height in logical pixels; 0 means "use default".
    menu_height: AtomicU32,
    #[cfg(target_os = "windows")]
    tool_frame_dirty: AtomicBool,
    dirty: AtomicBool,
    queued: Arc<AtomicBool>,
}
impl Default for Runtime {
    fn default() -> Self {
        Self {
            broker: Mutex::new(Broker::default()),
            ready: AtomicBool::new(false),
            menu_height: AtomicU32::new(0),
            #[cfg(target_os = "windows")]
            tool_frame_dirty: AtomicBool::new(false),
            dirty: AtomicBool::new(false),
            queued: Arc::new(AtomicBool::new(false)),
        }
    }
}
fn may_open(token: u64, closed_token: u64) -> bool {
    token > closed_token
}

fn caller(window: &WebviewWindow, label: &str) -> Result<(), String> {
    if window.label() == label {
        Ok(())
    } else {
        Err("Composer command caller denied".into())
    }
}
#[cfg(target_os = "windows")]
pub fn is_ready(app: &AppHandle) -> bool {
    app.try_state::<Runtime>()
        .is_some_and(|s| s.ready.load(Ordering::SeqCst))
        && app.get_webview_window("composer").is_some()
}
pub fn interaction_open(app: &AppHandle) -> bool {
    app.try_state::<Runtime>()
        .and_then(|s| s.broker.lock().ok().map(|b| b.view.visible))
        .unwrap_or(false)
}
pub fn request_anchor(app: &AppHandle) {
    if let Some(state) = app.try_state::<Runtime>() {
        state.dirty.store(true, Ordering::SeqCst);
    }
}
pub fn init(app: &AppHandle) -> Result<(), String> {
    app.manage(Runtime::default());
    let builder = WebviewWindowBuilder::new(app, "composer", WebviewUrl::App("index.html".into()))
        .title("栖灵交互")
        .inner_size(INPUT_PANEL_LOGICAL[0], INPUT_PANEL_LOGICAL[1])
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .visible(false)
        .focused(false)
        .focusable(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .accept_first_mouse(true);
    // Independent top-level webview: visually transparent so only the compact
    // input bar shows; not parented to the pet, and not a click-through placeholder.
    let panel = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    configure_spaces(&panel)?;
    #[cfg(not(target_os = "macos"))]
    let _ = panel;
    let app = app.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(30));
        let Some(state) = app.try_state::<Runtime>() else {
            continue;
        };
        if !state.dirty.swap(false, Ordering::SeqCst) {
            continue;
        }
        if state.queued.swap(true, Ordering::SeqCst) {
            state.dirty.store(true, Ordering::SeqCst);
            continue;
        }
        let done = state.queued.clone();
        let ui_app = app.clone();
        if app
            .run_on_main_thread(move || {
                struct Release(Arc<AtomicBool>);
                impl Drop for Release {
                    fn drop(&mut self) {
                        self.0.store(false, Ordering::SeqCst);
                    }
                }
                let _release = Release(done);
                if let Err(error) = follow(&ui_app) {
                    eprintln!("Composer anchor: {error}");
                }
            })
            .is_err()
        {
            state.queued.store(false, Ordering::SeqCst);
            state.dirty.store(true, Ordering::SeqCst);
        }
    });
    Ok(())
}
/// Physical screen geometry, independently clamped to the monitor work area, including negative origins.
/// Default placement is just below the pet (or its content box). The panel flips
/// above only when the remaining work-area space under the pet cannot fit the
/// panel plus gap — for example when the pet is against the screen's bottom edge.
fn anchor(pet: [i64; 4], panel: [i64; 2], work: [i64; 4], gap: i64) -> [i32; 2] {
    let x = pet[0] + pet[2] / 2 - panel[0] / 2;
    let below = pet[1] + pet[3] + gap;
    let y = if below + panel[1] <= work[1] + work[3] - gap {
        below
    } else {
        pet[1] - panel[1] - gap
    };
    [
        x.clamp(
            work[0] + gap,
            (work[0] + work[2] - panel[0] - gap).max(work[0] + gap),
        ) as i32,
        y.clamp(
            work[1] + gap,
            (work[1] + work[3] - panel[1] - gap).max(work[1] + gap),
        ) as i32,
    ]
}
#[cfg(any(target_os = "macos", test))]
fn cocoa_panel_position(point: [i32; 2], monitor_scale: f64, panel_scale: f64) -> [i32; 2] {
    // Tao's macOS physical position is global logical origin multiplied by THAT window's current scale.
    point.map(|v| (v as f64 / monitor_scale * panel_scale).round() as i32)
}

fn follow(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Runtime>();
    let view = state
        .broker
        .lock()
        .map_err(|_| "Composer mutex poisoned")?
        .view
        .clone();
    if !view.visible {
        return Ok(());
    }
    let pet = app
        .get_webview_window("widget")
        .ok_or("Widget unavailable")?;
    let panel = app
        .get_webview_window("composer")
        .ok_or("Composer unavailable")?;
    let monitor = pet
        .current_monitor()
        .map_err(|e| e.to_string())?
        .or_else(|| pet.primary_monitor().ok().flatten())
        .ok_or("Monitor unavailable")?;
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return Err("Invalid composer monitor DPI".into());
    }
    let logical = if view.mode == Mode::Menu {
        let reported = state.menu_height.load(Ordering::SeqCst) as f64;
        let height = if reported > 0.0 {
            reported.clamp(MENU_MIN_HEIGHT, MENU_MAX_HEIGHT)
        } else {
            MENU_PANEL_LOGICAL[1]
        };
        [MENU_PANEL_LOGICAL[0], height]
    } else {
        INPUT_PANEL_LOGICAL
    };
    let gap = (8.0 * scale).round().max(1.0) as i64;
    let width =
        ((logical[0] * scale).round() as i64).min((work.size.width as i64 - gap * 2).max(1));
    let height =
        ((logical[1] * scale).round() as i64).min((work.size.height as i64 - gap * 2).max(1));
    let position = pet.inner_position().map_err(|e| e.to_string())?;
    let size = pet.inner_size().map_err(|e| e.to_string())?;
    let pet_scale = pet.scale_factor().map_err(|e| e.to_string())?;
    if !pet_scale.is_finite() || pet_scale <= 0.0 {
        return Err("Invalid pet DPI".into());
    }
    let content = app
        .try_state::<crate::widget::WidgetRuntimeState>()
        .and_then(|s| s.content_geometry());
    let box_ = if let Some(content) = content {
        [
            position.x as i64 + (content.rect.x * pet_scale).round() as i64,
            position.y as i64 + (content.rect.y * pet_scale).round() as i64,
            (content.rect.width * pet_scale).round().max(1.0) as i64,
            (content.rect.height * pet_scale).round().max(1.0) as i64,
        ]
    } else {
        [
            position.x as i64,
            position.y as i64,
            size.width as i64,
            size.height as i64,
        ]
    };
    #[cfg(target_os = "macos")]
    let box_ = box_.map(|value| (value as f64 / pet_scale * scale).round() as i64);
    let target = anchor(
        box_,
        [width, height],
        [
            work.position.x as i64,
            work.position.y as i64,
            work.size.width as i64,
            work.size.height as i64,
        ],
        gap,
    );
    #[cfg(target_os = "macos")]
    let target = {
        let own_scale = panel.scale_factor().map_err(|e| e.to_string())?;
        if !own_scale.is_finite() || own_scale <= 0.0 {
            return Err("Invalid interaction window DPI".into());
        }
        let current = panel.inner_size().map_err(|e| e.to_string())?;
        let logical_width = width as f64 / scale;
        let logical_height = height as f64 / scale;
        if (current.width as f64 / own_scale - logical_width).abs() > 0.5
            || (current.height as f64 / own_scale - logical_height).abs() > 0.5
        {
            panel
                .set_size(tauri::LogicalSize::new(logical_width, logical_height))
                .map_err(|e| e.to_string())?;
        }
        cocoa_panel_position(target, scale, own_scale)
    };
    #[cfg(not(target_os = "macos"))]
    {
        let wanted = tauri::PhysicalSize::new(width as u32, height as u32);
        if panel.inner_size().map_err(|e| e.to_string())? != wanted {
            panel.set_size(wanted).map_err(|e| e.to_string())?;
        }
    }
    let wanted = PhysicalPosition::new(target[0], target[1]);
    if panel.outer_position().map_err(|e| e.to_string())? != wanted {
        panel.set_position(wanted).map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    tool_window(&panel)?;
    Ok(())
}
pub fn hide(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Runtime>();
    let view = {
        let mut b = state.broker.lock().map_err(|_| "Composer mutex poisoned")?;
        b.view.visible = false;
        b.closed_token = b.closed_token.max(b.view.open_token);
        b.view.version += 1;
        b.view.clone()
    };
    if let Some(window) = app.get_webview_window("composer") {
        window.hide().map_err(|e| e.to_string())?;
    }
    app.emit_to("composer", "composer-view", &view)
        .map_err(|e| e.to_string())?;
    app.emit_to("widget", "composer-hidden", view.open_token)
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub fn composer_ready(window: WebviewWindow, app: AppHandle) -> Result<View, String> {
    caller(&window, "composer")?;
    let state = app.state::<Runtime>();
    let view = {
        let mut b = state.broker.lock().map_err(|_| "Composer mutex poisoned")?;
        b.new_session();
        b.view.clone()
    };
    state.ready.store(true, Ordering::SeqCst);
    Ok(view)
}
/// Frontend reports the measured menu content height (logical px). Kept out of the
/// business request ledger: it is pure layout, never claims an action or ack.
#[tauri::command]
pub fn composer_menu_height(window: WebviewWindow, app: AppHandle, height: f64) -> Result<(), String> {
    caller(&window, "composer")?;
    if !height.is_finite() || height <= 0.0 {
        return Err("Invalid menu height".into());
    }
    let state = app.state::<Runtime>();
    let clamped = height.clamp(MENU_MIN_HEIGHT, MENU_MAX_HEIGHT).round() as u32;
    if state.menu_height.swap(clamped, Ordering::SeqCst) != clamped {
        request_anchor(&app);
    }
    Ok(())
}
#[tauri::command]
pub fn composer_publish(
    window: WebviewWindow,
    app: AppHandle,
    mut view: View,
) -> Result<(), String> {
    caller(&window, "widget")?;
    let state = app.state::<Runtime>();
    let (open, view) = {
        let mut b = state.broker.lock().map_err(|_| "Composer mutex poisoned")?;
        if view.visible && !may_open(view.open_token, b.closed_token) {
            view.visible = false;
        }
        if !view.visible {
            b.closed_token = b.closed_token.max(view.open_token);
        }
        let open = view.visible
            && (!b.view.visible
                || b.view.mode != view.mode
                || b.view.open_token != view.open_token);
        view.session = b.view.session.clone();
        view.version = b.view.version + 1;
        b.view = view;
        (open, b.view.clone())
    };
    // Commands are sync/UI-thread commands. No business mutex is held across native window calls.
    let panel = app
        .get_webview_window("composer")
        .ok_or("Composer unavailable")?;
    let apply = (|| -> Result<(), String> {
        if view.visible {
            follow(&app)?;
            if open {
                panel.show().map_err(|e| e.to_string())?;
                panel.set_focus().map_err(|e| e.to_string())?;
            }
            #[cfg(target_os = "windows")]
            tool_window(&panel)?;
        } else {
            panel.hide().map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = apply {
        let _ = hide(&app);
        return Err(error);
    }
    app.emit_to("composer", "composer-view", view)
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub fn composer_request(
    window: WebviewWindow,
    app: AppHandle,
    request: Request,
) -> Result<Option<Ack>, String> {
    caller(&window, "composer")?;
    let state = app.state::<Runtime>();
    let (fresh, ack) = state
        .broker
        .lock()
        .map_err(|_| "Composer mutex poisoned")?
        .accept(&request)?;
    if fresh {
        app.emit_to("widget", "composer-request", request)
            .map_err(|e| e.to_string())?;
    }
    Ok(ack)
}
#[tauri::command]
pub fn composer_claim(
    window: WebviewWindow,
    app: AppHandle,
    request_id: String,
) -> Result<Option<Request>, String> {
    caller(&window, "widget")?;
    app.state::<Runtime>()
        .broker
        .lock()
        .map_err(|_| "Composer mutex poisoned")?
        .claim(&request_id)
}
#[tauri::command]
pub fn composer_ack(window: WebviewWindow, app: AppHandle, ack: Ack) -> Result<(), String> {
    caller(&window, "widget")?;
    app.state::<Runtime>()
        .broker
        .lock()
        .map_err(|_| "Composer mutex poisoned")?
        .acknowledge(ack.clone())?;
    app.emit_to("composer", "composer-ack", ack)
        .map_err(|e| e.to_string())
}
#[cfg(target_os = "macos")]
fn configure_spaces(window: &WebviewWindow) -> Result<(), String> {
    use std::ffi::{c_char, c_void};
    #[link(name = "objc")]
    extern "C" {
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    let native = window.ns_window().map_err(|e| e.to_string())?;
    if native.is_null() {
        return Err("Composer NSWindow unavailable".into());
    }
    // NSWindow NSUInteger collectionBehavior; SDK objc2-app-kit 0.3.2 NSWindow.rs:153,166-169.
    // Typed function pointers preserve the objc_msgSend ABI; this runs only on the AppKit UI thread.
    unsafe {
        let get: unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let set: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let getter = sel_registerName(b"collectionBehavior\0".as_ptr().cast());
        let setter = sel_registerName(b"setCollectionBehavior:\0".as_ptr().cast());
        if getter.is_null() || setter.is_null() {
            return Err("AppKit selector unavailable".into());
        }
        let old = get(native, getter);
        set(native, setter, (old & !(1 << 7)) | (1 << 0) | (1 << 8)); // not FullScreenPrimary; CanJoinAllSpaces + FullScreenAuxiliary
    }
    Ok(())
}
#[cfg(target_os = "windows")]
fn tool_window(window: &WebviewWindow) -> Result<(), String> {
    #[link(name = "user32")]
    extern "system" {
        #[cfg_attr(target_pointer_width = "32", link_name = "GetWindowLongW")]
        fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        #[cfg_attr(target_pointer_width = "32", link_name = "SetWindowLongW")]
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(
            hwnd: isize,
            after: isize,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            flags: u32,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn SetLastError(error: u32);
        fn GetLastError() -> u32;
    }
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let runtime = window.app_handle().state::<Runtime>();
    unsafe {
        SetLastError(0);
        let old = GetWindowLongPtrW(hwnd, -20);
        if old == 0 && GetLastError() != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let wanted = (old | 0x80) & !(0x40000 | 0x20 | 0x08000000); // TOOLWINDOW, not APPWINDOW/TRANSPARENT/NOACTIVATE
        if old != wanted {
            SetLastError(0);
            if SetWindowLongPtrW(hwnd, -20, wanted) == 0 && GetLastError() != 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            runtime.tool_frame_dirty.store(true, Ordering::SeqCst);
        }
        // A successful style write followed by a failed frame refresh must retry the frame.
        if runtime.tool_frame_dirty.load(Ordering::SeqCst) {
            if SetWindowPos(
                hwnd,
                0,
                0,
                0,
                0,
                0,
                0x0002 | 0x0001 | 0x0004 | 0x0010 | 0x0020,
            ) == 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
            runtime.tool_frame_dirty.store(false, Ordering::SeqCst);
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn request_ids_are_session_bound_monotonic_and_replays_recover_the_same_ack() {
        let mut broker = Broker::default();
        broker.new_session();
        broker.view.visible = true;
        let request = Request {
            request_id: format!("{}:1", broker.view.session),
            action: "submit".into(),
            text: Some("你好".into()),
            value: None,
        };
        assert!(broker.accept(&request).unwrap().0);
        assert!(broker.claim(&request.request_id).unwrap().is_some());
        assert!(broker.claim(&request.request_id).unwrap().is_none());
        assert!(!broker.accept(&request).unwrap().0);
        broker
            .acknowledge(Ack {
                request_id: request.request_id.clone(),
                accepted: true,
                clear_draft: true,
            })
            .unwrap();
        assert!(broker.accept(&request).unwrap().1.unwrap().accepted);
        broker.new_session();
        assert!(broker.accept(&request).is_err());
    }
    #[test]
    fn unclaimed_delivery_can_retry_but_business_claim_is_exactly_once() {
        let mut b = Broker::default();
        b.new_session();
        b.view.visible = true;
        let r = Request {
            request_id: format!("{}:1", b.view.session),
            action: "close".into(),
            text: None,
            value: None,
        };
        assert!(b.accept(&r).unwrap().0);
        assert!(b.accept(&r).unwrap().0);
        assert!(b.claim(&r.request_id).unwrap().is_some());
        assert!(b.claim(&r.request_id).unwrap().is_none());
        assert!(!b.accept(&r).unwrap().0);
        assert!(b
            .claim(&format!("{}:99", b.view.session))
            .unwrap()
            .is_none());
    }
    #[test]
    fn native_close_blocks_stale_data_publications_but_allows_a_new_explicit_open() {
        assert!(!may_open(100, 100));
        assert!(!may_open(99, 100));
        assert!(may_open(101, 100));
    }
    #[test]
    fn composer_capability_is_minimal_and_frontend_has_no_voice_or_backend_connection() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/composer.json")).unwrap();
        assert_eq!(capability["windows"], serde_json::json!(["composer"]));
        let permissions = capability["permissions"].as_array().unwrap();
        assert_eq!(permissions.len(), 3);
        assert!(permissions.iter().any(|p| p == "allow-composer-client"));
        assert!(!permissions
            .iter()
            .any(|p| p == "allow-widget-runtime" || p == "core:default"));
        let ui = include_str!("../../src/components/Composer.tsx");
        for forbidden in [
            "acquireVoiceLease",
            "connectEvents",
            "streamChat",
            "WebSocket",
            "onBlur=",
            "给栖灵的短消息",
            "aria-label=\"收起\"",
        ] {
            assert!(!ui.contains(forbidden), "{forbidden}");
        }
        assert!(ui.contains("onSubmit={(event) => { event.preventDefault(); }}"));
        assert!(ui.contains("onCompositionStart") && ui.contains("onCompositionEnd"));
        assert!(ui.contains("composer-focus-changed"));
        assert!(ui.contains("FOCUS_LOSS_DEBOUNCE_MS"));
    }
    #[test]
    fn invalid_closed_and_oversized_requests_never_enter_business_dispatch() {
        let mut b = Broker::default();
        b.new_session();
        let mut r = Request {
            request_id: format!("{}:1", b.view.session),
            action: "submit".into(),
            text: Some("hello".into()),
            value: None,
        };
        assert!(b.accept(&r).is_err());
        b.view.visible = true;
        r.text = Some("x".repeat(16001));
        assert!(b.accept(&r).is_err());
        r.action = "scale".into();
        r.value = Some(f64::NAN);
        assert!(b.accept(&r).is_err());
        r.value = Some(1.25);
        assert!(b.accept(&r).unwrap().0);
    }
    #[test]
    fn cocoa_cross_dpi_position_uses_each_windows_own_scale_without_changing_pet_math() {
        assert_eq!(cocoa_panel_position([600, 400], 1.0, 2.0), [1200, 800]);
        assert_eq!(cocoa_panel_position([-1200, 800], 2.0, 1.0), [-600, 400]);
        assert_eq!(cocoa_panel_position([-600, 400], 1.0, 1.0), [-600, 400]);
    }
    #[test]
    fn input_panel_is_compact_transparent_and_menu_height_is_adaptive() {
        assert_eq!(INPUT_PANEL_LOGICAL, [360.0, 56.0]);
        assert_eq!(MENU_PANEL_LOGICAL, [260.0, 420.0]);
        let source = include_str!("composer.rs");
        assert!(source.contains(".transparent(true)"));
        assert!(source.contains(".shadow(false)"));
        assert!(source.contains("INPUT_PANEL_LOGICAL"));
        assert!(source.contains("MENU_PANEL_LOGICAL"));
        // Menu width stays 260; height adapts to content within [300, 420].
        assert_eq!(MENU_PANEL_LOGICAL[0], 260.0);
        assert_eq!(MENU_MIN_HEIGHT, 300.0);
        assert_eq!(MENU_MAX_HEIGHT, 420.0);
        assert!(MENU_MIN_HEIGHT < MENU_MAX_HEIGHT);
        assert!(source.contains("composer_menu_height"));
        assert!(source.contains("MENU_MIN_HEIGHT"));

        // 输入态去掉浅米色大框：窗口与默认面板透明，只在菜单模式保留卡片底。
        let css = include_str!("../../src/components/composer.css");
        assert!(css.contains("background: transparent"));
        assert!(css.contains("[data-mode=\"input\"]"));
        assert!(css.contains("#7eb8e8"));
        let menu_idx = css.find("[data-mode=\"menu\"]").expect("menu mode styles");
        assert!(css[menu_idx..].contains("#fffdf8"));
        assert!(css[menu_idx..].contains("#d8d1c3"));
        assert!(!css[..menu_idx].contains("#fffdf8"));
        assert!(!css[..menu_idx].contains("#d8d1c3"));
    }
    #[test]
    fn independent_anchor_handles_negative_monitors_edges_and_hidden_pet_offsets() {
        let work = [-1920, 0, 1920, 1080];
        let input_size = [
            INPUT_PANEL_LOGICAL[0] as i64,
            INPUT_PANEL_LOGICAL[1] as i64,
        ];
        for pet in [
            [-1950, -300, 240, 380],
            [-100, 1000, 240, 380],
            [-1000, 400, 240, 380],
        ] {
            let p = anchor(pet, input_size, work, 8);
            assert!(p[0] >= -1912 && (p[0] as i64) + input_size[0] <= -8);
            assert!(p[1] >= 8 && (p[1] as i64) + input_size[1] <= 1072);
        }
        let input = anchor([100, 100, 240, 380], input_size, [0, 0, 1920, 1080], 8);
        // 100+380+8=488: default is below the pet; width is not clipped to the 240px pet.
        assert_eq!(input, [40, 488]);
    }
    #[test]
    fn input_panel_defaults_below_the_pet_and_flips_above_only_when_the_bottom_has_no_room() {
        let work = [0, 0, 1920, 1080];
        let gap = 8;
        let panel = [
            INPUT_PANEL_LOGICAL[0] as i64,
            INPUT_PANEL_LOGICAL[1] as i64,
        ];
        // Mid-screen: plenty of room under the pet → always sit below.
        let mid = anchor([800, 200, 240, 240], panel, work, gap);
        assert_eq!(mid[1] as i64, 200 + 240 + gap);

        // Low but still fits the compact 56px bar. A 120px-tall window would have
        // flipped above even though there is visible room under the pet:
        // below=1008, 1008+56=1064 <= 1072 (stay below), 1008+120=1128 > 1072 (flip).
        let low = anchor([800, 760, 240, 240], panel, work, gap);
        assert_eq!(low[1] as i64, 760 + 240 + gap);
        let old_tall = anchor([800, 760, 240, 240], [360, 120], work, gap);
        assert_eq!(old_tall[1] as i64, 760 - 120 - gap);

        // Truly against the bottom edge: no room below → flip above the pet.
        let edge = anchor([800, 800, 240, 240], panel, work, gap);
        assert_eq!(edge[1] as i64, 800 - panel[1] - gap);
        assert!((edge[1] as i64) + panel[1] + gap <= 800);
    }
}
