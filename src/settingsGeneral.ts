import type { GeneralConfig, GeneralPatch } from "./configTypes";

/** 设置窗口"常规设置"表单状态（与设置窗口 UI 一一对应） */
export interface GeneralFormState {
  locale: string;
  preserveDrawings: boolean;
  lineWidths: { stroke: number; highlighter: number; eraser: number };
  defaultTool: GeneralConfig["defaultTool"];
  defaultColor: string;
  boardDefault: "white" | "black";
  /** 最近自定义色（设置表单不编辑，仅透传显示，保存时不提交） */
  recentColors: string[];
  openSettingsOnStartup: boolean;
  exportDir: string | null;
}

/** 从后端配置构造表单状态（加载时调用；同时作为补丁比对的基线） */
export function toFormState(g: GeneralConfig): GeneralFormState {
  return {
    locale: g.locale,
    preserveDrawings: g.preserveDrawings,
    lineWidths: { ...g.lineWidths },
    defaultTool: g.defaultTool,
    defaultColor: g.defaultColor,
    boardDefault: g.boardDefault ?? "white",
    recentColors: [...(g.recentColors ?? [])],
    openSettingsOnStartup: g.openSettingsOnStartup,
    exportDir: g.exportDir ?? null,
  };
}

/**
 * 构造 save_general 补丁（审查 A12/A13 的前端半边）：
 * 只包含"当前表单 vs 加载时基线"实际变化的字段；recentColors 不属于
 * 设置表单，永远不进补丁——后端把补丁合并到"最新"配置上，未提供的
 * 字段保留当前值，设置窗口打开期间 overlay 保存的绘制预设不会被
 * 旧表单覆盖。exportDir 显式携带（null = 清空回桌面）。
 * 独立成纯函数以便单测锁定。
 */
export function buildGeneralPatch(
  current: GeneralFormState,
  baseline: GeneralFormState | null,
): GeneralPatch {
  const b = baseline;
  const patch: GeneralPatch = {};
  if (!b || current.locale !== b.locale) patch.locale = current.locale;
  if (!b || current.preserveDrawings !== b.preserveDrawings) {
    patch.preserveDrawings = current.preserveDrawings;
  }
  if (
    !b ||
    current.lineWidths.stroke !== b.lineWidths.stroke ||
    current.lineWidths.highlighter !== b.lineWidths.highlighter ||
    current.lineWidths.eraser !== b.lineWidths.eraser
  ) {
    patch.lineWidths = { ...current.lineWidths };
  }
  if (!b || current.defaultTool !== b.defaultTool) {
    patch.defaultTool = current.defaultTool;
  }
  if (!b || current.defaultColor !== b.defaultColor) {
    patch.defaultColor = current.defaultColor;
  }
  if (!b || current.boardDefault !== b.boardDefault) {
    patch.boardDefault = current.boardDefault;
  }
  if (!b || current.openSettingsOnStartup !== b.openSettingsOnStartup) {
    patch.openSettingsOnStartup = current.openSettingsOnStartup;
  }
  if (!b || current.exportDir !== b.exportDir) {
    patch.exportDir = current.exportDir;
  }
  return patch;
}
