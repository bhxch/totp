// packages/core/test/versionedSync/helpers/syncFixture.ts
// Task 7 双/N 实例隔离夹具：独立 MemoryStorage + vault + 状态 + 租约 + 伪时钟/PRNG，共享 Mock WebDAV（真实 HTTP）。
import { MockWebdav, type MockWebdavOptions } from './mockWebdav'
import { loadRevisionGraph, type RevisionGraphView } from './revisionGraph'
import { createMemoryStorage } from '../../../src/storage/memory'
import type { StorageAdapter } from '../../../src/storage/adapter'
import { VAULT_KEY } from '../../../src/storage/vaultStore'
import { createVault } from '../../../src/vault'
import type { Vault } from '../../../src/model'
import type { WebdavCred } from '../../../src/cloud/backend'
import { resolveSyncRoot } from '../../../src/cloud/syncStore'
import { createWebdavSyncStore } from '../../../src/cloud/syncStores/webdavSyncStore'
import { canonicalJson } from '../../../src/cloud/canonical'
import type { Seal } from '../../../src/cloud/syncState'
import type { KdfProfile } from '../../../src/crypto/kdfProfile'
import { runVersionedSync, type VersionedSyncResult, type VersionedSyncSourceOpts } from '../../../src/sync/versioned/engine'
import { MemorySyncLease } from '../../../src/sync/versioned/lease'
import {
  loadVersionedSyncState,
  saveVersionedSyncState,
} from '../../../src/sync/versioned/stateStore'
import { canonicalMeta, stripVaultRev } from '../../../src/sync/versioned/stamps'
import type { SyncLease, SyncStore, VersionedSyncState } from '../../../src/sync/versioned/types'

export interface FakeClock {
  now(): number
  advance(ms: number): void
  set(value: number): void
}

export function createFakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start
  return {
    now: () => current,
    advance: (ms: number) => { current += ms },
    set: (value: number) => { current = value },
  }
}

export function createSeededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 固定种子 PRNG 生成 UUID v4 形态的确定性修订 id（跨 peer 用不同 seed 保证唯一）。 */
export function createSeededIdGen(seed: number): () => string {
  const rand = createSeededRandom(seed)
  const byteHex = (): string => Math.floor(rand() * 256).toString(16).padStart(2, '0')
  return () => {
    const bytes = Array.from({ length: 16 }, byteHex)
    bytes[6] = ((Number.parseInt(bytes[6]!, 16) & 0x0f) | 0x40).toString(16).padStart(2, '0')
    bytes[8] = ((Number.parseInt(bytes[8]!, 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')
    return [
      bytes.slice(0, 4).join(''),
      bytes.slice(4, 6).join(''),
      bytes.slice(6, 8).join(''),
      bytes.slice(8, 10).join(''),
      bytes.slice(10, 16).join(''),
    ].join('-')
  }
}

export interface SyncPeerOptions {
  deviceId?: string
  username?: string
  password?: string
  profile?: KdfProfile
  sourceId?: string
  seed?: number
  clock?: FakeClock
  now?: () => number
  newId?: () => string
  lease?: SyncLease
  vault?: Vault
  /** applyVaultJson 落盘前的可选变换（模拟宿主写路径规范化/推进 rev 等）。 */
  vaultTransform?: (json: string) => string
  storage?: StorageAdapter
  /** 可选版本化状态 Seal（启用后版本化状态按源密封落盘，J-03/N-01）；缺省明文落盘。 */
  stateSeal?: Seal
}

export type SyncCallOverrides = Partial<VersionedSyncSourceOpts>

export interface SyncPeer {
  readonly name: string
  readonly deviceId: string
  readonly sourceId: string
  readonly storage: StorageAdapter
  readonly cred: WebdavCred
  readonly root: string
  readonly password: string
  readonly profile: KdfProfile
  lease: SyncLease
  store: SyncStore
  clock: FakeClock
  newId: () => string
  vaultTransform?: (json: string) => string
  readVaultJson(): Promise<string>
  writeVaultJson(json: string): Promise<void>
  readVault(): Promise<Vault>
  writeVault(vault: Vault): Promise<void>
  edit(fn: (vault: Vault) => Vault | void | Promise<Vault | void>): Promise<void>
  readState(): Promise<VersionedSyncState>
  writeState(state: VersionedSyncState): Promise<void>
  editState(fn: (state: VersionedSyncState) => VersionedSyncState | void | Promise<VersionedSyncState | void>): Promise<void>
  sync(overrides?: SyncCallOverrides): Promise<VersionedSyncResult>
  restart(): Promise<void>
  makeStore(): SyncStore
}

export interface SyncEnvOptions {
  password?: string
  profile?: KdfProfile
  sourceId?: string
  webdavPassword?: string
  objectPath?: string
  nowStart?: number
  serverOptions?: MockWebdavOptions
}

export interface SyncEnv {
  server: MockWebdav
  password: string
  profile: KdfProfile
  sourceId: string
  root: string
  peers: SyncPeer[]
  addPeer(name: string, opts?: SyncPeerOptions): SyncPeer
  getPeer(name: string): SyncPeer
  loadGraph(opts?: { password?: string; strict?: boolean }): Promise<RevisionGraphView>
  close(): Promise<void>
}

const WEBDAV_PASSWORD_DEFAULT = 'webdav-pass'

export async function createSyncEnv(opts: SyncEnvOptions = {}): Promise<SyncEnv> {
  const password = opts.password ?? '同步口令'
  const profile = opts.profile ?? 'fast'
  const sourceId = opts.sourceId ?? 'primary'
  const webdavPassword = opts.webdavPassword ?? WEBDAV_PASSWORD_DEFAULT
  const users: Record<string, string> = { ...(opts.serverOptions?.users ?? {}) }
  const server = new MockWebdav({
    ...(opts.serverOptions ?? {}),
    users: Object.keys(users).length > 0 ? users : {},
  })
  await server.start()
  const dummyCred: WebdavCred = {
    backend: 'webdav',
    serverUrl: server.url(),
    username: 'dummy',
    password: webdavPassword,
    objectPath: opts.objectPath,
  }
  const root = resolveSyncRoot(dummyCred)
  const peers: SyncPeer[] = []

  const addPeer = (name: string, peerOpts: SyncPeerOptions = {}): SyncPeer => {
    const username = peerOpts.username ?? name
    users[username] = webdavPassword
    server.setOptions({ users: { ...users } })
    const storage = peerOpts.storage ?? createMemoryStorage()
    const cred: WebdavCred = {
      backend: 'webdav',
      serverUrl: server.url(),
      username,
      password: webdavPassword,
      objectPath: opts.objectPath,
    }
    const deviceId = peerOpts.deviceId ?? `dev-${name}`
    const peerSourceId = peerOpts.sourceId ?? sourceId
    const peerPassword = peerOpts.password ?? password
    const peerProfile = peerOpts.profile ?? profile
    const seed = peerOpts.seed ?? (1000 + peers.length + 1) * 7919
    const clock = peerOpts.clock ?? createFakeClock(opts.nowStart)
    const newId = peerOpts.newId ?? createSeededIdGen(seed)
    const lease: SyncLease = peerOpts.lease ?? new MemorySyncLease()
    const makeStore = (): SyncStore => createWebdavSyncStore({ ...cred, serverUrl: server.url() })
    let store = makeStore()

    // 初始 vault 写入可能是异步适配器：记录 ready promise，所有 peer 操作前先 await，避免竞态。
    const ready: Promise<void> =
      peerOpts.vault !== undefined
        ? storage.set(VAULT_KEY, JSON.stringify(peerOpts.vault))
        : Promise.resolve()

    const peer: SyncPeer = {
      name,
      deviceId,
      sourceId: peerSourceId,
      storage,
      cred,
      root,
      password: peerPassword,
      profile: peerProfile,
      lease,
      get store() { return store },
      set store(next: SyncStore) { store = next },
      clock,
      newId,
      vaultTransform: peerOpts.vaultTransform,
      async readVaultJson() {
        await ready
        const raw = await storage.get(VAULT_KEY)
        return raw ?? JSON.stringify(createVault())
      },
      async writeVaultJson(json: string) {
        await ready
        await storage.set(VAULT_KEY, json)
      },
      async readVault() {
        return JSON.parse(await peer.readVaultJson()) as Vault
      },
      async writeVault(vault: Vault) {
        await ready
        await storage.set(VAULT_KEY, JSON.stringify(vault))
      },
      async edit(fn) {
        const vault = await peer.readVault()
        const next = (await fn(vault)) ?? vault
        await peer.writeVault(next)
      },
      async readState() {
        await ready
        return loadVersionedSyncState(storage, peerSourceId, peerOpts.stateSeal)
      },
      async writeState(state: VersionedSyncState) {
        await ready
        await saveVersionedSyncState(storage, peerSourceId, state, peerOpts.stateSeal)
      },
      async editState(fn) {
        const state = await peer.readState()
        const next = (await fn(state)) ?? state
        await peer.writeState(next)
      },
      async sync(overrides: SyncCallOverrides = {}) {
        await ready
        const sid = overrides.sourceId ?? peer.sourceId
        const defaults: VersionedSyncSourceOpts = {
          sourceId: sid,
          store: peer.store,
          lease: peer.lease,
          password: peer.password,
          profile: peer.profile,
          deviceId: peer.deviceId,
          now: peerOpts.now ?? (() => peer.clock.now()),
          newId: peer.newId,
          mode: 'apply',
          loadState: () => loadVersionedSyncState(storage, sid, peerOpts.stateSeal),
          saveState: (s) => saveVersionedSyncState(storage, sid, s, peerOpts.stateSeal),
          loadVaultJson: async () => {
            const raw = await storage.get(VAULT_KEY)
            return raw ?? JSON.stringify(createVault())
          },
          applyVaultJson: async (json: string) => {
            const out = peer.vaultTransform ? peer.vaultTransform(json) : json
            await storage.set(VAULT_KEY, out)
          },
        }
        return runVersionedSync({ ...defaults, ...overrides })
      },
      async restart() {
        await ready
        store = makeStore()
      },
      makeStore,
    }
    peers.push(peer)
    return peer
  }

  const getPeer = (name: string): SyncPeer => {
    const found = peers.find((p) => p.name === name)
    if (!found) throw new Error(`peer 不存在：${name}`)
    return found
  }

  return {
    server,
    password,
    profile,
    sourceId,
    root,
    peers,
    addPeer,
    getPeer,
    async loadGraph(graphOpts = {}) {
      return loadRevisionGraph({
        server,
        root,
        password: graphOpts.password ?? password,
        strict: graphOpts.strict,
      })
    },
    async close() {
      await server.close()
    },
  }
}

/** 原始本地 vault 编辑（不自动记账）。意图账本（INV-1）由需要防丢改动 oracle 的调用方提供：
 *  fuzzDriver 在每次随机编辑时按字段粒度记录 `IntentLedgerOp`（helpers/invariants.ts）并传入
 *  `assertAllInvariants({ ledger })`；专项测试可自行构造 IntentLedgerOp[]。L1 套件的稳定观察点
 *  默认不带 ledger 调用（其他 INV-2..INV-12 仍全量校验）。 */
export async function edit(
  peer: SyncPeer,
  fn: (vault: Vault) => Vault | void | Promise<Vault | void>,
): Promise<void> {
  await peer.edit(fn)
}

export async function sync(peer: SyncPeer, overrides?: SyncCallOverrides): Promise<VersionedSyncResult> {
  return peer.sync(overrides)
}

export interface ConvergenceSnapshot {
  name: string
  vault: string
  meta: string
  head: string | null
}

export async function convergenceSnapshot(peer: SyncPeer): Promise<ConvergenceSnapshot> {
  const vault = await peer.readVault()
  const state = await peer.readState()
  return {
    name: peer.name,
    vault: canonicalJson(stripVaultRev(vault)),
    meta: canonicalMeta(state.workingMeta),
    head: state.localHead,
  }
}

/** 各实例规范化 vault（剔除 rev）与工作元数据（墓碑/冲突/stamps）完全一致。 */
export async function converged(peers: readonly SyncPeer[]): Promise<boolean> {
  if (peers.length <= 1) return true
  const snaps = await Promise.all(peers.map(convergenceSnapshot))
  return snaps.every((s) => s.vault === snaps[0]!.vault && s.meta === snaps[0]!.meta)
}

export async function assertConverged(peers: readonly SyncPeer[]): Promise<void> {
  if (await converged(peers)) return
  const snaps = await Promise.all(peers.map(convergenceSnapshot))
  throw new Error(`实例未收敛：\n${snaps.map((s) => `${s.name} head=${s.head}\n  vault=${s.vault}\n  meta=${s.meta}`).join('\n')}`)
}

/** 顺序同步全部实例直到一轮全部 in-sync；返回每轮结果。 */
export async function drain(
  peers: readonly SyncPeer[],
  maxRounds = 8,
): Promise<VersionedSyncResult[][]> {
  const rounds: VersionedSyncResult[][] = []
  for (let round = 0; round < maxRounds; round++) {
    const results: VersionedSyncResult[] = []
    for (const peer of peers) results.push(await peer.sync())
    rounds.push(results)
    if (results.every((r) => r.action === 'in-sync')) return rounds
  }
  const last = rounds.at(-1) ?? []
  throw new Error(`未在 ${maxRounds} 轮内收敛：${last.map((r) => r.action).join(',')}`)
}
