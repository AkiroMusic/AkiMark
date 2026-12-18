import { describe, expect, it } from "vitest";
import { buildGeneralPatch, toFormState } from "./settingsGeneral";
import type { AppConfig, GeneralConfig } from "./configTypes";

function makeGeneral(overrides: Partial<GeneralConfig> = {}): GeneralConfig {
  return {
    locale: "zh-CN",
    preserveDrawings: false,
    lineWidths: { stroke: 3, highlighter: 10, eraser: 12 },
    defaultTool: "pen",
    defaultColor: "#6C8CFF",
    boardDefault: "white",
    recentColors: ["#123456"],
    openSettingsOnStartup: true,
    exportDir: null,
    ...overrides,
  };
}

function makeConfig(general: GeneralConfig): AppConfig {
  return {
    shortcuts: {
      toggleDrawing: "Ctrl+Shift+R",
      clearDrawing: "Ctrl+Shift+C",
      togglePenetration: "Ctrl+Shift+X",
    },
    general,
  };
}

describe("buildGeneralPatch（审查 A12：字段级补丁）", () => {
  it("无改动 → 空补丁（不覆盖后端任何字段）", () => {
    const baseline = toFormState(makeGeneral());
    const patch = buildGeneralPatch(baseline, baseline);
    expect(patch).toEqual({});
  });

  it("只改 locale → 补丁仅含 locale；recentColors 永不出现", () => {
    const baseline = toFormState(makeGeneral());
    const current = { ...baseline, locale: "en" };
    const patch = buildGeneralPatch(current, baseline);
    expect(patch).toEqual({ locale: "en" });
    expect((patch as Record<string, unknown>).recentColors).toBeUndefined();
  });

  it("只改线宽 → 补丁仅含 lineWidths（整组提交）", () => {
    const baseline = toFormState(makeGeneral());
    const current = {
      ...baseline,
      lineWidths: { stroke: 7, highlighter: 10, eraser: 12 },
    };
    const patch = buildGeneralPatch(current, baseline);
    expect(patch).toEqual({
      lineWidths: { stroke: 7, highlighter: 10, eraser: 12 },
    });
  });

  it("baseline 为 null（无基线兜底）→ 全字段提交但不含 recentColors", () => {
    const current = toFormState(makeGeneral());
    const patch = buildGeneralPatch(current, null);
    expect(patch.locale).toBe("zh-CN");
    expect(patch.defaultTool).toBe("pen");
    expect((patch as Record<string, unknown>).recentColors).toBeUndefined();
  });

  it("exportDir：null → string 与 string → null 都显式携带", () => {
    const baseline = toFormState(makeGeneral());
    const set = buildGeneralPatch(
      { ...baseline, exportDir: "D:/shots" },
      baseline,
    );
    expect(set.exportDir).toBe("D:/shots");
    const cleared = buildGeneralPatch(
      { ...baseline, exportDir: null },
      { ...baseline, exportDir: "D:/shots" },
    );
    expect(cleared.exportDir).toBeNull();
  });

  it("toFormState：recentColors 从 config 快照拷贝（表单不编辑）", () => {
    const form = toFormState(
      makeConfig(makeGeneral({ recentColors: ["#abcdef"] })).general,
    );
    expect(form.recentColors).toEqual(["#abcdef"]);
  });
});
