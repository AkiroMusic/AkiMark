use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::{AppHandle, Manager, State};

use crate::config::{
    self, clamp_line_widths, is_hex_color, normalize_general_fields, AppConfig, GeneralConfig,
    GeneralPatch, LineWidthsConfig, Shortcuts, KNOWN_TOOLS,
};
use crate::error::{AppError, AppResult};
use crate::image_payload;
use crate::overlay::{self, AppState, OverlayMode, OverlayStatus, OVERLAY_LABEL};
use crate::shortcuts;
use crate::win32;

/// 后端校验 save_general 的输入：工具集合报错，其余业务字段统一修复
///（与 load_config 的 normalize_general_fields 同一来源，保存值与
/// 下次启动归一后的值一致）。
fn validate_general(general: &mut GeneralConfig) -> AppResult<()> {
    if !KNOWN_TOOLS.contains(&general.default_tool.as_str()) {
        return Err(AppError::InvalidTool(general.default_tool.clone()));
    }
    normalize_general_fields(general);
    if let Some(dir) = &general.export_dir {
        if !dir.trim().is_empty() {
            let p = std::path::Path::new(dir);
            // 拒绝 `..` 组件：防止导出目录逃逸到任意位置
            if p.components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err(AppError::InvalidExportDir(dir.clone()));
            }
            // 拒绝指向已有文件的路径（导出目录必须是目录）
            if p.is_file() {
                return Err(AppError::InvalidExportDir(dir.clone()));
            }
        }
    }
    Ok(())
}

/// 延迟复位激活保护（capture_screen 专用）：隐藏→显示的 Focused(false)
/// 事件是异步派发的，立即复位可能让"失焦自动穿透"误触发。所有退出路径
/// （含 hide/show 失败的早退）都必须执行，否则 guard 卡死、自动穿透永久失效。
fn spawn_guard_reset(app: &AppHandle) {
    let app_for_thread = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(
            overlay::CAPTURE_GUARD_RESET_MS,
        ));
        let state = app_for_thread.state::<AppState>();
        state.disarm_activation_guard();
    });
}

/// 截屏前置校验（纯函数 seam，测试无需 mock tauri）：只允许 Drawing 模式
/// 开始截屏。Penetration 下截屏的底图虽纯净（窗口隐藏不改变穿透属性），
/// 但前端缩放流程会在截屏返回后重开倍率——与延迟送达的穿透事件交错后
/// "穿透 ∧ 缩放"并存（六轮审查 P2-02）。Hidden 下截屏同理无意义。
fn ensure_capture_allowed(mode: &OverlayMode) -> AppResult<()> {
    if *mode != OverlayMode::Drawing {
        return Err(AppError::InvalidState(
            "cannot capture screen outside drawing mode".into(),
        ));
    }
    Ok(())
}

/// 截屏请求序号：start/end 日志携带同一 id，跨线程/跨请求可精确配对。
static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 解析截屏目标矩形：overlay 窗口所在显示器的物理像素矩形。
/// 在模式锁内调用并冻结（修复 A07）：BitBlt 期间光标移动、或 fallback
/// 定位路径下"光标屏 ≠ 画布屏"都不再影响取景。
#[cfg(target_os = "windows")]
fn resolve_capture_rect(app: &AppHandle) -> AppResult<crate::capture::CaptureRect> {
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or(AppError::WindowNotFound(OVERLAY_LABEL.into()))?;
    let hwnd = window.hwnd().map_err(|_| AppError::CaptureFailed)?;
    let (x, y, w, h) = win32::get_window_monitor_rect(hwnd.0).ok_or(AppError::CaptureFailed)?;
    Ok(crate::capture::CaptureRect {
        x,
        y,
        width: w,
        height: h,
    })
}

#[cfg(not(target_os = "windows"))]
fn resolve_capture_rect(_app: &AppHandle) -> AppResult<crate::capture::CaptureRect> {
    Err(AppError::UnsupportedPlatform)
}

/// 截取 overlay 所在显示器的画面（PNG base64）。
/// 前端会在调用前隐藏工具栏/光标/聚光灯等 UI；本命令负责隐藏 overlay 窗口本身，
/// 确保截到纯净桌面底图，随后合成标注笔画并保存。
///
/// `async` 标记：sleep + 全屏 BitBlt + PNG 编码耗时可达数百 ms，
/// 若在主线程同步执行会冻结所有窗口/托盘/热键，故挪到异步运行时线程池。
#[tauri::command(async)]
pub fn capture_screen(app: AppHandle, state: State<'_, AppState>) -> AppResult<String> {
    let capture_id = CAPTURE_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let started = std::time::Instant::now();
    // 先拿窗口再置保护：WindowNotFound 早退不再泄漏激活保护计数
    //（此前 arm 在前，这条早退路径没有 disarm，自动穿透会永久失效）
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or(AppError::WindowNotFound(OVERLAY_LABEL.into()))?;
    // 截屏期间抑制"失焦自动穿透"：隐藏窗口会导致失焦，避免误触发穿透模式。
    // 计数语义：若隐藏/显示期间用户又激活过，短臂复位不会清掉长臂。
    state.arm_activation_guard();
    crate::log::log(&format!("[capture {capture_id}] start"));

    // 模式锁内：先校验当前模式，再冻结几何、置位截屏租约并隐藏窗口。只允许
    // Drawing 状态开始截屏（六轮审查 P2-02）：穿透已提交但事件尚未送达前端时，
    // 前端的缩放截屏仍会到达——放行会让穿透事件先清零 zoom、截图返回又
    // 重开倍率，"穿透 ∧ 缩放"并存。与转换共用同一把锁：先拿锁者赢——
    // capture 先到则租约置位、后续进入穿透被拒；enter 先到则模式已是
    // Penetration、capture 在此被拒。hide 与 activate 也不可能交错
    //（activate 需要同一把锁），锁释放后到达的 activate 被租约拒绝
    //（四轮审查 P2-02）。锁不跨 BitBlt/编码——异步命令长时间持锁会让
    // 热键处理线程等待。
    let rect;
    {
        let mode_guard = state.mode.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = ensure_capture_allowed(&mode_guard) {
            crate::log::log(&format!(
                "[capture {capture_id}] end: failed (mode-check) ({}ms): {e}",
                started.elapsed().as_millis()
            ));
            spawn_guard_reset(&app);
            return Err(e);
        }
        if state
            .capture_in_progress
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            crate::log::log(&format!(
                "[capture {capture_id}] end: failed (concurrent) ({}ms)",
                started.elapsed().as_millis()
            ));
            spawn_guard_reset(&app);
            return Err(AppError::CaptureFailed);
        }
        // 几何冻结（修复 A07）：取景锁定为 overlay 所在显示器，之后光标移动无关
        rect = match resolve_capture_rect(&app) {
            Ok(r) => r,
            Err(e) => {
                state
                    .capture_in_progress
                    .store(false, std::sync::atomic::Ordering::SeqCst);
                crate::log::log(&format!(
                    "[capture {capture_id}] end: failed (geometry) ({}ms): {e}",
                    started.elapsed().as_millis()
                ));
                spawn_guard_reset(&app);
                return Err(e);
            }
        };
        // 隐藏失败就不能继续截图：截到的是带 overlay 自身 UI 的画面，
        // 会污染缩放底图/马赛克底图/导出图（而非静默产出脏数据）。
        if let Err(e) = window.hide() {
            state
                .capture_in_progress
                .store(false, std::sync::atomic::Ordering::SeqCst);
            crate::log::log(&format!(
                "[capture {capture_id}] end: failed (hide) ({}ms): {e}",
                started.elapsed().as_millis()
            ));
            spawn_guard_reset(&app);
            return Err(AppError::CaptureFailed);
        }
    }

    // 给 DWM 一点时间完成隐藏合成，避免截到残留的半透明窗口
    std::thread::sleep(std::time::Duration::from_millis(
        overlay::CAPTURE_HIDE_SETTLE_MS,
    ));
    let result = crate::capture::capture_rect_png(rect);

    // 末尾锁区：先复位租约再 Hidden 检查 + 重显，原子执行——复位与 show
    // 之间激活进不来（同锁），检查通过后、重显完成前，用户经全局热键退出
    // 标注也不会把空窗口重新弹出来（锁内只调窗口 API，与转换核心同先例）。
    // 全部失败路径均已复位租约（并发拒绝未持有、几何/hide 失败处、本锁区开头）。
    {
        let mode_guard = state.mode.lock().unwrap_or_else(|e| e.into_inner());
        state
            .capture_in_progress
            .store(false, std::sync::atomic::Ordering::SeqCst);
        if *mode_guard == OverlayMode::Hidden {
            crate::log::log("capture_screen: 截屏期间已退出标注模式，不重新显示窗口");
        } else if let Err(e) = window.show() {
            // 重试一次（偶发的窗口被其他进程短暂占用）；仍失败则报错，
            // 让前端知道"截图虽成功但窗口没能恢复"，而不是假装一切正常。
            crate::log::log(&format!("capture_screen: 重新显示窗口失败（重试前）: {e}"));
            std::thread::sleep(std::time::Duration::from_millis(50));
            if let Err(e2) = window.show() {
                crate::log::log(&format!(
                    "[capture {capture_id}] end: failed (show-retry) ({}ms): {e2}",
                    started.elapsed().as_millis()
                ));
                drop(mode_guard);
                spawn_guard_reset(&app);
                return Err(AppError::CaptureFailed);
            }
        }
    }

    // 延迟复位 guard：窗口已稳定聚焦后解除激活保护（见 spawn_guard_reset 注释）
    spawn_guard_reset(&app);
    crate::log::log(&format!(
        "[capture {capture_id}] end: {} ({}ms)",
        if result.is_ok() { "ok" } else { "failed" },
        started.elapsed().as_millis()
    ));

    result
}

/// 把前端合成好的 PNG（base64）保存到导出目录，返回文件完整路径。
/// 目录优先级：配置的 export_dir → 桌面 → 应用数据目录。
///
/// `async` 标记：50MB base64 解码 + 磁盘写入不应阻塞主线程（否则 UI/托盘/热键冻结）。
#[tauri::command(async)]
pub fn save_export(
    app: AppHandle,
    state: State<'_, AppState>,
    png_base64: String,
) -> AppResult<String> {
    // 校验 + 尺寸预算统一走 image_payload（修复 A19：
    // 此前只限制压缩体积，未验证 PNG 格式，也未限制解码后像素量）
    let (bytes, _, _) = image_payload::decode_png_bounded(&png_base64)?;

    // 配置的导出目录优先；为空则回退桌面目录，再回退应用数据目录
    let configured = state
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .general
        .export_dir
        .clone();
    let dir = configured
        .filter(|d| !d.trim().is_empty())
        .map(|d| {
            // 规范化：解析相对路径/`..`/多余分隔符，避免写穿到意外位置
            let path = std::path::PathBuf::from(d);
            if path.is_absolute() {
                path
            } else {
                // 相对路径一律以用户主目录为基准解析，防止依赖进程 CWD
                app.path()
                    .home_dir()
                    .map(|home| home.join(&path))
                    .unwrap_or(path)
            }
        })
        .map(Ok)
        .unwrap_or_else(|| {
            app.path()
                .desktop_dir()
                .or_else(|_| app.path().app_data_dir())
                .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
        })?;
    std::fs::create_dir_all(&dir)?;
    // 规范化目录路径：PathBuf 保留 `..`，join 文件名前先解析真实路径，
    // 防止 `..` 组件把文件写到目录之外。
    // 展示基准（收官审查 BE-3）：canonicalize 在 Windows 返回 `\\?\` 前缀
    // 的绝对路径，仅用于写盘；日志与返回给前端的路径保持用户配置目录的
    // 原形态 + 实际创建的文件名（含 -n 防覆盖后缀）。
    let display_dir = dir.clone();
    let dir = std::fs::canonicalize(&dir)?;

    // create_new 语义（修复 A19）：绝不覆盖既有导出文件——同名（同毫秒）
    // 冲突时追加 -1/-2 后缀，直到创建成功；创建中途失败不留半截文件。
    let stem = format!("AkiMark-{}", crate::log::ts_for_file());
    let mut file = None;
    let mut path = dir.join(format!("{stem}.png"));
    for attempt in 0..=64u32 {
        if attempt > 0 {
            path = dir.join(format!("{stem}-{attempt}.png"));
        }
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(f) => {
                file = Some(f);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    let mut file =
        file.ok_or_else(|| AppError::Io(std::io::Error::other("export file name exhausted")))?;
    file.write_all(&bytes)?;

    // 展示路径 = 用户配置目录（原形态）+ 实际创建的文件名；name 缺失时
    // 兜底目录形态（构造方式保证不会发生，仅显示失真，不影响已落盘文件）
    let display_path = match path.file_name() {
        Some(name) => display_dir.join(name),
        None => display_dir,
    };
    crate::log::log(&format!("导出截图已保存: {}", display_path.display()));
    // 返回给前端的路径用 to_string_lossy：Windows 上路径几乎总是 UTF-8；
    // 非 UTF-8 路径只会替换为 U+FFFD，不会 panic（仅显示层面失真）。
    Ok(display_path.to_string_lossy().into_owned())
}

/// 把前端合成好的 PNG（base64）写入系统剪贴板（标注复制：贴进聊天/文档/PPT）。
#[tauri::command(async)]
pub fn copy_png_to_clipboard(app: AppHandle, png_base64: String) -> AppResult<()> {
    use tauri_plugin_clipboard_manager::ClipboardExt;

    // 有界解码（修复 A19）：格式校验 + 头部尺寸预算 + 解码尺寸复核，
    // 小体积压缩包不得申请超大位图内存
    let (bytes, width, height) = image_payload::decode_png_bounded(&png_base64)?;
    let img = image::load_from_memory(&bytes)
        .map_err(|_| AppError::InvalidExportData)?
        .to_rgba8();
    // 解码复核：解码出的尺寸必须与 IHDR 声明一致（防御畸形文件）
    let (dw, dh) = img.dimensions();
    if dw != width || dh != height {
        return Err(AppError::InvalidExportData);
    }
    // PNG → RGBA 原始像素（剪贴板位图格式不收 PNG 字节流）
    app.clipboard()
        .write_image(&tauri::image::Image::new_owned(img.into_raw(), dw, dh))
        .map_err(|e| AppError::Clipboard(e.to_string()))?;
    Ok(())
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> AppConfig {
    state
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// 保存"常规设置"：设置窗口以字段级补丁提交，仅包含用户实际修改的字段。
/// 补丁合并到后端"最新"配置（不是设置窗口加载时的旧快照）——设置窗口打开
/// 期间 overlay 保存的绘制预设/最近颜色不会被旧表单覆盖（修复 A12）。
/// recentColors 不在设置表单编辑，永远不由本命令写入。
#[tauri::command]
pub fn save_general(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: GeneralPatch,
) -> AppResult<()> {
    // 空补丁：本次保存没有任何常规设置改动，跳过落盘与广播
    if patch.is_empty() {
        return Ok(());
    }
    // 磁盘优先（与 save_shortcuts 同一范式）：在候选快照上合并补丁并落盘，
    // 成功后才提交内存——写盘失败时内存保持旧值，重启读取的配置与会话一致。
    let locale_changed;
    let config_snapshot = {
        let mut candidate = state
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let prev_locale = candidate.general.locale.clone();
        patch.apply(&mut candidate.general);
        locale_changed = candidate.general.locale != prev_locale;
        validate_general(&mut candidate.general)?;
        candidate
    };
    config::save_config(&app, &config_snapshot)?;
    *state.config.lock().unwrap_or_else(|e| e.into_inner()) = config_snapshot.clone();
    // 语言变更 → 后端面向用户的文案（错误消息/托盘菜单）同步切换
    if locale_changed {
        crate::update_ui_locale(&app, &config_snapshot.general.locale);
    }
    config::broadcast_config(&app, &config_snapshot);
    Ok(())
}

/// 保存"上次使用的绘制预设"（工具/颜色/线宽/最近自定义色），下次启动沿用。
/// 由 overlay 在用户改动工具/颜色/线宽时（防抖后）调用。
///
/// 不广播 config-changed：这是 overlay 自身的会话状态回存，
/// 广播只会把陈旧快照弹回 overlay（用户在防抖窗口内的最新改动会被回滚）。
#[tauri::command]
pub fn save_drawing_prefs(
    app: AppHandle,
    state: State<'_, AppState>,
    tool: String,
    color: String,
    mut line_widths: LineWidthsConfig,
    recent_colors: Option<Vec<String>>,
) -> AppResult<()> {
    // 后端校验：工具必须在已知集合内，线宽钳制到合理范围
    if !KNOWN_TOOLS.contains(&tool.as_str()) {
        return Err(AppError::InvalidTool(tool));
    }
    clamp_line_widths(&mut line_widths);
    if !is_hex_color(&color) {
        return Err(AppError::InvalidColor(color));
    }
    // 最近自定义色：最多保留 4 个，非法 hex 过滤 + 单个长度钳制（防御异常 payload）
    let recent_colors = match recent_colors {
        Some(colors) => colors
            .into_iter()
            .filter(|c| is_hex_color(c))
            .map(|c| c.chars().take(32).collect::<String>())
            .take(4)
            .collect::<Vec<String>>(),
        None => state
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .general
            .recent_colors
            .clone(),
    };
    // 磁盘优先：候选快照上合并，落盘成功才提交内存（防内存/磁盘分裂）
    let config_snapshot = {
        let mut candidate = state
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        candidate.general.default_tool = tool;
        candidate.general.default_color = color;
        candidate.general.line_widths = line_widths;
        candidate.general.recent_colors = recent_colors;
        candidate
    };
    config::save_config(&app, &config_snapshot)?;
    *state.config.lock().unwrap_or_else(|e| e.into_inner()) = config_snapshot;
    Ok(())
}

#[tauri::command]
pub fn save_shortcuts(
    app: AppHandle,
    shortcuts: Shortcuts,
) -> AppResult<crate::shortcuts::SavedShortcuts> {
    shortcuts::save_shortcuts(&app, shortcuts)
}

/// 查询当前注册失败的全局快捷键（被其他程序占用）。
#[tauri::command]
pub fn get_shortcut_conflicts(app: AppHandle) -> Vec<String> {
    shortcuts::get_shortcut_conflicts(&app)
}

/// 查询后端真实覆盖层状态（含 revision/sessionId）：前端在失败路径上
/// 用它重新同步，不再盲目取反乐观状态（修复 A03）。持模式锁取快照
/// （收官审查 BE-2），快照不会落在模式转换中间态。
#[tauri::command]
pub fn get_overlay_status(state: State<'_, AppState>) -> OverlayStatus {
    state.status_snapshot()
}

#[tauri::command]
pub fn exit_drawing(app: AppHandle, state: State<'_, AppState>) -> AppResult<OverlayStatus> {
    overlay::deactivate_drawing(&app, &state, "ipc:exit_drawing")
}

#[tauri::command]
pub fn open_settings(app: AppHandle) {
    crate::open_settings(&app);
}

/// 开机自启动（Windows: HKCU Run 注册表项，后台零进程开销）
///
/// 幂等处理：目标状态已达成时直接返回成功。
/// 关键：auto-launch 的 disable() 会删除注册表值，若该值本就不存在
/// （从未启用过自启动），删除会返回 ERROR_FILE_NOT_FOUND（os error 2），
/// 因此必须先查询 is_enabled() 再决定是否真正执行 enable/disable。
#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> AppResult<()> {
    use tauri_plugin_autostart::ManagerExt;
    let current = app.autolaunch().is_enabled()?;
    if current == enabled {
        return Ok(());
    }
    if enabled {
        app.autolaunch().enable()?;
    } else {
        app.autolaunch().disable()?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_autostart(app: AppHandle) -> AppResult<bool> {
    use tauri_plugin_autostart::ManagerExt;
    Ok(app.autolaunch().is_enabled()?)
}

#[tauri::command]
pub fn enter_penetration_mode(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<OverlayStatus> {
    // 不吞错：失败传回前端，乐观翻转才有回滚依据（useOverlayModes）
    overlay::enter_penetration_mode(&app, &state, "ipc:enter_penetration")
}

#[tauri::command]
pub fn exit_penetration_mode(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<OverlayStatus> {
    overlay::exit_penetration_mode(&app, &state, "ipc:exit_penetration")
}

/// 同步板书模式标志（前端在板书开关时调用）：板书期间穿透不可用，
/// 全局热键/失焦自动穿透/手动切换一律被后端拒绝。
/// 与模式转换共用同一把模式锁；置位时若已处于穿透则原子退出穿透，
/// 退出失败时整体失败（标志不提交），错误传回前端供回滚。
#[tauri::command]
pub fn set_board_active(
    app: AppHandle,
    state: State<'_, AppState>,
    active: bool,
) -> AppResult<OverlayStatus> {
    overlay::set_board_active(&app, &state, active)
}

/// 窗口关闭请求：
/// - overlay：阻止销毁，走完整退出流程（deactivate_drawing：释放 ClipCursor、
///   mode=Hidden、板书复位、广播 hidden）——只裸 hide 会留下"光标仍被钳制、
///   后端模式还是 Drawing"的分裂状态（Alt+F4 场景）
/// - settings：允许关闭并销毁（用后即毁，不占资源）
pub fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == OVERLAY_LABEL {
            api.prevent_close();
            let app = window.app_handle();
            let state = app.state::<AppState>();
            if let Err(e) = overlay::deactivate_drawing(app, &state, "window:close") {
                crate::log::log(&format!("handle_window_event: overlay 关闭转退出失败: {e}"));
            }
        }
        // settings 窗口默认行为：关闭即销毁
    }
}

/// 失焦自动穿透：绘制中失去焦点 → 120ms 后若仍无焦点且非激活保护期，进入穿透模式。
/// 只处理 overlay 自己的失焦事件：settings 等其他窗口的失焦与本逻辑无关
///（此前不检查来源，关闭 settings 时会误触发自动穿透）。
pub fn handle_focus_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() != OVERLAY_LABEL {
        return;
    }
    let tauri::WindowEvent::Focused(focused) = event else {
        return;
    };
    if *focused {
        return;
    }
    let app = window.app_handle();
    let state = app.state::<AppState>();
    if state.activation_guard_active() {
        return;
    }
    // 板书模式期间禁止失焦自动穿透：板书是"专注书写"场景，
    // 用户点击其他窗口是为了参考而非操作，不应自动把鼠标放行。
    if state.board_active.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    // 应用自己的设置窗口获得焦点不算"失焦"：不触发自动穿透
    if app
        .get_webview_window(crate::SETTINGS_LABEL)
        .is_some_and(|w| w.is_focused().unwrap_or(false))
    {
        return;
    }
    // 单挂起标志：alt-tab 连按只挂起一个穿透线程，避免线程风暴
    if state
        .penetration_pending
        .swap(true, std::sync::atomic::Ordering::SeqCst)
    {
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(
            overlay::AUTO_PENETRATION_DELAY_MS,
        ));
        let state = app.state::<AppState>();
        // 消费挂起标志（允许后续失焦再次挂起）
        state
            .penetration_pending
            .store(false, std::sync::atomic::Ordering::SeqCst);
        // 醒来后重新检查激活保护与板书标志：等待期间可能已重新激活/进入板书
        if state.activation_guard_active() {
            return;
        }
        if state.board_active.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        // 复查 settings 焦点：120ms 等待期内用户可能点开了设置窗口
        //（设计约定"设置窗口获得焦点不算失焦"，延迟线程同样要遵守）
        if app
            .get_webview_window(crate::SETTINGS_LABEL)
            .is_some_and(|w| w.is_focused().unwrap_or(false))
        {
            return;
        }
        let mode = overlay::get_mode(&state);
        if mode == OverlayMode::Drawing {
            // 确认仍无焦点；查询失败时保守跳过（不进入穿透）
            if let Some(w) = app.get_webview_window(OVERLAY_LABEL) {
                match w.is_focused() {
                    Ok(false) => {
                        if let Err(e) =
                            overlay::enter_penetration_mode(&app, &state, "auto:focus-loss")
                        {
                            crate::log::log(&format!("handle_focus_event: 自动穿透失败: {e}"));
                        }
                    }
                    Ok(true) => {}
                    Err(e) => {
                        crate::log::log(&format!(
                            "handle_focus_event: is_focused 查询失败，跳过自动穿透: {e}"
                        ));
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_requires_drawing_mode() {
        // 六轮审查 P2-02：只允许 Drawing 模式开始截屏
        assert!(ensure_capture_allowed(&OverlayMode::Drawing).is_ok());
        let err = ensure_capture_allowed(&OverlayMode::Penetration).unwrap_err();
        assert!(
            matches!(err, AppError::InvalidState(_)),
            "Penetration 下截屏应返回 InvalidState，得到 {err:?}"
        );
        let err = ensure_capture_allowed(&OverlayMode::Hidden).unwrap_err();
        assert!(matches!(err, AppError::InvalidState(_)));
    }
}
