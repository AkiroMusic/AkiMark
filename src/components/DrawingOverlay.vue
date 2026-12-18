<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from "vue";
import { invoke } from "@tauri-apps/api/core";
import ToolToolbar from "./ToolToolbar.vue";
import { useDrawing } from "../composables/useDrawing";
import { mapToCapture } from "../composables/zoomMapping";
import { useToast } from "../composables/useToast";
import { useTextEditor } from "../composables/useTextEditor";
import { usePrefsSync } from "../composables/usePrefsSync";
import { useOverlayModes } from "../composables/useOverlayModes";
import { useOverlaySession } from "../composables/useOverlaySession";
import {
  composeExportCanvasCore,
  ensureBlurBaseCore,
  isStaleExportError,
  rafWaitFrame,
  type RenderSnapshot,
} from "../composables/useCaptureOperations";
import type { OverlayModeEvent } from "../composables/overlayEvents";
import { COLOR_PALETTE } from "../constants/colors";
import {
  BOARD_COLORS,
  SPOTLIGHT,
  TOAST_EXPORT_MS,
  TOOL_DEFS,
} from "../constants/tools";
import { useI18n } from "../i18n";
import type { AppConfig } from "../configTypes";
import type { Point, Tool } from "../composables/drawingTypes";

const { t, setLocale } = useI18n();

/** 快捷键数字键 → 工具（由 TOOL_DEFS 派生，避免两处维护映射） */
const TOOL_HOTKEY_MAP: Record<string, Tool> = Object.fromEntries(
  TOOL_DEFS.map((def) => [def.hotkey, def.id]),
);

// ---- 画布与视口 ----
const historyCanvas = ref<HTMLCanvasElement | null>(null);
const fadingCanvas = ref<HTMLCanvasElement | null>(null);
const previewCanvas = ref<HTMLCanvasElement | null>(null);
const viewport = reactive({ w: window.innerWidth, h: window.innerHeight });

// ---- Toast / 横幅 ----
const { toast, showToast, dispose: disposeToast } = useToast();
/** 初始化失败横幅：listeners/config 加载失败时显示（否则用户看到"窗口弹出但画不了"却无解释） */
const initError = ref(false);

// ---- 工具栏位置（localStorage 记忆；不放 config 避免污染用户配置文件） ----
const TOOLBAR_POS_KEY = "akimark.toolbarPos";
/** 校验存储的坐标：非有限数/损坏 JSON 一律丢弃（审查 A20） */
function parseToolbarPos(raw: string): { x: number; y: number } | null {
  try {
    const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
    if (
      typeof parsed?.x === "number" &&
      Number.isFinite(parsed.x) &&
      typeof parsed?.y === "number" &&
      Number.isFinite(parsed.y)
    ) {
      return { x: parsed.x, y: parsed.y };
    }
    return null;
  } catch {
    return null;
  }
}
const toolbarPos = ref<{ x: number; y: number } | null>(
  (() => {
    try {
      const raw = localStorage.getItem(TOOLBAR_POS_KEY);
      return raw ? parseToolbarPos(raw) : null;
    } catch {
      return null;
    }
  })(),
);
function onToolbarMoved(pos: { x: number; y: number }) {
  toolbarPos.value = pos;
  try {
    localStorage.setItem(TOOLBAR_POS_KEY, JSON.stringify(pos));
  } catch {
    // localStorage 不可用时静默降级为不记忆
  }
}

/** 工具栏整体缩放（Ctrl+-/= 调整，0.6–1.5），localStorage 记忆，防遮挡顶部内容 */
const TOOLBAR_SCALE_KEY = "akimark.toolbarScale";
const TOOLBAR_SCALE_MIN = 0.6;
const TOOLBAR_SCALE_MAX = 1.5;
const toolbarScale = ref<number>(
  (() => {
    try {
      const v = Number(localStorage.getItem(TOOLBAR_SCALE_KEY));
      return v >= TOOLBAR_SCALE_MIN && v <= TOOLBAR_SCALE_MAX ? v : 1;
    } catch {
      return 1;
    }
  })(),
);
function adjustToolbarScale(delta: number) {
  const next = Math.min(
    TOOLBAR_SCALE_MAX,
    Math.max(
      TOOLBAR_SCALE_MIN,
      Math.round((toolbarScale.value + delta) * 10) / 10,
    ),
  );
  if (next === toolbarScale.value) return;
  toolbarScale.value = next;
  try {
    localStorage.setItem(TOOLBAR_SCALE_KEY, String(next));
  } catch {
    // localStorage 不可用时静默降级为不记忆
  }
  showToast(`${Math.round(next * 100)}%`);
}

// ---- 光标 / 手势标志 ----
// 光标跟随类视觉（自定义光标/聚光灯孔/缩放环/缩放原点）不走 Vue 响应式：
// pointermove 高频路径若写入 ref，会让整个组件每帧全量 patch 重渲染。
// 改为普通对象 + rAF 节流的 DOM 直写（syncCursorDom），空闲时零渲染开销。
const cursor = { x: 0, y: 0 };
/** 光标可见性：只在进出窗口/手势时变化，保留响应式驱动 v-show */
const cursorVisible = ref(false);
/** 绘制手势进行中（pointerDown/rmbErasing 的响应式镜像）：缩放视觉原点据此锁定锚点 */
const strokeActive = ref(false);

// ---- 光标 DOM 直写（模板 ref）----
const cursorPenEl = ref<HTMLElement | null>(null);
const cursorEraserEl = ref<HTMLElement | null>(null);
const cursorBlurEl = ref<HTMLElement | null>(null);
const spotlightEl = ref<HTMLElement | null>(null);
const zoomRingEl = ref<HTMLElement | null>(null);
const zoomLayerEl = ref<HTMLElement | null>(null);

/** 光标渲染偏移：让 SVG 中"起作用的位置"对准鼠标。
 * - pen/fading：笔尖在 viewBox 左下角（约 3.5, 20.5）→ 左移 3.5px、上移 20.5px
 * - 其余工具：图形居中 → 左移/上移 12px */
const CURSOR_OFFSET: Record<string, [number, number]> = {
  pen: [-3.5, -20.5],
  highlighter: [-12, -12],
  line: [-12, -12],
  rect: [-12, -12],
  circle: [-12, -12],
  arrow: [-12, -12],
  text: [-12, -12],
  fading: [-3.5, -20.5],
  blur: [-12, -12],
  counter: [-12, -12],
};

// ---- 默认板书底色（配置项，prefsSync 写入 / modes 读取） ----
const boardDefault = ref<"white" | "black">("white");

/**
 * 缩放逆映射：把屏幕坐标（client）映射回捕获空间坐标（纯函数见 zoomMapping.ts）。
 * 闭包引用下方 modes 的 zoom/zoomAnchor —— 仅在指针事件时调用，届时已初始化。
 */
const coordMapper = (p: Point): Point =>
  mapToCapture(p, modes.zoomAnchor.value, modes.zoom.value);

const drawing = useDrawing(
  {
    history: historyCanvas,
    fading: fadingCanvas,
    preview: previewCanvas,
  },
  {},
  { coordMapper },
);

// ---- 文字工具输入框 ----
const {
  textEditing,
  setTextInputRef,
  openTextEditor,
  commitText,
  onTextBlur,
  dispose: disposeTextEditor,
} = useTextEditor({
  startText: (p, text) => drawing.startText(p, text),
  zoom: () => modes.zoom.value,
});

// ---- 文字工具输入框（IME 安全提交）----
/** IME 组合态的 Enter 是"选词"而非"提交"：isComposing 时不落笔 */
function onTextEnter(e: KeyboardEvent) {
  if (e.isComposing) return;
  commitText();
}
/** IME 组合态的 Esc 是"取消候选"而非"取消输入框" */
function onTextEsc(e: KeyboardEvent) {
  if (e.isComposing) return;
  commitText(true);
}

// ---- 绘制预设同步（config ⇄ 会话） ----
const {
  preserveDrawings,
  recentColors,
  applyConfig,
  applyConfigUpdate,
  schedulePrefsSave,
  flushPrefsSave,
  addRecentColor,
  isApplyingConfig,
  dispose: disposePrefs,
} = usePrefsSync({ drawing, boardDefault, setLocale });

// ---- 模式状态机（板书/缩放/聚光灯/穿透/工具栏，互斥规则见 modeMutex.ts） ----
// 会话边界 + 输入锁（审查 A02）：uiLocked 派生自活跃租约——截屏/导出/过渡
// 各持租约，finally 只释放自己的；resetModes/dispose 使会话失效，迟到的
// 异步流程不得再写状态。锁状态驱动 ToolToolbar 的 inert（九轮审查 P2）。
const session = useOverlaySession();
const uiLocked = session.uiLocked;
const modes = useOverlayModes({
  drawing,
  showToast,
  t,
  session,
  textEditing,
  commitText,
  boardDefault,
  strokeActive,
  beforeCapture: commitActiveStroke,
});
const {
  showToolbar,
  isPenetrating,
  spotlight,
  spotlightRadius,
  boardMode,
  zoom,
  zoomBg,
  zoomAnchor,
  toggleZoom,
  toggleSpotlight,
  cycleBoard,
  togglePenetration,
  stepBack,
  exitAnnotation,
  toggleToolbarWithSpace,
  onWheel,
  resetModes,
  applyModeEvent,
  acceptedRevision,
  dispose: disposeModes,
} = modes;

/** 模式切换类快捷键（见 onKeyDown 的 e.repeat 守卫）：板书/工具栏/穿透/聚光灯/缩放 */
const MODE_TOGGLE_KEYS = [
  "b",
  "B",
  " ",
  "x",
  "X",
  "f",
  "F",
  "m",
  "M",
  "z",
  "Z",
];
/** 橡皮实际擦除直径（CSS px）= 基础线宽 × WIDTH_SCALE.eraser */
const eraserGuideSize = computed(() => drawing.lineWidth.value);
/** 马赛克实际格子直径（CSS px）= 合成底图采样粒度，随线宽增长 */
const blurGuideSize = computed(() => drawing.blurCell.value);

/**
 * 光标跟随 DOM 直写：把光标位置/缩放原点写进 style，绕过 Vue 响应式。
 * 由 requestCursorSync 经 rAF 调度（每帧最多一次）；元素 v-if 未挂载时跳过。
 */
let cursorSyncQueued = false;
function requestCursorSync() {
  if (cursorSyncQueued) return;
  cursorSyncQueued = true;
  requestAnimationFrame(() => {
    cursorSyncQueued = false;
    syncCursorDom();
  });
}

function syncCursorDom() {
  const { x, y } = cursor;
  const tool = drawing.currentTool.value;
  const activeEl =
    tool === "eraser"
      ? cursorEraserEl.value
      : tool === "blur"
        ? cursorBlurEl.value
        : cursorPenEl.value;
  if (activeEl) {
    let transform: string;
    if (tool === "eraser" || tool === "blur") {
      // 橡皮/马赛克：以鼠标为圆心的圆形引导，直径 = 实际作用宽度
      const s = tool === "blur" ? blurGuideSize.value : eraserGuideSize.value;
      transform = `translate(${x}px, ${y}px) translate(${-s / 2}px, ${-s / 2}px)`;
    } else {
      const [dx, dy] = CURSOR_OFFSET[tool] ?? [-12, -12];
      transform = `translate(${x}px, ${y}px) translate(${dx}px, ${dy}px)`;
    }
    activeEl.style.transform = transform;
  }

  if (spotlightEl.value) {
    // 聚光灯孔：本体居中定位 + 半径由响应式绑定驱动，这里只跟位置
    spotlightEl.value.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
  }

  if (zoomRingEl.value) {
    zoomRingEl.value.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
  }

  if (zoomLayerEl.value && zoom.value > 0) {
    // 缩放视觉原点：与 mapToCapture 的逆映射锚点同源，否则笔画偏移
    // (1-z)×(光标-锚点)。笔画进行中锁定按下时刻的冻结锚点；文字编辑中
    // 锁定打开输入框时的冻结锚点（审查 A05：落笔逆映射与视觉原点同源）；
    // 空闲跟随光标。
    const origin =
      strokeActive.value && zoomAnchor.value
        ? zoomAnchor.value
        : (textEditing.value?.anchor ?? cursor);
    zoomLayerEl.value.style.transformOrigin = `${origin.x}px ${origin.y}px`;
  }
}

// 工具/半径切换改变光标几何（尺寸/显示的元素），需要下一帧重新定位；
// 纯位置变化只发生在 pointermove，直接调用 requestCursorSync。
watch(drawing.currentTool, () => requestCursorSync());
watch(spotlightRadius, () => requestCursorSync());
watch(strokeActive, () => requestCursorSync());
watch(cursorVisible, (visible) => {
  if (visible) requestCursorSync();
});
watch(spotlight, (on) => {
  if (on) requestCursorSync();
});
watch(zoom, (z) => {
  if (z > 0) requestCursorSync();
});

// ---- 进行中标志 ----
let pointerDown = false;
let rmbErasing = false;
/** 当前绘制指针的 id：多指针（数位笔+触控）时第二指针的 move/up 不得
 * 干扰进行中的笔画（move 污染路径、up 提前结束笔画） */
let activePointerId: number | null = null;
/** 右键按住擦除前的工具：松开右键后恢复 */
let prevToolBeforeRmb: Tool | null = null;
/** 卸载守卫：异步监听注册/config 加载返回时组件可能已销毁 */
let disposed = false;
let clearListener: (() => void) | null = null;
let modeListener: (() => void) | null = null;
let configListener: (() => void) | null = null;
let blockedListener: (() => void) | null = null;

// ---- 画布尺寸（全屏铺满 overlay） ----
function resizeCanvases() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  viewport.w = w;
  viewport.h = h;
  drawing.setupCanvases(w, h, window.devicePixelRatio);
}

// ---- 指针事件 ----
function onPointerDown(e: PointerEvent) {
  // 截屏导出期间锁定交互
  if (uiLocked.value) return;
  // 点击工具栏区域不画
  if (isOverToolbar(e)) return;
  // 已有手势进行中（左键绘制/右键擦除）时忽略新按键：startDraw 会覆盖
  // 唯一的 currentAction 槽位，进行中的笔画被静默丢弃（数位板手掌误触可触发）
  if (pointerDown || rmbErasing) return;
  cursorVisible.value = true;

  // 右键 = 按住擦除：优先于文字/马赛克分支处理（右键不应触发文字输入或底图截屏）
  if (e.button === 2) {
    rmbErasing = true;
    strokeActive.value = true;
    activePointerId = e.pointerId;
    // 右键橡皮同样冻结缩放锚点（与逆映射同源），否则放大态下擦除位置偏移
    zoomAnchor.value = { x: e.clientX, y: e.clientY };
    prevToolBeforeRmb = drawing.currentTool.value;
    drawing.currentTool.value = "eraser";
    drawing.startDraw(e);
    capturePointer(e);
    return;
  }

  // 文字工具：点击位置弹出输入框（已有输入框则先提交上一处）
  if (drawing.currentTool.value === "text") {
    if (textEditing.value) commitText();
    openTextEditor(e);
    return;
  }

  // 其他工具点击画布：提交未完成的文字输入
  if (textEditing.value) commitText();

  // 马赛克笔：底图未就绪时先截屏，本次点击不画
  if (drawing.currentTool.value === "blur" && !drawing.hasBlurBase()) {
    void ensureBlurBase();
    return;
  }

  // 缩放模式下记录本次笔画的映射锚点（按下时刻光标位置，笔画中途固定）
  zoomAnchor.value = { x: e.clientX, y: e.clientY };

  pointerDown = true;
  strokeActive.value = true;
  activePointerId = e.pointerId;
  drawing.startDraw(e);
  capturePointer(e);
}

/** 捕获指针：保证拖出窗口/松开在窗口外时仍能收到 pointerup 结束笔画 */
function capturePointer(e: PointerEvent) {
  const target = e.target as Element | null;
  if (!target || typeof target.setPointerCapture !== "function") return;
  try {
    target.setPointerCapture(e.pointerId);
  } catch {
    // 指针已释放等场景下 setPointerCapture 会抛错，忽略即可
  }
}

/** 结束/取消一次指针交互的公共清理：提交或丢弃笔画 + 恢复右键临时橡皮
 * 前的工具 + 复位标志（审查 A04：clear/hidden/新会话统一走 cancel 路径） */
function settlePointerInteraction(commit: boolean) {
  if (commit && (pointerDown || rmbErasing)) {
    drawing.endDraw();
  }
  // 右键临时橡皮：松开后恢复之前的工具（仅当当前仍是临时橡皮时，避免覆盖用户新选工具）
  if (
    rmbErasing &&
    prevToolBeforeRmb &&
    drawing.currentTool.value === "eraser"
  ) {
    drawing.currentTool.value = prevToolBeforeRmb;
  }
  prevToolBeforeRmb = null;
  pointerDown = false;
  rmbErasing = false;
  activePointerId = null;
  strokeActive.value = false;
}

function endPointerInteraction() {
  settlePointerInteraction(true);
}

/** 会话级重置的组件侧收尾（clear-drawing / hidden / drawing 事件共享）：
 * 取消进行中手势（不提交——被清屏/退出的笔画从未进入 history）、收起文字框 */
function settleForSessionReset() {
  settlePointerInteraction(false);
  textEditing.value = null;
}

/** 模式切换类快捷键在笔画中途按下：先收尾笔画再改变变换（审查 A05，
 * 避免同一笔画跨缩放/板书变换导致坐标错位） */
function finishStrokeForModeChange() {
  if (pointerDown || rmbErasing) endPointerInteraction();
}

function onPointerMove(e: PointerEvent) {
  // 笔画进行中只接受同一指针：第二指针（触屏/第二支笔）的移动
  // 不得污染路径，也不得移动光标视觉
  if ((pointerDown || rmbErasing) && e.pointerId !== activePointerId) return;
  cursor.x = e.clientX;
  cursor.y = e.clientY;
  // pointerenter 偶发缺席（WebView2 焦点切换路径）：move 即视为在窗口内
  if (!cursorVisible.value) cursorVisible.value = true;
  requestCursorSync();
  if (pointerDown || rmbErasing) {
    drawing.drawTo(e);
  }
}

/** 笔画收尾公共路径：匹配指针的最终位置先补一次采样再结束。
 * 最后一次位移可能只体现在 PointerUp（无对应 PointerMove），不补采样
 * 则形状工具终点偏离实际释放位置、自由笔丢失尾点。drawTo 自带最小
 * 距离过滤与增量渲染，重复调用安全。 */
function finishStrokeWithPointer(e: PointerEvent) {
  drawing.drawTo(e);
  endPointerInteraction();
}

function onPointerUp(e: PointerEvent) {
  // 非当前绘制指针的抬起不结束笔画
  if ((pointerDown || rmbErasing) && e.pointerId !== activePointerId) return;
  if (pointerDown || rmbErasing) {
    finishStrokeWithPointer(e);
  } else {
    endPointerInteraction();
  }
}

/** 指针被系统取消（触控中断、窗口失焦等）：与 pointerup 同等结束笔画。
 * 坐标不可靠，只结束不补采样。 */
function onPointerCancel(e: PointerEvent) {
  if ((pointerDown || rmbErasing) && e.pointerId !== activePointerId) return;
  endPointerInteraction();
}

/** 指针捕获丢失（WebView2 偶发）：防笔画悬挂；正常 pointerup 先于隐式
 * 捕获释放发生，走到这里时笔画已结束，天然幂等。 */
function onLostPointerCapture(e: PointerEvent) {
  if (!pointerDown && !rmbErasing) return;
  if (e.pointerId !== activePointerId) return;
  endPointerInteraction();
}

/** 窗口级兜底：指针捕获丢失时（如 WebView2 偶发丢捕获）确保笔画不悬挂 */
function onWindowPointerUp(e: PointerEvent) {
  if ((pointerDown || rmbErasing) && e.pointerId !== activePointerId) return;
  if (pointerDown || rmbErasing) {
    finishStrokeWithPointer(e);
  } else {
    endPointerInteraction();
  }
}

function onPointerEnter() {
  // 离窗再入：恢复自定义光标可见性（否则要点击一次才重新出现）
  cursorVisible.value = true;
  requestCursorSync();
}

function onPointerLeave() {
  cursorVisible.value = false;
}

function isOverToolbar(e: PointerEvent): boolean {
  const el = document.querySelector("[data-toolbar]");
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return (
    e.clientX >= r.left &&
    e.clientX <= r.right &&
    e.clientY >= r.top &&
    e.clientY <= r.bottom
  );
}

// ---- 快捷键（模式类动作转发给 useOverlayModes，互斥规则集中在 modeMutex.ts） ----
function onKeyDown(e: KeyboardEvent) {
  // 截屏导出期间锁定快捷键
  if (uiLocked.value) return;
  // IME 组合期间不响应任何快捷键：组合态的 Enter/Esc 属于输入法操作
  //（选词/取消候选），不是用户指令
  if (e.isComposing) return;
  // 空格键兼容：标准环境 key 为 " "，个别环境为 "Space"（IME 组合期间为 "Process"，由 isComposing 拦截）
  const k = e.key === " " || e.code === "Space" ? " " : e.key;
  const meta = e.ctrlKey || e.metaKey;

  // 文字输入框激活时：Enter 提交、Esc 取消，其余键不拦截
  if (textEditing.value) {
    if (k === "Enter") {
      commitText();
    } else if (k === "Escape") {
      commitText(true);
    }
    return;
  }

  // 模式切换类快捷键（板书/工具栏/穿透/聚光灯/缩放）带副作用（invoke/截屏/状态翻转），
  // 按住不放的 OS 自动重复会反复触发，统一忽略 repeat 事件。
  // meta 组合（Ctrl+Z/Y/C/D）除外：按住连续撤销/重做是合法操作。
  if (e.repeat && !meta && MODE_TOGGLE_KEYS.includes(k)) {
    return;
  }
  switch (k) {
    case "1":
    case "2":
    case "3":
    case "4":
    case "5":
    case "6":
    case "7":
    case "8":
    case "9":
    case "0": {
      // 数字键 → 工具：由 TOOL_DEFS 派生，避免硬编码映射漂移
      const tool = TOOL_HOTKEY_MAP[k];
      if (tool) selectTool(tool);
      break;
    }
    case "q":
    case "Q":
      cycleColor(-1);
      break;
    case "e":
    case "E":
      cycleColor(1);
      break;
    case "b":
    case "B":
      finishStrokeForModeChange();
      cycleBoard();
      break;
    case " ":
      // 组合输入（IME）期间不拦截空格
      if (e.isComposing) break;
      e.preventDefault();
      toggleToolbarWithSpace();
      break;
    case "x":
    case "X":
      finishStrokeForModeChange();
      void togglePenetration();
      break;
    case "f":
    case "F":
      finishStrokeForModeChange();
      toggleSpotlight();
      break;
    case "m":
    case "M":
      // 放大镜已并入屏幕缩放：M/Z 同键开关（在途笔画由 beforeCapture 提交）
      finishStrokeForModeChange();
      toggleZoom();
      break;
    case "z":
    case "Z":
      if (meta) {
        drawing.undo();
        showToast(t("action.undo"));
      } else {
        finishStrokeForModeChange();
        toggleZoom();
      }
      break;
    case "s":
    case "S":
      // 忽略 repeat：按住 S 会反复触发"隐藏 UI → 截屏 → 落盘"（与 C/D 同理）
      if (!meta && !e.repeat) void exportScreenshot();
      break;
    case "c":
    case "C":
      // Ctrl+C = 复制标注（与全系统"复制"心智一致；清屏改 Ctrl+D）。
      // 忽略 repeat：按住会反复触发"隐藏 UI → 截屏 → 写剪贴板"
      if (meta && !e.repeat) void copyAnnotation();
      break;
    case "d":
    case "D":
      // Ctrl+D = 清屏（原 Ctrl+C，让位给复制）
      if (meta && !e.repeat) {
        drawing.clearAll();
        showToast(t("action.clear"));
      }
      break;
    case "-":
    case "_":
      // Ctrl+- = 工具栏缩小（防遮挡顶部内容）；允许 repeat 连续调节
      if (meta) {
        e.preventDefault();
        adjustToolbarScale(-0.1);
      }
      break;
    case "=":
    case "+":
      // Ctrl+=（Shift+= 为 +）= 工具栏放大
      if (meta) {
        e.preventDefault();
        adjustToolbarScale(0.1);
      }
      break;
    case "y":
    case "Y":
      if (meta) {
        drawing.redo();
        showToast(t("action.redo"));
      }
      break;
    case "Escape":
      // 逐级退出：缩放 → 聚光灯 → 板书 → 标注模式（由最"浅"的叠加态开始）
      finishStrokeForModeChange();
      stepBack();
      break;
  }
}

function selectTool(tool: Tool) {
  drawing.currentTool.value = tool;
  // 切到文字工具时收起未提交的输入框
  if (tool !== "text" && textEditing.value) {
    commitText(true);
  }
  // 马赛克笔：确保底图已就绪（未就绪则截屏一次）
  if (tool === "blur") {
    void ensureBlurBase();
  }
}

function cycleColor(dir: 1 | -1) {
  const i = COLOR_PALETTE.indexOf(drawing.currentColor.value);
  const next = (i + dir + COLOR_PALETTE.length) % COLOR_PALETTE.length;
  drawing.currentColor.value = COLOR_PALETTE[next];
}

// ---- 马赛克笔底图 ----
/** base64 PNG → HTMLImageElement（onload 兜底：decode() 在部分 WebView 不稳定） */
function decodePngDataUrl(base64: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image decode failed"));
    img.src = `data:image/png;base64,${base64}`;
  });
}

/** 提交进行中的笔画（导出/复制/截屏底图前调用）：
 * renderTo 只渲染已提交的 history，未提交的 currentAction 会缺席导出图，
 * 且截图期间指针仍在移动 → 快照边界不确定。先提交再截屏，所见即所得。 */
function commitActiveStroke() {
  if (pointerDown || rmbErasing) {
    endPointerInteraction();
  }
}

/** 确保马赛克底图就绪：统一走 useCaptureOperations 核心（会话租约 +
 * 两个 await 边界的失效检查，审查 A02）。互斥由 exclusive 租约保证，
 * UI 隐藏/恢复与失败提示全部在核心内按 isCurrent 决定。 */
async function ensureBlurBase() {
  const lease = session.tryAcquire("blurBase", true);
  if (!lease) return;
  try {
    await ensureBlurBaseCore(
      {
        showToolbar,
        spotlight,
        textEditing,
        board: () => boardMode.value,
        commitActiveStroke,
        commitText,
        setBlurBase: (img) => drawing.setBlurBase(img),
        setBlurBaseColor: (color) => drawing.setBlurBaseColor(color),
        showToast: (msg) => showToast(msg),
        t,
        capture: () => invoke<string>("capture_screen"),
        decode: decodePngDataUrl,
        waitFrame: rafWaitFrame,
      },
      lease,
    );
  } finally {
    lease.release();
  }
}

// ---- 导出截图 / 复制到剪贴板 ----
/**
 * 冻结导出输入（审查 A02）：提交在途笔画 → 快照动作/板书/尺寸/缩放。
 * await（截屏/解码）期间的 history 变化不进入本次导出。
 */
function makeRenderSnapshot(): RenderSnapshot {
  commitActiveStroke();
  // 导出位图同样受 MAX_CANVAS_PIXELS 约束：8K 屏按 devicePixelRatio 直乘
  // 会同时创建 3 份全屏 canvas + base64，内存峰值无界
  const maxExportScale = Math.sqrt(
    9_000_000 / Math.max(1, window.innerWidth * window.innerHeight),
  );
  return {
    actions: drawing.snapshotActions(),
    board: boardMode.value,
    cssWidth: window.innerWidth,
    cssHeight: window.innerHeight,
    scale: Math.min(window.devicePixelRatio, maxExportScale),
  };
}

/** 导出/复制共用的核心依赖（审查 A02/A11：冻结快照渲染 + 租约失效检查） */
const exportDeps = {
  showToolbar,
  spotlight,
  textEditing,
  snapshot: makeRenderSnapshot,
  renderSnapshot: (
    target: HTMLCanvasElement,
    snapshot: RenderSnapshot,
    baseImg: HTMLImageElement | null,
  ) =>
    drawing.renderTo(
      target,
      snapshot.cssWidth,
      snapshot.cssHeight,
      snapshot.scale,
      baseImg,
      snapshot.actions,
    ),
  boardColor: () =>
    boardMode.value === "white" ? BOARD_COLORS.white : BOARD_COLORS.black,
  commitText,
  createCanvas: (w: number, h: number) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  },
  capture: () => invoke<string>("capture_screen"),
  decode: decodePngDataUrl,
  waitFrame: rafWaitFrame,
};

async function exportScreenshot() {
  // 互斥租约（替代 exportInFlight）：导出/复制共用 "export"，同时只允许一个
  const lease = session.tryAcquire("export", true);
  if (!lease) return;
  showToast(t("action.exporting"));
  try {
    const composite = await composeExportCanvasCore(exportDeps, lease);
    // 交给后端保存到图片目录；提示完整保存路径（完整路径需更久展示）
    const png = composite.toDataURL("image/png").split(",")[1];
    const savedPath = await invoke<string>("save_export", { pngBase64: png });
    // 会话过期（清屏/退出）：保存已发出无法撤回，但不再弹误导性提示
    if (lease.isCurrent()) {
      showToast(`${t("action.exported")} ${savedPath}`, TOAST_EXPORT_MS);
    }
  } catch (err) {
    if (!isStaleExportError(err)) {
      console.warn("[akimark] export_screenshot failed", err);
      if (lease.isCurrent()) showToast(t("action.exportFailed"));
    }
  } finally {
    lease.release();
  }
}

/** 复制标注到剪贴板（PNG）：Ctrl+C 或工具栏复制按钮，复用导出合成管线 */
async function copyAnnotation() {
  const lease = session.tryAcquire("export", true);
  if (!lease) return;
  try {
    const composite = await composeExportCanvasCore(exportDeps, lease);
    const png = composite.toDataURL("image/png").split(",")[1];
    await invoke("copy_png_to_clipboard", { pngBase64: png });
    if (lease.isCurrent()) showToast(t("action.copied"));
  } catch (err) {
    if (!isStaleExportError(err)) {
      console.warn("[akimark] copy_annotation failed", err);
      if (lease.isCurrent()) showToast(t("action.copyFailed"));
    }
  } finally {
    lease.release();
  }
}

// ---- 事件监听（Rust → 前端） ----
async function setupListeners() {
  const { listen } = await import("@tauri-apps/api/event");

  clearListener = await listen<boolean>("clear-drawing", () => {
    // 全局清屏：取消进行中手势/文字 → 清画布 → 复位叠加态（审查 A04）
    settleForSessionReset();
    drawing.hardReset();
    resetModes();
  });

  // 板书期间穿透被后端拒绝（全局热键/失焦自动穿透路径）→ 弹提示
  blockedListener = await listen("penetration-blocked", () => {
    showToast(t("action.penetrateInBoard"));
  });

  configListener = await listen<AppConfig>("config-changed", (e) => {
    // 只应用非会话状态字段：工具/颜色/线宽是本窗口的会话状态，
    // 被广播回滚会覆盖用户在防抖保存窗口内的最新选择（见 usePrefsSync）
    applyConfigUpdate(e.payload);
  });

  modeListener = await listen<OverlayModeEvent>("overlay-mode-changed", (e) => {
    const event = e.payload;
    // 事件排队期间会话可能已切换（审查 A04）：记录事件时刻的会话代际，
    // 延迟 rAF 回调先比对再执行
    const epochAtEvent = session.epoch();
    // 权威状态/工具栏同步（revision 单调判定在 composable 内，迟到旧事件直接丢弃）
    applyModeEvent(event);
    switch (event.kind) {
      case "drawing-return":
        // 从穿透切回绘制：保留已有笔迹，只恢复交互（画布尺寸可能已变，同步重设）
        cursorVisible.value = true;
        resizeCanvases();
        break;
      case "drawing": {
        // 收官审查 FE-5：记录事件时刻的权威状态版本，rAF 收尾前复核——
        // 事件间隔内若已接受更新的权威状态（如迟到的穿透事件），本事件的
        // 收尾写入不得覆盖
        const revAtEvent = event.status.revision;
        // 正常激活：重置画布尺寸；preserveDrawings 开启时保留已有笔迹
        requestAnimationFrame(() => {
          if (session.epoch() !== epochAtEvent) return;
          settleForSessionReset();
          resizeCanvases();
          if (!preserveDrawings.value) {
            drawing.hardReset();
          } else {
            // 保留笔迹的会话切换仍须作废马赛克底图：新会话打码当前屏幕，
            // 不得采样上一会话的过期桌面截屏（收官审查 FE-1）
            drawing.resetSessionKeepDrawings();
          }
          resetModes();
          // 新会话从干净状态开始：缩放/板书/聚光灯全部复位
          cursorVisible.value = true;
          if (acceptedRevision() > revAtEvent) return;
          showToolbar.value = true;
          isPenetrating.value = false;
        });
        break;
      }
      case "penetration":
        // 权威状态已由 applyModeEvent 同步（isPenetrating/zoom 清零/工具栏隐藏）
        break;
      case "hidden":
        cursorVisible.value = false;
        showToolbar.value = false;
        isPenetrating.value = false;
        settleForSessionReset();
        if (!preserveDrawings.value) {
          drawing.hardReset();
        } else {
          // 同 drawing 分支：保留笔迹但作废马赛克底图（收官审查 FE-1）
          drawing.resetSessionKeepDrawings();
        }
        resetModes();
        // 退出标注时兜底落盘绘制预设
        flushPrefsSave();
        break;
    }
  });
}

// ---- 生命周期 ----
/** resize 防抖：DPI/显示器切换时 resize 连发，每次都会清空并全量重绘画布 */
let resizeTimer: number | null = null;
function onResizeDebounced() {
  if (resizeTimer) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    resizeCanvases();
  }, 80);
}

onMounted(async () => {
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("resize", onResizeDebounced);
  // 滚轮调缩放倍率/聚光灯半径：Vue 模板对 wheel 默认 passive，preventDefault 需手动非 passive 监听
  window.addEventListener("wheel", onWheelGuarded, { passive: false });
  // 指针捕获丢失兜底：窗口级 pointerup 确保笔画不悬挂
  window.addEventListener("pointerup", onWindowPointerUp);

  // 工具/颜色/线宽变化 → 防抖保存绘制预设（下次启动沿用）。
  // 必须在首个 await 之前注册：await 之后的代码运行在微任务续体里，
  // Vue 当前实例已复位，watcher 不会随组件卸载自动停止（HMR/重挂载时泄漏）。
  // 先注册 watcher 再加载 config：applyConfig 期间由守卫跳过回存
  watch([drawing.currentTool, drawing.currentColor, drawing.lineWidths], () => {
    if (isApplyingConfig()) return;
    // 右键临时橡皮：不把临时切换的工具写入预设（松开右键已自动恢复）
    if (rmbErasing) return;
    schedulePrefsSave();
  });

  try {
    await setupListeners();
    // 监听注册完成时组件可能已卸载（快速开关）：立即反注册，不泄漏
    if (disposed) {
      clearListener?.();
      modeListener?.();
      configListener?.();
      blockedListener?.();
      clearListener = null;
      modeListener = null;
      configListener = null;
      blockedListener = null;
      return;
    }
  } catch (err) {
    if (disposed) return;
    console.warn("[akimark] setup_listeners failed", err);
    initError.value = true;
  }

  // 加载 config 应用默认工具/颜色/线宽
  try {
    const cfg = await invoke<AppConfig>("get_config");
    if (disposed) return;
    applyConfig(cfg);
  } catch (err) {
    if (disposed) return;
    console.warn("[akimark] get_config failed", err);
    initError.value = true;
  }

  // 若窗口已可见（例如启动即进入标注），立即初始化
  requestAnimationFrame(() => {
    if (!disposed) resizeCanvases();
  });
});

/** 滚轮入口守卫（审查 A05）：笔画进行中不改变缩放/聚光灯——
 * 同一笔画跨变换会导致坐标错位；输入锁/文字编辑的拦截在 composable 内 */
function onWheelGuarded(e: WheelEvent) {
  if (pointerDown || rmbErasing) return;
  onWheel(e);
}

onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener("keydown", onKeyDown);
  window.removeEventListener("resize", onResizeDebounced);
  window.removeEventListener("wheel", onWheelGuarded);
  window.removeEventListener("pointerup", onWindowPointerUp);
  clearListener?.();
  modeListener?.();
  configListener?.();
  blockedListener?.();
  drawing.destroy();
  // 各 composable 定时器/资源清理（toast/文字聚焦/防抖保存兜底落盘/缩放底图
  // Blob/会话租约失效）
  disposeToast();
  disposeTextEditor();
  disposePrefs();
  disposeModes();
  if (resizeTimer) {
    window.clearTimeout(resizeTimer);
    resizeTimer = null;
  }
});
</script>

<template>
  <div
    class="overlay-root"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @lostpointercapture="onLostPointerCapture"
    @pointerenter="onPointerEnter"
    @pointerleave="onPointerLeave"
    @contextmenu.prevent
  >
    <!-- 初始化失败横幅：listeners/config 加载失败时显示（热键仍能弹窗但功能不可用，必须有可见解释） -->
    <div v-if="initError" class="init-error-banner">
      {{ t("error.initFailed") }}
    </div>

    <!-- 黑白板模式：纯色全屏底（z 轴最底，位于画布之下） -->
    <div v-if="boardMode !== 'none'" class="board-layer" :class="boardMode" />

    <!-- 缩放 / 普通布局：wrapper 恒存在，zoom>0 时整体放大（截图底图 + 双画布同一变换，笔画与画面视觉对齐）；
         视觉原点由 syncCursorDom 直写（笔画进行中锁定冻结锚点，空闲跟随光标） -->
    <div
      ref="zoomLayerEl"
      class="zoom-layer"
      :style="zoom > 0 ? { transform: `scale(${zoom})` } : undefined"
    >
      <!-- 缩放底图：冻结的屏幕截图（1:1 铺满，随 wrapper 放大） -->
      <div
        v-if="zoom > 0 && zoomBg"
        class="zoom-bg"
        :style="{
          backgroundImage: `url(${zoomBg})`,
          backgroundSize: `${viewport.w}px ${viewport.h}px`,
        }"
      />
      <!-- 历史层：已提交笔画 -->
      <canvas ref="historyCanvas" class="layer-canvas" />
      <!-- 渐隐层：渐隐笔画 + 橡皮擦除（独立层，渐隐动画只重绘本层） -->
      <canvas ref="fadingCanvas" class="layer-canvas" />
      <!-- 预览层：进行中笔画 -->
      <canvas ref="previewCanvas" class="layer-canvas" />
    </div>

    <!-- 浮动工具栏 -->
    <ToolToolbar
      v-if="showToolbar && !isPenetrating"
      :locked="uiLocked"
      :tool="drawing.currentTool.value"
      :color="drawing.currentColor.value"
      :line-width="drawing.lineWidths.value"
      :can-undo="drawing.canUndo.value"
      :can-redo="drawing.canRedo.value"
      :can-clear="drawing.canClear.value"
      :penetrating="isPenetrating"
      :spotlight="spotlight"
      :board="boardMode"
      :zoom="zoom > 0"
      :recent-colors="recentColors"
      :initial-position="toolbarPos"
      :scale="toolbarScale"
      @select-tool="selectTool"
      @select-color="(c: string) => (drawing.currentColor.value = c)"
      @custom-color="addRecentColor"
      @toolbar-moved="onToolbarMoved"
      @update-width="
        (w: Record<string, number>) =>
          (drawing.lineWidths.value = { ...drawing.lineWidths.value, ...w })
      "
      @undo="drawing.undo()"
      @redo="drawing.redo()"
      @clear="drawing.clearAll()"
      @penetrate="togglePenetration"
      @export="exportScreenshot"
      @copy="copyAnnotation"
      @toggle-spotlight="toggleSpotlight"
      @toggle-board="cycleBoard"
      @toggle-zoom="toggleZoom"
      @exit="exitAnnotation"
    />

    <!-- 文字工具输入框 -->
    <input
      v-if="textEditing"
      :ref="setTextInputRef"
      v-model="textEditing.value"
      class="text-input"
      :style="{ left: textEditing.x + 'px', top: textEditing.y + 'px' }"
      :placeholder="t('action.textPlaceholder')"
      @pointerdown.stop
      @keydown.stop
      @keydown.enter.prevent="onTextEnter($event)"
      @keydown.esc="onTextEsc($event)"
      @blur="onTextBlur"
    />

    <!-- 聚光灯遮罩：光标处圆孔（半径可滚轮调节）。
         实现为中心 ring + box-shadow 补全屏暗幕：位置移动只改 transform（无重绘），
         渐变/羽化与旧版全屏 radial-gradient 视觉一致（羽化带宽 gradientInner+gradientOuter）。 -->
    <div
      v-if="spotlight"
      ref="spotlightEl"
      class="spotlight-mask"
      :style="{
        width: `${(spotlightRadius + SPOTLIGHT.gradientOuter) * 2}px`,
        height: `${(spotlightRadius + SPOTLIGHT.gradientOuter) * 2}px`,
        background: `radial-gradient(closest-side, transparent calc(100% - ${SPOTLIGHT.gradientInner + SPOTLIGHT.gradientOuter}px), rgba(3, 5, 10, 0.72) 100%)`,
        boxShadow: `0 0 0 9999px rgba(3, 5, 10, 0.72)`,
      }"
    />

    <!-- 缩放聚焦环：提示当前放大中心（位置由 syncCursorDom 直写） -->
    <div v-if="zoom > 0" ref="zoomRingEl" class="zoom-ring" />

    <!-- 提示 Toast -->
    <Transition name="fade">
      <div v-if="toast" class="toast double-bezel" :key="toast.ts">
        <span class="toast-text">{{ toast.text }}</span>
      </div>
    </Transition>

    <!-- 自定义光标（隐藏系统光标）：位置/几何由 syncCursorDom 直写 -->
    <!-- 橡皮：虚线圆 = 实际擦除范围（直径随线宽变化），半透明填充便于定位 -->
    <div
      v-if="drawing.currentTool.value === 'eraser'"
      ref="cursorEraserEl"
      v-show="cursorVisible"
      class="custom-cursor eraser-cursor"
    >
      <div
        class="eraser-guide"
        :style="{
          width: eraserGuideSize + 'px',
          height: eraserGuideSize + 'px',
        }"
      />
    </div>
    <!-- 马赛克笔：实线白圆 + 外黑描边 = 实际格子大小（与橡皮虚线区分） -->
    <div
      v-else-if="drawing.currentTool.value === 'blur'"
      ref="cursorBlurEl"
      v-show="cursorVisible"
      class="custom-cursor blur-cursor"
    >
      <div
        class="blur-guide"
        :style="{
          width: blurGuideSize + 'px',
          height: blurGuideSize + 'px',
        }"
      />
    </div>
    <!-- 其他工具：SVG 图标光标 -->
    <div
      v-else
      ref="cursorPenEl"
      v-show="cursorVisible"
      class="custom-cursor"
      :class="`cursor-${drawing.currentTool.value}`"
      :style="{ color: drawing.currentColor.value }"
    >
      <svg
        viewBox="0 0 24 24"
        class="cursor-svg"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <!-- 笔尖（钢笔 / 渐隐笔共用） -->
        <template
          v-if="
            drawing.currentTool.value === 'pen' ||
            drawing.currentTool.value === 'fading'
          "
        >
          <!-- 斜 45° 的钢笔：笔尖朝左下，更像写字 -->
          <path d="M18.5 2.5 L21.5 5.5 L7.5 19.5 L3.5 20.5 L4.5 16.5 Z" />
          <path
            d="M15.5 5.5 L18.5 8.5 L7.5 19.5 L4.5 20.5 L5.5 17.5 Z"
            fill="currentColor"
            stroke="none"
            opacity="0.35"
          />
        </template>
        <!-- 荧光笔 -->
        <template v-else-if="drawing.currentTool.value === 'highlighter'">
          <path d="M4 14 L10 4 L18 12 L8 20 Z" />
        </template>
        <!-- 直线 -->
        <template v-else-if="drawing.currentTool.value === 'line'">
          <path d="M5 19 L19 5" />
        </template>
        <!-- 矩形 -->
        <template v-else-if="drawing.currentTool.value === 'rect'">
          <rect x="5" y="5" width="14" height="14" />
        </template>
        <!-- 圆形 -->
        <template v-else-if="drawing.currentTool.value === 'circle'">
          <circle cx="12" cy="12" r="8" />
        </template>
        <!-- 箭头：用圆点光标（避免与绘制出的箭头混淆） -->
        <template v-else-if="drawing.currentTool.value === 'arrow'">
          <circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="6" opacity="0.4" />
        </template>
        <!-- 文字 -->
        <template v-else>
          <path d="M4 6 V3 H20 V6" />
          <path d="M12 3 V21 M9 21 H15" />
        </template>
      </svg>
    </div>
  </div>
</template>

<style scoped>
.overlay-root {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  cursor: none;
  overflow: hidden;
  touch-action: none;
  z-index: var(--overlay-z);
}

.layer-canvas {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

/* ---- 黑白板模式：纯色全屏底（最底层） ---- */
.board-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 0;
}
.board-layer.white {
  background: #ffffff;
}
.board-layer.black {
  background: #000000;
}

/* ---- 缩放层：截屏底图 + 双画布同一 wrapper（zoom>0 时整体放大） ---- */
.zoom-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 1;
  will-change: transform;
  transition: transform var(--duration-hover) var(--ease-default);
}
.zoom-bg {
  position: absolute;
  inset: 0;
  background-repeat: no-repeat;
  background-position: 0 0;
}

/* ---- 文字工具输入框 ---- */
.text-input {
  position: fixed;
  transform: translateY(-1px);
  min-width: 120px;
  padding: 2px 4px;
  border: 1.5px dashed var(--accent);
  border-radius: var(--radius-xs);
  background: color-mix(in srgb, var(--surface) 85%, transparent);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 28px;
  font-weight: 600;
  line-height: 1.25;
  outline: none;
  caret-color: var(--accent);
  z-index: var(--toolbar-z);
  box-shadow: var(--shadow-float);
}

/* ---- 聚光灯遮罩：中心 ring（渐变羽化）+ box-shadow 补全屏暗幕；
        位置由 syncCursorDom 直写 translate + 独立合成层，移动零重绘 ---- */
.spotlight-mask {
  position: fixed;
  top: 0;
  left: 0;
  border-radius: var(--radius-full);
  pointer-events: none;
  z-index: calc(var(--toolbar-z) - 1);
  will-change: transform;
}

/* ---- 缩放聚焦环（位置由 syncCursorDom 直写 translate） ---- */
.zoom-ring {
  position: fixed;
  top: 0;
  left: 0;
  width: 28px;
  height: 28px;
  border: 1.5px solid rgba(255, 255, 255, 0.65);
  border-radius: var(--radius-full);
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.35),
    0 0 12px rgba(0, 0, 0, 0.45);
  pointer-events: none;
  z-index: calc(var(--toolbar-z) - 1);
}

/* ---- 自定义光标 ---- */
.custom-cursor {
  position: fixed;
  top: 0;
  left: 0;
  width: 24px;
  height: 24px;
  pointer-events: none;
  z-index: var(--toolbar-z);
  filter: drop-shadow(0 1px 2px rgba(4, 6, 12, 0.6));
  will-change: transform;
}
.cursor-svg {
  width: 100%;
  height: 100%;
}

/* 橡皮光标：虚线圆 = 实际擦除范围 */
.eraser-cursor {
  width: 0;
  height: 0;
  filter: none;
}
.eraser-guide {
  position: absolute;
  top: 0;
  left: 0;
  border-radius: 50%;
  border: 2px dashed rgba(255, 255, 255, 0.92);
  background: rgba(255, 255, 255, 0.14);
  box-shadow:
    0 0 0 1px rgba(4, 6, 12, 0.45),
    inset 0 0 0 1px rgba(4, 6, 12, 0.25),
    0 0 10px rgba(4, 6, 12, 0.35);
  transition:
    width var(--duration-spring) var(--ease-spring),
    height var(--duration-spring) var(--ease-spring);
}

/* 马赛克笔光标：实线白圆 + 外黑描边（与橡皮虚线区分） */
.blur-cursor {
  width: 0;
  height: 0;
  filter: none;
}
.blur-guide {
  position: absolute;
  top: 0;
  left: 0;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.95);
  box-shadow:
    0 0 0 1.5px rgba(4, 6, 12, 0.85),
    0 0 10px rgba(4, 6, 12, 0.4);
}

/* ---- Toast ---- */
.toast {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--toast-z);
  padding: 8px 20px;
  border-radius: var(--radius-full);
  font-size: 12px;
  color: var(--text-secondary);
  pointer-events: none;
}

/* ---- 初始化失败横幅 ---- */
.init-error-banner {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: var(--toast-z);
  padding: 10px 16px;
  text-align: center;
  font-size: 13px;
  color: #ffd9d9;
  background: rgba(140, 30, 30, 0.94);
  pointer-events: none;
}
.toast-text {
  position: relative;
  z-index: 1;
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
