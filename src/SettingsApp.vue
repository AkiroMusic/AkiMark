<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { AppConfig, SavedShortcuts, Shortcuts } from "./configTypes";
import { COLOR_PALETTE, DEFAULT_COLOR } from "./constants/colors";
import { TOOL_DEFS, TOAST_DURATION_MS, WIDTH_MAX } from "./constants/tools";
import { useI18n } from "./i18n";
import { buildGeneralPatch, toFormState } from "./settingsGeneral";
import type { GeneralFormState } from "./settingsGeneral";
import type { Tool } from "./composables/drawingTypes";

const { t, setLocale } = useI18n();

// ---- 表单状态 ----
const shortcuts = reactive<Shortcuts>({
  toggleDrawing: "Ctrl+Shift+R",
  clearDrawing: "Ctrl+Shift+C",
  togglePenetration: "Ctrl+Shift+X",
});

const defaultTool = ref<Tool>("pen");
const defaultColor = ref(DEFAULT_COLOR);
/** 默认画布：white = 白板，black = 黑板 */
const boardDefault = ref<"white" | "black">("white");
const lineWidths = reactive({ stroke: 3, highlighter: 10, eraser: 12 });
const autostart = ref(false);
const openSettingsOnStartup = ref(true);
/** 界面语言（config.json 中的 locale，保存时原样回写） */
const locale = ref("zh-CN");
/** 退出标注时是否保留笔迹（config.json 中的 preserveDrawings） */
const preserveDrawings = ref(false);
/** 导出目录；null = 系统图片目录 */
const exportDir = ref<string | null>(null);
/** 最近自定义色（设置表单不编辑，保存时透传，避免 save_general 清空） */
const recentColors = ref<string[]>([]);

const loading = ref(true);
const saving = ref(false);
const savedToast = ref(false);
const errorMsg = ref("");
/** 首次配置加载失败：阻止用默认表单静默覆盖既有配置（审查 A14），提供重试 */
const loadFailed = ref(false);
/** 加载时的表单基线：补丁 = 当前表单 vs 基线，只提交实际修改的字段（审查 A12） */
const generalBaseline = ref<GeneralFormState | null>(null);
/** 注册失败的全局快捷键（被其他程序占用） */
const conflictKeys = ref<string[]>([]);

// 快捷键录制
const recordingKey = ref<
  "toggleDrawing" | "clearDrawing" | "togglePenetration" | null
>(null);

type ShortcutKey = keyof Shortcuts;

// labelKey 保存 i18n key、模板实时翻译：语言切换后行标签同步更新（审查 A15）
const SHORTCUT_KEYS: { key: ShortcutKey; labelKey: string }[] = [
  { key: "toggleDrawing", labelKey: "settings.toggleDrawing" },
  { key: "clearDrawing", labelKey: "settings.clearDrawing" },
  { key: "togglePenetration", labelKey: "settings.togglePenetration" },
];

const ALL_SHORTCUTS: ShortcutKey[] = [
  "toggleDrawing",
  "clearDrawing",
  "togglePenetration",
];

/** 校验错误 key 白名单：errorMsg 属于这些 key 时按 i18n 翻译，否则视为原始错误文本 */
const ERROR_I18N_KEYS = ["shortcut-empty", "shortcut-duplicate"];
function isI18nErrorKey(msg: string): boolean {
  return ERROR_I18N_KEYS.includes(msg);
}

/** 应用语言并同步窗口标题（收官审查 FE-6）：document.title 跟随界面语言；
 * overlay 窗口的 <title>AkiMark</title> 不受影响（仅设置窗口本地化标题） */
function applyLocale(l: "en" | "zh-CN") {
  setLocale(l);
  if (typeof document !== "undefined") {
    document.title = t("settings.windowTitle");
  }
}

// ---- 加载 ----
/** shortcut-conflict 事件反注册函数（卸载时清理） */
let unlistenConflict: (() => void) | null = null;
/** 保存成功 Toast 定时器（重复保存时先清旧再设新） */
let savedToastTimer: number | null = null;
/** 卸载后守卫：异步加载/监听返回时组件可能已销毁，不得再写状态或留下监听 */
let disposed = false;

async function loadSettings() {
  loadFailed.value = false;
  errorMsg.value = "";
  try {
    const cfg = await invoke<AppConfig>("get_config");
    if (disposed) return;
    shortcuts.toggleDrawing = cfg.shortcuts.toggleDrawing;
    shortcuts.clearDrawing = cfg.shortcuts.clearDrawing;
    shortcuts.togglePenetration = cfg.shortcuts.togglePenetration;
    defaultTool.value = cfg.general.defaultTool;
    defaultColor.value = cfg.general.defaultColor;
    boardDefault.value = cfg.general.boardDefault ?? "white";
    lineWidths.stroke = cfg.general.lineWidths.stroke;
    lineWidths.highlighter = cfg.general.lineWidths.highlighter;
    lineWidths.eraser = cfg.general.lineWidths.eraser;
    openSettingsOnStartup.value = cfg.general.openSettingsOnStartup;
    exportDir.value = cfg.general.exportDir ?? null;
    // 常规设置表单回填 + 记录补丁基线（保存时只提交相对基线的改动）
    locale.value = cfg.general.locale;
    preserveDrawings.value = cfg.general.preserveDrawings;
    recentColors.value = cfg.general.recentColors ?? [];
    generalBaseline.value = toFormState(cfg.general);
    // 应用已保存的界面语言：否则本窗口始终跟随系统语言，
    // 配置 locale=en 时 overlay 英文而设置窗口中文（i18n 只对 overlay 生效）
    if (cfg.general.locale === "en" || cfg.general.locale === "zh-CN") {
      applyLocale(cfg.general.locale);
    }

    try {
      autostart.value = await invoke<boolean>("get_autostart");
    } catch {
      autostart.value = false;
    }

    // 查询启动时已存在的快捷键冲突（可能早于本窗口打开）
    try {
      conflictKeys.value = await invoke<string[]>("get_shortcut_conflicts");
    } catch {
      /* 忽略 */
    }
  } catch (e) {
    if (disposed) return;
    errorMsg.value = String(e);
    // 加载失败：保持 loadFailed，禁止用默认表单静默覆盖既有配置
    loadFailed.value = true;
  } finally {
    if (!disposed) loading.value = false;
  }
}

onMounted(async () => {
  // 监听快捷键冲突广播（启动时注册失败 / 保存时被占用）。
  // 注册完成时组件可能已卸载（快速开关）：立即反注册，不泄漏监听。
  const { listen } = await import("@tauri-apps/api/event");
  try {
    const unlisten = await listen<string[]>("shortcut-conflict", (e) => {
      conflictKeys.value = e.payload;
    });
    if (disposed) {
      unlisten();
    } else {
      unlistenConflict = unlisten;
    }
  } catch (err) {
    console.warn("[akimark] listen shortcut-conflict failed", err);
  }

  await loadSettings();
});

onBeforeUnmount(() => {
  disposed = true;
  unlistenConflict?.();
  unlistenConflict = null;
  if (savedToastTimer) {
    window.clearTimeout(savedToastTimer);
    savedToastTimer = null;
  }
});

// 表单任何改动 → 清除上一次的错误提示（避免旧错误残留误导）
watch(
  [
    shortcuts,
    defaultTool,
    defaultColor,
    boardDefault,
    lineWidths,
    autostart,
    openSettingsOnStartup,
    locale,
    preserveDrawings,
    exportDir,
  ],
  () => {
    errorMsg.value = "";
  },
);

// ---- 快捷键录制 ----
function startRecording(key: ShortcutKey) {
  if (recordingKey.value === key) {
    recordingKey.value = null;
    return;
  }
  recordingKey.value = key;
}

/** 从 e.code 解析主键（物理键位，不随 Shift 变化：Shift+1 的 e.key 是 "!"，
 * e.code 仍是 Digit1 → 可录制 Ctrl+Shift+1 这类组合） */
function mainKeyFromCode(code: string): string | null {
  if (code.startsWith("Key")) {
    const k = code.slice(3);
    return k.length === 1 && /^[A-Z]$/.test(k) ? k : null;
  }
  if (code.startsWith("Digit")) {
    const d = code.slice(5);
    return /^[0-9]$/.test(d) ? d : null;
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (code === "Space") return "Space";
  return null;
}

/** 修饰键自身的 e.code（按下修饰键时等待主键，不视为无效输入） */
const MODIFIER_CODES = [
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "MetaLeft",
  "MetaRight",
];

function onKeyDownCapture(e: KeyboardEvent) {
  if (!recordingKey.value) return;
  e.preventDefault();
  e.stopPropagation();

  // Esc：取消录制而非绑定。Esc 有系统级语义（退出全屏等），不适合做全局热键
  if (e.key === "Escape") {
    recordingKey.value = null;
    return;
  }
  // Tab：焦点导航键，取消录制避免误绑
  if (e.key === "Tab") {
    recordingKey.value = null;
    return;
  }
  // 只按修饰键：等待主键（不清除录制态）
  if (MODIFIER_CODES.includes(e.code)) return;

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");

  const keyPart = mainKeyFromCode(e.code);
  if (!keyPart) return; // 无效主键：保持录制态，用户可再试
  if (parts.length === 0) return; // 必须带至少一个修饰键
  parts.push(keyPart);
  shortcuts[recordingKey.value] = parts.join("+");
  recordingKey.value = null;
}

/** 校验：三个快捷键不可重复，且格式非空 */
function validateShortcuts(): string | null {
  const values = ALL_SHORTCUTS.map((k) => shortcuts[k].trim());
  if (values.some((v) => v === "")) return "shortcut-empty";
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) return "shortcut-duplicate";
    seen.add(v);
  }
  return null;
}

// ---- 导出目录 ----
/** 打开系统目录选择器（tauri-plugin-dialog），返回所选目录或 null */
async function chooseExportDir() {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      directory: true,
      multiple: false,
      title: t("settings.exportDirChoose"),
    });
    if (typeof selected === "string" && selected) {
      exportDir.value = selected;
    }
  } catch (e) {
    // 选择失败要可见：静默吞掉会让"点击无反应"
    errorMsg.value = String(e);
  }
}

// ---- 保存 ----
async function save() {
  const err = validateShortcuts();
  if (err) {
    errorMsg.value = err;
    return;
  }
  errorMsg.value = "";
  saving.value = true;
  try {
    // 冻结提交快照（审查 A14）：一次保存使用同一份输入，后续 await 期间
    // 的表单变化不混入；提交期间表单 inert 防编辑。
    const currentForm: GeneralFormState = {
      locale: locale.value,
      preserveDrawings: preserveDrawings.value,
      lineWidths: { ...lineWidths },
      defaultTool: defaultTool.value,
      defaultColor: defaultColor.value,
      boardDefault: boardDefault.value,
      recentColors: [...recentColors.value],
      openSettingsOnStartup: openSettingsOnStartup.value,
      exportDir: exportDir.value,
    };
    const shortcutsSnapshot: Shortcuts = { ...shortcuts };
    const autostartTarget = autostart.value;

    // 1. 常规设置：字段级补丁（只提交相对加载基线的改动；recentColors
    //    不在补丁内，overlay 保存的最近颜色/绘制预设不会被旧表单覆盖，A12）
    const failures: string[] = [];
    try {
      await invoke("save_general", {
        patch: buildGeneralPatch(currentForm, generalBaseline.value),
      });
      // 成功后推进基线（收官审查 FE-2）：后续保存只提交相对最新落盘配置的
      // 改动，否则每次保存都重放首次打开以来的全部旧差异；失败不推进
      generalBaseline.value = currentForm;
    } catch (e) {
      console.warn("[akimark] save_general failed", e);
      failures.push(`${t("settings.saveFailedGeneral")}: ${String(e)}`);
    }
    // 2. 快捷键：返回实际生效绑定 + 被占用的快捷键列表。
    //    回填生效绑定（冲突回滚后的旧值才是真相，A01/A14）
    let conflictDetail = "";
    try {
      const result = await invoke<SavedShortcuts>("save_shortcuts", {
        shortcuts: shortcutsSnapshot,
      });
      shortcuts.toggleDrawing = result.effective.toggleDrawing;
      shortcuts.clearDrawing = result.effective.clearDrawing;
      shortcuts.togglePenetration = result.effective.togglePenetration;
      if (result.conflicts.length > 0) {
        conflictDetail = result.conflicts.join(" / ");
      }
    } catch (e) {
      console.warn("[akimark] save_shortcuts failed", e);
      failures.push(`${t("settings.saveFailedShortcuts")}: ${String(e)}`);
    }
    // 3. 自启动
    try {
      await invoke("set_autostart", { enabled: autostartTarget });
    } catch (e) {
      console.warn("[akimark] set_autostart failed", e);
      failures.push(`${t("settings.saveFailedAutostart")}: ${String(e)}`);
    }
    // 如实显示部分成功（审查 A14）：任一节失败或有冲突都不弹"已保存"
    const messages = [...failures];
    if (conflictDetail) {
      messages.push(`${t("settings.shortcutConflict")}: ${conflictDetail}`);
    }
    if (messages.length > 0) {
      errorMsg.value = messages.join(" / ");
    } else {
      savedToast.value = true;
      if (savedToastTimer) window.clearTimeout(savedToastTimer);
      savedToastTimer = window.setTimeout(() => {
        savedToast.value = false;
        savedToastTimer = null;
      }, TOAST_DURATION_MS);
    }
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="settings-root" @keydown.capture="onKeyDownCapture">
    <!-- 头部 -->
    <header class="settings-header">
      <div class="brand-mark" aria-hidden="true"></div>
      <h1 class="settings-title">{{ t("settings.title") }}</h1>
    </header>

    <main v-if="!loading" class="settings-body" :inert="saving">
      <!-- 全局快捷键 -->
      <section class="section double-bezel">
        <h2 class="section-title">{{ t("settings.shortcuts") }}</h2>
        <div
          v-for="item in SHORTCUT_KEYS"
          :key="item.key"
          class="shortcut-row"
          :class="{ recording: recordingKey === item.key }"
          role="button"
          tabindex="0"
          :aria-label="t(item.labelKey)"
          @click="startRecording(item.key)"
          @keydown.enter.prevent="startRecording(item.key)"
          @keydown.space.prevent="startRecording(item.key)"
        >
          <span class="shortcut-label">{{ t(item.labelKey) }}</span>
          <span class="shortcut-value font-mono">
            {{ recordingKey === item.key ? "…" : shortcuts[item.key] }}
          </span>
          <span v-if="recordingKey === item.key" class="recording-dot"></span>
        </div>
        <p class="section-hint">{{ t("settings.recordHint") }}</p>
      </section>

      <!-- 通用：界面语言 + 保留笔迹 -->
      <section class="section double-bezel">
        <div class="switch-row">
          <div>
            <h2 class="section-title mb0">{{ t("settings.language") }}</h2>
          </div>
          <select
            v-model="locale"
            class="lang-select"
            @change="applyLocale(locale as 'en' | 'zh-CN')"
          >
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </div>
        <div class="switch-row">
          <div>
            <h2 class="section-title mb0">
              {{ t("settings.preserveDrawings") }}
            </h2>
            <p class="section-hint mb0">
              {{ t("settings.preserveDrawingsDesc") }}
            </p>
          </div>
          <button
            class="switch"
            :class="{ on: preserveDrawings }"
            role="switch"
            :aria-checked="preserveDrawings"
            :aria-label="t('settings.preserveDrawings')"
            @click="preserveDrawings = !preserveDrawings"
          >
            <span class="switch-knob"></span>
          </button>
        </div>
      </section>

      <!-- 自启动 -->
      <section class="section double-bezel">
        <div class="switch-row">
          <div>
            <h2 class="section-title mb0">{{ t("settings.autostart") }}</h2>
            <p class="section-hint mb0">{{ t("settings.autostartDesc") }}</p>
          </div>
          <button
            class="switch"
            :class="{ on: autostart }"
            role="switch"
            :aria-checked="autostart"
            :aria-label="t('settings.autostart')"
            @click="autostart = !autostart"
          >
            <span class="switch-knob"></span>
          </button>
        </div>
        <div class="switch-row">
          <div>
            <h2 class="section-title mb0">
              {{ t("settings.openSettingsOnStartup") }}
            </h2>
          </div>
          <button
            class="switch"
            :class="{ on: openSettingsOnStartup }"
            role="switch"
            :aria-checked="openSettingsOnStartup"
            :aria-label="t('settings.openSettingsOnStartup')"
            @click="openSettingsOnStartup = !openSettingsOnStartup"
          >
            <span class="switch-knob"></span>
          </button>
        </div>
      </section>

      <!-- 画笔工具 -->
      <section class="section double-bezel">
        <h2 class="section-title">{{ t("settings.defaultTool") }}</h2>
        <div class="tool-row">
          <button
            v-for="def in TOOL_DEFS"
            :key="def.id"
            class="tool-chip"
            :class="{ active: defaultTool === def.id }"
            @click="defaultTool = def.id"
          >
            {{ t(def.label) }}
          </button>
        </div>

        <h2 class="section-title">{{ t("settings.defaultColor") }}</h2>
        <div class="color-row">
          <button
            v-for="c in COLOR_PALETTE"
            :key="c"
            class="swatch"
            :class="{ active: defaultColor === c }"
            :style="{ background: c }"
            :title="c"
            @click="defaultColor = c"
          />
        </div>

        <h2 class="section-title">{{ t("settings.boardDefault") }}</h2>
        <div class="tool-row">
          <button
            class="tool-chip"
            :class="{ active: boardDefault === 'white' }"
            @click="boardDefault = 'white'"
          >
            {{ t("settings.boardWhite") }}
          </button>
          <button
            class="tool-chip"
            :class="{ active: boardDefault === 'black' }"
            @click="boardDefault = 'black'"
          >
            {{ t("settings.boardBlack") }}
          </button>
        </div>

        <h2 class="section-title">{{ t("settings.lineWidths") }}</h2>
        <div class="width-row">
          <label class="width-field">
            <span class="width-label">{{ t("tool.pen") }}</span>
            <input
              v-model.number="lineWidths.stroke"
              type="number"
              min="1"
              :max="WIDTH_MAX.stroke"
              class="width-input"
            />
          </label>
          <label class="width-field">
            <span class="width-label">{{ t("tool.highlighter") }}</span>
            <input
              v-model.number="lineWidths.highlighter"
              type="number"
              min="1"
              :max="WIDTH_MAX.highlighter"
              class="width-input"
            />
          </label>
          <label class="width-field">
            <span class="width-label">{{ t("tool.eraser") }}</span>
            <input
              v-model.number="lineWidths.eraser"
              type="number"
              min="1"
              :max="WIDTH_MAX.eraser"
              class="width-input"
            />
          </label>
        </div>
      </section>

      <!-- 导出目录 -->
      <section class="section double-bezel">
        <h2 class="section-title">{{ t("settings.exportDir") }}</h2>
        <div class="export-row">
          <span class="export-path font-mono" :title="exportDir ?? undefined">
            {{ exportDir || t("settings.exportDirDefault") }}
          </span>
          <button class="update-btn" @click="chooseExportDir">
            {{ t("settings.exportDirChoose") }}
          </button>
          <button
            v-if="exportDir"
            class="update-btn ghost"
            @click="exportDir = null"
          >
            ✕
          </button>
        </div>
        <p class="section-hint">{{ t("settings.exportDirDesc") }}</p>
      </section>

      <!-- 快捷键冲突横幅：被其他程序占用的全局快捷键 -->
      <div v-if="conflictKeys.length > 0" class="conflict-banner" role="alert">
        <span class="conflict-icon" aria-hidden="true">⚠</span>
        <div class="conflict-body">
          <p class="conflict-title">
            {{ t("settings.shortcutConflictBanner") }}
          </p>
          <p class="conflict-keys font-mono">{{ conflictKeys.join(" / ") }}</p>
        </div>
      </div>

      <!-- 错误提示：errorMsg 为 i18n key 时翻译，为原始错误文本时原样显示 -->
      <p v-if="errorMsg" class="error-text">
        {{ isI18nErrorKey(errorMsg) ? t(`settings.${errorMsg}`) : errorMsg }}
      </p>
      <!-- 配置加载失败：禁止用默认表单静默保存，提供重试（审查 A14） -->
      <div v-if="loadFailed" class="retry-row">
        <p class="error-text">{{ t("settings.loadFailed") }}</p>
        <button class="update-btn retry-btn" @click="loadSettings">
          {{ t("settings.retry") }}
        </button>
      </div>

      <!-- 快捷键 / 功能一览 -->
      <section class="section double-bezel">
        <h2 class="section-title">{{ t("settings.helpTitle") }}</h2>

        <h3 class="help-sub">{{ t("settings.helpGlobal") }}</h3>
        <!-- 快捷键展示读取表单当前值：用户重绑定后帮助文案不再过时 -->
        <div class="help-row">
          <kbd class="help-kbd font-mono">{{ shortcuts.toggleDrawing }}</kbd>
          <span class="help-desc">{{ t("settings.helpGlobalToggle") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">{{ shortcuts.clearDrawing }}</kbd>
          <span class="help-desc">{{ t("settings.helpGlobalClear") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">{{
            shortcuts.togglePenetration
          }}</kbd>
          <span class="help-desc">{{ t("settings.helpGlobalPenetrate") }}</span>
        </div>

        <h3 class="help-sub">{{ t("settings.helpInApp") }}</h3>
        <div class="help-row">
          <kbd class="help-kbd font-mono">1–0</kbd>
          <span class="help-desc">{{ t("settings.helpIn1") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Q / E</kbd>
          <span class="help-desc">{{ t("settings.helpInQE") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Space</kbd>
          <span class="help-desc">{{ t("settings.helpInSpace") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">X</kbd>
          <span class="help-desc">{{ t("settings.helpInX") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">F</kbd>
          <span class="help-desc">{{ t("settings.helpInF") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">M / Z</kbd>
          <span class="help-desc">{{ t("settings.helpInM") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">B</kbd>
          <span class="help-desc">{{ t("settings.helpInB") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">S</kbd>
          <span class="help-desc">{{ t("settings.helpInS") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Ctrl+C</kbd>
          <span class="help-desc">{{ t("settings.helpInCtrlC") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Ctrl+D</kbd>
          <span class="help-desc">{{ t("settings.helpInCtrlD") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Ctrl+= / Ctrl+-</kbd>
          <span class="help-desc">{{ t("settings.helpInScale") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Ctrl+Z / Ctrl+Y</kbd>
          <span class="help-desc">{{ t("settings.helpInCtrlZY") }}</span>
        </div>
        <div class="help-row">
          <kbd class="help-kbd font-mono">Esc</kbd>
          <span class="help-desc">{{ t("settings.helpInEsc") }}</span>
        </div>

        <h3 class="help-sub">{{ t("settings.helpMouse") }}</h3>
        <div class="help-row">
          <span class="help-mouse">{{ t("settings.helpMouseDraw") }}</span>
        </div>
        <div class="help-row">
          <span class="help-mouse">{{ t("settings.helpMouseErase") }}</span>
        </div>

        <h3 class="help-sub">{{ t("settings.helpMore") }}</h3>
        <div class="help-row">
          <span class="help-mouse">{{ t("settings.helpTray") }}</span>
        </div>
        <div class="help-row">
          <span class="help-mouse">{{ t("settings.helpAutoPenetrate") }}</span>
        </div>
        <div class="help-row">
          <span class="help-mouse">{{ t("settings.helpPressure") }}</span>
        </div>
        <div class="help-row">
          <span class="help-mouse">{{ t("settings.helpConflict") }}</span>
        </div>

        <p class="section-hint">{{ t("settings.helpTip") }}</p>
      </section>
    </main>

    <div v-else class="settings-body loading-box">…</div>

    <!-- 底部 -->
    <footer class="settings-footer">
      <Transition name="fade">
        <span v-if="savedToast" class="saved-tag">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M4 12 L10 18 L20 6" />
          </svg>
          {{ t("settings.saved") }}
        </span>
      </Transition>
      <button
        class="primary-btn"
        :disabled="saving || loading || loadFailed"
        @click="save"
      >
        {{ saving ? "…" : t("settings.save") }}
      </button>
    </footer>
  </div>
</template>

<style scoped>
.settings-root {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background:
    radial-gradient(
      120% 80% at 50% -20%,
      rgba(108, 140, 255, 0.1),
      transparent 60%
    ),
    var(--bg-base);
  overflow: hidden;
}

/* ---- 头部 ---- */
.settings-header {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-4) var(--space-4) var(--space-2);
  -webkit-app-region: drag;
}
.brand-mark {
  width: 14px;
  height: 14px;
  border-radius: 4px;
  background: linear-gradient(135deg, var(--accent), var(--accent-secondary));
  box-shadow: var(--shadow-accent);
}
.settings-title {
  font-family: var(--font-sans);
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.02em;
  margin: 0;
  flex: 1;
}

/* ---- 主体 ---- */
.settings-body {
  flex: 1;
  overflow-y: auto;
  padding: var(--space-2) var(--space-4) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.loading-box {
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
  font-family: var(--font-mono);
  font-size: 13px;
}

.section {
  padding: var(--space-4);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.section-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-tertiary);
  margin: 0 0 var(--space-1);
}
.section-title.mb0 {
  margin-bottom: 0;
}
.section-hint {
  font-size: 11px;
  color: var(--text-tertiary);
  margin: var(--space-1) 0 0;
  line-height: 1.5;
}
.section-hint.mb0 {
  margin: 2px 0 0;
}

/* ---- 快捷键行 ---- */
.shortcut-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 9px var(--space-3);
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: color-mix(in srgb, var(--text-primary) 3%, transparent);
  cursor: pointer;
  transition:
    border-color var(--duration-hover) var(--ease-default),
    background var(--duration-hover) var(--ease-default);
}
.shortcut-row:hover {
  border-color: var(--border);
}
.shortcut-row.recording {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  box-shadow: var(--shadow-accent);
}
.shortcut-label {
  flex: 1;
  font-size: 13px;
  color: var(--text-secondary);
}
.shortcut-value {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--text-primary) 5%, transparent);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 3px 10px;
}
.recording-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--radius-full);
  background: var(--accent);
  animation: pulse 1s var(--ease-default) infinite;
}
@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.25;
  }
}
.font-mono {
  font-family: var(--font-mono);
}

/* ---- 开关 ---- */
.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.lang-select {
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--text-primary);
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  cursor: pointer;
}
.lang-select option {
  color: #1a1d26;
}
.switch {
  position: relative;
  width: 40px;
  height: 22px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border);
  background: var(--surface-2);
  cursor: pointer;
  padding: 0;
  transition:
    background var(--duration-hover) var(--ease-default),
    border-color var(--duration-hover) var(--ease-default);
  flex-shrink: 0;
}
.switch.on {
  background: color-mix(in srgb, var(--accent) 70%, transparent);
  border-color: transparent;
}
.switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: var(--radius-full);
  background: #fff;
  box-shadow: var(--shadow-1);
  transition: transform var(--duration-spring) var(--ease-spring);
}
.switch.on .switch-knob {
  transform: translateX(18px);
}

/* ---- 工具 / 颜色 ---- */
.tool-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
/* 加载失败的重试行 */
.retry-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.tool-chip {
  flex: 1;
  padding: 8px 0;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--text-primary) 3%, transparent);
  color: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 13px;
  cursor: pointer;
  transition: all var(--duration-hover) var(--ease-default);
}
.tool-chip:hover {
  color: var(--text-primary);
  border-color: var(--text-tertiary);
}
.tool-chip.active {
  color: var(--accent);
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  box-shadow: var(--shadow-accent);
}

.color-row {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.swatch {
  width: 26px;
  height: 26px;
  border-radius: var(--radius-full);
  border: 2px solid rgba(255, 255, 255, 0.12);
  cursor: pointer;
  padding: 0;
  transition:
    transform var(--duration-spring) var(--ease-spring),
    border-color var(--duration-hover) var(--ease-default);
}
.swatch:hover {
  transform: scale(1.15);
}
.swatch.active {
  border-color: var(--text-primary);
  box-shadow: 0 0 0 2px var(--accent);
  transform: scale(1.1);
}

/* ---- 线宽 ---- */
.width-row {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: var(--space-2);
}
.width-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.width-label {
  font-size: 11px;
  color: var(--text-tertiary);
}
.width-input {
  width: 100%;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--text-primary) 4%, transparent);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 13px;
  text-align: center;
  -webkit-app-region: no-drag;
}
.width-input:focus {
  outline: none;
  border-color: var(--accent);
}

/* ---- 导出目录 ---- */
.export-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.export-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--text-primary) 4%, transparent);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 6px 10px;
}

/* ---- 错误 ---- */
.error-text {
  font-size: 12px;
  color: var(--error);
  margin: 0;
  padding: 0 var(--space-1);
}

.update-btn {
  flex-shrink: 0;
  padding: 6px 14px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all var(--duration-hover) var(--ease-default);
}
.update-btn:hover:not(:disabled) {
  filter: brightness(1.1);
  border-color: var(--accent);
}
.update-btn.ghost {
  background: color-mix(in srgb, var(--text-primary) 4%, transparent);
  color: var(--text-secondary);
}
.update-btn.ghost:hover:not(:disabled) {
  color: var(--text-primary);
  border-color: var(--text-tertiary);
}
.update-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* ---- 快捷键冲突横幅 ---- */
.conflict-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid color-mix(in srgb, var(--error) 45%, transparent);
  background: color-mix(in srgb, var(--error) 9%, transparent);
}
.conflict-icon {
  font-size: 14px;
  line-height: 1.4;
  color: var(--error);
  flex-shrink: 0;
}
.conflict-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.conflict-title {
  font-size: 12px;
  color: var(--error);
  margin: 0;
  line-height: 1.5;
}
.conflict-keys {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

/* ---- 快捷键 / 功能一览 ---- */
.help-sub {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-tertiary);
  margin: var(--space-2) 0 var(--space-1);
}
.help-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 5px 0;
}
.help-kbd {
  min-width: 92px;
  text-align: center;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
  border: 1px solid var(--border);
  border-bottom-width: 2px;
  border-radius: 6px;
  padding: 2px 8px;
  flex-shrink: 0;
}
.help-desc {
  font-size: 12px;
  color: var(--text-secondary);
}
.help-mouse {
  font-size: 12px;
  color: var(--text-secondary);
}

/* ---- 底部 ---- */
.settings-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4) var(--space-4);
}
.saved-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--success);
}
.saved-tag svg {
  width: 13px;
  height: 13px;
}
.primary-btn {
  min-width: 96px;
  padding: 9px 22px;
  border-radius: var(--radius-full);
  border: none;
  background: linear-gradient(135deg, var(--accent), var(--accent-secondary));
  color: #fff;
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
  cursor: pointer;
  box-shadow: var(--shadow-accent);
  transition:
    transform var(--duration-spring) var(--ease-spring),
    filter var(--duration-hover) var(--ease-default),
    opacity var(--duration-hover) var(--ease-default);
}
.primary-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  filter: brightness(1.08);
}
.primary-btn:active:not(:disabled) {
  transform: translateY(0) scale(0.98);
}
.primary-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity var(--duration-hover) var(--ease-default);
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
