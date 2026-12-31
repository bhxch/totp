// 桌面 Tauri 进程级租约宿主封装（Task 9；spec K-01..K-06 宿主层）：假 invoke 模拟 Rust
// acquire_sync_lease/release_sync_lease 的 key→owner 登记表语义，无需真实 Tauri 运行时。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTauriSyncLease, type TauriInvoke } from '../src/tauriSyncLease'

interface InvokeCall {
  cmd: string
  args?: Record<string, unknown>
}

function createFakeHost() {
  const leases = new Map<string, string>()
  const calls: InvokeCall[] = []
  const invoke: TauriInvoke = async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'acquire_sync_lease') {
      const key = String(args?.['key'] ?? '')
      const owner = String(args?.['owner'] ?? '')
      if (!key || !owner) throw new Error('key/owner 不能为空')
      if (leases.has(key)) return false
      leases.set(key, owner)
      return true
    }
    if (cmd === 'release_sync_lease') {
      const key = String(args?.['key'] ?? '')
      const owner = String(args?.['owner'] ?? '')
      if (!key || !owner) throw new Error('key/owner 不能为空')
      if (leases.get(key) === owner) leases.delete(key)
      return null
    }
    throw new Error(`unexpected invoke: ${cmd}`)
  }
  return { leases, calls, invoke }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createTauriSyncLease（桌面进程级互斥租约）', () => {
  it('同 key 第二次 acquire 返回 null；不同 key 可并行持有；释放后可重获（K-01/K-02/K-04）', async () => {
    const host = createFakeHost()
    const lease = createTauriSyncLease(host.invoke)

    const first = await lease.acquire('src-1')
    expect(first).not.toBeNull()
    expect(host.calls[0]).toEqual({
      cmd: 'acquire_sync_lease',
      args: { key: 'totp-sync:src-1', owner: expect.stringMatching(UUID_RE) },
    })
    const owner1 = String(host.calls[0]!.args!['owner'])

    const second = await lease.acquire('src-1')
    expect(second).toBeNull()
    expect(host.calls[1]!.cmd).toBe('acquire_sync_lease')
    expect(host.calls[1]!.args!['key']).toBe('totp-sync:src-1')
    // 每次 acquire 生成不同随机 owner（非持有者无法误释放他人租约）
    expect(host.calls[1]!.args!['owner']).not.toBe(owner1)
    expect(host.leases.size).toBe(1)

    const other = await lease.acquire('src-2')
    expect(other).not.toBeNull()
    expect(host.leases.size).toBe(2)

    await first!.release()
    expect(host.calls.at(-1)).toEqual({
      cmd: 'release_sync_lease',
      args: { key: 'totp-sync:src-1', owner: owner1 },
    })
    expect(host.leases.has('totp-sync:src-1')).toBe(false)
    expect(host.leases.has('totp-sync:src-2')).toBe(true)

    const again = await lease.acquire('src-1')
    expect(again).not.toBeNull()
    await again!.release()
    await other!.release()
    expect(host.leases.size).toBe(0)
  })

  it('release 幂等：重复调用只 invoke 一次；并发释放返回同一 promise 且立即重获成功（K-06）', async () => {
    const host = createFakeHost()
    const inner = host.invoke
    let holdNextRelease = true
    let releaseGate: (() => void) | null = null
    const invoke: TauriInvoke = async (cmd, args) => {
      if (cmd === 'release_sync_lease' && holdNextRelease) {
        holdNextRelease = false
        await new Promise<void>((resolve) => {
          releaseGate = resolve
        })
      }
      return inner(cmd, args)
    }
    const lease = createTauriSyncLease(invoke)
    const handle = await lease.acquire('src-1')
    expect(handle).not.toBeNull()

    const first = handle!.release()
    const second = handle!.release()
    expect(second).toBe(first)
    expect(releaseGate).not.toBeNull()
    releaseGate!()
    await Promise.all([first, second])
    expect(host.leases.has('totp-sync:src-1')).toBe(false)

    // 并发释放完成后立即重获成功；随后重复释放只 invoke 一次
    const again = await lease.acquire('src-1')
    expect(again).not.toBeNull()
    await again!.release()
    await again!.release()
    await again!.release()
    const releaseCalls = host.calls.filter((c) => c.cmd === 'release_sync_lease')
    expect(releaseCalls).toHaveLength(2)
  })

  it('acquire invoke 返回 false/非 true/抛错 → null（不抛）；抛错时尽力释放本次 owner', async () => {
    const falseInvoke = vi.fn<TauriInvoke>().mockResolvedValue(false)
    expect(await createTauriSyncLease(falseInvoke).acquire('src-1')).toBeNull()
    expect(falseInvoke).toHaveBeenCalledTimes(1)

    const weirdInvoke = vi.fn<TauriInvoke>().mockResolvedValue(undefined)
    expect(await createTauriSyncLease(weirdInvoke).acquire('src-1')).toBeNull()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rejectCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = []
    const rejectInvoke = vi.fn<TauriInvoke>(async (cmd, args) => {
      rejectCalls.push({ cmd, args })
      throw new Error('ipc down')
    })
    expect(await createTauriSyncLease(rejectInvoke).acquire('src-1')).toBeNull()
    expect(rejectCalls.map((c) => c.cmd)).toEqual(['acquire_sync_lease', 'release_sync_lease'])
    expect(rejectCalls[0]!.args).toEqual({
      key: 'totp-sync:src-1',
      owner: expect.stringMatching(UUID_RE),
    })
    // 尽力释放使用同一 key/owner；释放也失败被吞掉，不向调用方抛错
    expect(rejectCalls[1]!.args).toEqual(rejectCalls[0]!.args)
    expect(warn).toHaveBeenCalled()
  })

  it('release invoke 失败被吞掉并记录日志，不向调用方抛错', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invoke = vi.fn<TauriInvoke>(async (cmd) => {
      if (cmd === 'acquire_sync_lease') return true
      throw new Error('release failed')
    })
    const lease = createTauriSyncLease(invoke)
    const handle = await lease.acquire('src-1')
    expect(handle).not.toBeNull()
    await expect(handle!.release()).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('release_sync_lease', {
      key: 'totp-sync:src-1',
      owner: expect.any(String),
    })
    expect(warn).toHaveBeenCalled()
    // 失败后重复释放仍幂等（不再 invoke）
    await handle!.release()
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('缺省 invoke（无 Tauri 运行时的 node 环境）安全失败：acquire 返回 null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const lease = createTauriSyncLease()
    expect(await lease.acquire('src-1')).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('owner 缺失 randomUUID 时回落时间戳+随机段（非空且唯一）', async () => {
    const real = globalThis.crypto
    vi.stubGlobal('crypto', {})
    try {
      const host = createFakeHost()
      const lease = createTauriSyncLease(host.invoke)
      const h1 = await lease.acquire('src-1')
      const h2 = await lease.acquire('src-2')
      expect(h1).not.toBeNull()
      expect(h2).not.toBeNull()
      const owners = host.calls
        .filter((c) => c.cmd === 'acquire_sync_lease')
        .map((c) => String(c.args?.['owner']))
      expect(owners[0]).toMatch(/^lease-/)
      expect(owners[0]).not.toBe(owners[1])
      await h1!.release()
      await h2!.release()
    } finally {
      vi.stubGlobal('crypto', real)
    }
  })
})
