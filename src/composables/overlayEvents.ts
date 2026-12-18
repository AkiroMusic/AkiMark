/** 与 src-tauri/src/overlay.rs 对应的事件/状态类型（serde camelCase） */

export type OverlayBackendMode = "hidden" | "drawing" | "penetration";

/** 后端真实状态快照：转换命令返回值与模式事件载荷共用 */
export interface OverlayStatus {
  mode: OverlayBackendMode;
  boardActive: boolean;
  /** 单调递增：每次后端模式/板书提交 +1，前端据此丢弃迟到的旧事件/旧响应 */
  revision: number;
  /** 从 Hidden 激活时 +1，标识"新会话"边界 */
  sessionId: number;
}

/** overlay-mode-changed 事件载荷 */
export interface OverlayModeEvent {
  kind: "drawing" | "drawing-return" | "penetration" | "hidden";
  status: OverlayStatus;
}
