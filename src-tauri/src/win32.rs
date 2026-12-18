use std::ffi::c_void;
use windows_sys::Win32::Foundation::{POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, HMONITOR, MONITORINFO,
    MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    ClipCursor, GetCursorPos, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE,
};

/// 光标所在显示器的物理像素矩形 (x, y, w, h)
pub fn get_cursor_monitor_rect() -> Option<(i32, i32, u32, u32)> {
    get_monitor_rect(get_cursor_monitor()?)
}

/// 指定 HWND 窗口所在显示器的物理像素矩形 (x, y, w, h)。
///
/// 与 get_cursor_monitor_rect 的区别：穿透模式下光标可能已移到其他显示器，
/// 退出穿透重新钳制光标时必须按窗口（画布）所在屏，而不是光标所在屏。
pub fn get_window_monitor_rect(hwnd: *mut c_void) -> Option<(i32, i32, u32, u32)> {
    unsafe {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if hmon.is_null() {
            return None;
        }
        get_monitor_rect(hmon)
    }
}

/// 光标所在显示器句柄（HMONITOR）
pub fn get_cursor_monitor() -> Option<HMONITOR> {
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return None;
        }
        // MONITOR_DEFAULTTONEAREST 保证返回非空句柄（点不在任何显示器内时返回最近的）
        Some(MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST))
    }
}

fn get_monitor_rect(monitor: HMONITOR) -> Option<(i32, i32, u32, u32)> {
    unsafe {
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) == 0 {
            return None;
        }
        let r = info.rcMonitor;
        Some((
            r.left,
            r.top,
            (r.right - r.left) as u32,
            (r.bottom - r.top) as u32,
        ))
    }
}

/// 一次性把窗口移动到光标所在显示器并置顶（混合 DPI 安全：WM_DPICHANGED 几何原子应用）。
/// 不再带 SWP_SHOWWINDOW（修复 A07）：显示动作统一由 activate 流程的
/// window.show() 在可失败步骤就绪后执行，避免定位阶段窗口提前可见、
/// 后续步骤失败时留下"可见窗口 + Hidden 模式"的部分状态。
pub fn position_window_on_monitor(hwnd: *mut c_void, x: i32, y: i32, w: u32, h: u32) -> bool {
    unsafe {
        let rect = RECT {
            left: x,
            top: y,
            right: x + w as i32,
            bottom: y + h as i32,
        };
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            SWP_NOACTIVATE,
        ) != 0
    }
}

/// 将光标限制在指定物理像素矩形内。
pub fn clip_cursor(x: i32, y: i32, w: u32, h: u32) -> bool {
    unsafe {
        let rect = RECT {
            left: x,
            top: y,
            right: x + w as i32,
            bottom: y + h as i32,
        };
        ClipCursor(&rect) != 0
    }
}

/// 释放光标限制。
pub fn release_cursor() {
    unsafe {
        ClipCursor(std::ptr::null());
    }
}
