<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { TOOL_DEFS, TOOL_WIDTH_GROUP, WIDTH_MAX } from "../constants/tools";
import { COLOR_PALETTE } from "../constants/colors";
import { useI18n } from "../i18n";
import type { Tool } from "../composables/drawingTypes";

const { t } = useI18n();

const props = defineProps<{
  tool: Tool;
  color: string;
  lineWidth: { stroke: number; highlighter: number; eraser: number };
  canUndo: boolean;
  canRedo: boolean;
  canClear: boolean;
  penetrating: boolean;
  spotlight: boolean;
  board: "none" | "white" | "black";
  zoom: boolean;
  /** 最近使用的自定义颜色（取色器加入） */
  recentColors: string[];
  /** 上次记住的工具栏位置（localStorage）；null = 默认顶部居中 */
  initialPosition: { x: number; y: number } | null;
  /** 工具栏整体缩放（Ctrl+-/= 调整，0.6–1.5），防遮挡顶部内容 */
  scale: number;
  /** 输入锁（截屏/模式过渡窗口）：inert 整体禁交互，防止绕过 uiLocked
   *  直接触发退出/导出等入口（九轮审查 P2） */
  locked?: boolean;
}>();

const emit = defineEmits<{
  selectTool: [tool: Tool];
  selectColor: [color: string];
  customColor: [color: string];
  updateWidth: [
    width: { stroke?: number; highlighter?: number; eraser?: number },
  ];
  toolbarMoved: [pos: { x: number; y: number }];
  undo: [];
  redo: [];
  clear: [];
  penetrate: [];
  export: [];
  copy: [];
  toggleSpotlight: [];
  toggleBoard: [];
  toggleZoom: [];
  exit: [];
}>();

// 工具图标（Feather 风格内联 SVG，24 viewBox / 1.7 stroke）
function toolIcon(tool: Tool) {
  switch (tool) {
    case "pen":
      return "M12 19 L19 5 L16 4 L4 15 Z M12 19 L5 19 Z";
    case "fading":
      // 渐隐笔：笔尖与钢笔一致，但尾部改为渐变小点（笔迹随时间溶解的意象）
      return "M12 19 L19 5 L16 4 L4 15 Z M12 19 L9 17 M8 14.5 L6.5 13.5 M5.5 11 L4.5 10.3";
    case "highlighter":
      return "M9 11 L18 2 L22 6 L13 15 Z M5 19 L9 15 M7 17 L3 21 Z";
    case "eraser":
      return "M7 21 L20 8 L16 4 L3 17 Z M7 21 L10 18 M14 14 L18 18";
    case "rect":
      return "M4 5 H20 V19 H4 Z";
    case "line":
      return "M5 19 L19 5";
    case "circle":
      return "M12 3 A9 9 0 1 0 12 21 A9 9 0 1 0 12 3";
    case "arrow":
      return "M4 20 L18 6 M11 6 H18 V13";
    case "text":
      return "M4 6 V3 H20 V6 M12 3 V21 M9 21 H15";
    case "blur":
      // 马赛克：四宫格小方块
      return "M4 4 H8 V8 H4 Z M12 4 H16 V8 H12 Z M4 12 H8 V16 H4 Z M12 12 H16 V16 H12 Z";
    case "counter":
      // 序号：圆徽章（模板内叠加数字 1）
      return "M12 3 A9 9 0 1 0 12 21 A9 9 0 1 0 12 3";
  }
}

function isActiveTool(tool: Tool) {
  return tool === props.tool;
}

// 线宽调节：形状/文字工具共用 stroke 组（映射来自 tools.ts 单一来源）

function widthOf(group: keyof typeof props.lineWidth) {
  return props.lineWidth[group];
}

function changeWidth(delta: number) {
  const key = TOOL_WIDTH_GROUP[props.tool];
  const cur = props.lineWidth[key];
  // 上限按分组取（荧光笔 80 / 橡皮 120），与设置窗口滑块一致
  const next = Math.min(WIDTH_MAX[key], Math.max(1, Math.round(cur) + delta));
  emit("updateWidth", { [key]: next });
}

// ---- 自定义颜色 ----
const colorPicker = ref<HTMLInputElement | null>(null);
function openPicker() {
  colorPicker.value?.click();
}
/** input 连发：只做实时预览（最近色列表等确认后再加入） */
function onPickColor(e: Event) {
  emit("selectColor", (e.target as HTMLInputElement).value);
}
/** change：取色器确认（关闭弹窗）才记入最近使用色，避免中间色污染列表 */
function onPickColorCommit(e: Event) {
  emit("customColor", (e.target as HTMLInputElement).value);
}

// ---- 工具栏拖动（位置记忆由父组件经 localStorage 持久化）----
const rootEl = ref<HTMLElement | null>(null);
const pos = ref<{ x: number; y: number } | null>(
  props.initialPosition ? { ...props.initialPosition } : null,
);
// 拖动手势持有指针 id（审查 A20）：第二指针的 move/up 不干扰进行中的拖动
let dragOrigin: {
  x: number;
  y: number;
  px: number;
  py: number;
  pointerId: number;
} | null = null;

function onDragStart(e: PointerEvent) {
  // 输入锁期间不得开始拖动（inert 正常路径已拦，此处兜底绕过路径）
  if (props.locked) return;
  // 仅左键拖动：右键/中键不占用拖动手势
  if (e.button !== 0) return;
  // 只允许从工具栏空白区拖动；按钮/色块/输入框照常工作
  const target = e.target as HTMLElement | null;
  if (target?.closest("button, input")) return;
  const rect = rootEl.value?.getBoundingClientRect();
  if (!rect) return;
  dragOrigin = {
    x: e.clientX,
    y: e.clientY,
    px: rect.left,
    py: rect.top,
    pointerId: e.pointerId,
  };
  // setPointerCapture 在 happy-dom 等测试环境不存在：能力检测后捕获
  if (typeof rootEl.value?.setPointerCapture === "function") {
    try {
      rootEl.value.setPointerCapture(e.pointerId);
    } catch {
      // 指针已释放等场景下 setPointerCapture 会抛错，忽略即可
    }
  }
}
function onDragMove(e: PointerEvent) {
  if (!dragOrigin || !rootEl.value) return;
  // 非拖动手势的指针不移动工具栏（触屏第二指/第二笔）
  if (e.pointerId !== dragOrigin.pointerId) return;
  // 锁置位后终止已开始的拖动：inert 不影响 setPointerCapture 捕获中的
  // 指针事件流，需显式清 origin 并释放捕获（九轮复审 P3）
  if (props.locked) {
    dragOrigin = null;
    try {
      rootEl.value.releasePointerCapture(e.pointerId);
    } catch {
      // 指针已释放（正常结束/取消）时忽略
    }
    return;
  }
  const rect = rootEl.value.getBoundingClientRect();
  const maxX = window.innerWidth - rect.width;
  const maxY = window.innerHeight - rect.height;
  const x = Math.min(
    maxX,
    Math.max(0, dragOrigin.px + e.clientX - dragOrigin.x),
  );
  const y = Math.min(
    maxY,
    Math.max(0, dragOrigin.py + e.clientY - dragOrigin.y),
  );
  pos.value = { x, y };
}
function onDragEnd(_e: PointerEvent) {
  if (!dragOrigin) return;
  const pointerId = dragOrigin.pointerId;
  dragOrigin = null;
  // 释放捕获（忽略已释放场景）；锁置位后的结束不提交位置——
  // 锁窗口内 pointerup 不得再 emit toolbarMoved（审查 A20 收尾边界）
  if (typeof rootEl.value?.releasePointerCapture === "function") {
    try {
      rootEl.value.releasePointerCapture(pointerId);
    } catch {
      // 已释放时忽略
    }
  }
  if (props.locked) return;
  if (pos.value) emit("toolbarMoved", { ...pos.value });
}
/** 把位置钳制到当前视口内（载入记忆/窗口尺寸变化时调用；rect 为缩放后视觉盒） */
function clampPos(p: { x: number; y: number }): { x: number; y: number } {
  const rect = rootEl.value?.getBoundingClientRect();
  const w = rect?.width ?? 0;
  const h = rect?.height ?? 0;
  const maxX = Math.max(0, window.innerWidth - w);
  const maxY = Math.max(0, window.innerHeight - h);
  return {
    x: Math.min(maxX, Math.max(0, p.x)),
    y: Math.min(maxY, Math.max(0, p.y)),
  };
}

onMounted(() => {
  // 载入的记忆位置按当前视口重新钳制（分辨率/显示器可能已变化）
  if (pos.value) pos.value = clampPos(pos.value);
  window.addEventListener("resize", onWindowResize);
});
function onWindowResize() {
  if (pos.value) pos.value = clampPos(pos.value);
}
// 整体缩放变化后按新的视觉盒重新钳制（审查 A20：缩放后位置不得漂出视口）
watch(
  () => props.scale,
  () => {
    if (pos.value) pos.value = clampPos(pos.value);
  },
);
onBeforeUnmount(() => {
  dragOrigin = null;
  window.removeEventListener("resize", onWindowResize);
});

/** 根节点定位 + 缩放。拖动定位态用 top left 原点：left/top（未缩放坐标）
 * = 视觉左上角，与 getBoundingClientRect 同一坐标系，scale≠1 时拖动
 * 与位置记忆不漂移；默认态仍贴顶居中（origin top center）。 */
const rootStyle = computed(() => {
  if (!pos.value) {
    return {
      transformOrigin: "top center",
      transform: `translateX(-50%) scale(${props.scale})`,
    };
  }
  return {
    transformOrigin: "top left",
    left: `${pos.value.x}px`,
    top: `${pos.value.y}px`,
    transform: `scale(${props.scale})`,
  };
});
</script>

<template>
  <div
    ref="rootEl"
    class="toolbar double-bezel"
    data-toolbar
    :inert="props.locked || undefined"
    :style="rootStyle"
    @pointerdown="onDragStart"
    @pointermove="onDragMove"
    @pointerup="onDragEnd"
    @pointercancel="onDragEnd"
  >
    <!-- 工具组 -->
    <div class="toolbar-group" role="toolbar">
      <button
        v-for="def in TOOL_DEFS"
        :key="def.id"
        class="tool-btn"
        :class="{ active: isActiveTool(def.id) }"
        :title="def.hotkey ? `${t(def.label)} (${def.hotkey})` : t(def.label)"
        :aria-label="t(def.label)"
        @click="emit('selectTool', def.id)"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path :d="toolIcon(def.id)" />
          <text
            v-if="def.id === 'counter'"
            x="12"
            y="16.2"
            text-anchor="middle"
            font-size="11"
            font-weight="700"
            fill="currentColor"
            stroke="none"
          >
            1
          </text>
        </svg>
      </button>
    </div>

    <!-- 颜色组：固定色盘 + 最近自定义色 + 取色器入口 -->
    <div class="toolbar-group color-group">
      <button
        v-for="c in COLOR_PALETTE"
        :key="c"
        class="swatch"
        :class="{ active: c === color }"
        :style="{ background: c }"
        :title="c"
        @click="emit('selectColor', c)"
      />
      <button
        v-for="c in recentColors"
        :key="`r-${c}`"
        class="swatch recent"
        :class="{ active: c === color }"
        :style="{ background: c }"
        :title="`${t('action.recentColor')} ${c}`"
        @click="emit('selectColor', c)"
      />
      <button
        class="swatch add-swatch"
        :title="t('action.customColor')"
        @click="openPicker"
      >
        +
      </button>
      <input
        ref="colorPicker"
        type="color"
        class="color-picker"
        @input="onPickColor"
        @change="onPickColorCommit"
      />
    </div>

    <!-- 线宽 -->
    <div class="toolbar-group width-group">
      <button class="mini-btn" @click="changeWidth(-1)">−</button>
      <span class="width-value">{{
        Math.round(widthOf(TOOL_WIDTH_GROUP[tool]))
      }}</span>
      <button class="mini-btn" @click="changeWidth(1)">+</button>
    </div>

    <!-- 动作组 -->
    <div class="toolbar-group action-group">
      <button
        class="mini-btn"
        :class="{ active: spotlight }"
        :title="t('action.spotlight')"
        :aria-label="t('action.spotlight')"
        @click="emit('toggleSpotlight')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="12" cy="12" r="5" />
          <path
            d="M12 2 V7 M12 17 V22 M2 12 H7 M17 12 H22 M5 5 L8 8 M16 16 L19 19 M19 5 L16 8 M8 16 L5 19"
          />
        </svg>
      </button>
      <button
        class="mini-btn"
        :class="{ active: zoom }"
        :disabled="board !== 'none'"
        :title="board !== 'none' ? t('action.zoomInBoard') : t('action.zoom')"
        :aria-label="
          board !== 'none' ? t('action.zoomInBoard') : t('action.zoom')
        "
        @click="emit('toggleZoom')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="M21 21 L16.65 16.65" />
          <rect x="8" y="8" width="6" height="6" />
        </svg>
      </button>
      <button
        class="mini-btn"
        :class="{ active: board !== 'none' }"
        :title="
          board === 'black' ? t('action.boardBlack') : t('action.boardWhite')
        "
        :aria-label="
          board === 'black' ? t('action.boardBlack') : t('action.boardWhite')
        "
        @click="emit('toggleBoard')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect x="4" y="4" width="16" height="13" rx="1" />
          <path d="M9 21 L12 17 L15 21" />
        </svg>
      </button>
      <button
        class="mini-btn"
        :title="t('action.export')"
        :aria-label="t('action.export')"
        @click="emit('export')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M21 15 V19 A2 2 0 0 1 19 21 H5 A2 2 0 0 1 3 19 V15" />
          <path d="M7 8 L12 3 L17 8 M12 3 V15" />
        </svg>
      </button>
      <button
        class="mini-btn"
        :title="t('action.copy')"
        :aria-label="t('action.copy')"
        @click="emit('copy')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect x="9" y="9" width="12" height="12" rx="2" />
          <path
            d="M5 15 H4 A2 2 0 0 1 2 13 V4 A2 2 0 0 1 4 2 H13 A2 2 0 0 1 15 4 V5"
          />
        </svg>
      </button>
      <button
        class="mini-btn"
        :disabled="!canUndo"
        :title="t('action.undo')"
        :aria-label="t('action.undo')"
        @click="emit('undo')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M3 7 L9 13 L3 13 Z M9 7 H15 A5 5 0 0 1 15 17 H7" />
        </svg>
      </button>
      <button
        class="mini-btn"
        :disabled="!canRedo"
        :title="t('action.redo')"
        :aria-label="t('action.redo')"
        @click="emit('redo')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M21 7 L15 13 L21 13 Z M15 7 H9 A5 5 0 0 0 9 17 H17" />
        </svg>
      </button>
      <button
        class="mini-btn"
        :disabled="!canClear"
        :title="t('action.clear')"
        :aria-label="t('action.clear')"
        @click="emit('clear')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M3 6 H21 M8 6 V4 H16 V6 M6 6 L7 20 H17 L18 6" />
        </svg>
      </button>
      <button
        class="mini-btn"
        :disabled="board !== 'none'"
        :title="
          board !== 'none'
            ? t('action.penetrateInBoard')
            : t('action.penetrate')
        "
        :aria-label="
          board !== 'none'
            ? t('action.penetrateInBoard')
            : t('action.penetrate')
        "
        @click="emit('penetrate')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="12" cy="12" r="3" />
          <path
            d="M12 2 V7 M12 17 V22 M2 12 H7 M17 12 H22 M5 5 L8 8 M16 16 L19 19 M19 5 L16 8 M8 16 L5 19"
          />
        </svg>
      </button>
      <button
        class="mini-btn danger"
        :title="t('action.exit')"
        :aria-label="t('action.exit')"
        @click="emit('exit')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path
            d="M9 21 H5 A2 2 0 0 1 3 19 V5 A2 2 0 0 1 5 3 H9 M16 17 L21 12 L16 7 M21 12 H9"
          />
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.toolbar {
  position: fixed;
  top: var(--space-4);
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--toolbar-z);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  /* 顶部遮挡场景下提升可读性：比全局 glass-bg-strong（0.82）再实一档 */
  background: rgba(23, 26, 35, 0.9);
  /* 窄屏/竖屏兜底：允许换行且不溢出视口 */
  flex-wrap: wrap;
  justify-content: center;
  max-width: calc(100vw - 16px);
  cursor: grab;
}
.toolbar:active {
  cursor: grabbing;
}
/* 交互元素上恢复常规光标 */
.toolbar button,
.toolbar input {
  cursor: pointer;
}

/* 毛玻璃 + 双镶边来自 .double-bezel，这里补内部布局 */
.toolbar > * {
  position: relative;
  z-index: 1;
}

.toolbar-group {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.05);
}

.tool-btn {
  width: 36px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  transition:
    background var(--duration-hover) var(--ease-default),
    color var(--duration-hover) var(--ease-default),
    border-color var(--duration-hover) var(--ease-default),
    transform var(--duration-spring) var(--ease-spring);
}
.tool-btn svg {
  width: 18px;
  height: 18px;
}
.tool-btn:hover {
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
}
.tool-btn.active {
  color: var(--accent);
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  box-shadow: var(--shadow-accent);
}

/* 色板 */
.color-group {
  gap: 4px;
  padding: 4px 6px;
}
.swatch {
  width: 18px;
  height: 18px;
  border-radius: var(--radius-full);
  border: 1.5px solid rgba(255, 255, 255, 0.12);
  cursor: pointer;
  padding: 0;
  transition:
    transform var(--duration-spring) var(--ease-spring),
    box-shadow var(--duration-spring) var(--ease-spring),
    border-color var(--duration-hover) var(--ease-default);
}
.swatch:hover {
  transform: scale(1.2);
}
.swatch.active {
  border-color: var(--text-primary);
  box-shadow: 0 0 0 2px var(--accent);
  transform: scale(1.15);
}
/* 最近自定义色：小圆点标记区分 */
.swatch.recent {
  width: 16px;
  height: 16px;
  border-style: dashed;
}
/* 取色器入口：虚线空心圆 + 加号 */
.swatch.add-swatch {
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1.5px dashed rgba(255, 255, 255, 0.35);
  color: var(--text-tertiary);
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
}
.swatch.add-swatch:hover {
  color: var(--text-secondary);
  border-color: var(--text-secondary);
}
/* 隐藏的原生取色输入框（由 + 按钮触发） */
.color-picker {
  position: absolute;
  width: 0;
  height: 0;
  opacity: 0;
  pointer-events: none;
}

/* 线宽 */
.width-group {
  gap: 2px;
}
.mini-btn {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-tertiary);
  font-family: var(--font-sans);
  font-size: 13px;
  cursor: pointer;
  transition:
    color var(--duration-hover) var(--ease-default),
    background var(--duration-hover) var(--ease-default),
    border-color var(--duration-hover) var(--ease-default);
}
.mini-btn svg {
  width: 14px;
  height: 14px;
}
.mini-btn:hover:not(:disabled) {
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
}
.mini-btn.active {
  color: var(--accent);
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.mini-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.mini-btn.danger:hover {
  color: #fff;
  background: #e81123;
}
.width-value {
  min-width: 28px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}
</style>
