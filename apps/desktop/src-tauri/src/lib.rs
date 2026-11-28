//! 栖灵桌面运行时（Step 1：启动本地 AI 服务 + 打开默认浏览器主界面）。

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

mod widget;
mod composer;

#[derive(Debug, PartialEq, Eq)]
enum ClosePolicy { Composer, MainUi, Shutdown }
fn close_policy(label: &str) -> ClosePolicy {
    match label { "composer" => ClosePolicy::Composer, "main_ui" => ClosePolicy::MainUi, _ => ClosePolicy::Shutdown }
}

const SERVICE_PORT: u16 = 8736;
/// 主界面可见性事件：主界面据此让出/收回语音租约，挂件据此立即重探租约。
const MAIN_UI_VISIBILITY: &str = "main-ui-visibility";
/// 输入窗口焦点变化：composer 端据此做 200ms 防抖关闭，失焦不清草稿。
const COMPOSER_FOCUS_CHANGED: &str = "composer-focus-changed";
/// 挂件要求主界面切到指定会话：主界面据此加载长回复所在的会话。
const MAIN_UI_OPEN_CONVERSATION: &str = "main-ui-open-conversation";
const SERVICE_START_TIMEOUT: Duration = Duration::from_secs(30);
const SERVICE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const SERVICE_PORT_GRACE: Duration = Duration::from_millis(1500);
const LOG_TAIL_CHARS: usize = 4000;

struct Shared {
    child: Option<Child>,
    /// QILING_HOME：开发态=仓库根；打包态=Application Support 里的可写副本
    home_root: Option<PathBuf>,
    /// 打包态冻结的 ai-service 二进制；None 时走开发态 .venv python
    sidecar_bin: Option<PathBuf>,
    spawn_error: Option<String>,
    log_path: Option<PathBuf>,
}

/// 打包/开发两种服务布局解析结果（首启时把只读模板拷成可写 home）。
fn resolve_layout(app: &AppHandle) -> Shared {
    use tauri::Manager;

    // 打包态：Resources/home-template + Resources/runtime/ai-service
    if let Ok(res_dir) = app.path().resource_dir() {
        let template = res_dir.join("home-template");
        #[cfg(target_os = "windows")]
        let bin = res_dir.join("runtime").join("ai-service").join("ai-service.exe");
        #[cfg(not(target_os = "windows"))]
        let bin = res_dir.join("runtime").join("ai-service").join("ai-service");
        if template.is_dir() && bin.is_file() {
            let mut shared = Shared {
                child: None,
                home_root: None,
                sidecar_bin: Some(bin),
                spawn_error: None,
                log_path: None,
            };
            match app.path().app_data_dir() {
                Ok(home) => {
                    if !home.join(".seed-version").is_file() {
                        if let Err(error) = copy_dir_recursive(&template, &home) {
                            shared.spawn_error = Some(format!("初始化应用数据失败: {error}"));
                            return shared;
                        }
                    }
                    shared.home_root = Some(home);
                }
                Err(error) => shared.spawn_error = Some(format!("定位应用数据目录失败: {error}")),
            }
            return shared;
        }
    }

    // 开发态：仓库根 + .venv
    Shared {
        child: None,
        home_root: discover_repo_root(),
        sidecar_bin: None,
        spawn_error: None,
        log_path: None,
    }
}

/// 递归拷贝首启模板（模板内无符号链接，按普通文件复制即可）。
fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let target = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else {
            let _ = fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

struct ChildState(Mutex<Shared>);

#[derive(Serialize, Clone)]
struct ServiceStatus {
    running: bool,
    url: String,
    repo_ok: bool,
    spawn_error: Option<String>,
    log_path: Option<String>,
}

impl ChildState {
    fn new(app: &AppHandle) -> Self {
        ChildState(Mutex::new(resolve_layout(app)))
    }

    fn snapshot(&self) -> ServiceStatus {
        let mut shared = self.0.lock().expect("child state lock poisoned");
        let healthy = service_health_ok();
        let mut exited = None;
        if let Some(child) = shared.child.as_mut() {
            match child.try_wait() {
                Ok(status) => exited = status,
                Err(error) => {
                    shared.spawn_error = Some(format!("读取 AI 服务状态失败: {error}"));
                    shared.child = None;
                }
            }
        }
        if let Some(status) = exited {
            shared.child = None;
            if !healthy {
                set_service_failure(&mut shared, format!("AI 服务已退出（{status}）"));
            }
        }
        if healthy {
            shared.spawn_error = None;
        }
        let running = healthy || shared.child.is_some();
        ServiceStatus {
            running,
            url: format!("http://127.0.0.1:{SERVICE_PORT}/"),
            repo_ok: shared.home_root.is_some(),
            spawn_error: shared.spawn_error.clone(),
            log_path: shared
                .log_path
                .as_ref()
                .map(|path| path.display().to_string()),
        }
    }
}

fn service_port_open() -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], SERVICE_PORT)),
        SERVICE_PROBE_TIMEOUT,
    )
    .is_ok()
}

fn service_health_ok() -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], SERVICE_PORT)),
        SERVICE_PROBE_TIMEOUT,
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(SERVICE_PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SERVICE_PROBE_TIMEOUT));
    if stream
        .write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    response.starts_with("HTTP/1.0 200") || response.starts_with("HTTP/1.1 200")
}

/// 首启向导是否还没完成（/api/setup/status 的 completed=false）。
/// 任何不确定（连不上/响应异常）都按 false 处理，绝不能因为一次探测失败就弹窗。
fn setup_incomplete() -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], SERVICE_PORT)),
        SERVICE_PROBE_TIMEOUT,
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(SERVICE_PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SERVICE_PROBE_TIMEOUT));
    if stream
        .write_all(b"GET /api/setup/status HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    let Some(body) = response.split_once("\r\n\r\n").map(|(_, body)| body) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| value.get("completed").and_then(|item| item.as_bool()))
        == Some(false)
}

fn tail_text(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let mut start = text.len().saturating_sub(LOG_TAIL_CHARS);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    Some(text[start..].to_string())
}

fn read_log_tail(path: &Path) -> Option<String> {
    tail_text(&fs::read_to_string(path).ok()?)
}

fn set_service_failure(shared: &mut Shared, message: String) {
    let message = match shared.log_path.as_deref().and_then(read_log_tail) {
        Some(log_tail) => format!("{message}\n最近日志：\n{log_tail}"),
        None => message,
    };
    shared.spawn_error = Some(message);
}

fn wait_for_service(shared: &mut Shared) {
    let deadline = Instant::now() + SERVICE_START_TIMEOUT;
    loop {
        if service_health_ok() {
            shared.spawn_error = None;
            return;
        }

        let mut exited = None;
        if let Some(child) = shared.child.as_mut() {
            match child.try_wait() {
                Ok(status) => exited = status,
                Err(error) => {
                    set_service_failure(shared, format!("读取 AI 服务进程状态失败: {error}"));
                    return;
                }
            }
        }
        if let Some(status) = exited {
            shared.child = None;
            set_service_failure(shared, format!("AI 服务启动失败（进程退出: {status}）"));
            return;
        }

        if Instant::now() >= deadline {
            set_service_failure(
                shared,
                format!("AI 服务启动超时（{} 秒）", SERVICE_START_TIMEOUT.as_secs()),
            );
            return;
        }
        thread::sleep(Duration::from_millis(150));
    }
}

fn discover_repo_root() -> Option<PathBuf> {
    if let Ok(home) = std::env::var("QILING_HOME") {
        let p = PathBuf::from(home);
        if p.join("services").join("ai-service").is_dir() {
            return Some(p);
        }
    }
    let mut cur = std::env::current_exe().ok()?;
    cur.pop();
    loop {
        if cur.join("services").join("ai-service").is_dir() {
            return Some(cur);
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn start_service(shared: &mut Shared) {
    let already_running = shared
        .child
        .as_mut()
        .and_then(|c| c.try_wait().ok().flatten())
        .is_none()
        && shared.child.is_some();
    if already_running {
        wait_for_service(shared);
        return;
    }

    if service_health_ok() {
        shared.spawn_error = None;
        return;
    }
    if service_port_open() {
        let deadline = Instant::now() + SERVICE_PORT_GRACE;
        while Instant::now() < deadline {
            if service_health_ok() {
                shared.spawn_error = None;
                return;
            }
            if !service_port_open() {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        if service_port_open() {
            shared.spawn_error = Some(format!(
                "端口 {SERVICE_PORT} 已被其他进程占用，栖灵本地服务未启动。请先关闭占用进程或运行退出脚本。"
            ));
            return;
        }
    }

    let Some(home) = shared.home_root.clone() else {
        shared.spawn_error = Some("未找到运行目录（services/ai-service 或应用数据目录）".into());
        return;
    };

    // 开发态：仓库内 .venv 跑 uvicorn；打包态：Resources 里的冻结 sidecar
    #[cfg(target_os = "windows")]
    let python = home.join(".venv").join("Scripts").join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python = home.join(".venv").join("bin").join("python");
    let is_packaged = shared.sidecar_bin.is_some();
    if !is_packaged && !python.is_file() {
        shared.spawn_error = Some("缺少 .venv，请先运行 scripts/setup.sh 初始化环境".to_string());
        return;
    }

    let service_dir = home.join("services").join("ai-service");
    let run_dir = home.join("data").join("run");
    if let Err(error) = fs::create_dir_all(&run_dir) {
        shared.spawn_error = Some(format!("创建运行日志目录失败: {error}"));
        return;
    }
    let log_path = run_dir.join("ai-service.log");
    let mut log_file = match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(file) => file,
        Err(error) => {
            shared.spawn_error = Some(format!("打开 AI 服务日志失败: {error}"));
            return;
        }
    };
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    let _ = writeln!(
        log_file,
        "\n--- Qiling AI service start (unix={timestamp}) ---"
    );
    let stdout = match log_file.try_clone() {
        Ok(file) => Stdio::from(file),
        Err(error) => {
            shared.spawn_error = Some(format!("准备 AI 服务日志输出失败: {error}"));
            return;
        }
    };
    let stderr = Stdio::from(log_file);

    let port = SERVICE_PORT.to_string();
    let mut command = match shared.sidecar_bin.clone() {
        Some(bin) => {
            let mut command = Command::new(bin);
            command
                .env("QILING_HOME", &home)
                .env("QILING_HOST", "127.0.0.1")
                .env("QILING_PORT", &port);
            command
        }
        None => {
            let mut command = Command::new(&python);
            command
                .args([
                    "-m",
                    "uvicorn",
                    "app.main:app",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    &port,
                ])
                .current_dir(&service_dir)
                .env("QILING_HOME", &home);
            command
        }
    };
    command.stdin(Stdio::null()).stdout(stdout).stderr(stderr);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::process::CommandExt;
        // 让 uvicorn 单独成组（PGID=子进程PID），退出时按整组回收，
        // 避免任何子进程残留继续占用端口/麦克风。
        command.process_group(0);
    }

    match command.spawn() {
        Ok(child) => {
            shared.child = Some(child);
            shared.spawn_error = None;
            shared.log_path = Some(log_path);
            wait_for_service(shared);
        }
        Err(e) => {
            shared.log_path = Some(log_path);
            set_service_failure(shared, format!("启动 AI 服务失败: {e}"));
        }
    }
}

fn open_main_ui_window(
    app: &AppHandle,
    page: Option<String>,
    conversation: Option<String>,
) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{SERVICE_PORT}/{}", page_fragment(page));
    if let Some(window) = app.get_webview_window("main_ui") {
        let target: tauri::Url = url.parse().map_err(|e| format!("主界面地址无效: {e}"))?;
        // 目标地址与当前一致时只显示不导航：避免重载杀掉刚建立的租约心跳。
        let same_url = window
            .url()
            .map(|current| current.as_str() == target.as_str())
            .unwrap_or(false);
        if !same_url {
            window
                .navigate(target)
                .map_err(|e| format!("切换主界面页面失败: {e}"))?;
        }
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit(MAIN_UI_VISIBILITY, true);
        if let Some(id) = conversation {
            let _ = app.emit(MAIN_UI_OPEN_CONVERSATION, id);
        }
        return Ok(());
    }
    let target: tauri::Url = url.parse().map_err(|e| format!("主界面地址无效: {e}"))?;
    let window = WebviewWindowBuilder::new(app, "main_ui", WebviewUrl::External(target))
        .title("栖灵主界面")
        .inner_size(1200.0, 800.0)
        .min_inner_size(900.0, 640.0)
        .center()
        .devtools(cfg!(debug_assertions))
        .build()
        .map_err(|e| format!("创建主界面窗口失败: {e}"))?;
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit(MAIN_UI_VISIBILITY, true);
    if let Some(id) = conversation {
        let _ = app.emit(MAIN_UI_OPEN_CONVERSATION, id);
    }
    Ok(())
}

/// 查询主界面窗口当前是否真实可见（权威状态，供挂件/主页自愈漏接事件）。
#[tauri::command]
fn main_ui_visible(app: AppHandle) -> bool {
    app.get_webview_window("main_ui")
        .map(|window| window.is_visible().unwrap_or(false))
        .unwrap_or(false)
}

#[tauri::command]
fn ensure_service(state: State<'_, ChildState>) -> Result<ServiceStatus, String> {
    {
        let mut shared = state.0.lock().map_err(|_| "服务状态锁不可用".to_string())?;
        start_service(&mut shared);
    }
    Ok(state.snapshot())
}

#[tauri::command]
fn service_status(state: State<'_, ChildState>) -> Result<ServiceStatus, String> {
    Ok(state.snapshot())
}

#[tauri::command]
fn open_main_ui(
    app: AppHandle,
    state: State<'_, ChildState>,
    page: Option<String>,
    conversation: Option<String>,
) -> Result<(), String> {
    let log_path = {
        let mut shared = state.0.lock().map_err(|_| "服务状态锁不可用".to_string())?;
        start_service(&mut shared);
        shared
            .log_path
            .as_ref()
            .map(|path| path.display().to_string())
    };
    eprintln!("[open_main_ui] health check start");
    if !service_health_ok() {
        eprintln!("[open_main_ui] health check FAILED");
        return Err(match log_path {
            Some(path) => format!("AI 服务尚未就绪，请查看日志：{path}"),
            None => "AI 服务尚未就绪".to_string(),
        });
    }
    open_main_ui_window(&app, page, conversation)
}

/// 页面名 → URL 片段（`chat` → `#/chat`）；只放行纯字母，其余一律回到主页。
fn page_fragment(page: Option<String>) -> String {
    match page {
        Some(value)
            if !value.is_empty()
                && value.len() <= 16
                && value.chars().all(|c| c.is_ascii_lowercase()) =>
        {
            format!("#/{value}")
        }
        _ => String::new(),
    }
}

#[tauri::command]
fn open_microphone_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
            .status()
            .map_err(|e| format!("打开 macOS 麦克风设置失败: {e}"))?;
        if !status.success() {
            return Err("打开 macOS 麦克风设置失败".to_string());
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let status = Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("打开 Windows 麦克风设置失败: {e}"))?;
        if !status.success() {
            return Err("打开 Windows 麦克风设置失败".to_string());
        }
    }
    #[cfg(target_os = "linux")]
    {
        let status = Command::new("xdg-open")
            .arg("settings://privacy")
            .status()
            .map_err(|e| format!("打开 Linux 隐私设置失败: {e}"))?;
        if !status.success() {
            return Err("打开 Linux 隐私设置失败".to_string());
        }
    }
    Ok(())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    kill_child(&app);
    app.exit(0);
}

/// 检查 8736 端口占用状态，供前端判断端口冲突。
#[tauri::command]
fn check_port_status() -> String {
    if service_health_ok() {
        return "healthy".to_string();
    }
    if service_port_open() {
        return "port_occupied".to_string();
    }
    "free".to_string()
}

/// 备份关键数据到 data/backups/，返回备份目录路径。
#[tauri::command]
fn backup_data(state: State<'_, ChildState>) -> Result<String, String> {
    let shared = state.0.lock().map_err(|_| "服务状态锁不可用".to_string())?;
    let home = shared.home_root.clone().ok_or("未找到运行目录".to_string())?;
    let backup_root = home.join("data").join("backups");
    fs::create_dir_all(&backup_root).map_err(|e| format!("创建备份目录失败: {e}"))?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let dir = backup_root.join(format!("backup-{}", ts));
    fs::create_dir_all(&dir).map_err(|e| format!("创建备份失败: {e}"))?;
    let settings_path = home.join("data").join("settings.local.json");
    if settings_path.is_file() {
        let raw = fs::read_to_string(&settings_path).unwrap_or_default();
        fs::write(dir.join("settings.local.json"), sanitize_secrets(&raw)).map_err(|e| format!("保存设置失败: {e}"))?;
    }
    if let Ok(snapshot) = fetch_health_snapshot() {
        fs::write(dir.join("health-snapshot.txt"), sanitize_secrets(&snapshot)).ok();
    }
    fs::write(dir.join("version.txt"), format!("qiling-desktop v{}
{}", qiling_version(), os_info())).ok();
    Ok(dir.display().to_string())
}

/// 重启 AI 服务：只杀自己子进程，不扫端口杀别人，然后拉起新进程。
#[tauri::command]
fn restart_ai_service(app: AppHandle, state: State<'_, ChildState>) -> Result<String, String> {
    // 仅终止自己的子进程，不调用 kill_listeners_on_port。
    {
        if let Some(child_state) = app.try_state::<ChildState>() {
            if let Ok(mut shared) = child_state.0.lock() {
                if let Some(mut child) = shared.child.take() {
                    #[cfg(not(target_os = "windows"))]
                    {
                        let group = format!("-{}", child.id());
                        let _ = Command::new("/bin/kill")
                            .args(["-TERM", &group])
                            .output();
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    }
    // 短等让端口释放
    thread::sleep(Duration::from_millis(300));
    // 检查端口是否被他人占用
    if service_port_open() && !service_health_ok() {
        return Err(format!("端口 {SERVICE_PORT} 已被其他进程占用，请先关闭占用进程后再重启"));
    }
    {
        let mut shared = state.0.lock().map_err(|_| "服务状态锁不可用".to_string())?;
        start_service(&mut shared);
    }
    let deadline = Instant::now() + SERVICE_START_TIMEOUT;
    while !service_health_ok() {
        if Instant::now() >= deadline {
            return Err("重启后 AI 服务未在超时内就绪".to_string());
        }
        thread::sleep(Duration::from_millis(500));
    }
    Ok("AI 服务已重启".to_string())
}

/// 导出诊断包：收集 health 快照、脱敏日志尾，写至 data/run/diagnostics/。
#[tauri::command]
fn export_diagnostics(state: State<'_, ChildState>) -> Result<String, String> {
    let shared = state.0.lock().map_err(|_| "服务状态锁不可用".to_string())?;
    let home = shared.home_root.clone().ok_or("未找到运行目录（QILING_HOME）".to_string())?;
    let diag_dir = home.join("data").join("run").join("diagnostics");
    fs::create_dir_all(&diag_dir).map_err(|e| format!("创建诊断目录失败: {e}"))?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let file_path = diag_dir.join(format!("diagnostics-{ts}.txt"));
    let mut content = String::new();
    content.push_str("=== 栖灵诊断报告 ===\n");
    content.push_str(&format!("生成时间: {ts}\n"));
    content.push_str(&format!("服务版本: {}\n", qiling_version()));
    content.push_str(&format!("系统: {}\n", os_info()));
    content.push_str("\n=== AI 服务健康快照 ===\n");
    match fetch_health_snapshot() {
        Ok(snapshot) => content.push_str(&sanitize_secrets(&snapshot)),
        Err(e) => content.push_str(&format!("无法获取: {}\n", e)),
    }
    content.push_str("\n=== AI 服务日志（尾部，已脱敏） ===\n");
    let ai_log = home.join("data").join("run").join("ai-service.log");
    match read_log_tail_sanitized(&ai_log) {
        Some(tail) => content.push_str(&tail),
        None => content.push_str("(无日志)\n"),
    }
    content.push_str("\n=== 桌面日志（尾部，已脱敏） ===\n");
    let desktop_log = home.join("data").join("run").join("desktop.log");
    match read_log_tail_sanitized(&desktop_log) {
        Some(tail) => content.push_str(&tail),
        None => content.push_str("(无日志)\n"),
    }
    content.push_str("\n（诊断包已排除密钥与凭据信息）\n");
    fs::write(&file_path, &content).map_err(|e| format!("写入诊断包失败: {e}"))?;
    Ok(file_path.display().to_string())
}



fn kill_child(app: &AppHandle) {
    if let Some(state) = app.try_state::<ChildState>() {
        if let Ok(mut shared) = state.0.lock() {
            if let Some(mut child) = shared.child.take() {
                #[cfg(not(target_os = "windows"))]
                {
                    // 服务以新进程组启动；对负 PID（= 整个进程组）发 TERM，
                    // 再回收主进程，避免任何子进程残留。
                    let group = format!("-{}", child.id());
                    let _ = Command::new("/bin/kill")
                        .args(["-TERM", &group])
                        .output();
                }
                let _ = child.kill();
                let _ = child.wait();
                #[cfg(not(target_os = "windows"))]
                kill_listeners_on_port(SERVICE_PORT);
            }
        }
    }
}

/// 读取诊断日志时保留的最大尾部字节数。
const LOG_TAIL_BYTES_DIAG: usize = 200 * 1024;

/// 获取 AI 服务 /api/health 快照文本。
fn fetch_health_snapshot() -> Result<String, String> {
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], SERVICE_PORT)),
        SERVICE_PROBE_TIMEOUT,
    ).map_err(|e| format!("连接 AI 服务失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(SERVICE_PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SERVICE_PROBE_TIMEOUT));
    stream
        .write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|e| format!("请求发送失败: {e}"))?;
    let mut response = String::new();
    stream.read_to_string(&mut response).map_err(|e| format!("读取响应失败: {e}"))?;
    Ok(response)
}

/// 读取日志尾部（≤200KB），脱敏后返回；文件不存在/读失败返回 None。
fn read_log_tail_sanitized(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let tail = tail_bytes(&raw, LOG_TAIL_BYTES_DIAG);
    Some(sanitize_secrets(&tail))
}

/// 取字符串末尾最多 max_bytes 字节（保持 UTF-8 边界）。
fn tail_bytes(text: &str, max_bytes: usize) -> String {
    let len = text.len();
    if len <= max_bytes {
        return text.to_string();
    }
    let mut start = len - max_bytes;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

/// 脱敏：移除 api_key、sk-、Bearer、token= 等模式所在行；不保留敏感片段。
fn sanitize_secrets(text: &str) -> String {
    text.lines()
        .filter(|line| {
            let lower = line.to_lowercase();
            !(lower.contains("api_key") || lower.contains("sk-") || lower.contains("bearer") || lower.contains("token=") || lower.contains("secret") || lower.contains("volc_access_token") || lower.contains("dashscope_api_key") || lower.contains("minimax_api_key") || lower.contains("openai_api_key"))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 返回服务版本字符串。
fn qiling_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 返回 OS 标识。
fn os_info() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "linux") {
        "Linux"
    } else {
        "unknown"
    }
}


/// 端口兜底：回收仍在监听本项目服务端口的进程（uvicorn 偶发漏网时）。
/// 只作用于 127.0.0.1 的该端口，不触碰其它程序。
#[cfg(not(target_os = "windows"))]
fn kill_listeners_on_port(port: u16) {
    let endpoint = format!("TCP:127.0.0.1:{port}");
    let output = match Command::new("/usr/sbin/lsof")
        .args(["-t", "-i", &endpoint, "-sTCP:LISTEN"])
        .output()
    {
        Ok(value) => value,
        Err(_) => return,
    };
    for pid in String::from_utf8_lossy(&output.stdout).split_whitespace() {
        let _ = Command::new("/bin/kill").args(["-TERM", pid]).output();
    }
}

fn ensure_service_for_app(app: &AppHandle) -> bool {
    if let Some(state) = app.try_state::<ChildState>() {
        if let Ok(mut shared) = state.0.lock() {
            start_service(&mut shared);
        }
    }
    service_health_ok()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(ChildState::new(app.handle()));
            let launcher_needed = !ensure_service_for_app(app.handle());
            if launcher_needed {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                }
            }
            app.manage(widget::WidgetRuntimeState::new(app.handle().clone()));
            composer::init(app.handle()).map_err(std::io::Error::other)?;
            // macOS：挂件必须常驻所有桌面 Space（CanJoinAllSpaces），否则切 Space
            // 或其他应用全屏时挂件被留在原 Space，表现成“随机消失”。
            if let Some(widget_window) = app.get_webview_window(widget::WIDGET_LABEL) {
                let _ = widget_window.set_visible_on_all_workspaces(true);
                // config 默认 430x480（macOS 气泡/输入布局）；Windows 验收要求 240x380。
                #[cfg(target_os = "windows")]
                let _ = widget_window.set_size(tauri::LogicalSize::new(240.0, 380.0));
            }
            if let Err(err) = widget::restore_widget_position(app.handle()) {
                eprintln!("Qiling widget positioning failed: {err}");
            }

            // 系统托盘图标 + 右键菜单
            let open_item = MenuItem::with_id(app, "open", "打开主界面", true, None::<&str>)?;
            let passthrough_item = MenuItem::with_id(app, "toggle_passthrough", "鼠标穿透", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出栖灵", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &passthrough_item, &quit_item])?;

            // 图标直接编进二进制：安装包不再需要释放 icons/ 目录，
            // 资源漏装时主进程也不会 panic（Windows 验收 P0-1 根因）。
            let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))
                .expect("embedded tray icon png is valid");

            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("栖灵")
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => {
                        if ensure_service_for_app(app) {
                            let _ = open_main_ui_window(app, None, None);
                        } else if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                        }
                    }
                    "quit" => {
                        kill_child(app);
                        app.exit(0);
                    }
                    "toggle_passthrough" => {
                        let _ = widget::toggle_widget_passthrough(app.clone());
                    }
                    _ => {}
                })
                .build(app)?;

            // 首启向导未完成时自动弹出主界面（向导本身在 web 端渲染）。
            // sidecar 冷启最多等 SERVICE_START_TIMEOUT；用户点过「跳过」后 completed=true 不再弹。
            let startup_handle = app.handle().clone();
            thread::spawn(move || {
                let deadline = Instant::now() + SERVICE_START_TIMEOUT;
                while !service_health_ok() {
                    if Instant::now() >= deadline {
                        return;
                    }
                    thread::sleep(Duration::from_millis(300));
                }
                if !setup_incomplete() {
                    return;
                }
                let handle = startup_handle.clone();
                let _ = startup_handle.run_on_main_thread(move || {
                    let _ = open_main_ui_window(&handle, None, None);
                });
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            composer::composer_ready,
            composer::composer_publish,
            composer::composer_request,
            composer::composer_ack,
            composer::composer_claim,
            ensure_service,
            service_status,
            open_main_ui,
            main_ui_visible,
            open_microphone_settings,
            widget::get_widget_preferences,
            widget::set_widget_auto_hide,
            widget::set_widget_scale,
            widget::set_widget_visible_edges,
            widget::set_widget_interactive_area,
            widget::set_widget_animal_pixel_hit,
            widget::set_widget_content_rect,
            widget::start_widget_drag,
            widget::cancel_widget_drag,
            widget::finish_widget_drag,
            widget::resize_widget_height,
            widget::system_idle_seconds,
            widget::move_widget_to,
            check_port_status,
            backup_data,
            restart_ai_service,
            export_diagnostics,
            widget::list_desktop_work_areas,
            widget::toggle_widget_passthrough,
            quit_app
        ])
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                match close_policy(window.label()) {
                    ClosePolicy::Composer => { api.prevent_close(); let _ = composer::hide(window.app_handle()); }
                    ClosePolicy::MainUi => {
                        api.prevent_close(); let _ = window.hide();
                        let _ = window.app_handle().emit(MAIN_UI_VISIBILITY, false);
                    }
                    ClosePolicy::Shutdown => { let app = window.app_handle().clone(); kill_child(&app); }
                }
            }
            WindowEvent::Focused(focused) if window.label() == "composer" => {
                let _ = window
                    .app_handle()
                    .emit_to("composer", COMPOSER_FOCUS_CHANGED, *focused);
            }
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } if window.label() == "widget" => {
                composer::request_anchor(window.app_handle());
            }
            WindowEvent::Moved(_) if window.label() == "widget" => {
                composer::request_anchor(window.app_handle());
                if let Some(state) = window
                    .app_handle()
                    .try_state::<widget::WidgetRuntimeState>()
                {
                    state.notify_moved();
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                kill_child(app);
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn composer_close_only_hides_and_never_selects_backend_shutdown() {
        assert_eq!(super::close_policy("composer"), super::ClosePolicy::Composer);
        assert_eq!(super::close_policy("main_ui"), super::ClosePolicy::MainUi);
        assert_eq!(super::close_policy("main"), super::ClosePolicy::Shutdown);
    }

    #[test]
    fn composer_focus_loss_is_emitted_from_native_window_event() {
        assert_eq!(super::COMPOSER_FOCUS_CHANGED, "composer-focus-changed");
        let runtime = include_str!("lib.rs");
        assert!(runtime.contains("WindowEvent::Focused(focused)"));
        assert!(runtime.contains("emit_to(\"composer\", COMPOSER_FOCUS_CHANGED, *focused)"));
    }

    use super::{page_fragment, tail_text};

    #[test]
    fn log_tail_keeps_utf8_and_ignores_blank_text() {
        assert_eq!(tail_text(" \n\t"), None);
        assert_eq!(tail_text("服务启动失败").as_deref(), Some("服务启动失败"));
    }

    #[test]
    fn page_fragment_only_allows_plain_page_names() {
        assert_eq!(page_fragment(Some("chat".to_string())), "#/chat");
        assert_eq!(page_fragment(Some("memory".to_string())), "#/memory");
        assert_eq!(page_fragment(None), "");
        assert_eq!(page_fragment(Some(String::new())), "");
        assert_eq!(page_fragment(Some("Chat".to_string())), "");
        assert_eq!(page_fragment(Some("../evil".to_string())), "");
        assert_eq!(page_fragment(Some("chat?x=1".to_string())), "");
        assert_eq!(page_fragment(Some("a".repeat(17))), "");
    }
}


#[cfg(test)]
mod diagnostics_tests {
    use super::*;

    #[test]
    fn sanitize_secrets_removes_api_key_patterns() {
        let input = "normal line\nline with api_key=sk-test-secret-should-not-leak\nmore normal\nline with Bearer token here\nanother api_key value\n";
        let output = sanitize_secrets(input);
        assert!(!output.contains("sk-test-secret-should-not-leak"));
        assert!(!output.contains("api_key"));
        assert!(!output.contains("Bearer"));
        assert!(output.contains("normal line"));
        assert!(output.contains("more normal"));
    }

    #[test]
    fn sanitize_secrets_removes_env_key_names() {
        let input = "OPENAI_API_KEY=sk-abc123\nDASHSCOPE_API_KEY=das-xyz\nMINIMAX_API_KEY=mm-456\nVOLC_ACCESS_TOKEN=volc-789\nok line\n";
        let output = sanitize_secrets(input);
        assert!(!output.contains("sk-abc123"));
        assert!(!output.contains("OPENAI_API_KEY"));
        assert!(!output.contains("DASHSCOPE_API_KEY"));
        assert!(!output.contains("MINIMAX_API_KEY"));
        assert!(!output.contains("VOLC_ACCESS_TOKEN"));
        assert!(output.contains("ok line"));
    }

    #[test]
    fn tail_bytes_respects_utf8_boundaries() {
        let text = "hello world this is a test";
        let tail = tail_bytes(text, 10);
        assert_eq!(tail, " is a test");
    }

    #[test]
    fn tail_bytes_returns_full_if_shorter() {
        let text = "short";
        let tail = tail_bytes(text, 1000);
        assert_eq!(tail, "short");
    }
}
