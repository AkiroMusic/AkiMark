use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::config::Shortcuts as ShortcutConfig;
use crate::error::{AppError, AppResult};
use crate::overlay::{self, AppState};

/// save_shortcuts 的结果：实际生效的绑定 + 注册失败的键（被其他程序占用）。
/// effective 是运行时真实注册的绑定；磁盘配置、返回值与注册状态三者一致
///（修复：此前"新键失败、旧键恢复成功"时配置仍记录失败的新键）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedShortcuts {
    pub effective: ShortcutConfig,
    pub conflicts: Vec<String>,
}

/// 注册全部全局快捷键（先注销再注册，支持配置变更）。
/// 单个热键被系统占用时不中断启动，收集冲突并广播给前端（设置窗口显示）。
pub fn register_shortcuts(app: &AppHandle) -> AppResult<()> {
    let state = app.state::<AppState>();
    let config = state
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let shortcuts = config.shortcuts;

    // 启动路径注销失败仅记录：全新进程通常没有已注册热键，继续注册是安全的。
    if let Err(e) = app.global_shortcut().unregister_all() {
        crate::log::log(&format!("register_shortcuts: unregister_all 失败: {e}"));
    }

    let mut conflicts: Vec<String> = Vec::new();
    if !register_one(app, &shortcuts.toggle_drawing, |app, state| {
        overlay::toggle_drawing(app, state, "hotkey:toggle_drawing")
    }) {
        conflicts.push(shortcuts.toggle_drawing.clone());
    }
    if !register_one(app, &shortcuts.clear_drawing, |app, _state| {
        let _ = app.emit("clear-drawing", true);
    }) {
        conflicts.push(shortcuts.clear_drawing.clone());
    }
    if !register_one(app, &shortcuts.toggle_penetration, |app, state| {
        overlay::toggle_penetration_mode(app, state)
    }) {
        conflicts.push(shortcuts.toggle_penetration.clone());
    }

    if !conflicts.is_empty() {
        // 记录冲突状态（供 get_shortcut_conflicts 查询）
        *state
            .shortcut_conflicts
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = conflicts.clone();
        // 广播冲突给前端（设置窗口 / 覆盖层均可监听）
        let _ = app.emit("shortcut-conflict", conflicts.clone());
    } else {
        state
            .shortcut_conflicts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    Ok(())
}

/// 查询当前注册失败的全局快捷键（被其他程序占用）。
pub fn get_shortcut_conflicts(app: &AppHandle) -> Vec<String> {
    let state = app.state::<AppState>();
    let conflicts = state
        .shortcut_conflicts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    conflicts
}

/// 注册单个快捷键，返回是否成功（用于保存时判断冲突）。
fn register_one(
    app: &AppHandle,
    accel: &str,
    handler: impl Fn(&AppHandle, &State<'_, AppState>) + Send + Sync + 'static,
) -> bool {
    if accel.trim().is_empty() {
        return true; // 空 = 未绑定，不算冲突
    }
    let Ok(shortcut) = accel.parse::<Shortcut>() else {
        crate::log::log(&format!("register_shortcuts: 无效快捷键: {accel}"));
        return false;
    };

    let result = app
        .global_shortcut()
        .on_shortcut(shortcut, move |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let state = app.state::<AppState>();
                handler(app, &state);
            }
        });
    match result {
        Ok(_) => true,
        Err(e) => {
            crate::log::log(&format!(
                "register_shortcuts: 注册快捷键 {accel} 失败（可能被其他程序占用）: {e}"
            ));
            false
        }
    }
}

/// 单个绑定的注册结果解析（纯函数 seam，测试注入 register，无需 tauri mock）。
///
/// 语义：
/// - 新键注册成功 → 生效值 = 新键，无冲突；
/// - 新键失败：
///   - 旧值 == 新值（外部占用）→ 生效值清空（未绑定），冲突 = [新值]；
///   - 旧值注册成功 → 生效值 = 旧值（回滚真实生效），冲突 = [新值]；
///   - 旧值也失败 → 生效值清空，冲突 = [新值, 旧值]；
///   - 旧值为空（此前未绑定）→ 生效值保持空，冲突 = [新值]。
///
/// 生效值是唯一被写盘/提交的结果——修复此前"旧键恢复成功但配置仍记录
/// 失败新键"的三方不一致（系统用旧键、磁盘记新键、界面显示新键）。
fn resolve_binding(
    requested: &str,
    old: &str,
    mut register: impl FnMut(&str) -> bool,
) -> (String, Vec<String>) {
    if register(requested) {
        return (requested.to_string(), Vec::new());
    }
    let mut conflicts = vec![requested.to_string()];
    if old == requested {
        return (String::new(), conflicts);
    }
    if register(old) {
        (old.to_string(), conflicts)
    } else {
        conflicts.push(old.to_string());
        (String::new(), conflicts)
    }
}

/// 校验快捷键字符串可解析（保存前校验）。
pub fn validate_shortcut(accel: &str) -> AppResult<()> {
    if accel.trim().is_empty() {
        return Ok(());
    }
    accel
        .parse::<Shortcut>()
        .map_err(|_| AppError::InvalidShortcut(accel.into()))?;
    Ok(())
}

/// 校验提交的快捷键集合内无重复绑定（重复无意义，且会误报"与其他程序冲突"）。
/// 按解析后的键值判断语义等价：修饰键顺序与别名（Control/Ctrl、CmdOrCtrl）
/// 不产生假重复，也不漏检真重复。
pub fn validate_no_duplicates(shortcuts: &ShortcutConfig) -> AppResult<()> {
    let mut seen = std::collections::HashSet::new();
    for s in [
        &shortcuts.toggle_drawing,
        &shortcuts.clear_drawing,
        &shortcuts.toggle_penetration,
    ] {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            continue; // 空 = 未绑定
        }
        let parsed = trimmed
            .parse::<Shortcut>()
            .map_err(|_| AppError::InvalidShortcut(s.into()))?;
        if !seen.insert(parsed) {
            return Err(AppError::DuplicateShortcut(trimmed.into()));
        }
    }
    Ok(())
}

/// 保存快捷键并重注册；返回实际生效的绑定与注册失败的键（被其他程序占用）。
///
/// 顺序：校验 → 注销全部 → 逐项注册解析出 effective → 落盘 effective →
/// 提交内存 → 广播。unregister_all 失败说明处理器状态未知，直接终止保存
///（不进入"状态未知却报成功"的路径）；effective 落盘失败重试一次，仍失败
/// 则如实返回错误（运行时已是 effective 绑定，磁盘暂留旧值，下次成功保存
/// 或重启以内存为准自愈）。
pub fn save_shortcuts(app: &AppHandle, shortcuts: ShortcutConfig) -> AppResult<SavedShortcuts> {
    // 集合内去重校验（语义等价判定）
    validate_no_duplicates(&shortcuts)?;
    // 校验全部
    validate_shortcut(&shortcuts.toggle_drawing)?;
    validate_shortcut(&shortcuts.clear_drawing)?;
    validate_shortcut(&shortcuts.toggle_penetration)?;

    let state = app.state::<AppState>();
    // 先克隆旧配置并释放锁，再执行 FFI 注册（避免持锁跨 FFI 调用）
    let old_config = state
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let old_shortcuts = old_config.shortcuts.clone();

    if let Err(e) = app.global_shortcut().unregister_all() {
        crate::log::log(&format!(
            "save_shortcuts: unregister_all 失败，终止保存（处理器状态未知）: {e}"
        ));
        return Err(AppError::Shortcut(e));
    }

    let mut conflicts: Vec<String> = Vec::new();
    let (eff_drawing, c) = resolve_binding(
        &shortcuts.toggle_drawing,
        &old_shortcuts.toggle_drawing,
        |accel| {
            register_one(app, accel, |app, state| {
                overlay::toggle_drawing(app, state, "hotkey:toggle_drawing")
            })
        },
    );
    conflicts.extend(c);
    let (eff_clear, c) = resolve_binding(
        &shortcuts.clear_drawing,
        &old_shortcuts.clear_drawing,
        |accel| {
            register_one(app, accel, |app, _state| {
                let _ = app.emit("clear-drawing", true);
            })
        },
    );
    conflicts.extend(c);
    let (eff_penetration, c) = resolve_binding(
        &shortcuts.toggle_penetration,
        &old_shortcuts.toggle_penetration,
        |accel| register_one(app, accel, overlay::toggle_penetration_mode),
    );
    conflicts.extend(c);

    let mut new_config = old_config.clone();
    new_config.shortcuts = ShortcutConfig {
        toggle_drawing: eff_drawing,
        clear_drawing: eff_clear,
        toggle_penetration: eff_penetration,
    };

    // effective（含回滚结果）落盘；失败重试一次，仍失败如实报错
    if let Err(e) = crate::config::save_config(app, &new_config) {
        crate::log::log(&format!(
            "save_shortcuts: effective 落盘失败（重试前）: {e}"
        ));
        std::thread::sleep(std::time::Duration::from_millis(50));
        crate::config::save_config(app, &new_config)?;
    }

    // 更新内存配置并广播（磁盘已确认 effective 后才提交）
    *state.config.lock().unwrap_or_else(|e| e.into_inner()) = new_config.clone();
    crate::config::broadcast_config(app, &new_config);

    // 同步冲突状态
    *state
        .shortcut_conflicts
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = conflicts.clone();

    Ok(SavedShortcuts {
        effective: new_config.shortcuts,
        conflicts,
    })
}

#[cfg(test)]
mod tests {
    use super::{resolve_binding, validate_no_duplicates, validate_shortcut};
    use crate::config::Shortcuts as ShortcutConfig;
    use crate::error::AppError;

    #[test]
    fn binding_new_succeeds() {
        let (effective, conflicts) =
            resolve_binding("Ctrl+Shift+R", "Ctrl+Alt+R", |accel| accel != "occupied");
        assert_eq!(effective, "Ctrl+Shift+R");
        assert!(conflicts.is_empty());
    }

    #[test]
    fn binding_new_fail_old_restored() {
        // A01 回归：新键失败、旧键恢复成功 → 生效值必须是旧键，
        // 此前实现会在这里把失败的新键留在配置里（三方不一致）
        let (effective, conflicts) = resolve_binding("Ctrl+Shift+R", "Ctrl+Alt+R", |accel| {
            accel == "Ctrl+Alt+R" || accel == "unbound-ok"
        });
        assert_eq!(effective, "Ctrl+Alt+R");
        assert_eq!(conflicts, vec!["Ctrl+Shift+R"]);
    }

    #[test]
    fn binding_both_fail_clears() {
        let (effective, conflicts) = resolve_binding("Ctrl+Shift+R", "Ctrl+Alt+R", |_| false);
        assert_eq!(effective, "");
        assert_eq!(conflicts, vec!["Ctrl+Shift+R", "Ctrl+Alt+R"]);
    }

    #[test]
    fn binding_same_old_and_new_fail_clears() {
        // 用户重新保存一个被外部占用的原绑定：不再重复注册，生效值清空
        let (effective, conflicts) = resolve_binding("Ctrl+Shift+R", "Ctrl+Shift+R", |_| false);
        assert_eq!(effective, "");
        assert_eq!(conflicts, vec!["Ctrl+Shift+R"]);
    }

    #[test]
    fn binding_unbound_old_stays_unbound() {
        // 旧值为空（此前未绑定）：新键失败 → 生效值保持未绑定，不得保留失败的新键
        let (effective, conflicts) = resolve_binding("Ctrl+Shift+R", "", |accel| {
            accel.is_empty() // 空 = 未绑定，register_one 视为成功
        });
        assert_eq!(effective, "");
        assert_eq!(conflicts, vec!["Ctrl+Shift+R"]);
    }

    #[test]
    fn valid_shortcuts_pass() {
        for accel in [
            "Ctrl+Shift+R",
            "Ctrl+Alt+C",
            "Ctrl+Shift+X",
            "Alt+F4",
            "F12",
            "Ctrl+1",
            "CmdOrCtrl+Shift+P",
            "Super+L",
            "Shift+Alt+Insert",
        ] {
            assert!(
                validate_shortcut(accel).is_ok(),
                "应接受合法快捷键: {accel}"
            );
        }
    }

    #[test]
    fn empty_shortcut_is_allowed() {
        // 空 = 未绑定，合法（register_one 也按此处理）
        assert!(validate_shortcut("").is_ok());
        assert!(validate_shortcut("   ").is_ok());
    }

    #[test]
    fn invalid_shortcuts_are_rejected() {
        for accel in [
            "Ctrl+",
            "+R",
            "Ctrl++Shift",
            "NOT_A_KEY",
            "123",
            "Ctrl Ctrl+R",
        ] {
            let err = validate_shortcut(accel).unwrap_err();
            assert!(
                matches!(err, AppError::InvalidShortcut(_)),
                "应拒绝非法快捷键 {accel:?}，得到 {err:?}"
            );
        }
    }

    #[test]
    fn shortcut_parse_rejects_unknown_modifiers() {
        assert!(validate_shortcut("Hyper+Shift+R").is_err());
    }

    #[test]
    fn duplicate_shortcuts_are_rejected() {
        let dup = ShortcutConfig {
            toggle_drawing: "Ctrl+Shift+R".into(),
            clear_drawing: "Ctrl+Shift+R".into(),
            toggle_penetration: "Ctrl+Shift+X".into(),
        };
        let err = validate_no_duplicates(&dup).unwrap_err();
        assert!(
            matches!(err, AppError::DuplicateShortcut(_)),
            "应拒绝重复快捷键，得到 {err:?}"
        );
        // 空白值不算重复（空 = 未绑定）
        let ok = ShortcutConfig {
            toggle_drawing: "".into(),
            clear_drawing: "".into(),
            toggle_penetration: "Ctrl+Shift+X".into(),
        };
        assert!(validate_no_duplicates(&ok).is_ok());
    }

    #[test]
    fn duplicates_detected_semantically() {
        // 语义等价：修饰键顺序与别名不同但解析结果相同的绑定视为重复
        let dup = ShortcutConfig {
            toggle_drawing: "Ctrl+Shift+R".into(),
            clear_drawing: "Shift+Ctrl+R".into(),
            toggle_penetration: "Control+Shift+R".into(),
        };
        let err = validate_no_duplicates(&dup).unwrap_err();
        assert!(
            matches!(err, AppError::DuplicateShortcut(_)),
            "语义重复应被拒绝，得到 {err:?}"
        );
    }
}
