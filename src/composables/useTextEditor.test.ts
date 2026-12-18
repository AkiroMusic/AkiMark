// @vitest-environment happy-dom
// （聚焦重试定时器走 window.setTimeout，需 DOM 全局）
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { useTextEditor } from "./useTextEditor";

function makeInput() {
  // 真实 DOM 元素：document.activeElement 必须能跟踪 focus（fake object 不行）
  const el = document.createElement("input");
  vi.spyOn(el, "focus");
  return el as HTMLInputElement;
}

describe("useTextEditor（审查 A02/A05：文字生命周期）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("打开输入框记录屏幕坐标与冻结锚点；空内容提交不落笔", () => {
    const startText = vi.fn();
    const ed = useTextEditor({ startText, zoom: () => 0 });
    ed.openTextEditor({ clientX: 12, clientY: 34 } as PointerEvent);
    expect(ed.textEditing.value).toMatchObject({
      x: 12,
      y: 34,
      value: "",
      anchor: { x: 12, y: 34 },
    });
    ed.commitText();
    expect(startText).not.toHaveBeenCalled();
    expect(ed.textEditing.value).toBeNull();
  });

  it("非空内容提交并经缩放逆映射（锚点冻结：z=2 时屏幕坐标减半）", () => {
    const startText = vi.fn();
    const ed = useTextEditor({ startText, zoom: () => 2 });
    ed.openTextEditor({ clientX: 30, clientY: 40 } as PointerEvent);
    ed.textEditing.value!.value = "hi";
    ed.commitText();
    // 锚点 = 打开位置 (30,40)；逆映射 c = anchor + (q - anchor)/z
    expect(startText).toHaveBeenCalledWith({ x: 30, y: 40 }, "hi");
  });

  it("cancel=true 丢弃内容不落笔", () => {
    const startText = vi.fn();
    const ed = useTextEditor({ startText, zoom: () => 0 });
    ed.openTextEditor({ clientX: 1, clientY: 2 } as PointerEvent);
    ed.textEditing.value!.value = "  ";
    ed.commitText(true);
    expect(startText).not.toHaveBeenCalled();
    expect(ed.textEditing.value).toBeNull();
  });

  it("打开后 200ms 内的 blur 视为焦点竞态：重试聚焦而非提交", async () => {
    const startText = vi.fn();
    const ed = useTextEditor({ startText, zoom: () => 0 });
    const input = makeInput();
    ed.setTextInputRef(input);
    ed.openTextEditor({ clientX: 1, clientY: 2 } as PointerEvent);
    // 只冲刷微任务（nextTick 聚焦），不推进 fake 时钟——
    // runAllTimersAsync 会把 Date 推过 200ms 窗口，blur 就不再是竞态路径
    await Promise.resolve();
    await Promise.resolve();
    expect(input.focus).toHaveBeenCalled();
    // blur（时钟未推进，仍在 200ms 内）
    ed.onTextBlur();
    await Promise.resolve();
    await Promise.resolve();
    expect(startText).not.toHaveBeenCalled();
    expect(ed.textEditing.value).not.toBeNull();
    ed.dispose();
  });

  it("卸载清理后不再重试聚焦", async () => {
    const startText = vi.fn();
    const ed = useTextEditor({ startText, zoom: () => 0 });
    const input = makeInput();
    ed.setTextInputRef(input);
    ed.openTextEditor({ clientX: 1, clientY: 2 } as PointerEvent);
    ed.dispose();
    await vi.runAllTimersAsync();
    const focusSpy = input.focus as ReturnType<typeof vi.fn>;
    const focusCalls = focusSpy.mock.calls.length;
    await vi.advanceTimersByTime(500);
    expect(focusSpy.mock.calls.length).toBe(focusCalls);
  });
});
