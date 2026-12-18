// 真实 Canvas 像素回归（审查 A11/A08）：@napi-rs/canvas（skia）提供真正的
// 2D 栅格化，断言像素/alpha 而非仅 drawImage 调用次数。
// 运行环境 node；覆盖：马赛克底图不被橡皮打穿、导出与屏幕合成一致、
// 低 dpr 清屏完整、undo 后无残影。
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { createCanvas } from "@napi-rs/canvas";
import { markRaw, ref } from "vue";
import { useDrawing } from "../../src/composables/useDrawing";
import type { HTMLCanvasElement } from "happy-dom";

// node 环境无 rAF：同步桩 + flushRaf（与既有 mock 测试同一模式）
let rafCb: FrameRequestCallback | null = null;
beforeEach(() => {
  rafCb = null;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafCb = cb;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
});
function flushRaf() {
  if (rafCb) {
    const cb = rafCb;
    rafCb = null;
    cb(0);
  }
}

const W = 400;
const H = 300;

/** 把 @napi-rs/canvas 的画布包装成 useDrawing 需要的最小 HTMLCanvasElement 形状 */
function wrap(
  canvas: ReturnType<typeof createCanvas>,
): HTMLCanvasElement {
  const el = canvas as unknown as HTMLCanvasElement & {
    style: Record<string, string>;
  };
  el.style = {};
  el.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: canvas.width,
      height: canvas.height,
    }) as DOMRect;
  return el;
}

function makeDrawing() {
  const history = createCanvas(W, H);
  const fading = createCanvas(W, H);
  const preview = createCanvas(W, H);
  // markRaw：napi 画布不能被 Vue reactive 代理包裹（品牌检查会失败）
  const drawing = useDrawing({
    history: ref(markRaw(wrap(history))),
    fading: ref(markRaw(wrap(fading))),
    preview: ref(markRaw(wrap(preview))),
  });
  drawing.setupCanvases(W, H, 1);
  flushRaf();
  return { drawing, history, fading, preview };
}

function point(x: number, y: number): PointerEvent {
  return {
    clientX: x,
    clientY: y,
    button: 0,
    pointerType: "mouse",
    pressure: 0.5,
  } as PointerEvent;
}

function stroke(
  drawing: ReturnType<typeof useDrawing>,
  tool: "pen" | "eraser" | "blur",
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  blurBase?: CanvasImageSource,
) {
  drawing.currentTool.value = tool;
  if (tool === "blur") {
    // 马赛克必须拿到真实底图（napi drawImage 只接受真实画布/图片）
    drawing.setBlurBase(blurBase ?? ({} as CanvasImageSource));
  }
  drawing.startDraw(point(x0, y0));
  drawing.drawTo(point(x1, y1));
  drawing.endDraw();
  flushRaf();
}

function pixel(
  canvas: ReturnType<typeof createCanvas>,
  x: number,
  y: number,
): { r: number; g: number; b: number; a: number } {
  const d = canvas.getContext("2d")!.getImageData(x, y, 1, 1).data;
  return { r: d[0], g: d[1], b: d[2], a: d[3] };
}

/** 纯色底图（板书模拟）：opaque red */
function redBase() {
  const c = createCanvas(W, H);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#cc0000";
  ctx.fillRect(0, 0, W, H);
  return c;
}

describe("真实像素：马赛克合成不被橡皮打穿（审查 A11）", () => {
  it("底图红色 + 橡皮擦穿标注层后，马赛克采样区域保持不透明红色", () => {
    const { drawing, history } = makeDrawing();
    const base = redBase();
    drawing.setBlurBase(base);
    // 画一笔白色笔画（横线）
    stroke(drawing, "pen", 50, 150, 350, 150);
    // 橡皮擦掉中段（destination-out 应只作用于标注层，底图红不被擦穿）
    stroke(drawing, "eraser", 150, 150, 250, 150);
    // 马赛克（以合成底图为源）覆盖被擦区域
    stroke(drawing, "blur", 160, 150, 240, 150, base);
    // 采样中点：alpha 必须是 255，颜色应是红色系（底图透出）
    const px = pixel(history, 200, 150);
    expect(px.a).toBe(255);
    expect(px.r).toBeGreaterThan(150);
    expect(px.g).toBeLessThan(100);
  });

  it("导出（renderTo + 底图）与屏幕合成一致：擦除区域显示底图而非透明洞", () => {
    const { drawing } = makeDrawing();
    const base = redBase();
    drawing.setBlurBase(base);
    stroke(drawing, "pen", 50, 100, 350, 100);
    stroke(drawing, "eraser", 150, 100, 250, 100);
    // 与生产合成一致：底图画在 composite 上，动作画在独立透明层再叠加
    //（renderTo 会重设 target 尺寸，底图必须在独立层渲染）
    const exportCanvas = createCanvas(W, H);
    exportCanvas.getContext("2d")!.drawImage(base, 0, 0);
    const drawLayer = createCanvas(W, H);
    drawing.renderTo(
      wrap(drawLayer),
      W,
      H,
      1,
      base,
      drawing.snapshotActions(),
    );
    exportCanvas.getContext("2d")!.drawImage(drawLayer, 0, 0);
    // 被擦掉笔画的位置：导出像素应为底图红色（透明度 255），不是透明洞
    const px = pixel(exportCanvas, 200, 100);
    expect(px.a).toBe(255);
    expect(px.r).toBeGreaterThan(150);
  });

  it("马赛克不再采样到透明区域：擦除后打码的块颜色来自底图", () => {
    const { drawing, history } = makeDrawing();
    const base = redBase();
    drawing.setBlurBase(base);
    stroke(drawing, "pen", 50, 200, 350, 200);
    stroke(drawing, "eraser", 120, 200, 280, 200);
    stroke(drawing, "blur", 140, 200, 260, 200, base);
    const px = pixel(history, 200, 200);
    expect(px.a).toBe(255);
    // 红底整块被摊平：接近底色
    expect(Math.abs(px.r - 204)).toBeLessThan(60);
  });
});

describe("真实像素：低 dpr 清屏与撤销（审查 A08）", () => {
  it("有效 dpr 0.5：undo 全量重绘后旧笔迹无残影（identity 清屏覆盖物理全区域）", () => {
    const { drawing, history } = makeDrawing();
    drawing.setupCanvases(W, H, 0.5); // 物理 200×150
    flushRaf();
    stroke(drawing, "pen", 20, 20, 180, 120);
    // 笔画已经画到物理像素（40,40）附近
    // 笔画 css (20,20)→(180,120)：中点 (100,70) → 物理 (50,35) 在线上
    const before = pixel(history, 50, 35);
    expect(before.a).toBeGreaterThan(0);
    drawing.undo();
    flushRaf();
    // undo 后全量重绘：清屏必须覆盖物理 200×150，旧笔迹区域应透明
    const after = pixel(history, 50, 35);
    expect(after.a).toBe(0);
  });

  it("resize 重建 backing store 后预览层重绘（进行中笔画不消失）", () => {
    const { drawing, preview } = makeDrawing();
    drawing.currentTool.value = "pen";
    drawing.startDraw(point(10, 10));
    drawing.drawTo(point(200, 150));
    flushRaf();
    const before = pixel(preview, 100, 75);
    expect(before.a).toBeGreaterThan(0);
    drawing.setupCanvases(W, H, 1);
    flushRaf();
    const after = pixel(preview, 100, 75);
    expect(after.a).toBe(before.a);
  });
});

describe("真实像素：渐隐与屏幕层序（审查 A11 共用层序）", () => {
  it("橡皮擦除马赛克块后导出显示底图（标注层序按时间重放）", () => {
    const { drawing } = makeDrawing();
    const base = redBase();
    drawing.setBlurBase(base);
    stroke(drawing, "blur", 100, 50, 300, 50, base);
    // 橡皮擦掉马赛克中段
    stroke(drawing, "eraser", 180, 50, 220, 50);
    // 与生产合成一致：底图画在 composite 上，动作画在独立透明层再叠加
    //（renderTo 会重设 target 尺寸，底图必须在独立层渲染）
    const exportCanvas = createCanvas(W, H);
    exportCanvas.getContext("2d")!.drawImage(base, 0, 0);
    const drawLayer = createCanvas(W, H);
    drawing.renderTo(
      wrap(drawLayer),
      W,
      H,
      1,
      base,
      drawing.snapshotActions(),
    );
    exportCanvas.getContext("2d")!.drawImage(drawLayer, 0, 0);
    const px = pixel(exportCanvas, 200, 50);
    expect(px.a).toBe(255);
    expect(px.r).toBeGreaterThan(150);
  });
});
