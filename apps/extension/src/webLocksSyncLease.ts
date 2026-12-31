/**
 * 扩展宿主跨上下文同步租约（版本化同步 Task 9）：基于 Web Locks API。
 * 扩展同源上下文（后台、popup/options 页面）共享同一 Web Locks 命名空间；以
 * `ifAvailable: true` 非阻塞请求 `totp-sync:<key>`——拿不到立即返回 null（不排队，
 * 避免双上下文等待或双写），拿到的回调通过 held promise 持有锁直至 release() 解决
 * 该 promise，并等待 request 完成（锁真正释放）后 release 才 resolve。
 * Web Locks 不可用（缺省解析/显式 null）或请求失败（拒绝/同步抛错）返回 null，
 * 由调用方回退旧同步路径（K-05）。
 */
import type { SyncLease, SyncLeaseHandle } from '@totp/core'

const LOCK_PREFIX = 'totp-sync:'

/** 缺省锁管理器：navigator.locks（node/jsdom 等无 Web Locks 环境返回 null） */
function defaultLockManager(): Pick<LockManager, 'request'> | null {
  if (typeof navigator === 'undefined') return null
  const locks = (navigator as Navigator & { locks?: Partial<Pick<LockManager, 'request'>> }).locks
  if (!locks || typeof locks.request !== 'function') return null
  return locks as Pick<LockManager, 'request'>
}

/** 宿主探测：当前环境是否具备 Web Locks API（与 acquire 缺省锁管理器同源判定）。宿主工厂据此决定
 *  makeSyncLease 返回租约还是 null（null → 版本化同步不 eligible，回退旧同步路径）。 */
export function webLocksAvailable(): boolean {
  return defaultLockManager() !== null
}

export function createWebLocksSyncLease(
  locks?: LockManager | Pick<LockManager, 'request'> | null,
): SyncLease {
  const resolveManager = (): Pick<LockManager, 'request'> | null =>
    locks === undefined ? defaultLockManager() : locks
  /** 最近一次 acquire 是否因后端不可用/request 失败（区别于 lock===null 被占用的 busy）：
   *  runner 在 acquire 返回 null 后以 isAvailable() 区分回退旧路径 vs busy 跳过；下次 acquire 重置。 */
  let backendFailed = false

  return {
    isAvailable(): boolean {
      return resolveManager() !== null && !backendFailed
    },
    async acquire(key: string): Promise<SyncLeaseHandle | null> {
      backendFailed = false
      const manager = resolveManager()
      if (!manager) {
        backendFailed = true
        return null
      }

      let releasePromise: Promise<void> | null = null
      let requestDone: Promise<void> = Promise.resolve()
      let releaseHold!: () => void
      const hold = new Promise<void>((resolve) => {
        releaseHold = resolve
      })

      // 回调拿到锁时以句柄解决；request 拒绝/同步抛错时以 null 解决（先到者生效）
      let settled = false
      return await new Promise<SyncLeaseHandle | null>((resolveAcquire) => {
        const settle = (handle: SyncLeaseHandle | null) => {
          if (settled) return
          settled = true
          resolveAcquire(handle)
        }
        try {
          const request = manager.request(LOCK_PREFIX + key, { ifAvailable: true }, (lock) => {
            if (lock === null) {
              settle(null)
              return undefined
            }
            const handle: SyncLeaseHandle = {
              release: () => {
                // 并发重复调用返回同一个释放 promise：后来的调用等待首次释放真正完成，
                // 避免先解决的调用方在锁尚未释放时就重获失败
                releasePromise ??= (async () => {
                  releaseHold()
                  await requestDone
                })()
                return releasePromise
              },
            }
            settle(handle)
            return hold
          })
          // request 返回的 promise 在回调 promise 完成后才 settle：挂拒绝处理防未处理拒绝，
          // 并让 release 可以 await 它确认锁已真正释放
          requestDone = Promise.resolve(request).then(
            () => undefined,
            () => {
              backendFailed = true
              settle(null)
            },
          )
        } catch {
          backendFailed = true
          settle(null)
        }
      })
    },
  }
}
