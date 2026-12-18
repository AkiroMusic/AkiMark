import { ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { AppConfig, GeneralConfig } from "../configTypes";
import type { useDrawing } from "./useDrawing";

/**
 * 绘制预设的会话同步：config ⇄ 会话。
 *
 * 核心约定（防止"设置里改了线宽，保存后不生效"类回写覆盖 bug）：
 *
 * 1. applyConfig（仅启动 get_config 后调用）：完整应用绘制预设并记录基线；
 * 2. applyConfigUpdate（config-changed 事件路径）：先与基线比对——
 *    工具/颜色/线宽在设置里被改动（≠基线）时**采纳进会话**并更新基线；
 *    与基线相同（只是无关设置触发广播）则不动会话。
 *    早期版本无条件不动会话，导致设置侧的预设改动永远只在下次启动生效；
 * 3. persistDrawingPrefs 仅在有用户改动（字段级 dirty）时落盘——
 *    否则退出标注时的兜底落盘会把陈旧会话值写回 config，覆盖用户刚在
 *    设置里保存的值（曾在 overlay 会话与设置窗口之间来回踢皮球）。
 *
 * 字段级 dirty（审查 A13）：此前单一布尔 dirty 会被"采纳配置广播"整体清零，
 * 在途保存未落盘的"最近颜色"因此被静默丢弃——现在按字段记账，采纳广播只
 * 清除它真正覆盖的字段（tool/color/widths），recentColors 的脏状态保持，
 * 保存成功后按"当前值 vs 基线"比较重算，覆盖保存期间的新改动与外部采纳。
 */
export function usePrefsSync(deps: {
  drawing: ReturnType<typeof useDrawing>;
  boardDefault: ReturnType<typeof ref<"white" | "black">>;
  setLocale: (locale: "en" | "zh-CN") => void;
}) {
  /** 配置项 preserveDrawings：为 true 时退出/重进标注保留已有笔迹 */
  const preserveDrawings = ref(false);
  /** 最近使用的自定义颜色（取色器加入，随绘制预设持久化） */
  const recentColors = ref<string[]>([]);

  /** 上次已应用的绘制预设基线（config 侧快照，用于区分"设置侧改动"与"无关广播"） */
  let baseline: Pick<
    GeneralConfig,
    "defaultTool" | "defaultColor" | "lineWidths"
  > | null = null;

  /** 配置广播代际：外部采纳（applyConfigUpdate 采纳改动）时递增。
   * 保存成功推进基线前校验代际，防止旧保存响应覆盖新采纳的基线。 */
  let configEpoch = 0;

  /** 字段级脏状态：pending 用户改动（按字段记账） */
  const dirty = {
    tool: false,
    color: false,
    widths: false,
    recentColors: false,
  };
  function anyDirty(): boolean {
    return dirty.tool || dirty.color || dirty.widths || dirty.recentColors;
  }

  /** 应用配置守卫：批量赋值期间抑制"用户改动"回存 */
  let applyingConfig = false;
  let applyingConfigTimer: number | null = null;
  let prefsSaveTimer: number | null = null;
  let prefsSaveInFlight = false;
  let prefsSaveQueued = false;

  function guardBegin() {
    applyingConfig = true;
    if (applyingConfigTimer) window.clearTimeout(applyingConfigTimer);
    // watcher 是微任务，等它跑完再复位；定时器句柄 + 覆盖式复位，
    // 防止同一 tick 内两次 config 事件提前清掉守卫
    applyingConfigTimer = window.setTimeout(() => {
      applyingConfig = false;
      applyingConfigTimer = null;
    }, 0);
  }

  /** 启动时完整应用 config：绘制预设 + 通用设置，并记录基线 */
  function applyConfig(cfg: AppConfig) {
    guardBegin();
    const g = cfg.general;
    deps.drawing.currentTool.value = g.defaultTool;
    deps.drawing.currentColor.value = g.defaultColor;
    recentColors.value = g.recentColors ?? [];
    deps.drawing.lineWidths.value = {
      stroke: g.lineWidths.stroke,
      highlighter: g.lineWidths.highlighter,
      eraser: g.lineWidths.eraser,
    };
    baseline = {
      defaultTool: g.defaultTool,
      defaultColor: g.defaultColor,
      lineWidths: { ...g.lineWidths },
    };
    dirty.tool = false;
    dirty.color = false;
    dirty.widths = false;
    dirty.recentColors = false;
    configEpoch += 1;
    applyConfigUpdate(cfg);
  }

  /** 应用 config 更新中的"非会话状态"字段 + 按基线比对采纳设置侧的预设改动 */
  function applyConfigUpdate(cfg: AppConfig) {
    const g = cfg.general;
    deps.boardDefault.value = g.boardDefault ?? "white";
    preserveDrawings.value = g.preserveDrawings;
    // 应用配置的语言（config.json 优先于 navigator.language 默认值）
    if (g.locale === "en" || g.locale === "zh-CN") {
      deps.setLocale(g.locale);
    }

    // 设置侧改了绘制预设（≠基线）→ 采纳进会话并推进基线；
    // 与基线一致 → 无关广播，不碰会话（避免打断用户手头的选择）
    const toolChanged =
      baseline === null || g.defaultTool !== baseline.defaultTool;
    const colorChanged =
      baseline === null || g.defaultColor !== baseline.defaultColor;
    const widthsChanged =
      baseline === null ||
      g.lineWidths.stroke !== baseline.lineWidths.stroke ||
      g.lineWidths.highlighter !== baseline.lineWidths.highlighter ||
      g.lineWidths.eraser !== baseline.lineWidths.eraser;
    if (toolChanged || colorChanged || widthsChanged) {
      guardBegin();
      if (toolChanged) {
        deps.drawing.currentTool.value = g.defaultTool;
        dirty.tool = false;
      }
      if (colorChanged) {
        deps.drawing.currentColor.value = g.defaultColor;
        dirty.color = false;
      }
      if (widthsChanged) {
        deps.drawing.lineWidths.value = {
          stroke: g.lineWidths.stroke,
          highlighter: g.lineWidths.highlighter,
          eraser: g.lineWidths.eraser,
        };
        dirty.widths = false;
      }
      // 只清除被采纳字段覆盖的脏状态；recentColors 不随无关采纳清零（A13）
      baseline = {
        defaultTool: g.defaultTool,
        defaultColor: g.defaultColor,
        lineWidths: { ...g.lineWidths },
      };
      configEpoch += 1; // 采纳推进基线：在途保存的响应不得覆盖新基线
    }
  }

  /** 绘制预设防抖保存：用户改工具/颜色/线宽后 500ms 内无新改动才落盘 */
  function schedulePrefsSave() {
    dirty.tool = true;
    dirty.color = true;
    dirty.widths = true;
    scheduleSaveTimer();
  }

  function scheduleSaveTimer() {
    if (prefsSaveTimer) window.clearTimeout(prefsSaveTimer);
    prefsSaveTimer = window.setTimeout(() => {
      prefsSaveTimer = null;
      void persistDrawingPrefs();
    }, 500);
  }

  /** 立即保存当前绘制预设（退出标注时兜底）；无用户改动则跳过（防陈旧回写） */
  function flushPrefsSave() {
    if (prefsSaveTimer) {
      window.clearTimeout(prefsSaveTimer);
      prefsSaveTimer = null;
    }
    if (anyDirty()) void persistDrawingPrefs();
  }

  /** 当前会话绘制预设快照（保存请求与基线推进都以快照为准） */
  function readCurrentPrefs() {
    return {
      tool: deps.drawing.currentTool.value,
      color: deps.drawing.currentColor.value,
      lineWidths: { ...deps.drawing.lineWidths.value },
      recentColors: [...recentColors.value],
    };
  }

  type PrefsSnapshot = ReturnType<typeof readCurrentPrefs>;

  function sameStringArray(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((c, i) => c === b[i]);
  }

  /** 保存成功后按"当前值 vs 本次保存快照"重算脏状态：
   * 当前值仍不同于快照 → 保存期间又有改动（或外部采纳推进了基线），
   * 保持 dirty 由 queued 机制补存最新值；与快照一致 → 已落盘，清脏。
   * （按快照比较而非基线：外部采纳在保存请求发出后才发生时，磁盘拿到的是
   * 请求快照的旧值，当前新值必须补存，不能因基线已被采纳推进而误判干净） */
  function recomputeDirtyAgainstSnapshot(snapshot: PrefsSnapshot) {
    dirty.tool = deps.drawing.currentTool.value !== snapshot.tool;
    dirty.color = deps.drawing.currentColor.value !== snapshot.color;
    dirty.widths =
      deps.drawing.lineWidths.value.stroke !== snapshot.lineWidths.stroke ||
      deps.drawing.lineWidths.value.highlighter !==
        snapshot.lineWidths.highlighter ||
      deps.drawing.lineWidths.value.eraser !== snapshot.lineWidths.eraser;
    dirty.recentColors = !sameStringArray(
      recentColors.value,
      snapshot.recentColors,
    );
  }

  async function persistDrawingPrefs() {
    if (!anyDirty() && !prefsSaveQueued) return;
    if (prefsSaveInFlight) {
      // 保存进行中又有新改动：记脏，本次保存结束后补一次（避免改动被静默丢弃）
      prefsSaveQueued = true;
      return;
    }
    prefsSaveInFlight = true;
    // 快照本次请求实际携带的值。此前成功后把"当前值"推进为基线——保存
    // 在途时的新改动会被错误地标记为已落盘（磁盘=旧值、基线=新值），且
    // 下次广播会把磁盘旧值反向采纳回会话，用户选择双重丢失。
    const snapshot = readCurrentPrefs();
    const epochAtSave = configEpoch;
    try {
      await invoke("save_drawing_prefs", {
        tool: snapshot.tool,
        color: snapshot.color,
        lineWidths: snapshot.lineWidths,
        recentColors: snapshot.recentColors,
      });
      // 基线只推进到已落盘的快照；保存期间发生外部采纳（epoch 变化）时
      // 基线已被采纳推进到外部值，不得回退覆盖
      if (epochAtSave === configEpoch) {
        baseline = {
          defaultTool: snapshot.tool,
          defaultColor: snapshot.color,
          lineWidths: { ...snapshot.lineWidths },
        };
      }
      recomputeDirtyAgainstSnapshot(snapshot);
      if (epochAtSave !== configEpoch && anyDirty()) {
        // 保存期间发生外部采纳：请求快照已过期（磁盘可能刚被旧快照覆盖），
        // 立即补存当前会话值，磁盘最终与最新状态一致
        prefsSaveQueued = true;
      }
    } catch (err) {
      // 保存失败：保持 dirty，下次改动/退出兜底时重试
      console.warn("[akimark] save_drawing_prefs failed", err);
    } finally {
      prefsSaveInFlight = false;
      if (prefsSaveQueued) {
        prefsSaveQueued = false;
        void persistDrawingPrefs();
      }
    }
  }

  /** 取色器选定自定义色：去重后置顶，最多保留 4 个，并随预设落盘 */
  function addRecentColor(color: string) {
    const next = [
      color,
      ...recentColors.value.filter((c) => c !== color),
    ].slice(0, 4);
    recentColors.value = next;
    dirty.recentColors = true;
    scheduleSaveTimer();
  }

  /** watcher 守卫读取口：应用/采纳配置期间抑制回存（右键临时橡皮的抑制在组件层） */
  function isApplyingConfig() {
    return applyingConfig;
  }

  /** 卸载清理：定时器复位 + 有脏才兜底落盘 */
  function dispose() {
    if (prefsSaveTimer) {
      window.clearTimeout(prefsSaveTimer);
      prefsSaveTimer = null;
    }
    if (applyingConfigTimer) {
      window.clearTimeout(applyingConfigTimer);
      applyingConfigTimer = null;
    }
    if (anyDirty()) void persistDrawingPrefs();
  }

  return {
    preserveDrawings,
    recentColors,
    applyConfig,
    applyConfigUpdate,
    schedulePrefsSave,
    flushPrefsSave,
    addRecentColor,
    isApplyingConfig,
    dispose,
  };
}
