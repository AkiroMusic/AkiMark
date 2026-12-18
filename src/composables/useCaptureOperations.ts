import type { Ref } from "vue";
import type { DrawAction } from "./drawingTypes";
import type { OperationLease } from "./useOverlaySession";

/**
 * 统一的截屏类操作核心（审查 A02）：马赛克底图与导出合成共享同一套
 * 会话纪律——操作开始前冻结输入（快照/租约），每个 await 边界
 * （截屏 IPC、图片解码）之后检查 isCurrent；过期时静默放弃：
 * 不恢复 UI、不提交状态、不产生 Blob/保存/剪贴板副作用。
 * UI 恢复只在租约仍有效时执行——过期会话的新事件已接管 UI，
 * 迟到 finally 不得覆盖（此前无条件恢复是本轮审查确认的状态污染源）。
 */

/** 导出渲染快照：await 前冻结的不可变输入 */
export interface RenderSnapshot {
  /** 冻结的已提交动作序列（不再随会话/history 变化） */
  actions: DrawAction[];
  /** 快照时刻的板书模式：white/black 用纯色底跳过截屏 */
  board: "none" | "white" | "black";
  cssWidth: number;
  cssHeight: number;
  /** 导出缩放（devicePixelRatio 与画布预算共同决定，冻结防中途变化） */
  scale: number;
}

/** 等一帧让 DOM 隐藏生效（测试可注入同步实现） */
export type WaitFrame = () => Promise<void>;

export const rafWaitFrame: WaitFrame = () =>
  new Promise((r) => requestAnimationFrame(() => r()));

interface UiSnapshot {
  showToolbar: Ref<boolean>;
  spotlight: Ref<boolean>;
  textEditing: Ref<unknown>;
}

/** 保存/恢复截屏期间临时隐藏的 UI（工具栏/聚光灯/文字框） */
function saveUi(ui: UiSnapshot) {
  return {
    toolbar: ui.showToolbar.value,
    spotlight: ui.spotlight.value,
    text: ui.textEditing.value,
  };
}

function restoreUi(ui: UiSnapshot, saved: ReturnType<typeof saveUi>) {
  ui.showToolbar.value = saved.toolbar;
  ui.spotlight.value = saved.spotlight;
  ui.textEditing.value = saved.text;
}

function hideUi(ui: UiSnapshot) {
  ui.showToolbar.value = false;
  ui.spotlight.value = false;
  ui.textEditing.value = null;
}

export interface EnsureBlurBaseDeps extends UiSnapshot {
  /** 快照时刻的板书模式（黑板模式用纯色底，不截屏） */
  board: () => "none" | "white" | "black";
  /** 提交在途笔画（renderTo 只渲染已提交 history） */
  commitActiveStroke: () => void;
  /** 提交未完成的文字输入（不再静默丢弃，审查 A02/A04） */
  commitText: () => void;
  /** 提交屏幕截屏底图（draw 路径） */
  setBlurBase: (img: CanvasImageSource) => void;
  /** 提交板书纯色底（黑板模式不截屏，避免暴露屏幕内容） */
  setBlurBaseColor: (color: string) => void;
  showToast: (text: string) => void;
  t: (key: string) => string;
  capture: () => Promise<string>;
  decode: (base64: string) => Promise<HTMLImageElement>;
  waitFrame: WaitFrame;
}

/**
 * 马赛克底图就绪流程。返回 true = 底图已就绪（含黑板纯色路径）；
 * false = 失败或会话过期（过期不弹 toast）。
 */
export async function ensureBlurBaseCore(
  deps: EnsureBlurBaseDeps,
  lease: OperationLease,
): Promise<boolean> {
  deps.commitActiveStroke();
  deps.commitText();

  // 黑板模式：不截屏，直接以板书纯色做马赛克底，避免马赛克暴露屏幕内容
  const board = deps.board();
  if (board !== "none") {
    deps.setBlurBaseColor(board === "white" ? "#ffffff" : "#000000");
    return true;
  }

  const saved = saveUi(deps);
  hideUi(deps);
  try {
    await deps.waitFrame();
    const base64 = await deps.capture();
    // 会话过期（清屏/退出/新会话）：丢弃截屏结果，不提交底图、不弹提示
    if (!lease.isCurrent()) return false;
    const img = await deps.decode(base64);
    if (!lease.isCurrent()) return false;
    deps.setBlurBase(img);
    deps.showToast(deps.t("action.blurReady"));
    return true;
  } catch (err) {
    console.warn("[akimark] ensure_blur_base capture_screen failed", err);
    // 失败提示仅当前租约有效时弹：过期会话的错误属于已被接管的状态
    if (lease.isCurrent()) {
      deps.showToast(deps.t("action.captureFailed"));
    }
    return false;
  } finally {
    if (lease.isCurrent()) {
      restoreUi(deps, saved);
    }
  }
}

export interface ExportDeps extends UiSnapshot {
  /** 冻结导出输入（动作序列/板书/尺寸/缩放） */
  snapshot: () => RenderSnapshot;
  /** 把冻结动作渲染到透明层（橡皮只擦标注，不打穿底图，审查 A11） */
  renderSnapshot: (
    target: HTMLCanvasElement,
    snapshot: RenderSnapshot,
    baseImg: HTMLImageElement | null,
  ) => void;
  /** 板书底色（none 时为 null） */
  boardColor: () => string | null;
  commitText: () => void;
  createCanvas: (width: number, height: number) => HTMLCanvasElement;
  capture: () => Promise<string>;
  decode: (base64: string) => Promise<HTMLImageElement>;
  waitFrame: WaitFrame;
}

/** 会话过期的内部信号：调用方按 lease.isCurrent() 判定是否提示 */
const STALE = Symbol("stale-export");

/**
 * 合成"底图 + 已提交标注"为导出画布（导出保存与剪贴板复制共用）。
 * 过期（会话切换）时抛出 STALE：调用方在 catch 中按 lease.isCurrent()
 * 区分真实失败与会话过期（过期静默）。
 */
export async function composeExportCanvasCore(
  deps: ExportDeps,
  lease: OperationLease,
): Promise<HTMLCanvasElement> {
  // await 前冻结全部输入：截屏/解码期间的 history 变化不进入本次导出
  const saved = saveUi(deps);
  try {
    // 先提交在途文字再冻结快照（收官审查 FE-3）：与 ensureBlurBaseCore 的
    // "先提交后截屏"顺序一致——复制/导出前打开的输入框文字必须进入导出图
    deps.commitText();
    const snapshot = deps.snapshot();

    const composite = deps.createCanvas(
      Math.floor(snapshot.cssWidth * snapshot.scale),
      Math.floor(snapshot.cssHeight * snapshot.scale),
    );
    const ctx = composite.getContext("2d");
    if (!ctx) throw new Error("no 2d context");

    let baseImg: HTMLImageElement | null = null;
    if (snapshot.board !== "none") {
      // 板书模式：纯色底跳过截屏（省去窗口隐藏/恢复的闪烁）
      const color = deps.boardColor();
      ctx.fillStyle = color ?? "#ffffff";
      ctx.fillRect(0, 0, composite.width, composite.height);
    } else {
      // 1. 临时隐藏 UI 并请后端截取屏幕底图
      hideUi(deps);
      await deps.waitFrame();
      const base64 = await deps.capture();
      if (!lease.isCurrent()) throw STALE;
      const img = await deps.decode(base64);
      if (!lease.isCurrent()) throw STALE;
      baseImg = img;
      ctx.drawImage(img, 0, 0, composite.width, composite.height);
    }

    // 2. 标注画到独立透明层再合成：橡皮 destination-out 只擦标注层，
    //    底图像素保持完整（此前直接对含底图的合成层擦除会打穿桌面）
    const drawLayer = deps.createCanvas(composite.width, composite.height);
    deps.renderSnapshot(drawLayer, snapshot, baseImg);
    ctx.drawImage(drawLayer, 0, 0);
    return composite;
  } finally {
    if (lease.isCurrent()) {
      restoreUi(deps, saved);
    }
  }
}

/** 判定错误是否为会话过期信号（调用方据此静默处理） */
export function isStaleExportError(err: unknown): boolean {
  return err === STALE;
}
