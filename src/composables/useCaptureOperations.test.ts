import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import {
  composeExportCanvasCore,
  ensureBlurBaseCore,
  isStaleExportError,
  type EnsureBlurBaseDeps,
  type ExportDeps,
  type RenderSnapshot,
} from "./useCaptureOperations";
import { useOverlaySession } from "./useOverlaySession";

const fakeImage = { src: "" } as unknown as HTMLImageElement;

function makeSnapshot(board: RenderSnapshot["board"] = "none"): RenderSnapshot {
  return {
    actions: [
      {
        tool: "pen",
        color: "#ffffff",
        lineWidth: 3,
        opacity: 1,
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 10 },
        ],
      },
    ],
    board,
    cssWidth: 100,
    cssHeight: 80,
    scale: 1,
  };
}

function fakeCanvas() {
  const ctx = {
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    canvas: { width: 0, height: 0 },
  } as unknown as CanvasRenderingContext2D;
  const el = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toDataURL: () => "data:image/png;base64,AAAA",
  } as unknown as HTMLCanvasElement;
  return { el, ctx };
}

function makeExportDeps(overrides: Partial<ExportDeps> = {}): ExportDeps {
  const canvas = fakeCanvas();
  return {
    showToolbar: ref(true),
    spotlight: ref(false),
    textEditing: ref(null),
    snapshot: () => makeSnapshot(),
    renderSnapshot: vi.fn(),
    boardColor: () => "#ffffff",
    commitText: vi.fn(),
    createCanvas: () => canvas.el,
    capture: vi.fn(async () => "c2NyZWVu"),
    decode: vi.fn(async () => fakeImage),
    waitFrame: async () => {},
    ...overrides,
  };
}

function makeBlurDeps(
  overrides: Partial<EnsureBlurBaseDeps> = {},
): EnsureBlurBaseDeps {
  return {
    showToolbar: ref(true),
    spotlight: ref(true),
    textEditing: ref(null),
    board: () => "none",
    commitActiveStroke: vi.fn(),
    commitText: vi.fn(),
    setBlurBase: vi.fn(),
    setBlurBaseColor: vi.fn(),
    showToast: vi.fn(),
    t: (key: string) => key,
    capture: vi.fn(async () => "c2NyZWVu"),
    decode: vi.fn(async () => fakeImage),
    waitFrame: async () => {},
    ...overrides,
  };
}

describe("composeExportCanvasCore 会话纪律（审查 A02）", () => {
  it("板书模式：跳过截屏，纯色填充 + 冻结快照渲染", async () => {
    const deps = makeExportDeps({
      snapshot: () => makeSnapshot("white"),
    });
    const session = useOverlaySession();
    const lease = session.tryAcquire("export", true)!;
    const composite = await composeExportCanvasCore(deps, lease);
    expect(deps.capture).not.toHaveBeenCalled();
    expect(deps.renderSnapshot).toHaveBeenCalledTimes(1);
    expect(deps.renderSnapshot).toHaveBeenCalledWith(
      composite,
      expect.objectContaining({ board: "white" }),
      null,
    );
    lease.release();
  });

  it("屏幕模式：截屏 → 解码 → 底图合成 → 快照渲染，UI 恢复", async () => {
    const deps = makeExportDeps();
    const session = useOverlaySession();
    const lease = session.tryAcquire("export", true)!;
    await composeExportCanvasCore(deps, lease);
    expect(deps.capture).toHaveBeenCalledTimes(1);
    expect(deps.decode).toHaveBeenCalledWith("c2NyZWVu");
    expect(deps.renderSnapshot).toHaveBeenCalledTimes(1);
    // finally 恢复截屏前 UI
    expect(deps.showToolbar.value).toBe(true);
    expect(deps.spotlight.value).toBe(false);
    expect(deps.textEditing.value).toBeNull();
    lease.release();
  });

  it("截屏后、解码前会话失效：不渲染、抛 STALE、不恢复 UI（迟到恢复不覆盖新会话）", async () => {
    const session = useOverlaySession();
    const deps = makeExportDeps({
      capture: vi.fn(async () => {
        session.invalidate();
        return "c2NyZWVu";
      }),
    });
    const lease = session.tryAcquire("export", true)!;
    await expect(composeExportCanvasCore(deps, lease)).rejects.toSatisfy(
      (e: unknown) => isStaleExportError(e),
    );
    expect(deps.decode).not.toHaveBeenCalled();
    expect(deps.renderSnapshot).not.toHaveBeenCalled();
    // 过期会话：finally 不恢复旧 UI，留给新会话事件接管
    expect(deps.showToolbar.value).toBe(false);
  });

  it("解码后会话失效：同样静默放弃", async () => {
    const session = useOverlaySession();
    const deps = makeExportDeps({
      decode: vi.fn(async () => {
        session.invalidate();
        return fakeImage;
      }),
    });
    const lease = session.tryAcquire("export", true)!;
    await expect(composeExportCanvasCore(deps, lease)).rejects.toSatisfy(
      (e: unknown) => isStaleExportError(e),
    );
    expect(deps.renderSnapshot).not.toHaveBeenCalled();
  });

  it("真实失败：抛非 STALE 错误供调用方提示", async () => {
    const deps = makeExportDeps({
      capture: vi.fn(async () => {
        throw new Error("backend rejected");
      }),
    });
    const session = useOverlaySession();
    const lease = session.tryAcquire("export", true)!;
    await expect(composeExportCanvasCore(deps, lease)).rejects.toThrow(
      "backend rejected",
    );
    // 失败但租约仍有效：UI 恢复
    expect(deps.showToolbar.value).toBe(true);
    lease.release();
  });

  it("文字先提交再冻结快照（收官审查 FE-3）：commitText 调用先于 snapshot", async () => {
    const order: string[] = [];
    const deps = makeExportDeps({
      commitText: vi.fn(() => order.push("commitText")),
      snapshot: vi.fn(() => {
        order.push("snapshot");
        return makeSnapshot();
      }),
    });
    const session = useOverlaySession();
    const lease = session.tryAcquire("export", true)!;
    await composeExportCanvasCore(deps, lease);
    // 与 ensureBlurBaseCore 的"先提交后截屏"一致：复制前打开的输入框
    // 文字必须先进入 history，再冻结导出快照
    expect(order).toEqual(["commitText", "snapshot"]);
    lease.release();
  });
});

describe("ensureBlurBaseCore 会话纪律（审查 A02）", () => {
  it("成功：解码提交底图 + toast，UI 恢复", async () => {
    const deps = makeBlurDeps();
    const session = useOverlaySession();
    const lease = session.tryAcquire("blurBase", true)!;
    const ok = await ensureBlurBaseCore(deps, lease);
    expect(ok).toBe(true);
    expect(deps.setBlurBase).toHaveBeenCalledWith(fakeImage);
    expect(deps.showToast).toHaveBeenCalledWith("action.blurReady");
    expect(deps.showToolbar.value).toBe(true);
    expect(deps.spotlight.value).toBe(true);
    lease.release();
  });

  it("黑板模式：不截屏，直接提交纯色底", async () => {
    const deps = makeBlurDeps({ board: () => "black" });
    const session = useOverlaySession();
    const lease = session.tryAcquire("blurBase", true)!;
    const ok = await ensureBlurBaseCore(deps, lease);
    expect(ok).toBe(true);
    expect(deps.capture).not.toHaveBeenCalled();
    expect(deps.setBlurBaseColor).toHaveBeenCalledWith("#000000");
    lease.release();
  });

  it("截屏后、解码前会话失效：不提交底图、不弹 toast、不恢复 UI", async () => {
    const session = useOverlaySession();
    const deps = makeBlurDeps({
      capture: vi.fn(async () => {
        session.invalidate();
        return "c2NyZWVu";
      }),
    });
    const lease = session.tryAcquire("blurBase", true)!;
    const ok = await ensureBlurBaseCore(deps, lease);
    expect(ok).toBe(false);
    expect(deps.decode).not.toHaveBeenCalled();
    expect(deps.setBlurBase).not.toHaveBeenCalled();
    expect(deps.showToast).not.toHaveBeenCalled();
    expect(deps.showToolbar.value).toBe(false);
  });

  it("截屏失败且租约有效：弹 captureFailed 并恢复 UI", async () => {
    const deps = makeBlurDeps({
      capture: vi.fn(async () => {
        throw new Error("rejected");
      }),
    });
    const session = useOverlaySession();
    const lease = session.tryAcquire("blurBase", true)!;
    const ok = await ensureBlurBaseCore(deps, lease);
    expect(ok).toBe(false);
    expect(deps.showToast).toHaveBeenCalledWith("action.captureFailed");
    expect(deps.showToolbar.value).toBe(true);
    lease.release();
  });
});
