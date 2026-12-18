// @vitest-environment happy-dom
// （引擎的渐隐定时器走 window.setInterval，需 DOM 全局；fake timers 同步 patch）
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ref } from "vue";
import { useDrawing } from "./useDrawing";
import { FADE_DURATION_MS } from "../constants/tools";
import type { Point } from "./drawingTypes";

/** 最小可用的 2D 上下文 mock：记录关键调用，不真正绘制 */
function createMockCtx() {
  const calls: string[] = [];
  const lineWidthLog: number[] = [];
  const ctx = {
    setTransform: vi.fn(() => calls.push("setTransform")),
    // 记录参数：区分全屏 clear 与马赛克尾区小清除（w 远小于画布宽）
    clearRect: vi.fn((_x?: number, _y?: number, _w?: number, _h?: number) =>
      calls.push("clearRect"),
    ),
    beginPath: vi.fn(() => calls.push("beginPath")),
    moveTo: vi.fn(() => calls.push("moveTo")),
    lineTo: vi.fn(() => calls.push("lineTo")),
    quadraticCurveTo: vi.fn(() => calls.push("quadraticCurveTo")),
    stroke: vi.fn(() => calls.push("stroke")),
    fill: vi.fn(() => calls.push("fill")),
    strokeRect: vi.fn(() => calls.push("strokeRect")),
    fillRect: vi.fn(() => calls.push("fillRect")),
    arc: vi.fn(() => calls.push("arc")),
    ellipse: vi.fn(() => calls.push("ellipse")),
    fillText: vi.fn(() => calls.push("fillText")),
    drawImage: vi.fn(() => calls.push("drawImage")),
    getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
    save: vi.fn(() => calls.push("save")),
    restore: vi.fn(() => calls.push("restore")),
    set lineCap(_v: string) {},
    set lineJoin(_v: string) {},
    set lineWidth(v: number) {
      lineWidthLog.push(v);
    },
    set strokeStyle(_v: string) {},
    set fillStyle(_v: string) {},
    set globalAlpha(_v: number) {},
    set globalCompositeOperation(_v: string) {},
    set imageSmoothingEnabled(_v: boolean) {},
    set font(_v: string) {},
    set textBaseline(_v: string) {},
    set textAlign(_v: string) {},
    canvas: { width: 0, height: 0 },
  };
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    calls,
    lineWidthLog,
  };
}

/** 造一个假的 HTMLCanvasElement（只提供 getContext + 尺寸属性）。
 * 就地扩充 mock ctx 自带的 canvas 对象并返回它：ctx.canvas === 返回值，
 * setupCanvases 改尺寸时 renderPreview 的 ctx.canvas.width 同步生效——
 * 此前两者是独立对象，全屏 clearRect 记录的宽高恒为 0，"区分全屏清与
 * 尾区清"的断言形同虚设（四轮审查 P3-01）。 */
function fakeCanvas(ctx: CanvasRenderingContext2D): HTMLCanvasElement {
  const shared = (ctx as unknown as { canvas: Record<string, unknown> }).canvas;
  shared.getContext = () => ctx;
  shared.getBoundingClientRect = () => ({ left: 0, top: 0 });
  shared.style = {};
  return shared as unknown as HTMLCanvasElement;
}

/** 构造指针事件（clientX/Y + pressure + pointerType + shift 修饰键） */
function pointer(
  x: number,
  y: number,
  pressure = 0.5,
  pointerType: string = "mouse",
  shiftKey = false,
): PointerEvent {
  return {
    clientX: x,
    clientY: y,
    button: 0,
    pressure,
    pointerType,
    shiftKey,
  } as PointerEvent;
}

let rafCb: FrameRequestCallback | null = null;

beforeEach(() => {
  rafCb = null;
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((cb: FrameRequestCallback) => {
      rafCb = cb;
      return 1;
    }),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

function flushRaf() {
  if (rafCb) {
    const cb = rafCb;
    rafCb = null;
    cb(0);
  }
}

function setup() {
  const historyCtx = createMockCtx();
  const fadingCtx = createMockCtx();
  const previewCtx = createMockCtx();
  const drawing = useDrawing({
    history: ref(fakeCanvas(historyCtx.ctx)),
    fading: ref(fakeCanvas(fadingCtx.ctx)),
    preview: ref(fakeCanvas(previewCtx.ctx)),
  });
  drawing.setupCanvases(1000, 800, 1);
  flushRaf();
  return { drawing, historyCtx, fadingCtx, previewCtx };
}

describe("useDrawing 状态机", () => {
  it("自由笔画：start → draw → end 提交一个 action", () => {
    const { drawing } = setup();
    expect(drawing.isDrawing.value).toBe(false);
    expect(drawing.startDraw(pointer(10, 10))).toBe(true);
    expect(drawing.isDrawing.value).toBe(true);
    drawing.drawTo(pointer(30, 20));
    drawing.drawTo(pointer(50, 30));
    drawing.endDraw();
    expect(drawing.isDrawing.value).toBe(false);
    expect(drawing.canClear.value).toBe(true);
    expect(drawing.canUndo.value).toBe(true);
    drawing.undo();
    expect(drawing.canClear.value).toBe(false);
    drawing.redo();
    expect(drawing.canClear.value).toBe(true);
  });

  it("中键不启动绘制；左键/右键均可启动（右键供临时橡皮使用）", () => {
    const { drawing } = setup();
    const mmb = {
      clientX: 1,
      clientY: 1,
      button: 1,
      pressure: 0.5,
    } as PointerEvent;
    expect(drawing.startDraw(mmb)).toBe(false);
    expect(drawing.isDrawing.value).toBe(false);
    // 右键 = 临时橡皮路径（overlay 层会先切到 eraser 再调用）
    const rmb = {
      clientX: 1,
      clientY: 1,
      button: 2,
      pressure: 0.5,
    } as PointerEvent;
    expect(drawing.startDraw(rmb)).toBe(true);
    drawing.endDraw();
    expect(drawing.isDrawing.value).toBe(false);
  });

  it("单点点击也会留下痕迹（补 0.01 偏移）", () => {
    const { drawing } = setup();
    drawing.startDraw(pointer(100, 100));
    drawing.endDraw();
    expect(drawing.canClear.value).toBe(true);
  });

  it("形状工具：拖拽只保留起点与终点两个点", () => {
    const { drawing } = setup();
    drawing.currentTool.value = "rect";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(20, 20));
    drawing.drawTo(pointer(40, 40));
    drawing.endDraw();
    expect(drawing.canClear.value).toBe(true);
  });

  it("形状工具：起点终点几乎重合时丢弃该笔", () => {
    const { drawing } = setup();
    drawing.currentTool.value = "arrow";
    drawing.startDraw(pointer(50, 50));
    drawing.drawTo(pointer(50.1, 50.1));
    drawing.endDraw();
    expect(drawing.canClear.value).toBe(false);
  });

  it("圆形工具：拖拽两点绘制，并调用 ellipse 渲染", () => {
    const { drawing, historyCtx } = setup();
    drawing.currentTool.value = "circle";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(40, 30));
    drawing.endDraw();
    flushRaf();
    expect(drawing.canClear.value).toBe(true);
    expect(historyCtx.calls).toContain("ellipse");
  });

  it("clearAll 可撤销", () => {
    const { drawing } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(20, 20));
    drawing.endDraw();
    drawing.clearAll();
    expect(drawing.canClear.value).toBe(false);
    expect(drawing.canUndo.value).toBe(true);
    drawing.undo();
    expect(drawing.canClear.value).toBe(true);
  });

  it("文字工具：startText 提交文本 action", () => {
    const { drawing } = setup();
    drawing.currentTool.value = "text";
    drawing.startText({ x: 5, y: 6 } as Point, "你好 AkiMark");
    expect(drawing.canClear.value).toBe(true);
    drawing.undo();
    expect(drawing.canClear.value).toBe(false);
  });

  it("空文本不落笔", () => {
    const { drawing } = setup();
    drawing.currentTool.value = "text";
    drawing.startText({ x: 5, y: 6 } as Point, "   ");
    expect(drawing.canClear.value).toBe(false);
  });

  it("压感：低压力(0.1)线宽显著细于基础值", () => {
    const { drawing, historyCtx } = setup();
    drawing.startDraw(pointer(10, 10, 0.1, "pen"));
    drawing.drawTo(pointer(30, 10, 0.1, "pen"));
    drawing.drawTo(pointer(50, 10, 0.1, "pen"));
    drawing.endDraw();
    flushRaf();
    expect(historyCtx.lineWidthLog.length).toBeGreaterThan(0);
    for (const w of historyCtx.lineWidthLog) {
      expect(w).toBeLessThan(3); // 基础宽 3 → 0.1 压力应显著更细
    }
  });

  it("压感：高压力(0.9)线宽显著粗于基础值", () => {
    const { drawing, historyCtx } = setup();
    drawing.startDraw(pointer(10, 10, 0.9, "pen"));
    drawing.drawTo(pointer(30, 10, 0.9, "pen"));
    drawing.drawTo(pointer(50, 10, 0.9, "pen"));
    drawing.endDraw();
    flushRaf();
    expect(historyCtx.lineWidthLog.length).toBeGreaterThan(0);
    for (const w of historyCtx.lineWidthLog) {
      expect(w).toBeGreaterThan(3); // 基础宽 3 → 0.9 压力应显著更粗
    }
  });

  it("压感：鼠标/触控板（无 pen 指针）恒为基础线宽，不调制", () => {
    const { drawing, historyCtx } = setup();
    drawing.startDraw(pointer(10, 10, 0.5, "mouse"));
    drawing.drawTo(pointer(30, 10, 0.5, "mouse"));
    drawing.drawTo(pointer(50, 10, 0.5, "mouse"));
    drawing.endDraw();
    flushRaf();
    expect(historyCtx.lineWidthLog.length).toBeGreaterThan(0);
    for (const w of historyCtx.lineWidthLog) {
      expect(w).toBe(3); // 鼠标恒为基础宽 3，不随压力/速度变化
    }
  });

  it("hardReset 清空所有状态", () => {
    const { drawing } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.endDraw();
    drawing.hardReset();
    expect(drawing.canClear.value).toBe(false);
    expect(drawing.canUndo.value).toBe(false);
    expect(drawing.canRedo.value).toBe(false);
  });

  it("工具切换改变 lineWidth（荧光笔倍率更大）", () => {
    const { drawing } = setup();
    drawing.currentTool.value = "highlighter";
    // highlighter 基础 18 * 7 = 126；这里仅验证切换后宽度跟随分组
    const hl = drawing.lineWidth.value;
    drawing.currentTool.value = "pen";
    expect(drawing.lineWidth.value).toBeLessThan(hl);
  });
});

describe("useDrawing 渐隐笔 / 马赛克笔", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("渐隐笔：过期后自动从 history 与撤销栈清除，canClear 变 false", () => {
    // 假定时器推进时间，让渐隐轮询判定过期
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { drawing } = setup();
    drawing.currentTool.value = "fading";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(30, 30));
    drawing.endDraw();
    expect(drawing.canClear.value).toBe(true);
    expect(drawing.canUndo.value).toBe(true);

    // 推进超过渐隐周期：轮询 tick 应移除过期笔画并清理撤销栈
    vi.advanceTimersByTime(FADE_DURATION_MS + 1000);
    flushRaf();

    expect(drawing.canClear.value).toBe(false);
    expect(drawing.canUndo.value).toBe(false);
  });

  it("渐隐笔：未过期时保持可撤销状态", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { drawing } = setup();
    drawing.currentTool.value = "fading";
    drawing.startDraw(pointer(10, 10));
    drawing.endDraw();
    // 只推进 1 秒（< 3 秒渐隐周期），笔画应仍存在
    vi.advanceTimersByTime(1000);
    flushRaf();
    expect(drawing.canClear.value).toBe(true);
    expect(drawing.canUndo.value).toBe(true);
  });

  it("F4: fadeTick 只重绘渐隐层，不全量重放历史层", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { drawing, historyCtx, fadingCtx } = setup();
    // 一笔普通笔画 + 一笔渐隐笔画
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(50, 50));
    drawing.endDraw();
    drawing.currentTool.value = "fading";
    drawing.startDraw(pointer(20, 20));
    drawing.drawTo(pointer(60, 60));
    drawing.endDraw();
    flushRaf();

    const historyCallsAfterCommit = historyCtx.calls.length;
    // 推进一个 tick（250ms）：渐隐动画应只动渐隐层
    vi.advanceTimersByTime(250);
    flushRaf();

    // fadeTick 不应触发历史层重绘
    expect(historyCtx.calls.length).toBe(historyCallsAfterCommit);
    expect(fadingCtx.calls).toContain("clearRect");
  });

  it("马赛克笔：setBlurBase 后绘制触发 drawImage 渲染", () => {
    const { drawing, historyCtx } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(60, 60));
    drawing.endDraw();
    flushRaf();
    expect(drawing.canClear.value).toBe(true);
    expect(historyCtx.calls).toContain("drawImage");
  });

  it("马赛克笔：无截屏底图时不抛错（合成底图兜底，正常提交）", () => {
    const { drawing } = setup();
    drawing.setBlurBase(null);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(50, 50));
    drawing.endDraw();
    flushRaf();
    // 生产环境（浏览器 DOM）会构建合成底图兜底采样；此处只锁"不抛错 + 正常提交"
    expect(drawing.canClear.value).toBe(true);
  });

  it("马赛克笔：hardReset 清空底图", () => {
    const { drawing } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    expect(drawing.hasBlurBase()).toBe(true);
    drawing.hardReset();
    expect(drawing.hasBlurBase()).toBe(false);
  });

  it("马赛克笔：resetSessionKeepDrawings 清底图但保留笔迹（收官审查 FE-1）", () => {
    const { drawing } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "pen";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(40, 40));
    drawing.endDraw();
    flushRaf();
    const historyBefore = drawing.snapshotActions().length;
    expect(historyBefore).toBeGreaterThan(0);
    // 会话级清理：底图作废（新会话打码当前屏幕），笔迹历史原样保留
    drawing.resetSessionKeepDrawings();
    expect(drawing.hasBlurBase()).toBe(false);
    expect(drawing.snapshotActions().length).toBe(historyBefore);
    // 保留笔迹模式下撤销/重做栈不随会话清理丢失
    expect(drawing.canUndo.value).toBe(true);
  });

  it("马赛克笔：尾区清理与相交采样重贴路径正确（三轮审查 P3-01，四轮修正 mock）", () => {
    const { drawing, previewCtx } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(10, 10));
    flushRaf(); // 起笔帧：全清分支
    const count = (c: string) => previewCtx.calls.filter((x) => x === c).length;
    const baseClears = count("clearRect");
    // 多帧小步移动（与采样步距同量级）：出现尾块的帧画新尾块前必须
    // 清除上一尾块区域（clearRect 增加），且单帧 drawImage 增长有界
    //（重贴相交采样 + 新尾块），不再无清屏地逐帧堆积
    let prevImages = count("drawImage");
    for (let i = 1; i <= 6; i++) {
      drawing.drawTo(pointer(10 + i * 3, 10));
      flushRaf();
      const nowImages = count("drawImage");
      expect(nowImages - prevImages).toBeLessThanOrEqual(10);
      prevImages = nowImages;
    }
    expect(count("clearRect")).toBeGreaterThan(baseClears);
    // 增量帧的 clearRect 全部是尾区小清除（首帧全屏清之外）；
    // mock 已共享 canvas 尺寸对象，全屏清的 w = 画布宽 1000 可被识别
    const clearArgs = (
      previewCtx.ctx.clearRect as unknown as ReturnType<typeof vi.fn>
    ).mock.calls as unknown as Array<[number, number, number, number]>;
    for (const [, , w] of clearArgs.slice(baseClears)) {
      expect(w).toBeLessThan(100);
    }
    drawing.endDraw();
    flushRaf();
    expect(drawing.canClear.value).toBe(true);
  });

  it("F1: 渐隐笔画部分过期后 clearAll + undo/redo 不损坏历史", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { drawing } = setup();
    drawing.currentTool.value = "fading";
    // 笔画 A：t0 诞生
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(30, 30));
    drawing.endDraw();
    // 1s 后笔画 B 诞生（与 A 不同时过期）
    vi.advanceTimersByTime(1000);
    drawing.startDraw(pointer(50, 50));
    drawing.drawTo(pointer(70, 70));
    drawing.endDraw();
    drawing.clearAll();
    // 撤销清屏：A、B 回到 history
    drawing.undo();
    expect(drawing.canClear.value).toBe(true);
    // 再推进 2.5s：A 过期（t0+3.5s ≥ 3s），B 未过期（t0+1s+2.5s = 3.5s 时 B 仅 2.5s 龄）
    vi.advanceTimersByTime(2500);
    flushRaf();
    // A 已被渐隐清理，B 仍在
    expect(drawing.canClear.value).toBe(true);
    // 重做清屏：只移除实际存在的 B，不因 count 错位吞掉其他笔画
    drawing.redo();
    expect(drawing.canClear.value).toBe(false);
    // 撤销清屏：B 应被恢复（旧实现会因 splice 错位丢失）
    drawing.undo();
    expect(drawing.canClear.value).toBe(true);
    // 再重做：往返一致
    drawing.redo();
    expect(drawing.canClear.value).toBe(false);
  });

  it("F2: 导出 scale ≠ overlay dpr 时马赛克源区按合成底图分辨率采样", () => {
    const { drawing } = setup(); // setupCanvases(1000, 800, 1) → dpr = 1
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(100, 100));
    drawing.drawTo(pointer(200, 200));
    drawing.endDraw();
    flushRaf();

    // 导出：目标 scale = 2（如 4K 屏 dpr2 导出），合成底图仍为 dpr=1 分辨率
    const targetCtx = createMockCtx();
    targetCtx.ctx.getTransform = vi.fn(
      () => ({ a: 2, b: 0, c: 0, d: 1, e: 0, f: 0 }) as unknown as DOMMatrix,
    );
    const target = fakeCanvas(targetCtx.ctx);
    drawing.renderTo(target, 1000, 800, 2);

    const drawImageMock = targetCtx.ctx.drawImage as unknown as ReturnType<
      typeof vi.fn
    >;
    const drawCalls = drawImageMock.mock.calls;
    expect(drawCalls.length).toBeGreaterThan(0);
    // 源区坐标按合成底图分辨率（dpr=1）换算：首个采样点 (100,100)，half = cell*3/2
    const cell = 3; // lineWidth 3 * 0.8 → max(BLUR_CELL_MIN=3, 2.4) = 3
    const half = (cell * 3) / 2;
    const sx = drawCalls[0][1] as number;
    expect(sx).toBeCloseTo(100 - half);
  });

  it("F3: 马赛克颗粒按动作自身线宽锁定，切换工具后全量重绘不变形", () => {
    const { drawing, historyCtx } = setup(); // dpr = 1
    drawing.lineWidths.value = { stroke: 40, highlighter: 10, eraser: 12 };
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(100, 100));
    drawing.drawTo(pointer(200, 100));
    drawing.endDraw();
    flushRaf();

    // 切到细笔后经 undo/redo 触发全量重绘：颗粒度必须仍是绘制时刻的
    drawing.lineWidths.value = { stroke: 3, highlighter: 10, eraser: 12 };
    drawing.currentTool.value = "pen";
    drawing.undo();
    flushRaf();
    drawing.redo();
    flushRaf();

    const drawImageMock = historyCtx.ctx.drawImage as unknown as ReturnType<
      typeof vi.fn
    >;
    const drawCalls = drawImageMock.mock.calls;
    expect(drawCalls.length).toBeGreaterThan(0);
    // cell = max(3, round(40 * 0.8)) = 32；源区宽 = cell * sourceScale(3) * dpr(1)
    const cell = 32;
    expect(drawCalls[0][3]).toBe(cell * 3);
    // 目标块尺寸 = cell（若误读当前工具线宽 3，此处会变成 3×3 的细颗粒）
    expect(drawCalls[0][7]).toBe(cell);
  });
});

describe("useDrawing 序号工具 / 形状填充", () => {
  /** 读取 mock ctx 上 fillText 的第一参数（序号工具渲染的数字）。
   * 注意：每次重绘都会重放历史，调用是累积的，断言只看最后一个序号 */
  function fillTextArgs(ctx: { fillText: unknown }) {
    const mock = ctx.fillText as unknown as ReturnType<typeof vi.fn>;
    return mock.mock.calls.map((c: unknown[]) => c[0] as string);
  }

  it("F5: 序号工具点击自动递增（1、2、3）", () => {
    const { drawing, historyCtx } = setup();
    drawing.currentTool.value = "counter";
    for (const [x, y] of [
      [10, 10],
      [60, 10],
      [110, 10],
    ]) {
      drawing.startDraw(pointer(x, y));
      drawing.endDraw();
      flushRaf();
    }
    // 最后一次重绘重放全部历史：最后三个调用应为 1、2、3
    const args = fillTextArgs(historyCtx.ctx);
    expect(args.slice(-3)).toEqual(["1", "2", "3"]);
  });

  it("F5: 撤销最后一个序号后，下一个编号按剩余最大值重算", () => {
    const { drawing, historyCtx } = setup();
    drawing.currentTool.value = "counter";
    for (const [x, y] of [
      [10, 10],
      [60, 10],
    ]) {
      drawing.startDraw(pointer(x, y));
      drawing.endDraw();
    }
    drawing.undo();
    flushRaf();
    drawing.startDraw(pointer(110, 10));
    drawing.endDraw();
    flushRaf();
    // 撤销后重绘不含被撤销的 "2"，新序号仍是 "2"（max(1)+1）
    const args = fillTextArgs(historyCtx.ctx);
    expect(args[args.length - 1]).toBe("2");
  });

  it("F6: rect + Shift 拖拽 = 填充（fillRect 被调用），无 Shift 仅描边", () => {
    const { drawing, historyCtx } = setup();
    drawing.currentTool.value = "rect";
    drawing.startDraw(pointer(10, 10, 0.5, "mouse", true));
    drawing.drawTo(pointer(80, 60));
    drawing.endDraw();
    flushRaf();
    expect(historyCtx.calls).toContain("fillRect");

    const { drawing: d2, historyCtx: h2 } = setup();
    d2.currentTool.value = "rect";
    d2.startDraw(pointer(10, 10));
    d2.drawTo(pointer(80, 60));
    d2.endDraw();
    flushRaf();
    expect(h2.calls).not.toContain("fillRect");
    expect(h2.calls).toContain("strokeRect");
  });
});

describe("useDrawing 增量渲染（v0.2.6 性能）", () => {
  function countCalls(ctx: unknown, name: string): number {
    const mock = ctx as Record<string, unknown>;
    return (mock[name] as ReturnType<typeof vi.fn>).mock.calls.length;
  }

  it("橡皮拖动走增量路径：历史层不再每帧 clear + 整层重画", () => {
    const { drawing, historyCtx } = setup();
    // 先提交一笔普通笔画（给橡皮东西可擦）
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(60, 60));
    drawing.endDraw();
    flushRaf();

    drawing.currentTool.value = "eraser";
    drawing.startDraw(pointer(30, 30));
    flushRaf();
    const clearsBefore = countCalls(historyCtx.ctx, "clearRect");
    // 拖动三帧，每帧都渲染
    drawing.drawTo(pointer(40, 40));
    flushRaf();
    drawing.drawTo(pointer(50, 50));
    flushRaf();
    drawing.drawTo(pointer(60, 40));
    flushRaf();
    // 增量路径只做 destination-out 追加描擦，不清历史层
    expect(countCalls(historyCtx.ctx, "clearRect")).toBe(clearsBefore);
    // 且确实发生了擦除描边
    expect(countCalls(historyCtx.ctx, "stroke")).toBeGreaterThan(0);
    // 提交后全量重绘包含橡皮动作（destination-out 重放），行为一致
    drawing.endDraw();
    flushRaf();
    expect(drawing.canUndo.value).toBe(true);
  });

  it("橡皮：笔画中途 undo 触发全量重绘后，增量进度重新对齐", () => {
    const { drawing, historyCtx } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(60, 60));
    drawing.endDraw();
    flushRaf();

    drawing.currentTool.value = "eraser";
    drawing.startDraw(pointer(30, 30));
    drawing.drawTo(pointer(40, 40));
    flushRaf();
    // 拖拽中途撤销上一笔 → 进度作废 + 历史层置脏
    drawing.undo();
    flushRaf();
    const clearsBefore = countCalls(historyCtx.ctx, "clearRect");
    drawing.drawTo(pointer(50, 50));
    flushRaf();
    // undo 后增量已被 reset，新增点走追加（不清层）
    expect(countCalls(historyCtx.ctx, "clearRect")).toBe(clearsBefore);
    drawing.endDraw();
    flushRaf();
    expect(drawing.canClear.value).toBe(true);
  });

  it("马赛克预览追加：第二帧只画新块，不清预览层", () => {
    const { drawing, previewCtx } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(0, 0));
    drawing.drawTo(pointer(200, 0));
    flushRaf();
    const drawImage = previewCtx.ctx.drawImage as unknown as ReturnType<
      typeof vi.fn
    >;
    const firstFrameBlocks = drawImage.mock.calls.length;
    expect(firstFrameBlocks).toBeGreaterThan(0);
    // 首帧全屏清合法（w = 画布宽 1000）；后续追加帧只允许尾区小清除
    const clearRectMock = previewCtx.ctx.clearRect as unknown as ReturnType<
      typeof vi.fn
    >;
    const firstFrameClears = clearRectMock.mock.calls.length;

    drawing.drawTo(pointer(400, 0));
    flushRaf();
    const secondFrameBlocks = drawImage.mock.calls.length - firstFrameBlocks;
    // 追加模式：新块数与首帧同量级（同距离），远小于首帧+首帧的全量重画
    expect(secondFrameBlocks).toBeLessThanOrEqual(firstFrameBlocks + 2);
    // 追加路径不做全屏 clear（增量帧允许的唯一 clearRect 是上一马赛克
    // 尾块区域的清除，宽高 = cell ≪ 画布——三轮审查 P3-01 尾区清除）
    const newClears = clearRectMock.mock.calls.slice(
      firstFrameClears,
    ) as unknown as Array<[number, number, number, number]>;
    expect(newClears.length).toBeGreaterThanOrEqual(1); // 首帧尾块在帧2被清除
    for (const [, , w] of newClears) {
      expect(w).toBeLessThan(100);
    }
    // 采样沿 x 轴推进：新块首采样横坐标应大于首帧末块（只画了新段）
    const lastFirst = drawImage.mock.calls[firstFrameBlocks - 1]?.[5] as number;
    const firstSecond = drawImage.mock.calls[firstFrameBlocks]?.[5] as number;
    expect(firstSecond).toBeGreaterThan(lastFirst);
  });

  it("钢笔预览追加：整个笔画只 clear 一次预览层", () => {
    const { drawing, previewCtx } = setup();
    drawing.currentTool.value = "pen";
    drawing.startDraw(pointer(10, 10, 0.5, "pen"));
    flushRaf();
    drawing.drawTo(pointer(30, 10, 0.5, "pen"));
    flushRaf();
    drawing.drawTo(pointer(50, 10, 0.5, "pen"));
    flushRaf();
    drawing.drawTo(pointer(70, 10, 0.5, "pen"));
    flushRaf();
    // 4 帧渲染中手势内只 clear 1 次（首帧全画，其余追加）；
    // 提交后再 clear 1 次把预览层清空（笔画已进 history，不清会双绘）
    expect(countCalls(previewCtx.ctx, "clearRect")).toBe(2);
    // 后续帧确实画了新段（逐段 stroke 持续发生）
    expect(countCalls(previewCtx.ctx, "stroke")).toBeGreaterThanOrEqual(3);
  });

  it("无新增采样的 move 不触发预览重绘", () => {
    const { drawing, previewCtx } = setup();
    drawing.currentTool.value = "pen";
    drawing.startDraw(pointer(10, 10, 0.5, "pen"));
    flushRaf();
    const strokesBefore = countCalls(previewCtx.ctx, "stroke");
    // 亚像素位移（低于 0.5px² 采样阈值）→ 不产生新点 → 不调度渲染
    drawing.drawTo(pointer(10.2, 10.2, 0.5, "pen"));
    flushRaf();
    expect(countCalls(previewCtx.ctx, "stroke")).toBe(strokesBefore);
  });

  it("清屏取消进行中的笔画：松开后不复活，取消不进撤销栈", () => {
    const { drawing } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(30, 30));
    drawing.clearAll(); // 拖拽中清屏
    drawing.drawTo(pointer(50, 50)); // 清屏后继续移动
    drawing.endDraw(); // 松开
    expect(drawing.canClear.value).toBe(false);
    // 取消的笔画从未提交，撤销栈为空
    drawing.undo();
    expect(drawing.canClear.value).toBe(false);
  });

  it("清屏取消进行中的笔画：history 为空时同样生效", () => {
    const { drawing } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(30, 30));
    drawing.clearAll(); // history 空 → 旧实现早退不清 currentAction
    drawing.endDraw();
    expect(drawing.canClear.value).toBe(false);
  });

  it("橡皮拖拽中清屏：已提交笔画进撤销栈，被取消的橡皮笔画不复活", () => {
    const { drawing } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(40, 40));
    drawing.endDraw(); // 已提交一笔
    flushRaf();
    drawing.currentTool.value = "eraser";
    drawing.startDraw(pointer(20, 20));
    drawing.drawTo(pointer(30, 30));
    flushRaf(); // 增量擦除已应用到历史层
    drawing.clearAll();
    drawing.endDraw(); // 松开
    // 撤销栈里只有 clear([strokeA])，没有被取消的橡皮笔画
    drawing.undo();
    expect(drawing.canClear.value).toBe(true);
    drawing.redo();
    expect(drawing.canClear.value).toBe(false);
  });

  it("马赛克采样硬上限：多段超长路径总计不超过 5000 块", () => {
    const { drawing, historyCtx } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(0, 0));
    // 20 段 × 1000px ≈ 8900 块弧长采样需求 → 旧软上限会超出 5000（每段多补 1 块）
    for (let i = 1; i <= 20; i++) {
      drawing.drawTo(pointer(i * 1000, 0));
    }
    drawing.endDraw();
    flushRaf();
    const drawImage = historyCtx.ctx.drawImage as unknown as ReturnType<
      typeof vi.fn
    >;
    // 全量重绘 = 全部弧长采样 + 至多 1 个尾点补偿
    expect(drawImage.mock.calls.length).toBeLessThanOrEqual(5001);
    expect(drawImage.mock.calls.length).toBeGreaterThan(0);
  });

  it("A08: 笔画中途 resize/DPI 变化后预览层重画（进行中笔画不消失）", () => {
    const { drawing, previewCtx } = setup();
    drawing.currentTool.value = "pen";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(50, 50));
    flushRaf();
    const before = countCalls(previewCtx.ctx, "stroke");
    expect(before).toBeGreaterThan(0);
    // 手势进行中重建 backing store：预览进度作废且预览层必须置脏
    drawing.setupCanvases(1200, 800, 1);
    flushRaf();
    expect(drawing.isDrawing.value).toBe(true);
    expect(countCalls(previewCtx.ctx, "stroke")).toBeGreaterThan(before);
  });

  it("A08: 有效 dpr < 1 时清层清到物理全区域（identity 变换，不残留旧像素）", () => {
    const { drawing, historyCtx } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(30, 30));
    drawing.endDraw();
    flushRaf();
    // 2000×1600 css @ 0.25 → 物理 500×400；全量重绘的清屏参数应为物理尺寸
    drawing.setupCanvases(2000, 1600, 0.25);
    flushRaf();
    const clearMock = historyCtx.ctx.clearRect as unknown as ReturnType<
      typeof vi.fn
    >;
    const last = clearMock.mock.calls.at(-1) as unknown as [
      number,
      number,
      number,
      number,
    ];
    expect(last).toEqual([0, 0, 500, 400]);
  });

  it("A09: 橡皮提交后渐隐层置脏重绘（正在擦除渐隐笔画立即生效）", () => {
    const { drawing, fadingCtx } = setup();
    drawing.currentTool.value = "fading";
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(60, 60));
    drawing.endDraw();
    flushRaf();
    // 橡皮擦过渐隐笔画
    drawing.currentTool.value = "eraser";
    drawing.startDraw(pointer(20, 20));
    drawing.drawTo(pointer(30, 30));
    drawing.endDraw();
    flushRaf();
    // 提交后渐隐层被重绘（重放包含橡皮）
    const clearMock = fadingCtx.ctx.clearRect as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(clearMock.mock.calls.length).toBeGreaterThan(0);
    expect(countCalls(fadingCtx.ctx, "stroke")).toBeGreaterThan(0);
  });

  it("A10: 混合清屏（普通 + 渐隐）过期后定时器停止，撤销条目剔空", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const { drawing } = setup();
    drawing.startDraw(pointer(10, 10));
    drawing.drawTo(pointer(30, 30));
    drawing.endDraw();
    drawing.currentTool.value = "fading";
    drawing.startDraw(pointer(50, 50));
    drawing.endDraw();
    drawing.clearAll(); // 混合条目：普通笔画 + 渐隐笔画
    // 过期后多轮 tick：清理过期引用 → 条目剔空 → 无存活渐隐 → 停表
    vi.advanceTimersByTime(FADE_DURATION_MS + 1000);
    flushRaf();
    vi.advanceTimersByTime(250);
    flushRaf();
    vi.advanceTimersByTime(250);
    flushRaf();
    expect(clearIntervalSpy).toHaveBeenCalled();
    // 混合条目剔除过期渐隐后保留普通笔画：仍可撤销恢复那一笔
    expect(drawing.canUndo.value).toBe(true);
    clearIntervalSpy.mockRestore();
  });

  it("达到采样硬上限后继续移动：预览 drawImage 调用数零增长（尾块一并封顶）", () => {
    const { drawing, previewCtx } = setup();
    drawing.setBlurBase({} as CanvasImageSource);
    drawing.currentTool.value = "blur";
    drawing.startDraw(pointer(0, 0));
    // 画到恰好触达 5000 上限（cell=3、步距 2.25 → 5000 块 ≈ 11250px）
    drawing.drawTo(pointer(12000, 0));
    flushRaf();
    const drawImage = previewCtx.ctx.drawImage as unknown as ReturnType<
      typeof vi.fn
    >;
    const atCap = drawImage.mock.calls.length;
    expect(atCap).toBeGreaterThanOrEqual(4990); // 已达上限区
    // 上限后继续移动：弧长采样与尾块都不再新增
    drawing.drawTo(pointer(15000, 0));
    flushRaf();
    drawing.drawTo(pointer(18000, 0));
    flushRaf();
    expect(previewCtx.ctx.drawImage).toHaveBeenCalledTimes(atCap);
  });
});
