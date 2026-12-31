// Web Locks 宿主租约（Task 9；spec K-01..K-06 宿主层）：假 LockManager 模拟同源跨上下文互斥，
// 不依赖真实浏览器 Web Locks。假实现对齐规范语义：ifAvailable 下冲突回调收到 null；锁在回调
// 返回的 promise 完成时释放；request 返回的 promise 在释放后完成。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWebLocksSyncLease } from '../src/webLocksSyncLease'

type LockCallback = (lock: unknown) => unknown
interface RequestRecord {
  name: string
  options: { ifAvailable?: boolean }
}

class FakeLockManager {
  readonly held = new Set<string>()
  readonly requests: RequestRecord[] = []
  completed = 0
  rejectNext: Error | null = null
  throwNext: Error | null = null
  rejectAfterCallback: Error | null = null
  busyInvocations = 0

  constructor(private readonly completionDelayMs = 0) {}

  request(
    name: string,
    optionsOrCb: { ifAvailable?: boolean } | LockCallback,
    maybeCb?: LockCallback,
  ): Promise<unknown> {
    const hasOptions = typeof optionsOrCb !== 'function'
    const options = hasOptions ? optionsOrCb : {}
    const cb = (hasOptions ? maybeCb : optionsOrCb) as LockCallback
    this.requests.push({ name, options })

    if (this.throwNext) {
      const err = this.throwNext
      this.throwNext = null
      throw err
    }
    if (this.rejectNext) {
      const err = this.rejectNext
      this.rejectNext = null
      return Promise.reject(err)
    }
    if (options.ifAvailable && this.held.has(name)) {
      this.busyInvocations += 1
      return Promise.resolve().then(() => cb(null))
    }

    this.held.add(name)
    // 规范要求获锁回调异步执行（先登记持有再微任务回调）；同步抛错转化为 request 拒绝
    const callbackDone = Promise.resolve().then(() => cb({ name }))
    const finish = async (value: unknown) => {
      if (this.completionDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.completionDelayMs))
      }
      this.held.delete(name)
      this.completed += 1
      return value
    }
    const completion = callbackDone.then(finish, (e: unknown) => {
      this.held.delete(name)
      throw e
    })

    if (this.rejectAfterCallback) {
      const err = this.rejectAfterCallback
      this.rejectAfterCallback = null
      return completion.then(() => Promise.reject(err))
    }
    return completion
  }
}

function asLockManager(fake: FakeLockManager): LockManager {
  return fake as unknown as LockManager
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createWebLocksSyncLease（宿主跨上下文 Web Locks 租约）', () => {
  it('K-01/K-02 同 key 第二次 acquire 返回 null（ifAvailable 不排队）；释放后可重获', async () => {
    const fake = new FakeLockManager()
    const lease = createWebLocksSyncLease(asLockManager(fake))

    const first = await lease.acquire('src-1')
    expect(first).not.toBeNull()
    expect(fake.requests[0]).toEqual({ name: 'totp-sync:src-1', options: { ifAvailable: true } })
    expect(fake.held.has('totp-sync:src-1')).toBe(true)

    // 第二上下文同源请求：回调收到 null → acquire 返回 null，且不排队等待第一上下文释放
    const second = await lease.acquire('src-1')
    expect(second).toBeNull()
    expect(fake.busyInvocations).toBe(1)
    expect(fake.held.has('totp-sync:src-1')).toBe(true)

    await first!.release()
    expect(fake.held.has('totp-sync:src-1')).toBe(false)
    expect(fake.completed).toBe(1)

    const again = await lease.acquire('src-1')
    expect(again).not.toBeNull()
    await again!.release()
    expect(fake.completed).toBe(2)
  })

  it('K-04 不同 key 可并发持有互不阻塞；释放其一不影响另一', async () => {
    const fake = new FakeLockManager()
    const lease = createWebLocksSyncLease(asLockManager(fake))

    const [a, b] = await Promise.all([lease.acquire('src-a'), lease.acquire('src-b')])
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect([...fake.held].sort()).toEqual(['totp-sync:src-a', 'totp-sync:src-b'])

    await a!.release()
    expect(fake.held.has('totp-sync:src-a')).toBe(false)
    expect(fake.held.has('totp-sync:src-b')).toBe(true)

    await b!.release()
    expect(fake.held.size).toBe(0)
  })

  it('K-06 release 幂等（重复调用不重复完成）且等待锁回调/请求完成后才 resolve', async () => {
    const fake = new FakeLockManager(5)
    const lease = createWebLocksSyncLease(asLockManager(fake))
    const handle = await lease.acquire('src-idem')
    expect(handle).not.toBeNull()

    await Promise.all([handle!.release(), handle!.release()])
    // fake 的完成回调延迟 5ms：release 若未等待 request 完成，此处 completed 仍为 0
    expect(fake.completed).toBe(1)
    expect(fake.held.size).toBe(0)

    // 并发释放（第二个调用在首个未完成时发起）都等到释放真正完成后才 resolve：立即重获成功
    const again = await lease.acquire('src-idem')
    expect(again).not.toBeNull()
    const pending = [again!.release(), again!.release()]
    await Promise.all(pending)
    expect(fake.completed).toBe(2)
    const reacquired = await lease.acquire('src-idem')
    expect(reacquired).not.toBeNull()
    await reacquired!.release()
    expect(fake.completed).toBe(3)

    await handle!.release()
    expect(fake.completed).toBe(3)
  })

  it('K-05 租约不可用：显式 null / navigator.locks 缺失或畸形 / request 拒绝或同步抛错 → acquire 返回 null', async () => {
    expect(await createWebLocksSyncLease(null).acquire('src-1')).toBeNull()

    vi.stubGlobal('navigator', undefined)
    expect(await createWebLocksSyncLease().acquire('src-1')).toBeNull()

    vi.stubGlobal('navigator', {})
    expect(await createWebLocksSyncLease().acquire('src-1')).toBeNull()

    vi.stubGlobal('navigator', { locks: {} })
    expect(await createWebLocksSyncLease().acquire('src-1')).toBeNull()

    const rejecting = new FakeLockManager()
    rejecting.rejectNext = new Error('request rejected')
    expect(await createWebLocksSyncLease(asLockManager(rejecting)).acquire('src-1')).toBeNull()
    expect(rejecting.held.size).toBe(0)

    const throwing = new FakeLockManager()
    throwing.throwNext = new Error('request threw')
    expect(await createWebLocksSyncLease(asLockManager(throwing)).acquire('src-1')).toBeNull()
  })

  it('缺省参数懒解析 navigator.locks；request 在回调获得锁后拒绝时仍保留句柄且释放安全', async () => {
    const fake = new FakeLockManager()
    vi.stubGlobal('navigator', { locks: asLockManager(fake) })
    const lease = createWebLocksSyncLease()
    const handle = await lease.acquire('src-default')
    expect(handle).not.toBeNull()
    await handle!.release()
    expect(fake.held.size).toBe(0)

    const lateReject = new FakeLockManager()
    lateReject.rejectAfterCallback = new Error('late request failure')
    const lateLease = createWebLocksSyncLease(asLockManager(lateReject))
    const lateHandle = await lateLease.acquire('src-late')
    expect(lateHandle).not.toBeNull()
    await expect(lateHandle!.release()).resolves.toBeUndefined()
    expect(lateReject.held.size).toBe(0)
  })
})
