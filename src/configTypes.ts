/** 与 src-tauri/src/config.rs 对应的前端类型（Rust camelCase serde） */

export interface LineWidthsConfig {
  stroke: number;
  highlighter: number;
  eraser: number;
}

export interface Shortcuts {
  toggleDrawing: string;
  clearDrawing: string;
  togglePenetration: string;
}

export interface GeneralConfig {
  locale: string;
  preserveDrawings: boolean;
  lineWidths: LineWidthsConfig;
  defaultTool:
    | "pen"
    | "highlighter"
    | "eraser"
    | "line"
    | "rect"
    | "circle"
    | "arrow"
    | "text"
    | "fading"
    | "blur"
    | "counter";
  defaultColor: string;
  /** 默认板书底色（白板 / 黑板） */
  boardDefault: "white" | "black";
  /** 最近使用的自定义颜色（工具栏取色器加入，最多 4 个） */
  recentColors: string[];
  openSettingsOnStartup: boolean;
  exportDir: string | null;
}

export interface AppConfig {
  shortcuts: Shortcuts;
  general: GeneralConfig;
}

/** save_general 载荷：字段级补丁，仅包含设置窗口实际修改的字段。
 * recentColors 不在设置表单编辑，永远不出现在补丁里（审查 A12）。 */
export interface GeneralPatch {
  locale?: string;
  preserveDrawings?: boolean;
  lineWidths?: LineWidthsConfig;
  defaultTool?: GeneralConfig["defaultTool"];
  defaultColor?: string;
  boardDefault?: "white" | "black";
  openSettingsOnStartup?: boolean;
  exportDir?: string | null;
}

/** save_shortcuts 返回：实际生效的绑定 + 注册失败的键（被其他程序占用） */
export interface SavedShortcuts {
  effective: Shortcuts;
  conflicts: string[];
}
