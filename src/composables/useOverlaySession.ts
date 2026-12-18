import { computed, ref } from "vue";

/** 截屏类操作的输入锁租约：谁加锁谁解锁，旧 finally 不可能释放别人后来加的锁 */
export interface OperationLease {
  readonly kind: string;
  /** 获取租约时的会话代际：invalidate 后所有旧租约立即过期 */
  readonly epoch: number;
  /** 仍持有且会话未失效 */
  isCurrent(): boolean;
  /** 幂等释放 */
  release(): void;
}

/**
 * 会话边界与输入锁所有权（审查 A02/A04）：
 *
 * - epoch（会话代际）：resetModes / hidden / clear-drawing / exitAnnotation /
 *   dispose 时递增。在途异步操作持有获取时的 epoch，任何 await 之后先
 *   isCurrent() 再提交——清屏/退出/新会话之后恢复执行的旧流程不得再写
 *   任何状态（此前只有 dispatch revision 一层，组件级截屏流程没有防护）。
 * - 输入锁：uiLocked 由"活跃租约集合"派生（computed）。此前多处
 *   try/finally 手工 set(false)，迟到 finally 会覆盖新操作刚加的锁；
 *   租约语义下释放永远只作用于自己的租约。
 * - 互斥锁：exclusive=true 时同 kind 同时只允许一个租约
 *  （export/copy 共用 "export"，替代原 exportInFlight 布尔）。
 */
export function useOverlaySession() {
  const epochRef = ref(0);
  const activeKinds = ref(new Set<string>());

  const uiLocked = computed(() => activeKinds.value.size > 0);

  /** 会话失效：递增 epoch 并释放全部租约（uiLocked 立即复位） */
  function invalidate() {
    epochRef.value += 1;
    if (activeKinds.value.size > 0) {
      activeKinds.value = new Set();
    }
  }

  function tryAcquire(kind: string, exclusive = false): OperationLease | null {
    if (exclusive && activeKinds.value.has(kind)) return null;
    activeKinds.value.add(kind);
    const epoch = epochRef.value;
    let released = false;
    return {
      kind,
      epoch,
      isCurrent: () =>
        !released && epoch === epochRef.value && activeKinds.value.has(kind),
      release: () => {
        released = true;
        activeKinds.value.delete(kind);
      },
    };
  }

  return {
    uiLocked,
    invalidate,
    tryAcquire,
    epoch: () => epochRef.value,
  };
}

export type OverlaySession = ReturnType<typeof useOverlaySession>;
