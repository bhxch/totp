/**
 * 桌面宿主跨上下文同步租约（版本化同步 Task 9）：Rust 进程级 key→owner 登记表。
 * desktop 的 main/mini 多 WebView 共享同一进程与本地存储，版本化同步按源互斥由 Rust
 * 命令 acquire_sync_lease/release_sync_lease 保证（跨窗口；进程退出/崩溃自动释放）。
 * 每次 acquire 生成随机 owner，release 仅能移除自己持有的租约（非持有者/重复释放无效）；
 * invoke 返回 false 或抛错均按「拿不到租约」返回 null（调用方回退旧路径，K-05），
 * release 失败吞掉并记日志，不向同步主流程抛错（K-06）。
 */
import type { SyncLease, SyncLeaseHandle } from '@totp/core'
import { invoke as tauriInvoke } from '@tauri-apps/api/core'

/** 最小 invoke 签名（测试可注入假实现；生产默认走 @tauri-apps/api/core） */
export type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

const LEASE_KEY_PREFIX = 'totp-sync:'

/** 每次 acquire 的持有者标识：优先 crypto.randomUUID，宿主缺失时回落时间戳+随机段 */
function newOwner(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `lease-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  )
}

const defaultInvoke: TauriInvoke = (cmd, args) => tauriInvoke(cmd, args)

export function createTauriSyncLease(invoke: TauriInvoke = defaultInvoke): SyncLease {
  return {
    async acquire(key: string): Promise<SyncLeaseHandle | null> {
      const owner = newOwner()
      let acquired: unknown
      try {
        acquired = await invoke('acquire_sync_lease', { key: LEASE_KEY_PREFIX + key, owner })
      } catch (e) {
        console.warn('[sync-lease] acquire_sync_lease 失败，回退旧同步路径', e)
        return null
      }
      if (acquired !== true) return null

      let released = false
      return {
        release: async () => {
          if (released) return
          released = true
          try {
            await invoke('release_sync_lease', { key: LEASE_KEY_PREFIX + key, owner })
          } catch (e) {
            console.warn('[sync-lease] release_sync_lease 失败（锁随持有者/进程回收）', e)
          }
        },
      }
    },
  }
}
