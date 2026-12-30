// packages/core/src/sync/versioned/lease.ts
// Task 7：按源独占租约 helper 与测试用进程内租约（spec §3 / §7.2）
import type { SyncLease, SyncLeaseHandle } from './types'

/**
 * 在租约内执行 fn：获取失败返回 { acquired: false }（不调用 fn）；成功时在 finally 中释放。
 * 释放异常不覆盖主流程返回值或原始异常（宿主租约实现各自吞掉/记录释放失败）。
 */
export async function withSyncLease<T>(
  lease: SyncLease,
  key: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const handle = await lease.acquire(key)
  if (handle === null) return { acquired: false }
  try {
    const value = await fn()
    return { acquired: true, value }
  } finally {
    try {
      await handle.release()
    } catch {
      // 释放失败不掩盖同步结果/原始异常
    }
  }
}

/** 进程内按键互斥租约（测试/单上下文用；跨上下文仍由宿主提供租约实现）。 */
export class MemorySyncLease implements SyncLease {
  private readonly held = new Set<string>()

  async acquire(key: string): Promise<SyncLeaseHandle | null> {
    if (this.held.has(key)) return null
    this.held.add(key)
    let released = false
    return {
      release: async () => {
        if (released) return
        released = true
        this.held.delete(key)
      },
    }
  }
}
