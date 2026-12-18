// @vitest-environment happy-dom
// （usePrefsSync 的守卫定时器走 window.setTimeout，需 DOM 全局）
import { describe, expect, it, vi, beforeEach } from "vitest";
import { ref } from "vue";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => ({})),
}));

import { invoke } from "@tauri-apps/api/core";
import { usePrefsSync } from "./usePrefsSync";
import type { AppConfig } from "../configTypes";
import type { useDrawing } from "./useDrawing";

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>;

function makeConfig(stroke: number): AppConfig {
  return {
    shortcuts: {
      toggleDrawing: "Ctrl+Shift+R",
      clearDrawing: "Ctrl+Shift+C",
      togglePenetration: "Ctrl+Shift+X",
    },
    general: {
      locale: "zh-CN",
      preserveDrawings: false,
      lineWidths: { stroke, highlighter: 10, eraser: 12 },
      defaultTool: "pen",
      defaultColor: "#6C8CFF",
      boardDefault: "white",
      recentColors: [],
      openSettingsOnStartup: true,
      exportDir: null,
    },
  };
}

function makeDrawingMock() {
  return {
    currentTool: ref("pen"),
    currentColor: ref("#6C8CFF"),
    lineWidths: ref({ stroke: 3, highlighter: 10, eraser: 12 }),
  } as unknown as ReturnType<typeof useDrawing>;
}

function setup() {
  const drawing = makeDrawingMock();
  const boardDefault = ref<"white" | "black">("white");
  const setLocale = vi.fn();
  const prefs = usePrefsSync({ drawing, boardDefault, setLocale });
  return { drawing, boardDefault, setLocale, prefs };
}

describe("usePrefsSync 基线比对与按需落盘", () => {
  beforeEach(() => {
    invokeMock.mockClear();
    vi.useFakeTimers();
  });

  it("启动 applyConfig 记录基线；相同预设的广播不触碰会话", () => {
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    // 相同预设广播（如用户改了无关设置）
    prefs.applyConfigUpdate(makeConfig(3));
    expect(drawing.lineWidths.value.stroke).toBe(3);
  });

  it("I3: 设置侧改线宽（config-changed ≠ 基线）→ 实时采纳进会话", () => {
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    // 用户在设置窗口把画笔调到 28 并保存 → 广播
    prefs.applyConfigUpdate(makeConfig(28));
    expect(drawing.lineWidths.value.stroke).toBe(28);
  });

  it("I3: 无用户改动时退出兜底不落盘（防陈旧会话覆盖设置侧保存）", async () => {
    const { prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    prefs.flushPrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("I3: 有用户改动时防抖落盘，且落盘后基线推进（同值广播不再触发）", async () => {
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    drawing.lineWidths.value = { stroke: 7, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledWith(
      "save_drawing_prefs",
      expect.objectContaining({
        tool: "pen",
        recentColors: [],
      }),
    );
    // 落盘成功后基线=7：相同值广播视为无关，不重复采纳/回写
    invokeMock.mockClear();
    prefs.applyConfigUpdate(makeConfig(7));
    prefs.flushPrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(drawing.lineWidths.value.stroke).toBe(7);
  });

  it("快照语义：保存在途时的新改动最终落盘，不被标记为已保存", async () => {
    let resolveFirst!: (v: unknown) => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    // 第一次保存：线宽 7（请求在途挂起）
    drawing.lineWidths.value = { stroke: 7, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0][1].lineWidths.stroke).toBe(7);
    // 在途期间用户改到 8 → 防抖触发 → inFlight → 只能排队
    drawing.lineWidths.value = { stroke: 8, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    // 第一次保存完成：不得把 8 标记为已落盘，必须补存
    resolveFirst(undefined);
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls[1][1].lineWidths.stroke).toBe(8);
    // 最终一致：磁盘最后写的是 8，此时无残余 dirty
    invokeMock.mockClear();
    prefs.flushPrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("快照语义：保存失败保持 dirty，下次 flush 重试", async () => {
    invokeMock.mockImplementationOnce(() =>
      Promise.reject(new Error("disk full")),
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    drawing.lineWidths.value = { stroke: 9, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    // 失败后再 flush（退出标注兜底）→ 必须重试
    prefs.flushPrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls[1][1].lineWidths.stroke).toBe(9);
    warnSpy.mockRestore();
  });

  it("快照语义：连续三次快速修改只落盘一次，携带最后一次的值", async () => {
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    drawing.lineWidths.value = { stroke: 5, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    vi.advanceTimersByTime(200);
    drawing.lineWidths.value = { stroke: 6, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    vi.advanceTimersByTime(200);
    drawing.lineWidths.value = { stroke: 8, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0][1].lineWidths.stroke).toBe(8);
  });

  it("A13: 未落盘的最近颜色不被外部采纳清掉（加色 → 工具广播 → flush 必须保存）", async () => {
    const { prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    // 用户取色器加入最近颜色（保存防抖中）
    prefs.addRecentColor("#123456");
    // 设置窗口保存无关/相关设置 → config-changed 广播采纳了新工具
    const cfg = makeConfig(3);
    cfg.general.defaultTool = "highlighter";
    prefs.applyConfigUpdate(cfg);
    // 退出标注兜底：最近颜色的脏状态必须仍在，保存须携带它
    prefs.flushPrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledWith(
      "save_drawing_prefs",
      expect.objectContaining({
        tool: "highlighter",
        recentColors: ["#123456"],
      }),
    );
  });

  it("A13: 保存期间发生外部采纳 → 基线不回退，差异字段按比较重算 dirty", async () => {
    let resolveFirst!: (v: unknown) => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { drawing, prefs } = setup();
    prefs.applyConfig(makeConfig(3));
    // 第一次保存：线宽 7（在途）
    drawing.lineWidths.value = { stroke: 7, highlighter: 10, eraser: 12 };
    prefs.schedulePrefsSave();
    await vi.runAllTimersAsync();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    // 在途期间外部采纳线宽 28（config-changed）
    prefs.applyConfigUpdate(makeConfig(28));
    expect(drawing.lineWidths.value.stroke).toBe(28);
    // 第一次保存成功：基线不得回退到 7（会触发"磁盘旧值反向采纳"）
    resolveFirst(undefined);
    await vi.runAllTimersAsync();
    // 第二次保存把当前值 28 落盘（差异字段保持 dirty）
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls[1][1].lineWidths.stroke).toBe(28);
  });
});
