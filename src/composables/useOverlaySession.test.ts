import { describe, expect, it } from "vitest";
import { useOverlaySession } from "./useOverlaySession";

describe("useOverlaySession 会话与租约", () => {
  it("租约期间 uiLocked 为真，release 后复位且幂等", () => {
    const s = useOverlaySession();
    const lease = s.tryAcquire("zoomCapture");
    expect(lease).not.toBeNull();
    expect(s.uiLocked.value).toBe(true);
    lease!.release();
    expect(s.uiLocked.value).toBe(false);
    lease!.release();
    expect(s.uiLocked.value).toBe(false);
  });

  it("多种类租约叠加：全部释放才解锁", () => {
    const s = useOverlaySession();
    const a = s.tryAcquire("transition")!;
    const b = s.tryAcquire("zoomCapture")!;
    expect(s.uiLocked.value).toBe(true);
    a.release();
    expect(s.uiLocked.value).toBe(true);
    b.release();
    expect(s.uiLocked.value).toBe(false);
  });

  it("exclusive 租约互斥：同 kind 第二次获取返回 null", () => {
    const s = useOverlaySession();
    const a = s.tryAcquire("export", true)!;
    expect(s.tryAcquire("export", true)).toBeNull();
    a.release();
    expect(s.tryAcquire("export", true)).not.toBeNull();
  });

  it("invalidate 递增 epoch：旧租约 isCurrent 为假、锁立即复位、释放不影响新会话", () => {
    const s = useOverlaySession();
    const lease = s.tryAcquire("blurBase", true)!;
    const epoch0 = s.epoch();
    s.invalidate();
    expect(s.epoch()).toBe(epoch0 + 1);
    expect(lease.isCurrent()).toBe(false);
    expect(s.uiLocked.value).toBe(false);
    lease.release();
    expect(s.uiLocked.value).toBe(false);
    const fresh = s.tryAcquire("blurBase", true)!;
    expect(fresh.isCurrent()).toBe(true);
    fresh.release();
  });
});
