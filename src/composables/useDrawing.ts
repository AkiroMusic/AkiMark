import { computed, ref } from "vue";
import type { Ref } from "vue";
import type { DrawAction, LineWidths, Point, Tool } from "./drawingTypes";
import {
  BLUR_CELL_MIN,
  ERASER_OPACITY,
  FADE_DURATION_MS,
  HIGHLIGHTER_OPACITY,
  PEN_OPACITY,
  SHAPE_TOOLS,
  TEXT_FONT_SIZE,
  TOOL_WIDTH_GROUP,
  WIDTH_SCALE,
} from "../constants/tools";
import { DEFAULT_COLOR } from "../constants/colors";

/** 最大画布像素（防超大显示器 OOM）：超出时按面积降采样位图（CSS 尺寸不变，
 * 仅清晰度略降）。普通屏（≤4K@1x / ≤2K@2x，约 8.3M px）不受影响。 */
const MAX_CANVAS_PIXELS = 9_000_000;

/** 渐隐笔清理/渐隐动画的轮询周期（ms） */
const FADE_TICK_MS = 250;

interface UndoEntry {
  type: "add" | "remove" | "clear";
  actions: DrawAction[];
}

interface CanvasRefs {
  history: Ref<HTMLCanvasElement | null>;
  fading: Ref<HTMLCanvasElement | null>;
  preview: Ref<HTMLCanvasElement | null>;
}

/** 压力映射：0..1 → 0.4x..2.0x（数位板轻笔细、重笔粗；鼠标无压感恒 1x） */
function pressureScale(p?: number): number {
  if (p === undefined || p <= 0) return 1;
  return 0.4 + p * 1.6;
}

/**
 * 三 canvas 绘制引擎：
 * - historyCanvas：已提交的非渐隐笔画（缓存渲染，失效时才重绘）
 * - fadingCanvas：渐隐笔画 + 橡皮擦除（独立层：渐隐动画每 tick 只重绘本层，
 *   不再全量重放历史）
 * - previewCanvas：进行中的笔画（高频 rAF 更新）
 * - rAF 循环 + dirty flags，空闲时零消耗
 */
export function useDrawing(
  refs: CanvasRefs,
  initial: { tool?: Tool; color?: string; lineWidths?: LineWidths } = {},
  opts: { coordMapper?: (p: Point) => Point } = {},
) {
  const currentTool = ref<Tool>(initial.tool ?? "pen");
  const currentColor = ref(initial.color ?? DEFAULT_COLOR);
  const lineWidths = ref<LineWidths>({
    stroke: initial.lineWidths?.stroke ?? 3,
    highlighter: initial.lineWidths?.highlighter ?? 10,
    eraser: initial.lineWidths?.eraser ?? 12,
  });
  const isDrawing = ref(false);

  // 数据
  const history = ref<DrawAction[]>([]);
  const undoStack = ref<UndoEntry[]>([]);
  const redoStack = ref<UndoEntry[]>([]);

  // 进行中
  let currentAction: DrawAction | null = null;
  let lastPoint: Point | null = null;

  /**
   * 清层统一入口（审查 A08）：以恒等变换清到物理像素全区域。
   * 此前直接 clearRect(canvas.width, canvas.height)——ctx 仍带 dpr
   * 变换，等于"清 CSS 尺寸的物理倍数区域"；像素预算导致有效 dpr < 1
   * 时清不完整个 backing store，留下残影。
   */
  function clearCanvas(ctx: CanvasRenderingContext2D) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
  }

  // 渲染状态
  let historyCtx: CanvasRenderingContext2D | null = null;
  let fadingCtx: CanvasRenderingContext2D | null = null;
  let previewCtx: CanvasRenderingContext2D | null = null;
  let historyDirty = false;
  let fadingDirty = false;
  let previewDirty = false;
  let rafId: number | null = null;
  let dpr = 1;

  // 马赛克底图状态（实例私有，避免多实例互相污染——曾经的模块级共享 bug）
  /** 马赛克底图（屏幕截屏）；null = 无截屏底 */
  let blurBase: CanvasImageSource | null = null;
  /** 马赛克纯色底（黑板模式）：优先于截屏，避免马赛克暴露屏幕内容 */
  let blurBaseColor: string | null = null;
  /**
   * 马赛克合成底图：屏幕/板书 + 全部已提交标注（马赛克除外）。
   * 打码时以它为源，因此标注与背景会被一起模糊。
   */
  let blurComposite: HTMLCanvasElement | null = null;
  /** 标注透明层：橡皮只擦这层，底图不被打穿（审查 A11） */
  let blurAnnotationLayer: HTMLCanvasElement | null = null;
  let blurCompositeDirty = true;

  /**
   * 预览/擦除增量渲染进度：记录当前笔画已画到第几个采样单元，
   * 下一帧只画新增部分（不做全屏 clear + 全路径重描，长笔画 O(n²) → O(n)）。
   * - eraserAppliedPoints：橡皮已应用到 history 层的点数（destination-out
   *   不透明度恒 1，重叠描擦幂等，追加绘制与全量重绘结果一致）
   * - penAppliedPoints：钢笔预览已画点数（逐段独立 stroke，追加绘制
   *   与全量重绘的合成顺序一致，逐像素等价）
   * - blurAppliedSamples：马赛克预览已画采样块数（source-over 贴同一源区
   *   幂等，追加只画新块）
   */
  let eraserAppliedPoints = 0;
  let penAppliedPoints = 0;
  let blurAppliedSamples = 0;
  /**
   * 上一帧马赛克尾块位置：尾块是 transient（不入采样缓存），但增量预览层
   * 不清屏，旧尾块会残留在层上。增量帧画新尾块前清除该区域并重绘相交
   * 采样块（drawMosaicSegment），保证预览与提交全量重绘逐像素一致。
   */
  let lastTail: Point | null = null;

  function resetPreviewProgress() {
    eraserAppliedPoints = 0;
    penAppliedPoints = 0;
    blurAppliedSamples = 0;
    lastTail = null;
    // 马赛克采样缓存随笔画生命周期失效（新笔画/撤销/清屏/重建画布）
    mosaicCache = null;
  }

  const canUndo = computed(() => undoStack.value.length > 0);
  const canRedo = computed(() => redoStack.value.length > 0);
  const canClear = computed(() => history.value.length > 0);

  // 当前工具线宽（随工具切换）
  const lineWidth = computed(() => {
    const w = lineWidths.value[TOOL_WIDTH_GROUP[currentTool.value]];
    return w * WIDTH_SCALE[currentTool.value];
  });

  function currentOpacity(): number {
    switch (currentTool.value) {
      case "highlighter":
        return HIGHLIGHTER_OPACITY;
      case "eraser":
        return ERASER_OPACITY;
      default:
        return PEN_OPACITY;
    }
  }

  /** 初始化/尺寸变化时设置画布 */
  function setupCanvases(width: number, height: number, scale: number) {
    dpr = Math.min(
      scale,
      Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height)),
    );

    const cssW = Math.floor(width);
    const cssH = Math.floor(height);

    for (const [canvas, key] of [
      [refs.history.value, "historyCtx"],
      [refs.fading.value, "fadingCtx"],
      [refs.preview.value, "previewCtx"],
    ] as const) {
      if (!canvas) continue;
      canvas.width = Math.floor(cssW * dpr);
      canvas.height = Math.floor(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      const ctx = canvas.getContext("2d");
      if (key === "historyCtx") historyCtx = ctx;
      else if (key === "fadingCtx") fadingCtx = ctx;
      else previewCtx = ctx;
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
      }
    }

    // 画布尺寸变化 → 马赛克合成底图需按新尺寸重建；进行中笔画的增量
    // 进度作废（下一帧全量重画）；三层全部重绘——预览层也必须置脏，
    // 否则笔画中途 resize/DPI 变化后进行中的笔画从画面上消失（审查 A08）
    blurCompositeDirty = true;
    resetPreviewProgress();
    historyDirty = true;
    fadingDirty = true;
    previewDirty = true;
    scheduleRender();
  }

  /** 点坐标换算到 CSS 像素 */
  function toCssPoint(e: PointerEvent | MouseEvent): Point {
    // 缩放模式（有 coordMapper）以布局基准（overlay 原点 0,0）直接取 client
    // 坐标再逆变换，无需读 canvas 变换后的盒——省去每帧 getBoundingClientRect
    const hasMapper = opts.coordMapper != null;
    const rect = hasMapper ? null : refs.preview.value?.getBoundingClientRect();
    const baseX = rect?.left ?? 0;
    const baseY = rect?.top ?? 0;
    const p0 = {
      x: e.clientX - baseX,
      y: e.clientY - baseY,
    } as Point;
    // 数位板压感：仅 pen 指针类型参与调制（鼠标 pressure 恒 0.5 排除，笔压到 0.5 不被误排除）
    const pe = e as PointerEvent;
    if (
      pe.pointerType === "pen" &&
      typeof pe.pressure === "number" &&
      pe.pressure > 0
    ) {
      p0.pressure = pe.pressure;
    }
    return opts.coordMapper ? opts.coordMapper(p0) : p0;
  }

  /** 当前透明度：渐隐笔随时间衰减，其余工具恒为原始值 */
  function actionOpacity(action: DrawAction): number {
    if (action.tool === "fading" && action.bornAt !== undefined) {
      const remain = 1 - (Date.now() - action.bornAt) / FADE_DURATION_MS;
      return action.opacity * Math.max(0, remain);
    }
    return action.opacity;
  }

  /** 序号工具下一个编号：当前历史中最大序号 + 1（撤销/清屏后自然重算） */
  function nextCounterNumber(): string {
    let max = 0;
    for (const a of history.value) {
      if (a.tool !== "counter") continue;
      const n = Number.parseInt(a.text ?? "", 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return String(max + 1);
  }

  /** 渐隐笔画是否已过期（透明度衰减到 0，应从历史中消失） */
  function isExpired(a: DrawAction): boolean {
    return (
      a.tool === "fading" &&
      a.bornAt !== undefined &&
      Date.now() - a.bornAt >= FADE_DURATION_MS
    );
  }

  /** 二次贝塞尔中点平滑绘制一段（荧光笔/橡皮：固定宽度） */
  function drawSmoothSegment(
    ctx: CanvasRenderingContext2D,
    points: Point[],
    color: string,
    width: number,
    opacity: number,
  ) {
    if (points.length === 0) return;
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;

    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    if (points.length < 3) {
      ctx.lineTo(points[1]?.x ?? points[0].x, points[1]?.y ?? points[0].y);
    } else {
      for (let i = 1; i < points.length - 1; i++) {
        const xc = (points[i].x + points[i + 1].x) / 2;
        const yc = (points[i].y + points[i + 1].y) / 2;
        ctx.quadraticCurveTo(points[i].x, points[i].y, xc, yc);
      }
      const last = points[points.length - 1];
      const prev = points[points.length - 2];
      ctx.quadraticCurveTo(prev.x, prev.y, last.x, last.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  /** 压感画笔：逐段按压力调制线宽（钢笔工具专用）。
   * fromIdx：起始段索引（每段连接 points[i-1] 与 points[i]），默认 1 = 全部；
   * 预览追加绘制传已画点数，只画新增段（每段独立 stroke，合成顺序与全量一致）。 */
  function drawPressureSegment(
    ctx: CanvasRenderingContext2D,
    points: Point[],
    color: string,
    baseWidth: number,
    opacity: number,
    fromIdx = 1,
  ) {
    if (points.length < 2) return;
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = Math.max(1, fromIdx); i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const w = Math.max(
        0.5,
        (baseWidth * pressureScale(a.pressure) +
          baseWidth * pressureScale(b.pressure)) /
          2,
      );
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  /** 矩形 */
  function drawRect(ctx: CanvasRenderingContext2D, action: DrawAction) {
    const [a, b] = action.points;
    if (!a || !b) return;
    ctx.save();
    ctx.globalAlpha = actionOpacity(action);
    ctx.strokeStyle = action.color;
    ctx.lineWidth = action.lineWidth;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.abs(b.x - a.x);
    const h = Math.abs(b.y - a.y);
    if (action.filled) {
      // Shift 拖拽 = 填充（高亮区域）
      ctx.fillStyle = action.color;
      ctx.fillRect(x, y, w, h);
    }
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }

  /** 圆形（以两点为对角的外接椭圆） */
  function drawCircle(ctx: CanvasRenderingContext2D, action: DrawAction) {
    const [a, b] = action.points;
    if (!a || !b) return;
    const rx = Math.abs(b.x - a.x) / 2;
    const ry = Math.abs(b.y - a.y) / 2;
    if (rx < 0.25 && ry < 0.25) return;
    ctx.save();
    ctx.globalAlpha = actionOpacity(action);
    ctx.strokeStyle = action.color;
    ctx.lineWidth = action.lineWidth;
    ctx.beginPath();
    ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, rx, ry, 0, 0, Math.PI * 2);
    if (action.filled) {
      // Shift 拖拽 = 填充（高亮区域）
      ctx.fillStyle = action.color;
      ctx.fill();
    }
    ctx.stroke();
    ctx.restore();
  }

  /** 序号标注：填充圆 + 白色序号（直径随线宽），点击自动递增 */
  function drawCounter(ctx: CanvasRenderingContext2D, action: DrawAction) {
    const [p] = action.points;
    if (!p) return;
    const r = (24 + action.lineWidth * 2) / 2;
    const num = action.text || "1";
    ctx.save();
    ctx.globalAlpha = actionOpacity(action);
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = action.color;
    ctx.fill();
    // 白色描边 + 白色数字：深浅底色上都有对比
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${Math.round(r * 1.1)}px "Plus Jakarta Sans", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(num, p.x, p.y);
    ctx.restore();
  }

  /** 直线（arrow 时加箭头） */
  function drawLine(ctx: CanvasRenderingContext2D, action: DrawAction) {
    const [a, b] = action.points;
    if (!a || !b) return;
    ctx.save();
    ctx.globalAlpha = actionOpacity(action);
    ctx.strokeStyle = action.color;
    ctx.lineWidth = action.lineWidth;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    if (action.tool === "arrow") {
      // 箭头：线段终点沿方向回缩半个线宽，使圆帽外沿正好收在箭头尖端，
      // 避免尖端被线帽顶出
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const shrink = action.lineWidth / 2;
      ctx.lineTo(
        b.x - Math.cos(angle) * shrink,
        b.y - Math.sin(angle) * shrink,
      );
    } else {
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();

    if (action.tool === "arrow") {
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const head = Math.max(8, action.lineWidth * 4);
      ctx.fillStyle = action.color;
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(
        b.x - head * Math.cos(angle - Math.PI / 6),
        b.y - head * Math.sin(angle - Math.PI / 6),
      );
      ctx.lineTo(
        b.x - head * Math.cos(angle + Math.PI / 6),
        b.y - head * Math.sin(angle + Math.PI / 6),
      );
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  /** 文字（支持多行） */
  function drawText(ctx: CanvasRenderingContext2D, action: DrawAction) {
    const [p] = action.points;
    if (!p || !action.text) return;
    const size = action.fontSize ?? TEXT_FONT_SIZE;
    ctx.save();
    ctx.globalAlpha = actionOpacity(action);
    ctx.fillStyle = action.color;
    ctx.font = `600 ${size}px "Plus Jakarta Sans", system-ui, sans-serif`;
    ctx.textBaseline = "top";
    const lines = action.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], p.x, p.y + i * size * 1.25);
    }
    ctx.restore();
  }

  /** 马赛克块尺寸（CSS px）：随线宽增长，保证打码够糊 */
  const blurCell = computed(() =>
    Math.max(BLUR_CELL_MIN, Math.round(lineWidth.value * 0.8)),
  );

  /**
   * 确保马赛克合成底图就绪：base（屏幕截屏或板书纯色）+ 全部已提交标注
   * （马赛克除外，避免递归采样）。供 drawMosaicSegment 采样，让打码同时
   * 覆盖标注与背景。actions 传入冻结快照时用快照重建（导出路径）。
   * node 测试环境无 DOM，保持 blurComposite = null，
   * 回退直接采样 blurBase（旧行为，测试断言 drawImage 调用）。
   */
  function ensureBlurComposite(actions?: DrawAction[]) {
    if (!blurCompositeDirty) return;
    if (!historyCtx || typeof document === "undefined") return;
    const needsComposite =
      blurBase !== null ||
      blurBaseColor !== null ||
      history.value.some((a) => a.tool === "blur") ||
      currentTool.value === "blur";
    if (!needsComposite) return;

    if (!blurComposite) blurComposite = document.createElement("canvas");
    blurComposite.width = historyCtx.canvas.width;
    blurComposite.height = historyCtx.canvas.height;
    const cctx = blurComposite.getContext("2d");
    if (!cctx) return;
    cctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cctx.lineCap = "round";
    cctx.lineJoin = "round";
    // 1. 不透明底：板书纯色优先（黑板模式不截屏，避免暴露屏幕内容），否则屏幕截屏。
    //    马赛克的采样源必须始终不透明——底图与标注分层（见下）后，橡皮擦出的
    //    "洞"由底图像素补齐，采样不会再拿到透明区域（审查 A11）
    if (blurBaseColor) {
      cctx.fillStyle = blurBaseColor;
      cctx.fillRect(
        0,
        0,
        historyCtx.canvas.width / dpr,
        historyCtx.canvas.height / dpr,
      );
    } else if (blurBase) {
      cctx.drawImage(
        blurBase,
        0,
        0,
        historyCtx.canvas.width / dpr,
        historyCtx.canvas.height / dpr,
      );
    }
    // 2. 标注画进独立透明层再合成：橡皮 destination-out 只擦标注层，
    //    不会打穿底图（此前标注与底图同层重放橡皮，桌面像素被擦掉，
    //    后续马赛克采样到透明区域会暴露未打码内容）
    if (!blurAnnotationLayer) {
      blurAnnotationLayer = document.createElement("canvas");
    }
    blurAnnotationLayer.width = historyCtx.canvas.width;
    blurAnnotationLayer.height = historyCtx.canvas.height;
    const lctx = blurAnnotationLayer.getContext("2d");
    if (!lctx) return;
    lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    lctx.lineCap = "round";
    lctx.lineJoin = "round";
    for (const action of actions ?? history.value) {
      if (action.tool === "blur") continue;
      drawAction(lctx, action);
    }
    // 标注层按 1:1 设备像素贴回（同一变换下 drawImage 到 CSS 尺寸）
    cctx.drawImage(
      blurAnnotationLayer,
      0,
      0,
      historyCtx.canvas.width / dpr,
      historyCtx.canvas.height / dpr,
    );
    blurCompositeDirty = false;
  }

  /** 马赛克采样硬上限（块数）：弧长步进采样总数封顶。此前 break 只跳出
   * 内层 while，多段路径每段仍可再补 1 块，上限是软的。 */
  const MOSAIC_MAX_SAMPLES = 5000;

  /**
   * 当前马赛克笔画的采样缓存：弧长步进是顺序算法，前缀点产生的采样与全量
   * 重算逐位一致 → 增量帧只对新增线段继续采样，消除每帧 O(全部点数) 的
   * 重复计算。action 引用做身份校验（重绘历史里其他 blur 动作不命中缓存）；
   * traveled/nextAt 是续算游标。transient 的"尾点补偿"不入缓存（见下）。
   */
  let mosaicCache: {
    action: DrawAction;
    pointsLength: number;
    samples: Point[];
    traveled: number;
    nextAt: number;
  } | null = null;

  /**
   * 确保动作的采样数组就绪：无缓存（或缓存属于其他动作）时全量计算，
   * 命中时只对 pointsLength 之后的新线段续算。到达硬上限后不再新增采样。
   */
  function ensureMosaicSamples(action: DrawAction): Point[] {
    const cell = Math.max(BLUR_CELL_MIN, Math.round(action.lineWidth * 0.8));
    const step = cell * 0.75;
    const pts = action.points;
    if (
      mosaicCache &&
      mosaicCache.action === action &&
      mosaicCache.pointsLength <= pts.length
    ) {
      const cache = mosaicCache;
      if (cache.pointsLength === pts.length) return cache.samples;
      // 增量续算：从游标继续，只处理新增线段
      const { samples } = cache;
      for (let i = cache.pointsLength; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const seg = Math.hypot(b.x - a.x, b.y - a.y);
        if (seg >= 1e-4) {
          const segEnd = cache.traveled + seg;
          while (
            cache.nextAt <= segEnd &&
            samples.length < MOSAIC_MAX_SAMPLES
          ) {
            const t = (cache.nextAt - cache.traveled) / seg;
            samples.push({
              x: a.x + (b.x - a.x) * t,
              y: a.y + (b.y - a.y) * t,
            });
            cache.nextAt += step;
          }
          cache.traveled = segEnd;
        }
        cache.pointsLength = i + 1;
      }
      return samples;
    }
    // 全量计算（从头采样；labeled break 实现真正的硬上限）
    const samples: Point[] = [{ x: pts[0].x, y: pts[0].y }];
    let traveled = 0;
    let nextAt = step;
    outer: for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const seg = Math.hypot(b.x - a.x, b.y - a.y);
      if (seg < 1e-4) continue;
      const segEnd = traveled + seg;
      while (nextAt <= segEnd) {
        const t = (nextAt - traveled) / seg;
        samples.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        nextAt += step;
        if (samples.length >= MOSAIC_MAX_SAMPLES) break outer;
      }
      traveled = segEnd;
    }
    mosaicCache = {
      action,
      pointsLength: pts.length,
      samples,
      traveled,
      nextAt,
    };
    return samples;
  }

  /**
   * 马赛克笔：以合成底图（blurComposite ?? blurBase）为源，沿笔画路径采样。
   * - 每个块采样更大的源区域（cell × sourceScale=3）压进 cell，平滑插值
   *   → 块内内容被摊平混合，比旧版逐格硬贴更模糊
   * - 采样步距小于块径（重叠）→ 相邻块边缘柔和过渡
   * - 源坐标按当前画布变换的设备像素比换算（画布已 setTransform(dpr,...)）
   * fromSample：起始采样块索引，默认 0 = 全部；预览追加绘制传已画块数，
   * 只画新增块（source-over 贴同一源区幂等）。返回弧长采样总数（不含尾点）。
   * 采样经 ensureMosaicSamples 缓存/续算；尾点补偿为 transient：不入缓存、
   * 每帧按当前端点重算重贴（幂等）。增量预览层不清屏，旧尾块残留由尾区
   * 清除处理（见 drawMosaicSegment 内），笔画提交后的全量重绘与屏幕所见一致。
   */
  function drawMosaicSegment(
    ctx: CanvasRenderingContext2D,
    action: DrawAction,
    fromSample = 0,
  ): number {
    const src = blurComposite ?? blurBase;
    if (!src || action.points.length === 0) return 0;
    // 块尺寸按动作自身线宽计算（与绘制时刻的 blurCell 公式一致），
    // 不读当前工具线宽：否则切换工具后的全量重绘（undo/渐隐 tick/resize）
    // 会把已有马赛克重画成新颗粒度，与用户所见不一致
    const cell = Math.max(BLUR_CELL_MIN, Math.round(action.lineWidth * 0.8));
    // 合成底图按 overlay 分辨率（dpr）存储；目标 ctx 变换可能不同（导出 scale）。
    // 源区坐标必须按合成底图的实际分辨率换算，否则高 DPI 导出（scale ≠ dpr）时采样错位。
    const srcScale = dpr;
    // 源区放大系数：越大越糊（源区压进目标块时的摊平程度）
    const sourceScale = 3;

    const samples = ensureMosaicSamples(action);
    // 尾点补偿（transient）：路径末端与最后采样距离 >1 时补一块，
    // 保证笔迹终点也有马赛克（弧长步进距终点可能残留 <1 步的缝隙）。
    // 达到硬上限后不再贴尾块：预览与提交都只有 5000 弧长块。
    // 尾块不入采样缓存；其在不清屏的增量预览层上的残留由下方尾区清除处理。
    const last = action.points[action.points.length - 1];
    const tailSample = samples[samples.length - 1];
    const hasTail =
      samples.length < MOSAIC_MAX_SAMPLES &&
      Math.hypot(last.x - tailSample.x, last.y - tailSample.y) > 1;

    const srcSize = cell * sourceScale;
    const half = srcSize / 2;
    ctx.save();
    // 马赛克用源覆盖合成，显式切回默认模式（橡皮等其他路径不经过此处）
    ctx.globalCompositeOperation = "source-over";
    // 平滑插值：源区压缩进目标块时产生柔和的模糊感（而非旧版硬边像素格）
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "medium";
    const drawBlock = (s: Point) => {
      ctx.drawImage(
        src,
        (s.x - half) * srcScale,
        (s.y - half) * srcScale,
        srcSize * srcScale,
        srcSize * srcScale,
        s.x - cell / 2,
        s.y - cell / 2,
        cell,
        cell,
      );
    };
    for (let i = Math.max(0, fromSample); i < samples.length; i++) {
      drawBlock(samples[i]);
    }
    // 尾区清除（仅增量预览路径 fromSample > 0）：全量重绘的画布总是先整体
    // clear，无残留；增量预览层不清屏，上一帧尾块会残留在层上——提交后的
    // 全量重绘沿全路径覆盖采样块（步距 0.75cell 相邻重叠），残留尾块与之
    // 逐像素不一致（三轮审查 P3-01）。画新尾块前清除上一尾块区域并重绘
    // 与其相交的采样块（source-over 同源重贴幂等）。相交扫描遍历全部采样：
    // 锯齿路径下弧长相邻的采样可聚在同一 cell 区域，有界回扫不保证完备。
    if (fromSample > 0 && lastTail) {
      ctx.clearRect(lastTail.x - cell / 2, lastTail.y - cell / 2, cell, cell);
      for (const s of samples) {
        if (
          Math.abs(s.x - lastTail.x) < cell &&
          Math.abs(s.y - lastTail.y) < cell
        ) {
          drawBlock(s);
        }
      }
    }
    if (hasTail) drawBlock(last);
    lastTail = hasTail ? { x: last.x, y: last.y } : null;
    ctx.restore();
    return samples.length;
  }

  /** 橡皮擦除（destination-out）：全量重绘与增量追加共用。
   * 不透明度恒 1 → 重叠描擦幂等，追加绘制与整层重绘结果一致。 */
  function applyEraser(
    ctx: CanvasRenderingContext2D,
    points: Point[],
    lineWidth: number,
  ) {
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    drawSmoothSegment(ctx, points, "#000", lineWidth, 1);
    ctx.restore();
  }

  function drawAction(ctx: CanvasRenderingContext2D, action: DrawAction) {
    switch (action.tool) {
      case "eraser":
        applyEraser(ctx, action.points, action.lineWidth);
        break;
      case "rect":
        drawRect(ctx, action);
        break;
      case "circle":
        drawCircle(ctx, action);
        break;
      case "line":
      case "arrow":
        drawLine(ctx, action);
        break;
      case "text":
        drawText(ctx, action);
        break;
      case "pen":
        drawPressureSegment(
          ctx,
          action.points,
          action.color,
          action.lineWidth,
          actionOpacity(action),
        );
        break;
      case "fading":
        // 渐隐笔：透明度随时间衰减到 1 以下，不能沿用钢笔的逐段 stroke——
        // 相邻段圆帽重叠区会被 alpha 合成两次，形成"串珠"伪影。
        // 改用单路径整体 stroke（中点贝塞尔平滑），宽度取基准线宽：
        // 鼠标本就无压力调制（渲染结果不变），数位板放弃逐段调宽换取无伪影。
        drawSmoothSegment(
          ctx,
          action.points,
          "#ffffff",
          action.lineWidth + 3,
          actionOpacity(action),
        );
        drawSmoothSegment(
          ctx,
          action.points,
          action.color,
          action.lineWidth,
          actionOpacity(action),
        );
        break;
      case "blur":
        drawMosaicSegment(ctx, action);
        break;
      case "counter":
        drawCounter(ctx, action);
        break;
      default:
        drawSmoothSegment(
          ctx,
          action.points,
          action.color,
          action.lineWidth,
          actionOpacity(action),
        );
    }
  }

  /** 全量重绘历史层（撤销/清屏/初始化时调用；渐隐笔画在独立层，此处跳过） */
  function redrawHistory() {
    if (!historyCtx) return;
    // 马赛克合成底图依赖当前 history（含标注），先重建再画 blur 动作
    ensureBlurComposite();
    clearCanvas(historyCtx);
    for (const action of history.value) {
      if (action.tool === "fading") continue;
      drawAction(historyCtx, action);
    }
    // 进行中的橡皮：按住时实时作用到历史层（已提交笔画被立即擦除）
    if (currentAction?.tool === "eraser") {
      drawAction(historyCtx, currentAction);
    }
    historyDirty = false;
  }

  /** 重绘渐隐层：渐隐笔画 + 橡皮擦除（保持与单层时代一致的擦除语义）。
   * fadeTick 每 250ms 只重读本层，不再全量重放历史。 */
  function redrawFading() {
    if (!fadingCtx) return;
    ensureBlurComposite();
    clearCanvas(fadingCtx);
    for (const action of history.value) {
      if (action.tool === "fading" || action.tool === "eraser") {
        drawAction(fadingCtx, action);
      }
    }
    fadingDirty = false;
  }

  function renderPreview() {
    if (!previewCtx) return;
    ensureBlurComposite();
    // 橡皮不产生预览内容（直接作用历史层），跳过全屏 clear
    if (currentAction?.tool === "eraser") {
      previewDirty = false;
      return;
    }
    // 钢笔追加：不清屏只画新增段（逐段独立 stroke，合成顺序与全量重绘一致）
    if (currentAction?.tool === "pen" && penAppliedPoints > 0) {
      drawPressureSegment(
        previewCtx,
        currentAction.points,
        currentAction.color,
        currentAction.lineWidth,
        actionOpacity(currentAction),
        Math.max(1, penAppliedPoints),
      );
      penAppliedPoints = currentAction.points.length;
      previewDirty = false;
      return;
    }
    // 马赛克追加：不清屏只贴新增采样块（source-over 同源重贴幂等）
    if (currentAction?.tool === "blur" && blurAppliedSamples > 0) {
      blurAppliedSamples = drawMosaicSegment(
        previewCtx,
        currentAction,
        blurAppliedSamples,
      );
      previewDirty = false;
      return;
    }
    clearCanvas(previewCtx);
    if (currentAction) {
      drawAction(previewCtx, currentAction);
      if (currentAction.tool === "pen") {
        penAppliedPoints = currentAction.points.length;
      } else if (currentAction.tool === "blur") {
        blurAppliedSamples = drawMosaicSegment(previewCtx, currentAction, 0);
      }
    }
    previewDirty = false;
  }

  function render() {
    if (historyDirty) {
      redrawHistory();
      // 全量重绘已包含进行中的橡皮笔画 → 同步增量进度
      if (currentAction?.tool === "eraser") {
        eraserAppliedPoints = currentAction.points.length;
      }
    } else if (currentAction?.tool === "eraser" && historyCtx) {
      // 橡皮增量擦除：只把新增点段 destination-out 追加到历史层，
      // 替代每帧"清层 + 整层重画"（长笔画拖动 O(n²) → O(n)）。
      // 渐隐层同步应用（审查 A09）：正在擦除渐隐笔画时两层都要实时生效
      const pts = currentAction.points;
      if (pts.length > 1 && pts.length > eraserAppliedPoints) {
        const from = Math.max(0, eraserAppliedPoints - 1);
        applyEraser(historyCtx, pts.slice(from), currentAction.lineWidth);
        if (fadingCtx) {
          applyEraser(fadingCtx, pts.slice(from), currentAction.lineWidth);
        }
        eraserAppliedPoints = pts.length;
      }
    }
    if (fadingDirty) redrawFading();
    if (previewDirty) renderPreview();
  }

  function scheduleRender() {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      render();
    });
  }

  // ---- 渐隐笔生命周期 ----

  let fadeTimer: number | null = null;

  function stopFadeTimer() {
    if (fadeTimer !== null) {
      // window. 前缀：避免 @types/node（测试依赖带入）污染全局 setInterval 签名
      window.clearInterval(fadeTimer);
      fadeTimer = null;
    }
  }

  /** 有渐隐笔画时启动轮询（无则保持空闲，避免常驻定时器） */
  function ensureFadeTimer() {
    if (fadeTimer === null) {
      fadeTimer = window.setInterval(fadeTick, FADE_TICK_MS);
    }
  }

  /**
   * 渐隐轮询：过期笔画从 history 移除，并同步清理 undo/redo 栈中引用同一
   * action 的条目（保持撤销一致性）；未过期则周期重绘让透明度逐帧下降。
   */
  function fadeTick() {
    const expired = new Set<DrawAction>();
    for (const a of history.value) {
      if (a.tool === "fading" && isExpired(a)) {
        expired.add(a);
      }
    }
    // 已撤销/已重做栈中的渐隐笔画同样参与过期判定
    for (const stack of [undoStack.value, redoStack.value]) {
      for (const entry of stack) {
        for (const a of entry.actions) {
          if (a.tool === "fading" && isExpired(a)) {
            expired.add(a);
          }
        }
      }
    }
    const pruned = expired.size > 0;
    if (pruned) {
      history.value = history.value.filter((a) => !expired.has(a));
      // 混合条目就地剔除过期动作（审查 A10）：此前只按"条目是否还有
      // 存活动作"决定去留，条目内的过期引用被保留，hasFading 永远为真，
      // 定时器与每 250ms 的重绘永不停止（普通笔画 + 渐隐笔一起清屏后
      // 常驻空转）。条目剔空才丢弃。
      const pruneEntry = (entry: UndoEntry) => {
        entry.actions = entry.actions.filter((a) => !expired.has(a));
        return entry.actions.length > 0;
      };
      undoStack.value = undoStack.value.filter(pruneEntry);
      redoStack.value = redoStack.value.filter(pruneEntry);
      // 渐隐标注被清除 → 合成底图里的标注层需同步重建
      blurCompositeDirty = true;
      fadingDirty = true;
    }
    // 清理后统计"存活渐隐"：无存活动作 → 停止轮询（空闲零消耗）
    const hasLiveFading = (() => {
      for (const a of history.value) {
        if (a.tool === "fading" && !isExpired(a)) return true;
      }
      for (const stack of [undoStack.value, redoStack.value]) {
        for (const entry of stack) {
          if (entry.actions.some((a) => a.tool === "fading" && !isExpired(a))) {
            return true;
          }
        }
      }
      return false;
    })();
    if (hasLiveFading) {
      // 周期重绘呈现渐隐动画（透明度随时间线性下降）：
      // 只重绘渐隐层，历史层不含渐隐笔画，无需全量重放
      fadingDirty = true;
      scheduleRender();
    } else {
      stopFadeTimer();
      // 本轮刚清掉最后一批过期笔画：补一次渲染把渐隐层擦净
      if (pruned) scheduleRender();
    }
  }

  // ---- 笔画生命周期 ----

  function startDraw(e: PointerEvent): boolean {
    if (e.button !== 0 && e.button !== 2) return false;
    const p = toCssPoint(e);
    const isShape = SHAPE_TOOLS.has(currentTool.value);
    currentAction = {
      tool: currentTool.value,
      color: currentColor.value,
      lineWidth: lineWidth.value,
      opacity: currentOpacity(),
      points: [p],
    };
    // 渐隐笔记录诞生时刻，供透明度衰减与过期清理使用
    if (currentTool.value === "fading") {
      currentAction.bornAt = Date.now();
    }
    // 序号工具：分配下一个编号（撤销/清屏后按剩余最大序号重算）
    if (currentTool.value === "counter") {
      currentAction.text = nextCounterNumber();
    }
    // rect/circle + Shift 拖拽 = 填充
    if (
      (currentTool.value === "rect" || currentTool.value === "circle") &&
      e.shiftKey
    ) {
      currentAction.filled = true;
    }
    // 形状工具：起始点即两点起点
    if (isShape) currentAction.points.push({ x: p.x, y: p.y });
    lastPoint = p;
    isDrawing.value = true;
    // 新笔画从零开始累计增量渲染进度
    resetPreviewProgress();
    previewDirty = true;
    scheduleRender();
    return true;
  }

  function drawTo(e: PointerEvent) {
    if (!currentAction || !isDrawing.value) return;
    const p = toCssPoint(e);
    // 形状工具：只更新终点
    if (SHAPE_TOOLS.has(currentAction.tool)) {
      currentAction.points[1] = p;
      lastPoint = p;
      previewDirty = true;
      scheduleRender();
      return;
    }
    // 序号工具：点击即落笔，拖拽不改变位置
    if (currentAction.tool === "counter") return;
    // 固定最小采样距离（CSS px²）：低于该距离的移动不产生新采样点。
    // 高频 pointermove 会产生大量亚像素位移，全部采样会让贝塞尔曲线抖动；
    // 0.5px² 阈值在平滑度与点密度之间取平衡（与视角面积无关的固定值）。
    const minDistSq = 0.5;
    if (lastPoint) {
      const dx = p.x - lastPoint.x;
      const dy = p.y - lastPoint.y;
      if (dx * dx + dy * dy < minDistSq) return;
    }
    // 合并 coalesced 事件
    const points: Point[] = [p];
    if (
      "getCoalescedEvents" in e &&
      typeof e.getCoalescedEvents === "function"
    ) {
      const coalesced = e.getCoalescedEvents();
      if (coalesced.length > 1) {
        points.length = 0;
        for (const ce of coalesced) points.push(toCssPoint(ce));
      }
    }
    currentAction.points.push(...points);
    lastPoint = p;
    previewDirty = true;
    // 橡皮实时擦除走 render() 的增量路径（destination-out 追加新增段），
    // 此处只置脏，不再整层重画
    scheduleRender();
  }

  /** 文字工具：以给定坐标落笔，携带文本内容 */
  function startText(pos: Point, text: string) {
    if (!text.trim()) return;
    currentAction = {
      tool: "text",
      color: currentColor.value,
      lineWidth: lineWidth.value,
      opacity: currentOpacity(),
      points: [{ x: pos.x, y: pos.y }],
      text,
      fontSize: TEXT_FONT_SIZE,
    };
    history.value.push(currentAction);
    undoStack.value.push({ type: "add", actions: [currentAction] });
    redoStack.value = [];
    currentAction = null;
    lastPoint = null;
    isDrawing.value = false;
    blurCompositeDirty = true;
    historyDirty = true;
    scheduleRender();
  }

  function endDraw() {
    if (!currentAction || !isDrawing.value) return;
    // 单点也要留下痕迹（自由笔）
    const isShape = SHAPE_TOOLS.has(currentAction.tool);
    if (currentAction.points.length === 1 && !isShape) {
      const p = currentAction.points[0];
      currentAction.points.push({
        x: p.x + 0.01,
        y: p.y + 0.01,
        pressure: p.pressure,
      });
    }
    // 形状工具起点终点重合 → 丢弃（避免画个点）
    if (isShape && currentAction.points.length === 2) {
      const [a, b] = currentAction.points;
      if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5) {
        currentAction = null;
        lastPoint = null;
        isDrawing.value = false;
        previewDirty = true;
        scheduleRender();
        return;
      }
    }
    history.value.push(currentAction);
    undoStack.value.push({ type: "add", actions: [currentAction] });
    // 渐隐层提交：历史层不含渐隐笔画，无需全量重放；
    // 橡皮提交后重放渐隐层（把刚才实时擦过的渐隐层恢复为干净的
    // "已提交状态重放"，与后续全量重绘逐像素一致，审查 A09）
    if (currentAction.tool === "fading") {
      ensureFadeTimer();
      fadingDirty = true;
    } else if (currentAction.tool === "eraser") {
      historyDirty = true;
      fadingDirty = true;
    } else {
      historyDirty = true;
    }
    redoStack.value = [];
    currentAction = null;
    lastPoint = null;
    isDrawing.value = false;

    // 新提交的标注（非马赛克）会进入合成底图 → 置脏重建
    blurCompositeDirty = true;
    previewDirty = true;
    scheduleRender();
  }

  function undo() {
    const entry = undoStack.value.pop();
    if (!entry) return;
    if (entry.type === "add") {
      const count = entry.actions.length;
      const removed = history.value.splice(history.value.length - count, count);
      redoStack.value.push({ type: "add", actions: removed });
    } else {
      // clear：只恢复未过期的动作（已渐隐消失的不复活为幽灵笔画）
      const alive = entry.actions.filter((a) => !isExpired(a));
      history.value.push(...alive);
      redoStack.value.push({ type: "clear", actions: alive });
    }
    blurCompositeDirty = true;
    historyDirty = true;
    fadingDirty = true;
    // 笔画中途撤销（Ctrl+Z 拖拽中）等极端时序：增量进度作废，下帧全量重画
    resetPreviewProgress();
    scheduleRender();
  }

  function redo() {
    const entry = redoStack.value.pop();
    if (!entry) return;
    if (entry.type === "add") {
      history.value.push(...entry.actions);
      undoStack.value.push(entry);
    } else {
      // clear：只移除当前 history 中实际存在的动作（部分可能已被渐隐清理），
      // 避免按 entry 原始数量 splice 造成 count 错位、误删其他笔画
      const present = entry.actions.filter((a) => history.value.includes(a));
      const removed = history.value.splice(
        history.value.length - present.length,
        present.length,
      );
      // 逆操作仍是 clear（撤销时应把移除的动作推回 history）
      undoStack.value.push({ type: "clear", actions: removed });
    }
    // 重做带回渐隐笔画时重启轮询（可能已因栈中无渐隐而停止）
    if (entry.actions.some((a) => a.tool === "fading")) ensureFadeTimer();
    blurCompositeDirty = true;
    historyDirty = true;
    fadingDirty = true;
    resetPreviewProgress();
    scheduleRender();
  }

  function clearAll() {
    // 清屏同时取消进行中的笔画：拖拽中按 Ctrl+D 后松开鼠标，
    // 被取消的笔画不得重新提交回 history（取消不进撤销栈——
    // 它从未被提交过，撤销栈里没有它的位置）
    currentAction = null;
    lastPoint = null;
    isDrawing.value = false;
    resetPreviewProgress();
    previewDirty = true;
    if (history.value.length === 0) {
      scheduleRender();
      return;
    }
    undoStack.value.push({ type: "clear", actions: [...history.value] });
    redoStack.value = [];
    history.value = [];
    blurCompositeDirty = true;
    historyDirty = true;
    fadingDirty = true;
    scheduleRender();
  }

  function hardReset() {
    history.value = [];
    undoStack.value = [];
    redoStack.value = [];
    currentAction = null;
    lastPoint = null;
    isDrawing.value = false;
    blurBase = null;
    blurBaseColor = null;
    blurComposite = null;
    blurAnnotationLayer = null;
    blurCompositeDirty = true;
    stopFadeTimer();
    resetPreviewProgress();
    historyDirty = true;
    fadingDirty = true;
    previewDirty = true;
    scheduleRender();
  }

  /**
   * 会话级清理（保留笔迹，收官审查 FE-1）：preserveDrawings 开启时跨会话
   * 保留标注历史，但马赛克底图/合成底图必须作废——新会话的马赛克要打码
   * 当前屏幕，不得采样上一会话的过期桌面截屏。不动笔迹历史。
   */
  function resetSessionKeepDrawings() {
    blurBase = null;
    blurBaseColor = null;
    blurComposite = null;
    blurAnnotationLayer = null;
    blurCompositeDirty = true;
    scheduleRender();
  }

  /**
   * 把已提交笔画重绘到外部 canvas（截图导出用）。
   * 调用方负责设置 target 尺寸/变换；本函数以 CSS 像素坐标绘制。
   * base 传入时马赛克底图临时指向它（导出用新截屏做马赛克源），渲染后恢复。
   * actions 传入冻结快照（审查 A02）：导出渲染不再读活 history——
   * await 期间提交/清屏的笔画不影响本次导出内容。
   */
  function renderTo(
    target: HTMLCanvasElement | null,
    cssW: number,
    cssH: number,
    scale: number,
    base?: CanvasImageSource | null,
    actions?: DrawAction[],
  ) {
    if (!target) return;
    target.width = Math.floor(cssW * scale);
    target.height = Math.floor(cssH * scale);
    const ctx = target.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const prevBase = blurBase;
    const prevColor = blurBaseColor;
    try {
      if (base) {
        // 导出时用新截屏做马赛克底（黑板模式 base 为 null，沿用板书纯色底）
        blurBase = base;
        blurBaseColor = null;
      }
      // 重建马赛克合成底图，保证导出图里 blur 动作采样到快照时刻的画面
      blurCompositeDirty = true;
      ensureBlurComposite(actions);
      for (const action of actions ?? history.value) {
        drawAction(ctx, action);
      }
    } finally {
      // 无论渲染是否抛错都要恢复底图，否则马赛克永久采样到导出截屏
      blurBase = prevBase;
      blurBaseColor = prevColor;
      blurCompositeDirty = true;
    }
  }

  /** 冻结已提交动作序列（导出/复制前调用，审查 A02：await 后不再读活 history） */
  function snapshotActions(): DrawAction[] {
    return [...history.value];
  }

  /** 设置马赛克底图（屏幕截屏）；null 表示清除 */
  function setBlurBase(img: CanvasImageSource | null) {
    blurBase = img;
    if (img) blurBaseColor = null;
    blurCompositeDirty = true;
    scheduleRender();
  }

  /** 设置马赛克纯色底（黑板模式）；null 表示清除，回到屏幕截屏底 */
  function setBlurBaseColor(color: string | null) {
    blurBaseColor = color;
    if (color) blurBase = null;
    blurCompositeDirty = true;
    scheduleRender();
  }

  function hasBlurBase(): boolean {
    return blurBase !== null || blurBaseColor !== null;
  }

  function destroy() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    stopFadeTimer();
    // 模块级马赛克底图/合成图/标注层随实例销毁清空，避免跨实例残留
    blurBase = null;
    blurBaseColor = null;
    blurComposite = null;
    blurAnnotationLayer = null;
    blurCompositeDirty = true;
  }

  return {
    currentTool,
    currentColor,
    lineWidths,
    lineWidth,
    blurCell,
    isDrawing,
    canUndo,
    canRedo,
    canClear,
    setupCanvases,
    startDraw,
    drawTo,
    endDraw,
    startText,
    undo,
    redo,
    clearAll,
    hardReset,
    resetSessionKeepDrawings,
    renderTo,
    snapshotActions,
    setBlurBase,
    setBlurBaseColor,
    hasBlurBase,
    destroy,
  };
}
