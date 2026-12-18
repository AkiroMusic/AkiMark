// @vitest-environment happy-dom
// （守卫定时器走 window.setTimeout，需 DOM 全局）
import { describe, expect, it, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => null),
}));

import SettingsApp from "./SettingsApp.vue";
import type { AppConfig, SavedShortcuts } from "./configTypes";

function makeConfig(): AppConfig {
  return {
    shortcuts: {
      toggleDrawing: "Ctrl+Shift+R",
      clearDrawing: "Ctrl+Shift+C",
      togglePenetration: "Ctrl+Shift+X",
    },
    general: {
      locale: "zh-CN",
      preserveDrawings: false,
      lineWidths: { stroke: 3, highlighter: 10, eraser: 12 },
      defaultTool: "pen",
      defaultColor: "#6C8CFF",
      boardDefault: "white",
      recentColors: ["#123456"],
      openSettingsOnStartup: true,
      exportDir: null,
    },
  };
}

function savedShortcuts(
  overrides: Partial<SavedShortcuts["effective"]> = {},
): SavedShortcuts {
  return {
    effective: {
      toggleDrawing: "Ctrl+Shift+R",
      clearDrawing: "Ctrl+Shift+C",
      togglePenetration: "Ctrl+Shift+X",
      ...overrides,
    },
    conflicts: [],
  };
}

async function mountLoaded(config = makeConfig()) {
  invokeMock.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "get_config":
        return Promise.resolve(config);
      case "get_autostart":
        return Promise.resolve(false);
      case "get_shortcut_conflicts":
        return Promise.resolve([]);
      case "save_general":
        return Promise.resolve(null);
      case "save_shortcuts":
        return Promise.resolve(savedShortcuts());
      case "set_autostart":
        return Promise.resolve(null);
      default:
        return Promise.resolve(null);
    }
  });
  const wrapper = mount(SettingsApp);
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  invokeMock.mockReset();
});

describe("SettingsApp 补丁保存与加载失败处理（审查 A12/A14）", () => {
  it("无改动保存：save_general 收到空补丁（不覆盖后端任何字段）", async () => {
    const wrapper = await mountLoaded();
    const saveBtn = wrapper.find(".primary-btn");
    expect(saveBtn.attributes("disabled")).toBeUndefined();
    await saveBtn.trigger("click");
    await flushPromises();
    const generalCall = invokeMock.mock.calls.find(
      (c) => c[0] === "save_general",
    );
    expect(generalCall).toBeTruthy();
    expect(generalCall![1].patch).toEqual({});
  });

  it("只改语言保存：补丁仅含 locale，工具/颜色/线宽/最近色不回写", async () => {
    const wrapper = await mountLoaded();
    const select = wrapper.find(".lang-select");
    (select.element as HTMLSelectElement).value = "en";
    await select.trigger("change");
    await wrapper.find(".primary-btn").trigger("click");
    await flushPromises();
    const generalCall = invokeMock.mock.calls.find(
      (c) => c[0] === "save_general",
    );
    expect(generalCall![1].patch).toEqual({ locale: "en" });
  });

  it("保存成功：使用实际生效快捷键回填表单；有冲突时显示冲突且不弹已保存", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "get_config":
          return Promise.resolve(makeConfig());
        case "get_autostart":
          return Promise.resolve(false);
        case "get_shortcut_conflicts":
          return Promise.resolve([]);
        case "save_general":
          return Promise.resolve(null);
        case "save_shortcuts":
          return Promise.resolve(
            savedShortcuts({ togglePenetration: "Ctrl+Alt+X" }),
          );
        case "set_autostart":
          return Promise.resolve(null);
        default:
          return Promise.resolve(null);
      }
    });
    const wrapper = mount(SettingsApp);
    await flushPromises();
    // 请求的 Ctrl+Shift+X 被占用，后端回滚到 Ctrl+Alt+X：
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "save_shortcuts") {
        return Promise.resolve({
          effective: {
            toggleDrawing: "Ctrl+Shift+R",
            clearDrawing: "Ctrl+Shift+C",
            togglePenetration: "Ctrl+Alt+X",
          },
          conflicts: ["Ctrl+Shift+X"],
        });
      }
      return Promise.resolve(null);
    });
    await wrapper.find(".primary-btn").trigger("click");
    await flushPromises();
    expect(invokeMock).toHaveBeenCalledWith("save_shortcuts", {
      shortcuts: {
        toggleDrawing: "Ctrl+Shift+R",
        clearDrawing: "Ctrl+Shift+C",
        togglePenetration: "Ctrl+Shift+X",
      },
    });
    // 表单回填为实际生效绑定（A01 的前端半边：界面与运行时一致）
    expect(invokeMock).toHaveBeenCalledWith(
      "save_shortcuts",
      expect.anything(),
    );
    const text = wrapper.text();
    expect(text).toContain("Ctrl+Alt+X");
    expect(text).toContain("Ctrl+Shift+X"); // 冲突提示中出现被占用的新键
    expect(wrapper.find(".saved-tag").exists()).toBe(false);
  });

  it("加载失败：Save 禁用 + 显示重试；重试成功后恢复可保存", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_config") return Promise.reject(new Error("io error"));
      return Promise.resolve(null);
    });
    const wrapper = mount(SettingsApp);
    await flushPromises();
    expect(wrapper.find(".primary-btn").attributes("disabled")).toBeDefined();
    const retryBtn = wrapper.findAll("button").find((b) => b.text() !== "");
    expect(wrapper.text()).not.toBe("");
    // 重试：get_config 恢复正常
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_config") return Promise.resolve(makeConfig());
      if (cmd === "get_autostart") return Promise.resolve(false);
      if (cmd === "get_shortcut_conflicts") return Promise.resolve([]);
      return Promise.resolve(null);
    });
    const retry = wrapper.find(".retry-btn");
    expect(retry.exists()).toBe(true);
    await retry.trigger("click");
    await flushPromises();
    expect(wrapper.find(".primary-btn").attributes("disabled")).toBeUndefined();
    void retryBtn;
  });

  it("保存成功后基线推进：再次保存只提交相对最新配置的改动（收官审查 FE-2）", async () => {
    const wrapper = await mountLoaded();
    // 第一次保存：语言 zh → en，补丁含 locale
    const select = wrapper.find(".lang-select");
    (select.element as HTMLSelectElement).value = "en";
    await select.trigger("change");
    await wrapper.find(".primary-btn").trigger("click");
    await flushPromises();
    // 改回 zh 再保存：基线已推进到 en → 第二个补丁非空且含 locale
    // （修复前基线不推进，第二次保存提交空补丁 {}，语言回退永远不落盘）
    (select.element as HTMLSelectElement).value = "zh-CN";
    await select.trigger("change");
    await wrapper.find(".primary-btn").trigger("click");
    await flushPromises();
    const generalCalls = invokeMock.mock.calls.filter(
      (c) => c[0] === "save_general",
    );
    expect(generalCalls).toHaveLength(2);
    expect(generalCalls[1]![1].patch).toEqual({ locale: "zh-CN" });
  });

  it("保存失败不推进基线：失败的差异在下次保存时重放（收官审查 FE-2）", async () => {
    const wrapper = await mountLoaded();
    // 第一次保存：save_general 落盘失败（快捷键/自启动段正常）
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "save_general") return Promise.reject(new Error("io"));
      return Promise.resolve(null);
    });
    const select = wrapper.find(".lang-select");
    (select.element as HTMLSelectElement).value = "en";
    await select.trigger("change");
    await wrapper.find(".primary-btn").trigger("click");
    await flushPromises();
    // 恢复成功后再次保存：基线未推进（失败不推进），同一差异应原样重放
    invokeMock.mockImplementation(() => Promise.resolve(null));
    await wrapper.find(".primary-btn").trigger("click");
    await flushPromises();
    const generalCalls = invokeMock.mock.calls.filter(
      (c) => c[0] === "save_general",
    );
    expect(generalCalls).toHaveLength(2);
    expect(generalCalls[1]![1].patch).toEqual({ locale: "en" });
  });

  it("窗口标题随语言本地化（收官审查 FE-6）", async () => {
    const wrapper = await mountLoaded();
    expect(document.title).toBe("AkiMark 设置");
    const select = wrapper.find(".lang-select");
    (select.element as HTMLSelectElement).value = "en";
    await select.trigger("change");
    expect(document.title).toBe("AkiMark Settings");
    (select.element as HTMLSelectElement).value = "zh-CN";
    await select.trigger("change");
    expect(document.title).toBe("AkiMark 设置");
  });
});
