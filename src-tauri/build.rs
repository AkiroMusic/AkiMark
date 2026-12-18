fn main() {
    // 显式登记应用命令（T9：IPC 收窄第一步）：
    // tauri-build 为每个命令自动生成 allow-<command>/deny-<command> 权限，
    // capability 文件按窗口最小集授予（见 capabilities/*.json）。
    // 未在 capability 中授予的命令，任何窗口调用都会被运行时 ACL 拒绝。
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_config",
            "save_general",
            "save_drawing_prefs",
            "save_shortcuts",
            "get_shortcut_conflicts",
            "get_overlay_status",
            "exit_drawing",
            "enter_penetration_mode",
            "exit_penetration_mode",
            "set_board_active",
            "capture_screen",
            "save_export",
            "copy_png_to_clipboard",
            // open_settings：仅由后端（托盘/单实例）调用，不对任何窗口授权
            "open_settings",
            "set_autostart",
            "get_autostart",
        ]),
    ))
    .expect("failed to run tauri-build");
}
