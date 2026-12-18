use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::config::AppConfig;
use crate::error::AppResult;
use crate::win32;

/// 覆盖层模式状态机：Hidden → Drawing → Penetration
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OverlayMode {
    Hidden,
    Drawing,
    Penetration,
}

/// 后端真实状态快照：转换命令的返回值与模式事件载荷共用。
/// revision 单调递增（每次模式提交 +1）：前端据此丢弃迟到的旧事件/旧响应，
/// 不让旧转换覆盖新转换的前端状态（修复 A03/A04 的迟到写入）。
/// sessionId 在从 Hidden 激活时递增：前端据此识别"新会话"边界。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    pub mode: OverlayMode,
    pub board_active: bool,
    pub revision: u64,
    pub session_id: u64,
}

/// overlay-mode-changed 事件载荷：kind 保留原字符串语义（drawing /
/// drawing-return / penetration / hidden），status 附带可校验的真实状态。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayModeEvent {
    pub kind: &'static str,
    pub status: OverlayStatus,
}

/// 激活保护时长：激活后这段时间内忽略失焦自动穿透（ms）
pub const ACTIVATION_GUARD_MS: u64 = 600;
/// 截屏隐藏窗口后等待 DWM 完成合成的时长（ms）
pub const CAPTURE_HIDE_SETTLE_MS: u64 = 80;
/// 截屏后延迟复位激活保护的时长（ms）
pub const CAPTURE_GUARD_RESET_MS: u64 = 150;
/// 失焦后自动穿透的延迟（ms）
pub const AUTO_PENETRATION_DELAY_MS: u64 = 120;

/// 应用级可变状态
pub struct AppState {
    pub config: Mutex<AppConfig>,
    pub mode: Mutex<OverlayMode>,
    /// 激活保护：激活后一小段时间内，工具栏抢焦点不触发自动穿透。
    /// 用活跃臂计数器实现：arm 时 +1，disarm 时 -1，>0 即激活。
    /// 计数语义保证短臂复位不会清掉长臂（旧 bool+代际方案存在此缺陷）。
    pub activation_guard: Arc<AtomicU32>,
    /// 板书模式激活中（前端在板书开关时同步）：板书期间穿透不可用，
    /// 手动切换、全局热键、失焦自动穿透一律拒绝。
    pub board_active: Arc<AtomicBool>,
    /// 失焦自动穿透线程是否已挂起（防 alt-tab 连按导致线程风暴）
    pub penetration_pending: Arc<AtomicBool>,
    /// 截屏生命周期租约：hide → BitBlt → 重显期间为 true。此间激活一律
    /// 拒绝——重显 overlay 会污染缩放/马赛克/导出底图（四轮审查 P2-02）；
    /// 退出标注不受限。
    pub capture_in_progress: Arc<AtomicBool>,
    /// 当前注册失败的全局快捷键（被其他程序占用）
    pub shortcut_conflicts: Mutex<Vec<String>>,
    /// 模式状态版本号：每次模式提交 +1（OverlayStatus.revision）
    pub status_revision: AtomicU64,
    /// 会话代际：从 Hidden 激活时 +1（OverlayStatus.sessionId）
    pub session_id: AtomicU64,
}

impl AppState {
    pub fn new(config: AppConfig) -> Self {
        Self {
            config: Mutex::new(config),
            mode: Mutex::new(OverlayMode::Hidden),
            activation_guard: Arc::new(AtomicU32::new(0)),
            board_active: Arc::new(AtomicBool::new(false)),
            penetration_pending: Arc::new(AtomicBool::new(false)),
            capture_in_progress: Arc::new(AtomicBool::new(false)),
            shortcut_conflicts: Mutex::new(Vec::new()),
            status_revision: AtomicU64::new(0),
            session_id: AtomicU64::new(0),
        }
    }

    /// 模式提交后递增状态版本（转换核心在持锁状态下调用）
    pub fn bump_status_revision(&self) {
        self.status_revision.fetch_add(1, Ordering::SeqCst);
    }

    /// 新会话开始（从 Hidden 激活）时递增会话代际，返回新值
    pub fn begin_session(&self) -> u64 {
        self.session_id.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 当前状态快照（调用方已持有模式锁；revision 与 mode 同锁内推进，
    /// 快照内部自洽）。get_overlay_status 经 status_snapshot 持锁取快照，
    /// 不得再走无锁的 get_mode + status 组合。
    pub fn status(&self, mode: OverlayMode) -> OverlayStatus {
        OverlayStatus {
            mode,
            board_active: self.board_active.load(Ordering::SeqCst),
            revision: self.status_revision.load(Ordering::SeqCst),
            session_id: self.session_id.load(Ordering::SeqCst),
        }
    }

    /// 持锁状态快照（get_overlay_status 用，收官审查 BE-2）：与模式转换
    /// 共用同一临界区，快照不会落在转换中间态。status() 只读原子量、无
    /// 二次加锁，锁内调用无死锁风险。
    pub fn status_snapshot(&self) -> OverlayStatus {
        let mode = *self.mode.lock().unwrap_or_else(|e| e.into_inner());
        self.status(mode)
    }

    /// 置位激活保护（活跃臂 +1）。可重叠：多次置位需对应多次复位。
    pub fn arm_activation_guard(&self) {
        self.activation_guard.fetch_add(1, Ordering::SeqCst);
    }

    /// 复位激活保护（活跃臂 -1，饱和到 0，不会下溢）。
    /// 兼容性说明：新版 Rust 将 AtomicU32::fetch_update 更名为 try_update
    ///（旧名 deprecated，CI -D warnings 下视为错误），旧工具链（< 更名版本）
    /// 尚无 try_update。两端兼容的做法：保留旧名 + allow(deprecated)，
    /// 待最低工具链跨过更名版本后改名并移除 allow。
    #[allow(deprecated)]
    pub fn disarm_activation_guard(&self) {
        let _ = self
            .activation_guard
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |v| {
                if v > 0 {
                    Some(v - 1)
                } else {
                    None
                }
            });
    }

    /// 激活保护是否生效（活跃臂 > 0）。
    pub fn activation_guard_active(&self) -> bool {
        self.activation_guard.load(Ordering::SeqCst) > 0
    }
}

pub const OVERLAY_LABEL: &str = "overlay";

/// 部分失败回滚时的鼠标交互恢复值（纯函数，可单测）：
/// 回滚前的真实模式是 Penetration → 保持 ignore=true（穿透外观不变）；
/// 其余（Drawing）→ 恢复可交互。修复此前 hide 失败一律恢复可交互、
/// 会把穿透态窗口变成拦截鼠标的分裂状态。
fn rollback_ignore_events(prior: OverlayMode) -> bool {
    prior == OverlayMode::Penetration
}

pub fn get_mode(state: &State<'_, AppState>) -> OverlayMode {
    *state.mode.lock().unwrap_or_else(|e| e.into_inner())
}

/// 转换核心约定：调用方已持有 `state.mode` 锁，临界区覆盖从第一个窗口 API
/// 到模式提交、事件广播的**完整系统状态转换**。锁内只做窗口查找、窗口 API、
/// Win32 调用、日志与 emit——不回调本项目代码、不二次加锁（emit 是异步广播，
/// 前端事件处理器里的 invoke 会排队等锁，不阻塞）。事件在提交后、锁释放前
/// 发出：事件顺序 = 提交顺序，先完成的转换不会被后完成者的迟到事件覆盖。
///
/// 此前 activate 全程无锁、toggle 在锁外读模式再分发、exit 的光标钳制与事件
/// 落在锁外：并发交错可造成"后端模式、窗口实际行为、前端状态"三方不一致
///（三轮审查 P1-01）。
///
/// 并发测试边界：tauri 窗口 API 无法在单测中 mock（需 trait 抽象大重构），
/// 交错正确性由"单锁贯穿 + 判定在锁内"的结构性保证 + 真机 QA 覆盖。
///
/// 进入绘制模式核心：定位 → 置顶 → 可交互 → 显示 → 聚焦 → 钳制 → 提交。
/// source：触发来源标签（日志时间线用，八轮审查）。
fn activate_drawing_locked(
    app: &AppHandle,
    state: &State<'_, AppState>,
    m: &mut OverlayMode,
    source: &str,
) -> AppResult<()> {
    // 截屏生命周期（四轮审查 P2-02）：hide → BitBlt → 重显期间 overlay 必须
    // 保持隐藏，激活一律拒绝。no-op 而非错误——热键窗口期内的按下无效，
    // 再按一次即可（不引入延迟重放机制）；截屏自身在模式锁内先置租约再
    // 隐藏窗口，本检查与 hide 不可能交错。
    if state.capture_in_progress.load(Ordering::SeqCst) {
        crate::log::log("activate_drawing: 截屏进行中，暂缓激活");
        return Ok(());
    }
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or(crate::error::AppError::WindowNotFound(OVERLAY_LABEL.into()))?;

    // Windows 快速路径：一次性 SetWindowPos 定位 + 置顶；失败回退 Tauri API。
    // 光标钳制推迟到 show/set_focus 全部成功之后执行（见下）：
    // 若在定位阶段就 ClipCursor，激活序列任一步失败（? 提前返回）会留下
    // "光标被钳制但窗口不可见、模式仍是 Hidden"的卡死态。
    #[cfg(target_os = "windows")]
    let clip_rect: Option<(i32, i32, u32, u32)> = {
        match window.hwnd() {
            Ok(hwnd) => match win32::get_cursor_monitor_rect() {
                Some((x, y, w, h)) => {
                    if win32::position_window_on_monitor(hwnd.0, x, y, w, h) {
                        Some((x, y, w, h))
                    } else {
                        crate::log::log(
                            "activate_drawing: position_window_on_monitor 失败，回退 Tauri API",
                        );
                        fallback_position(&window);
                        None
                    }
                }
                None => {
                    crate::log::log(
                        "activate_drawing: get_cursor_monitor_rect 失败，回退 Tauri API",
                    );
                    fallback_position(&window);
                    None
                }
            },
            Err(e) => {
                crate::log::log(&format!(
                    "activate_drawing: hwnd() 失败: {e}，回退 Tauri API"
                ));
                fallback_position(&window);
                None
            }
        }
    };

    window.set_always_on_top(true)?;
    window.set_ignore_cursor_events(false)?;
    window.show()?;
    if let Err(e) = window.set_focus() {
        // 部分失败回滚：窗口已可见但无法聚焦，尽力恢复一致的 Hidden 形态
        //（模式保持 Hidden；本函数尚未执行 ClipCursor，故不调 release_cursor
        // ——ClipCursor(NULL) 会误清其他程序设置的钳制）
        let _ = window.hide();
        let _ = window.set_ignore_cursor_events(true);
        crate::log::log(&format!(
            "activate_drawing: set_focus 失败，已回滚隐藏: {e}"
        ));
        return Err(e.into());
    }

    // 窗口已可见且聚焦，此时钳制光标才安全（见上）
    #[cfg(target_os = "windows")]
    if let Some((x, y, w, h)) = clip_rect {
        win32::clip_cursor(x, y, w, h);
    }

    // 从 Hidden 激活：开启新会话（前端据此识别会话边界）
    state.begin_session();
    *m = OverlayMode::Drawing;
    state.bump_status_revision();
    crate::log::log(&format!("[mode] {source}: Hidden → Drawing"));
    let _ = app.emit(
        "overlay-mode-changed",
        OverlayModeEvent {
            kind: "drawing",
            status: state.status(OverlayMode::Drawing),
        },
    );
    Ok(())
}

/// Tauri API 兜底定位：把窗口移到当前显示器并铺满（Win32 快速路径失败时）。
fn fallback_position(window: &tauri::WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let pos = monitor.position();
    let size = monitor.size();
    if let Err(e) = window.set_position(tauri::PhysicalPosition::new(pos.x, pos.y)) {
        crate::log::log(&format!("activate_drawing: set_position 回退失败: {e}"));
    }
    if let Err(e) = window.set_size(tauri::PhysicalSize::new(size.width, size.height)) {
        crate::log::log(&format!("activate_drawing: set_size 回退失败: {e}"));
    }
}

/// 退出绘制模式：隐藏窗口、释放光标限制（模式锁贯穿完整转换）。
pub fn deactivate_drawing(
    app: &AppHandle,
    state: &State<'_, AppState>,
    source: &str,
) -> AppResult<OverlayStatus> {
    let mut m = state.mode.lock().unwrap_or_else(|e| e.into_inner());
    deactivate_drawing_locked(app, state, &mut m, source)?;
    Ok(state.status(OverlayMode::Hidden))
}

/// 退出绘制模式核心（锁已持有）。
fn deactivate_drawing_locked(
    app: &AppHandle,
    state: &State<'_, AppState>,
    m: &mut OverlayMode,
    source: &str,
) -> AppResult<()> {
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or(crate::error::AppError::WindowNotFound(OVERLAY_LABEL.into()))?;

    // 记录回滚前的真实模式：hide 失败时按它恢复交互性（Penetration → 保持穿透）
    let prior = *m;
    window.set_ignore_cursor_events(true)?;
    if let Err(e) = window.hide() {
        // 部分失败回滚：窗口仍在屏上，按回滚前模式恢复一致外观；
        // 模式保持不变，错误传回调用方
        let _ = window.set_ignore_cursor_events(rollback_ignore_events(prior));
        crate::log::log(&format!(
            "deactivate_drawing: hide 失败，已按 {prior:?} 回滚: {e}"
        ));
        return Err(e.into());
    }
    // 隐藏成功后才释放光标钳制：失败早退时钳制保持原状
    #[cfg(target_os = "windows")]
    win32::release_cursor();
    *m = OverlayMode::Hidden;
    state.bump_status_revision();
    crate::log::log(&format!("[mode] {source}: {prior:?} → Hidden"));
    // 离开绘制模式即结束板书模式（webview 重载后前端标志可能丢失，后端兜底复位）。
    // 直接写原子量：set_board_active 也取模式锁，锁内不得再入。
    state.board_active.store(false, Ordering::SeqCst);
    let _ = app.emit(
        "overlay-mode-changed",
        OverlayModeEvent {
            kind: "hidden",
            status: state.status(OverlayMode::Hidden),
        },
    );
    Ok(())
}

/// 切换标注模式。判定与执行在同一临界区内：
/// 两次并发 toggle 不可能都读到 Hidden 而双双执行 activate。
/// source：日志来源标签（hotkey / tray），八轮审查的结构化日志区分触发入口。
pub fn toggle_drawing(app: &AppHandle, state: &State<'_, AppState>, source: &str) {
    let result = {
        let mut m = state.mode.lock().unwrap_or_else(|e| e.into_inner());
        match *m {
            OverlayMode::Hidden => {
                // 激活保护窗口：600ms 内忽略失焦自动穿透。
                // 计数语义：若期间 capture_screen 又置位过，短臂复位不会清掉本臂。
                // （持锁 spawn 是安全的：延迟线程 600ms 后才 disarm，不取模式锁）
                state.arm_activation_guard();
                let app_for_thread = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(ACTIVATION_GUARD_MS));
                    let state = app_for_thread.state::<AppState>();
                    state.disarm_activation_guard();
                });
                activate_drawing_locked(app, state, &mut m, source)
            }
            _ => deactivate_drawing_locked(app, state, &mut m, source),
        }
    };
    if let Err(e) = result {
        crate::log::log(&format!("toggle_drawing 失败: {e}"));
    }
}

/// 进入穿透模式：标注保留可见，鼠标事件穿透到下方应用。
pub fn enter_penetration_mode(
    app: &AppHandle,
    state: &State<'_, AppState>,
    source: &str,
) -> AppResult<OverlayStatus> {
    let mut m = state.mode.lock().unwrap_or_else(|e| e.into_inner());
    enter_penetration_locked(app, state, &mut m, source)
}

/// 进入穿透核心（锁已持有）：检查-执行-提交原子化。
/// 持锁跨 OS 调用是安全的：锁内只做窗口查找与 Win32 风格切换，
/// 不会回调本项目代码、不会二次加锁。
/// 此前"先提交 Penetration 再执行 OS 操作"在 set_ignore_cursor_events
/// 失败时会把模式卡死在 Penetration（窗口实际仍拦截鼠标）。
fn enter_penetration_locked(
    app: &AppHandle,
    state: &State<'_, AppState>,
    m: &mut OverlayMode,
    source: &str,
) -> AppResult<OverlayStatus> {
    // 幂等：已在穿透模式 / 隐藏状态直接返回（no-op 返回真实状态，
    // 前端据此同步，不当作"已提交转换"）
    if *m == OverlayMode::Penetration || *m == OverlayMode::Hidden {
        return Ok(state.status(*m));
    }
    // 板书模式期间穿透不可用：手动切换、全局热键、失焦自动穿透统一拒绝。
    // board_active 的写入方（set_board_active）同样持有模式锁，此检查-执行
    // 与板书置位作为两个业务转换互斥（三轮审查 P2-01）。
    if state.board_active.load(Ordering::SeqCst) {
        // 通知前端弹提示（前端自身也会在板书模式下拦截 X/M 快捷键，这里兜底热键/自动穿透路径）
        let _ = app.emit("penetration-blocked", ());
        return Ok(state.status(*m));
    }
    // 截屏生命周期（五轮审查 P2-02）：截屏期间进入穿透会让穿透事件先到
    // 清零 zoom、截图 IPC 返回后又无条件重开倍率 → "穿透 ∧ 缩放"并存，
    // 违反 modeMutex 互斥。与激活同策略：no-op，截屏结束后再按一次即可
    //（前端 X 被 uiLocked 门控，此窗口内只有全局热键可达）。
    if state.capture_in_progress.load(Ordering::SeqCst) {
        crate::log::log("enter_penetration_mode: 截屏进行中，暂缓进入穿透");
        return Ok(state.status(*m));
    }
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or(crate::error::AppError::WindowNotFound(OVERLAY_LABEL.into()))?;
    // 失败时经 `?` 返回：锁随调用方释放，模式保持 Drawing，
    // 错误传回调用方（前端据此回滚乐观状态）
    window.set_ignore_cursor_events(true)?;
    // OS 切换成功后再释放光标钳制：此前先释放后切换，切换失败会留下
    // "模式仍是 Drawing 但光标钳制已丢"的中间态（无需回滚逻辑）
    #[cfg(target_os = "windows")]
    win32::release_cursor();
    let prior = *m;
    *m = OverlayMode::Penetration;
    state.bump_status_revision();
    crate::log::log(&format!("[mode] {source}: {prior:?} → Penetration"));
    let _ = app.emit(
        "overlay-mode-changed",
        OverlayModeEvent {
            kind: "penetration",
            status: state.status(OverlayMode::Penetration),
        },
    );
    Ok(state.status(OverlayMode::Penetration))
}

/// 退出穿透模式，回到绘制。
pub fn exit_penetration_mode(
    app: &AppHandle,
    state: &State<'_, AppState>,
    source: &str,
) -> AppResult<OverlayStatus> {
    let mut m = state.mode.lock().unwrap_or_else(|e| e.into_inner());
    exit_penetration_locked(app, state, &mut m, source)
}

/// 退出穿透核心（锁已持有）：可交互 → 提交 → 钳制 → 广播全部在同一临界区。
/// 此前光标钳制与事件在锁外执行：与并发的进入穿透交错会留下"后端已穿透、
/// 光标却被重新钳制、前端收到迟到 drawing-return"的三方不一致
///（三轮审查 P1-01A）。
fn exit_penetration_locked(
    app: &AppHandle,
    state: &State<'_, AppState>,
    m: &mut OverlayMode,
    source: &str,
) -> AppResult<OverlayStatus> {
    // 幂等：隐藏状态无需退出穿透（no-op 返回真实状态）
    if *m == OverlayMode::Hidden {
        return Ok(state.status(*m));
    }
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or(crate::error::AppError::WindowNotFound(OVERLAY_LABEL.into()))?;
    let prior = *m;
    window.set_ignore_cursor_events(false)?;
    *m = OverlayMode::Drawing;
    state.bump_status_revision();
    crate::log::log(&format!("[mode] {source}: {prior:?} → Drawing"));
    // 回到绘制模式：重新限制光标到 overlay 窗口（画布）所在显示器。
    // 不能按光标所在屏钳制：穿透期间光标可能已移到其他显示器，
    // 钳在光标屏会把用户困在没有画布的屏上（点击无响应）。
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        if let Some((x, y, w, h)) = win32::get_window_monitor_rect(hwnd.0) {
            win32::clip_cursor(x, y, w, h);
        }
    }
    // 用独立事件值：前端据此保留已有笔迹（区别于从隐藏激活的 "drawing"）
    let _ = app.emit(
        "overlay-mode-changed",
        OverlayModeEvent {
            kind: "drawing-return",
            status: state.status(OverlayMode::Drawing),
        },
    );
    Ok(state.status(OverlayMode::Drawing))
}

/// 切换穿透模式（全局热键入口）。判定与执行在同一临界区内，
/// 与 toggle_drawing 同理避免锁外读-判-行竞态。
pub fn toggle_penetration_mode(app: &AppHandle, state: &State<'_, AppState>) {
    let result = {
        let mut m = state.mode.lock().unwrap_or_else(|e| e.into_inner());
        match *m {
            OverlayMode::Penetration => {
                exit_penetration_locked(app, state, &mut m, "hotkey:toggle_penetration")
            }
            OverlayMode::Drawing => {
                enter_penetration_locked(app, state, &mut m, "hotkey:toggle_penetration")
            }
            _ => Ok(state.status(*m)),
        }
    };
    if let Err(e) = result {
        crate::log::log(&format!("toggle_penetration 失败: {e}"));
    }
}

/// 同步板书模式标志（前端在板书开关时调用）：板书期间穿透不可用。
/// 与模式转换共用同一把模式锁：板书置位与"进入穿透"作为两个业务状态
/// 转换互斥——若并发交错使带锁的进入穿透在标志置位前读取，此处收尾保证
/// `board_active=true` 与 `OverlayMode::Penetration` 不会同时成立
///（原子退出穿透后再置位，三轮审查 P2-01）。
/// 退出穿透失败时整体失败且标志不提交（四轮审查 P2-01），错误传回前端。
/// 返回置位后的真实状态快照（含最新 revision），供前端同步。
pub fn set_board_active(
    app: &AppHandle,
    state: &State<'_, AppState>,
    active: bool,
) -> AppResult<OverlayStatus> {
    let mut m = state.mode.lock().unwrap_or_else(|e| e.into_inner());
    let prior = *m;
    set_board_active_locked(&mut m, &state.board_active, active, |m| {
        // 测试 seam 的闭包签名是 AppResult<()>：退出成功后丢弃状态快照
        //（外层统一计算最终 status），失败原样传播、标志不得提交
        exit_penetration_locked(app, state, m, "ipc:set_board_active").map(|_| ())
    })?;
    // 标志本身是原子量（非模式）：提交后递增 revision，让前端能把
    // "板书标志变化"也纳入版本判定，迟到的旧状态不得覆盖新标志
    state.bump_status_revision();
    crate::log::log(&format!(
        "[mode] ipc:set_board_active: {prior:?} board_active={active}"
    ));
    Ok(state.status(*m))
}

/// 板书置位协调核心（纯逻辑，测试可注入退出穿透闭包，无需 mock tauri）。
/// 置位 true 且已处于穿透时先原子退出穿透：退出失败则整体失败，
/// 板书标志不得提交（否则 `board_active=true ∧ Penetration` 同时成立，
/// 与 enter_penetration_locked 的拒绝检查合起来构成完整互斥）。
/// 隐藏状态下拒绝置位（五轮审查 P2-01）：迟到的置位请求不得在
/// deactivate_drawing 复位标志后又把它打开。
fn set_board_active_locked(
    mode: &mut OverlayMode,
    board_active: &AtomicBool,
    active: bool,
    exit_penetration: impl FnOnce(&mut OverlayMode) -> AppResult<()>,
) -> AppResult<()> {
    if active && *mode == OverlayMode::Penetration {
        exit_penetration(mode)?;
    }
    if active && *mode == OverlayMode::Hidden {
        return Err(crate::error::AppError::InvalidState(
            "cannot activate board while overlay is hidden".into(),
        ));
    }
    board_active.store(active, Ordering::SeqCst);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;

    #[test]
    fn board_activation_requires_penetration_exit_success() {
        // 置位板书时已处于穿透：退出穿透失败 → 整体失败，
        // 模式保持 Penetration、标志不得提交（board_active=true ∧
        // Penetration 不得同时成立，四轮审查 P2-01）
        let mode = &mut OverlayMode::Penetration;
        let flag = AtomicBool::new(false);
        let err = set_board_active_locked(mode, &flag, true, |_| Err(AppError::CaptureFailed));
        assert!(err.is_err(), "退出穿透失败应整体失败");
        assert_eq!(*mode, OverlayMode::Penetration, "模式不得被改动");
        assert!(!flag.load(Ordering::SeqCst), "失败时标志不得置位");

        // 成功路径：模式先转为 Drawing，标志才置位
        set_board_active_locked(mode, &flag, true, |m| {
            *m = OverlayMode::Drawing;
            Ok(())
        })
        .unwrap();
        assert_eq!(*mode, OverlayMode::Drawing);
        assert!(flag.load(Ordering::SeqCst));
    }

    #[test]
    fn board_deactivation_does_not_attempt_penetration_exit() {
        // 退板书（active=false）与穿透无交互：不触发退出穿透闭包，
        // 仅复位标志（后端竞态下退板书到达时可能已是 Penetration）
        let mode = &mut OverlayMode::Penetration;
        let flag = AtomicBool::new(true);
        set_board_active_locked(mode, &flag, false, |_| -> AppResult<()> {
            panic!("deactivate 不应触发退出穿透");
        })
        .unwrap();
        assert!(!flag.load(Ordering::SeqCst));
        assert_eq!(*mode, OverlayMode::Penetration);
    }

    #[test]
    fn board_activation_rejected_while_hidden() {
        // 隐藏状态下拒绝置位（五轮审查 P2-01）：迟到的置位请求不得在
        // deactivate 复位标志后又把它打开；闭包不得被调用
        let mode = &mut OverlayMode::Hidden;
        let flag = AtomicBool::new(false);
        let err = set_board_active_locked(mode, &flag, true, |_| -> AppResult<()> {
            panic!("Hidden 状态不应触发退出穿透闭包");
        });
        assert!(err.is_err(), "Hidden 下置位板书应被拒绝");
        assert!(
            matches!(err, Err(AppError::InvalidState(_))),
            "应返回 InvalidState，得到 {err:?}"
        );
        assert!(!flag.load(Ordering::SeqCst), "标志不得置位");
        assert_eq!(*mode, OverlayMode::Hidden);
    }

    #[test]
    fn activation_guard_counter_overlap() {
        // 长臂（600ms）先置位，短臂（150ms）后置位：
        // 短臂复位不得清掉长臂，全部复位后才解除。
        let state = AppState::new(AppConfig::default());
        state.arm_activation_guard();
        state.arm_activation_guard();
        state.disarm_activation_guard();
        assert!(
            state.activation_guard_active(),
            "短臂复位不应清掉长臂的激活保护"
        );
        state.disarm_activation_guard();
        assert!(!state.activation_guard_active());
    }

    #[test]
    fn activation_guard_disarm_below_zero_is_saturated() {
        // 未置位就复位：不得下溢成负数（否则会永久激活）
        let state = AppState::new(AppConfig::default());
        state.disarm_activation_guard();
        assert!(!state.activation_guard_active());
        state.arm_activation_guard();
        state.disarm_activation_guard();
        state.disarm_activation_guard(); // 多复位一次：仍为 0
        assert!(!state.activation_guard_active());
    }

    #[test]
    fn rollback_ignore_events_follows_prior_mode() {
        // hide 失败回滚：Penetration 保持穿透外观（ignore=true），Drawing 恢复可交互
        assert!(rollback_ignore_events(OverlayMode::Penetration));
        assert!(!rollback_ignore_events(OverlayMode::Drawing));
        assert!(!rollback_ignore_events(OverlayMode::Hidden));
    }

    #[test]
    fn status_snapshot_reads_without_external_lock() {
        // get_overlay_status 经 status_snapshot 自取模式锁（收官审查 BE-2）：
        // 不要求调用方预持锁，且快照与当前模式一致
        let state = AppState::new(AppConfig::default());
        state.bump_status_revision();
        let status = state.status_snapshot();
        assert_eq!(status.mode, OverlayMode::Hidden);
        assert_eq!(status.revision, 1);
    }

    #[test]
    fn status_serializes_camel_case_with_counters() {
        // 前端契约：OverlayStatus 序列化为 camelCase，revision/sessionId 随提交推进
        let state = AppState::new(AppConfig::default());
        state.bump_status_revision();
        let status = state.status(OverlayMode::Drawing);
        let json = serde_json::to_string(&status).unwrap();
        assert!(json.contains("\"mode\":\"drawing\""), "{json}");
        assert!(json.contains("\"boardActive\":false"), "{json}");
        assert!(json.contains("\"revision\":1"), "{json}");
        assert!(json.contains("\"sessionId\":0"), "{json}");
        state.begin_session();
        assert_eq!(state.status(OverlayMode::Drawing).session_id, 1);
        // revision 不受会话切换影响：只随模式提交递增
        assert_eq!(state.status(OverlayMode::Drawing).revision, 1);
    }

    #[test]
    fn mode_event_serializes_kind_and_status() {
        let state = AppState::new(AppConfig::default());
        state.bump_status_revision();
        let event = OverlayModeEvent {
            kind: "drawing-return",
            status: state.status(OverlayMode::Drawing),
        };
        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("\"kind\":\"drawing-return\""), "{json}");
        assert!(json.contains("\"sessionId\":0"), "{json}");
    }
}
