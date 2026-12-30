# 带版本云同步 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用不可变修订 DAG、每设备 ref、字段级三方合并和统一 `SyncStore` 适配器，替换 primary 云源上的单对象覆盖式同步，支持多端并发自动合并、墓碑、冲突记录与多 provider。

**Architecture:** `packages/core/src/sync/versioned/` 实现纯数据模型、合并、DAG 和同步引擎；`packages/core/src/cloud/syncStore.ts` 定义对象存储适配器并由 WebDAV/S3/Drive/OneDrive/Gist 实现；只有 primary + retention=overwrite + 白名单 provider + 宿主租约的源走 v2，replica 继续旧路径收敛复制。云上只有 `refs/<deviceId>.json` 与 `revisions/<id>.rev`，修订完整加密，先写修订后写 ref，不用 ETag/条件写/服务端锁。

**Tech Stack:** TypeScript ~6.0.3、Vitest 5、现有 AES-GCM/Argon2id envelope、WebDAV HTTP、S3 SigV4、Google Drive/OneDrive JSON API、GitHub Gist API；不新增运行时依赖。

**Spec:**
- 主设计：`docs/superpowers/specs/2026-12-30-versioned-sync-design.md`
- 独立测试设计（场景编号权威来源）：`docs/superpowers/specs/2026-12-30-versioned-sync-test-design.md`

## Global Constraints

- 所有 `revisions/*` 内容走现有 `createBackupEnvelope`/`openBackupEnvelope` 加密；云端不得出现 vault/冲突明文；`refs/<deviceId>.json` 只含 `{format,head,updatedAt}`。
- 同步协议禁止依赖 ETag、`If-Match`/`If-None-Match`、服务端锁、PROPFIND Depth infinity。
- 只有 `enabled && role==='primary' && retention.type==='overwrite'` 且 provider 通过契约测试/在白名单、宿主提供租约的源走 v2；replica、keep、白名单外 provider 一律保持旧路径，同轮不写 primary 的旧对象和新命名空间。
- 合并结果直接应用，不设预览/确认门；真冲突确定性选胜者并保留双方于 `ConflictRecord`；删除用墓碑；`HISTORY_WINDOW=64`；已解决冲突保留最新 100 条，未解决不裁剪。
- 每设备只覆盖写自己的 ref；修订 key 永不复用；先上传修订并回读校验，再写 ref；任何失败不得前移本地 `localHead`/丢用户改动。
- 同步核心不出现按 provider 分支；provider 差异只存在于 `SyncStore` 适配器。
- 提交使用 Conventional Commits；所有 P0 场景自动化，core 覆盖率门槛不得下降（lines ≥99.2%，branches ≥97.1%）。

## Review Focus

1. 双方并发改同一字段、输入顺序互换时：`ConflictRecord`（含 `sides`/`winner`/`id`）必须完全对称一致，胜者只由字段 stamp 决定。
2. 祖先缺失/降级合并时：没有墓碑的“缺失”不得推断为删除；有墓碑的删除不能被无依据的旧条目复活。
3. 修订已写但 ref 写失败、ref 指向缺失修订、读修订抛错：不得产生 ref→missing，不得覆盖本地未发布改动，重试后收敛。
4. list 最终一致/看不到自己的 ref/两端同时产生等价合并修订：不得制造无限合并提交，收敛后再次同步零写。
5. 只标记冲突已解决而不改字段值、pull-only 通道合并远端但不写云：都必须正确记账且不触发回声上传。

---

### Task 1: 版本化同步核心类型、stamp 与冲突身份

**Files:**
- Create: `packages/core/src/sync/versioned/types.ts`
- Create: `packages/core/src/sync/versioned/stamps.ts`
- Create: `packages/core/src/sync/versioned/keys.ts`
- Test: `packages/core/test/versionedSync/stamps.test.ts`
- Test: `packages/core/test/versionedSync/conflictRecord.test.ts`

**Interfaces:**
- Consumes: `Vault`, `OtpEntry`, `Tag` from `../../model`; `canonicalJson`, `sha256Hex` from `../../cloud/canonical`.
- Produces:
```ts
// types.ts
export interface SyncStore {
  list(prefix: string): Promise<string[]>
  get(key: string): Promise<Uint8Array | null>
  put(key: string, data: Uint8Array): Promise<void>
  delete(key: string): Promise<void>
}
export interface SyncLeaseHandle { release(): Promise<void> }
export interface SyncLease { acquire(key: string): Promise<SyncLeaseHandle | null> }
export interface Stamp { logicalTime: number; deviceId: string }
export type TargetKind = 'entry' | 'tag'
export const ENTRY_SEMANTIC_FIELDS = ['type','issuer','label','secret','algorithm','digits','period','counter','note','icon','matchRules','tagIds','pinned','pin'] as const
export type EntrySemanticField = (typeof ENTRY_SEMANTIC_FIELDS)[number]
export type EntryStampField = EntrySemanticField | 'order' | 'createdAt' | 'updatedAt'
export interface Tombstone { kind: TargetKind; id: string; stamp: Stamp }
export interface ConflictSide { value: unknown; stamp: Stamp } // null 表示字段/条目/标签不存在
export interface ConflictRecord {
  id: string; kind: TargetKind; targetId: string; field: string
  base: unknown
  sides: [ConflictSide, ConflictSide] // 按 compareStamp 升序，保证参数交换对称
  winner: 0 | 1
  resolved: boolean
  resolvedStamp: Stamp | null
}
export interface StampTable {
  entries: Record<string, { present: Stamp; fields: Partial<Record<EntryStampField, Stamp>> }>
  tags: Record<string, { present: Stamp; name: Stamp }>
}
export interface SyncMetaState { tombstones: Tombstone[]; conflicts: ConflictRecord[]; stamps: StampTable }
export interface SyncSnapshot extends SyncMetaState { vault: Vault }
export interface RevisionDoc extends SyncSnapshot {
  format: 1; id: string; parents: string[]; deviceId: string
  generation: number; logicalTime: number; createdAt: number
}
export interface VersionedSyncState {
  format: 1; localHead: string | null; headDoc: RevisionDoc | null
  workingMeta: SyncMetaState; legacyImportedHash: string | null; pendingPublish: boolean
}
```
```ts
// stamps.ts
export function compareStamp(a: Stamp, b: Stamp): number // logicalTime 升序，再 deviceId 字典序升序
export function maxStamp(a: Stamp | null | undefined, b: Stamp | null | undefined): Stamp | null
export function sortTombstones(list: readonly Tombstone[]): Tombstone[]
export function canonicalMeta(meta: SyncMetaState): string
export function emptyMeta(): SyncMetaState
export function snapshotFromVault(vault: Vault, stamp: Stamp): SyncSnapshot
export function stripVaultRev(vault: Vault): Vault
export function normalizeSnapshot(s: SyncSnapshot, fallback: Stamp): SyncSnapshot
```
```ts
// keys.ts
export const REF_PREFIX = 'refs/'
export const REV_PREFIX = 'revisions/'
export function refKey(deviceId: string): string
export function revisionKey(id: string): string
export function refDeviceOf(key: string): string | null
```
- `makeConflictId(kind, targetId, field, sideStamps: readonly [Stamp, Stamp]): Promise<string>` lives in `stamps.ts`; hash `canonicalJson({kind,targetId,field,sides: sorted by compareStamp})`.

- [ ] **Step 1: Write failing tests** `stamps.test.ts` / `conflictRecord.test.ts`
  - `compareStamp` orders by `(logicalTime, deviceId)`; `maxStamp` handles null.
  - `snapshotFromVault` stamps every present entry field (`ENTRY_SEMANTIC_FIELDS` + `order/createdAt/updatedAt`) and tag `name` with one stamp; `stripVaultRev` removes top-level `rev`.
  - `canonicalMeta` is invariant to tombstone array order and object key order.
  - `makeConflictId` returns identical id for swapped side stamps and different ids for different field/target/stamp pairs.
  - `refKey('d1')==='refs/d1.json'`; `refDeviceOf('refs/d1.json')==='d1'`; non-ref keys return null; invalid device/key with `/` or `..` rejected.

- [ ] **Step 2: Run tests, expect failure** — `pnpm --filter @totp/core exec vitest run test/versionedSync/stamps.test.ts test/versionedSync/conflictRecord.test.ts`.

- [ ] **Step 3: Implement types/stamps/keys** with strict runtime-safe defaults and no mutation of inputs.

- [ ] **Step 4: Verify pass + typecheck** — `pnpm --filter @totp/core exec vitest run test/versionedSync/stamps.test.ts test/versionedSync/conflictRecord.test.ts` and `pnpm --filter @totp/core typecheck`.

- [ ] **Step 5: Commit** — `git add packages/core/src/sync/versioned packages/core/test/versionedSync && git commit -m "feat(core): 增加版本化同步核心类型与冲突身份"`

---

### Task 2: 纯函数字段级三方合并 `mergeState`

**Files:**
- Create: `packages/core/src/sync/versioned/mergeState.ts`
- Test: `packages/core/test/versionedSync/mergeState.test.ts`

**Interfaces:**
- Consumes: Task 1 types/helpers; `canonicalJson`.
- Produces:
```ts
export interface MergeStateResult { snapshot: SyncSnapshot; createdConflicts: ConflictRecord[] }
export function mergeState(base: SyncSnapshot | null, a: SyncSnapshot, b: SyncSnapshot): MergeStateResult
export function docToSnapshot(doc: RevisionDoc): SyncSnapshot
```
Rules（权威见主设计 §7.3、测试设计 A-01..A-11）:
- Entry identity `uuid`; tag identity `id`; semantic entry fields from `ENTRY_SEMANTIC_FIELDS`.
- Compare semantic values canonically; ignore `rev`. `order/createdAt/updatedAt`/`vault.updatedAt` never create conflicts: pick by field stamp (max stamp) or deterministic merge (`updatedAt=max`, `createdAt=min`, vault updatedAt=max); re-sort entries by `order` then `uuid`.
- Both change same semantic field differently → `ConflictRecord` with `base=base value or null`, `sides` sorted by field stamp ascending, `winner` index of higher `(logicalTime, deviceId)`, winner value written, winner stamp inherited. `tagIds` is a set 3-way merge; add/remove same element = conflict, add survives; result field stamp = max side stamp.
- Delete/modify: preserve modified entry + `field='present'` conflict; delete/delete keeps tombstone; delete vs unchanged deletes; base null uses tombstone only to judge deletion, absent without tombstone is not deletion.
- Conflicts merge by id union: `resolved` OR, `resolvedStamp` max; drop duplicate identical records; keep unresolved all, keep newest 100 resolved by `(resolvedStamp,id)`.
- Output deterministic for swapped arguments: `ConflictRecord.sides` sorted; vault entries/tags sorted; tombstones sorted; stamps/conflicts canonical.

- [ ] **Step 1: Write failing tests** covering A-01..A-11 and INV-8/INV-9: field table for all semantic fields; disjoint-field auto-merge with no conflict; same-field conflict winner independent of wall clock and parameter order; `tagIds` 4 cases; delete/modify/delete-delete/delete-unchanged; base-null degraded; system fields no conflict; symmetry (`mergeState(b,a)` canonical equal to `mergeState(a,b)`); idempotence `mergeState(x, x, x)`; conflict resolution OR and 100 cap.
- [ ] **Step 2: Run failing** — same vitest command for `mergeState.test.ts`.
- [ ] **Step 3: Implement `mergeState`** as pure functions; helper `equalValue = canonicalJson(x)===canonicalJson(y)`; never mutate input objects.
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 实现版本化同步字段级三方合并`.

---

### Task 3: 本地提交、脏判定与冲突解决纯函数

**Files:**
- Create: `packages/core/src/sync/versioned/localCommit.ts`
- Create: `packages/core/src/sync/versioned/conflictResolution.ts`
- Test: `packages/core/test/versionedSync/localCommit.test.ts`
- Test: `packages/core/test/versionedSync/conflictResolution.test.ts`

**Interfaces:**
- Consumes: Task 1/2 types and `mergeState`.
- Produces:
```ts
export function docMeta(doc: RevisionDoc): SyncMetaState
export function isDirty(headDoc: RevisionDoc | null, workingMeta: SyncMetaState, vault: Vault): boolean
export function buildLocalDoc(opts: {
  id: string; createdAt: number; deviceId: string
  headDoc: RevisionDoc | null; workingMeta: SyncMetaState; vault: Vault
}): RevisionDoc
export function resolveConflict(
  vault: Vault, meta: SyncMetaState, conflictId: string, pick: 0 | 1, stamp: Stamp, now: number,
): { vault: Vault; meta: SyncMetaState }
```
- `buildLocalDoc`: parent `[headDoc.id]` or `[]`; `generation/logicalTime = head ? head+1 : 1`; diff working vault vs `headDoc.vault`:
  - disappeared entries/tags → add tombstone with commit stamp; re-appeared ids remove tombstone and stamp `present` + all fields;
  - changed fields (`ENTRY_SEMANTIC_FIELDS` + `order/createdAt/updatedAt`, tag `name`) → overwrite field stamp with commit stamp; unchanged keep old stamps;
  - `updatedAt`/`createdAt` system fields for new entries stamped commit; vault `updatedAt` preserved from working vault; strip `rev`.
  - conflicts from `workingMeta` preserved (including `resolved` changes).
- `isDirty`: false for `headDoc===null` and empty vault/no meta; otherwise true if canonical stripped vault differs OR `canonicalMeta(workingMeta) !== canonicalMeta(docMeta(headDoc))`.
- `resolveConflict`: find record; set `resolved=true`, `resolvedStamp=stamp`; apply chosen side: `field==='present'` or `value===null` removes entry/tag, else sets field (string key) on entry/tag; update field/present stamp to `stamp`; set entry/vault `updatedAt=now` (tag no timestamp); return new immutable objects. Throws `合并冲突记录不存在` if id absent.

- [ ] **Step 1: Write failing tests** (B-01..B-08, I-01..I-08, J-01/J-02):
  - empty/new vault dirty matrix; system-field-only `rev` change not dirty; only `resolved` metadata change dirty; `buildLocalDoc` stamps only changed fields and adds tombstones; deletion then recreation removes tombstone; local doc from null on non-empty vault root generation 1; resolve pick side updates field, only-resolved-no-value-change still dirty; delete conflict pick absent removes entry; missing id throws.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement** using `canonicalJson(stripVaultRev(...))` and immutable copies.
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 实现本地修订构建与冲突解决纯函数`.

---

### Task 4: RevisionDoc / Ref 编解码与本地状态密封存储

**Files:**
- Create: `packages/core/src/sync/versioned/revisionDoc.ts`
- Create: `packages/core/src/sync/versioned/stateStore.ts`
- Test: `packages/core/test/versionedSync/revisionDoc.test.ts`
- Test: `packages/core/test/versionedSync/stateStore.test.ts`

**Interfaces:**
- Consumes: Task 1 types; `createBackupEnvelope`, `openBackupEnvelope`, `KdfProfile` from `../../backup/envelope`; `validateVaultObject` from `../../storage/vaultStore`; `Seal`, `StorageAdapter`; `normalizeSnapshot` helper from `stamps.ts` (add: fills missing stamps from fallback `{logicalTime,deviceId}`).
- Produces:
```ts
export interface RefDoc { format: 1; head: string; updatedAt: number }
export async function encodeRevisionDoc(doc: RevisionDoc, password: string, profile: KdfProfile): Promise<Uint8Array>
export async function decodeRevisionDoc(bytes: Uint8Array, password: string, expectedId?: string): Promise<RevisionDoc>
export function validateRevisionDoc(x: unknown, expectedId?: string): asserts x is RevisionDoc
export function parseRef(bytes: Uint8Array): RefDoc | null
export function serializeRef(head: string, updatedAt: number): Uint8Array
export const VERSIONED_SYNC_STATE_KEY = 'cloudSyncStateV2'
export function emptyVersionedSyncState(): VersionedSyncState
export async function loadVersionedSyncState(adapter: StorageAdapter, sourceId: string, seal?: Seal): Promise<VersionedSyncState>
export async function saveVersionedSyncState(adapter: StorageAdapter, sourceId: string, state: VersionedSyncState, seal?: Seal): Promise<void>
```
- `validateRevisionDoc`: reject non-object, `format!==1`, invalid id/parents (must be sorted unique non-empty strings, no self-parent), negative/non-integer counters, invalid vault via `validateVaultObject`, malformed stamps/tombstones/conflicts; expectedId mismatch throws. `decodeRevisionDoc` JSON-parses opened plaintext, validates, normalizes missing stamps with doc stamp (migration compatibility), sorts tombstones/conflicts. Wrong password/corrupt JSON throws Chinese errors (reuse envelope errors where applicable).
- `parseRef` returns null for malformed/non-object/wrong format/empty head; never throws. `serializeRef` writes canonical JSON bytes.
- state store stores all sources in one sealed JSON map keyed by source id under `cloudSyncStateV2`; malformed/decrypt failure returns empty state for that source (no throw); other sources preserved on save; `pendingPublish` default false on load of old shape.

- [ ] **Step 1: Write failing tests**: roundtrip encode/decode with `fast` profile; wrong password/corrupt ciphertext/expectedId mismatch/invalid vault/parents unsorted rejected; missing stamps normalized to doc stamp; ref parse invalid shapes return null; state load/save per source isolation, seal called, malformed fallback empty, old missing `pendingPublish` defaults false.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement** reusing existing envelope functions; no new crypto.
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 实现修订与引用编解码及同步状态存储`.

---

### Task 5: DAG、merge base 与历史清理选择

**Files:**
- Create: `packages/core/src/sync/versioned/dag.ts`
- Create: `packages/core/src/sync/versioned/gc.ts`
- Test: `packages/core/test/versionedSync/dag.test.ts`
- Test: `packages/core/test/versionedSync/gc.test.ts`

**Interfaces:**
- Consumes: Task 1/2 (`SyncSnapshot`, `mergeState`, `docToSnapshot` helper add to `mergeState.ts`: `export function docToSnapshot(doc: RevisionDoc): SyncSnapshot`).
- Produces:
```ts
export class RevisionGraph {
  constructor(docs?: Iterable<RevisionDoc>)
  add(doc: RevisionDoc): void
  get(id: string): RevisionDoc | undefined
  ancestors(id: string): Set<string> // includes id when known
  isAncestor(a: string, b: string): boolean // reflexive true for equal known ids
  lowestCommonAncestors(a: string, b: string): string[] // sorted; [] when none
  reachableFrom(ids: Iterable<string>): Set<string>
}
export function synthesizeBaseSnapshot(graph: RevisionGraph, lcaIds: readonly string[]): SyncSnapshot | null
export function selectGarbageRevisions(graph: RevisionGraph, refHeads: readonly string[], historyWindow: number): string[]
```
- `lowestCommonAncestors`: common ancestors excluding any that is ancestor of another common ancestor; stops traversal at missing parents (truncated history) instead of throwing.
- `synthesizeBaseSnapshot`: 0 → null; 1 → snapshot; >1 → sort lca ids and fold `mergeState(null, acc, next).snapshot`.
- `selectGarbageRevisions`: keep every node reachable from any head with path depth ≤ `historyWindow` (head depth 0; follow parents up to window edges), also all heads; return sorted ids in graph not kept (missing nodes ignored).

- [ ] **Step 1: Write failing tests** (A-12, G-01..G-11, P-02 selection):
  - linear ancestry/reflexive/unknown; simple LCA; criss-cross multiple LCAs sorted; truncated parent stops safely; synthesize single/multiple; cycle-free assumptions; GC keeps heads+window, deletes old unreferenced/orphan, deterministic sorted, window 0 keeps only heads.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement** iterative/BFS graph walks; guard missing parents; no recursion overflow.
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 实现修订 DAG 与历史清理选择`.

---

### Task 6: `SyncStore` 抽象、WebDAV 适配器、Mock WebDAV 与契约测试

**Files:**
- Create: `packages/core/src/cloud/syncStore.ts`
- Create: `packages/core/src/cloud/syncStores/webdavSyncStore.ts`
- Create: `packages/core/test/versionedSync/helpers/mockWebdav.ts`
- Create: `packages/core/test/versionedSync/storeContract.ts`
- Test: `packages/core/test/versionedSync/webdavStore.test.ts`
- Create: `scripts/mock-webdav.ts`
- Modify: `package.json` (script `mock:webdav`, no new deps)

**Interfaces:**
- Consumes: Task 1 `SyncStore`; existing `cloudFetch`, `ensureHttpOk`, `CloudHttpError` from `backend.ts`; `resolveObjectPath` from `targetPath.ts`; `WebdavCred`.
- Produces:
```ts
// cloud/syncStore.ts
export type SyncStoreProvider = 'webdav' | 's3' | 'gdrive' | 'onedrive' | 'gist'
export function resolveSyncRoot(cred: CloudCred): string // resolveObjectPath(cred) + '.sync'
export function createSyncStore(cred: CloudCred): SyncStore // switch per provider; throws unsupported provider
export function isVersionedSyncProvider(id: SyncStoreProvider): boolean // whitelist updated only when contract tests pass
export function createWebdavSyncStore(cred: WebdavCred): SyncStore
```
- `SyncStore` keys relative to `syncRoot`; WebDAV maps to `<syncRoot>/<key>` with Basic auth and existing proxy behavior. `list(prefix)` recursively PROPFIND Depth 1 from `syncRoot`, parses 207 href+resourcetype without Depth infinity, returns relative keys starting with prefix sorted; missing root/prefix returns `[]`; `put` MKCOL parents segment-by-segment (405 ok), PUT, read back via GET and byte-compare; `get` 404/409 → null; `delete` 404 → success, other non-2xx throws via `ensureHttpOk`. Never sends conditional headers. Use `cloudFetch('WebDAV', ...)`.
- Mock WebDAV implements test design §3.1/§3.2 minimum: Node `http` ephemeral port, Basic auth, GET/PUT/DELETE/MKCOL/PROPFIND Depth 0/1 (+reject infinity), HEAD/OPTIONS, 207 XML with configurable namespace/href encoding, no ETag default, conditional-header log/reject, in-memory tree, fault rules/barriers/list delay, request log, admin seed/read/corrupt/snapshot/restore, `start()/close()/port()/url()`. Standalone script `scripts/mock-webdav.ts` can be run via `node --experimental-strip-types scripts/mock-webdav.ts [--port N]` and logs requests.

- [ ] **Step 1: Write failing tests** O-01..O-07 and mock self-tests:
  - contract suite run against WebDAV store + Mock server: byte roundtrip, nested keys, prefix list, delete idempotent, concurrent distinct key puts both survive, overwrite same key, no If-Match/If-None-Match in logs, works without ETag and with Depth infinity rejected.
  - XML variants (prefix, percent-encoded href, trailing slash), MKCOL 405 tolerated, GET 409 → null, delayed list visibility, injected 500/afterCommit failure, barrier ordering.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement Mock server, contract suite and WebDAV adapter; add factory with only WebDAV enabled initially (others throw `同步适配器尚未实现` and are excluded from whitelist).**
- [ ] **Step 4: Verify** — `pnpm --filter @totp/core exec vitest run test/versionedSync/webdavStore.test.ts`; smoke start/stop standalone script.
- [ ] **Step 5: Commit** — `feat(core): 增加统一 SyncStore 与 WebDAV 适配器及 Mock WebDAV`.

---

### Task 7: 同步引擎主路径（apply）

**Files:**
- Create: `packages/core/src/sync/versioned/engine.ts`
- Create: `packages/core/src/sync/versioned/lease.ts`
- Create: `packages/core/test/versionedSync/helpers/syncFixture.ts`
- Create: `packages/core/test/versionedSync/helpers/revisionGraph.ts`
- Test: `packages/core/test/versionedSync/engineBasic.test.ts`
- Test: `packages/core/test/versionedSync/mergeTwoDevice.test.ts`
- Test: `packages/core/test/versionedSync/multiDevice.test.ts`
- Test: `packages/core/test/versionedSync/concurrency.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6; `loadDeviceId` style id supplied by caller; `contentHashVault` optional for tests.
- Produces:
```ts
// lease.ts
export async function withSyncLease<T>(
  lease: SyncLease, key: string, fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }>
export class MemorySyncLease implements SyncLease { acquire(key): Promise<SyncLeaseHandle | null> }
```
```ts
// engine.ts
export interface VersionedLegacyReader { load(): Promise<{ vaultJson: string; hash: string } | null> }
export interface VersionedSyncSourceOpts {
  sourceId: string
  store: SyncStore
  lease: SyncLease
  password: string
  profile?: KdfProfile
  deviceId: string
  now?: () => number
  newId?: () => string
  historyWindow?: number
  mode?: 'apply' | 'pull'
  loadState(): Promise<VersionedSyncState>
  saveState(state: VersionedSyncState): Promise<void>
  loadVaultJson(): Promise<string>
  applyVaultJson(json: string): Promise<void>
  legacy?: VersionedLegacyReader
}
export type VersionedSyncResult =
  | { action: 'busy' }
  | { action: 'in-sync' | 'uploaded' | 'downloaded' | 'merged'; state: VersionedSyncState; conflicts: ConflictRecord[]; applied: boolean; newRevisionId?: string }
export async function runVersionedSync(opts: VersionedSyncSourceOpts): Promise<VersionedSyncResult>
```
- Engine flow (apply mode): acquire lease around load state/vault→work→apply/save; if busy return `{action:'busy'}` zero IO beyond lease. Load state/vault; dirty → `buildLocalDoc` with new id/deviceId/time/generation, `encodeRevisionDoc`, `put` revision, `get` readback byte equality, put own ref, update state. List refs, parse valid refs, BFS fetch missing revisions from remote heads, ignore invalid refs, corrupt revision/口令错 throws before any further write. Ancestors via `RevisionGraph`; no unmerged remote & clean → in-sync zero write. Single descendant remote head + local clean (vault equals headDoc vault, not pending) → fast-forward apply remote vault, state head=remote, save, update own ref (apply mode). Otherwise merge remote heads in sorted id order with `mergeState` + `synthesizeBaseSnapshot`; if result snapshot canonical equals an existing head snapshot (vault+meta) adopt min-id equal head without new revision; else create merge doc parents `sorted unique [localHead, ...remoteHeads]`, upload revision/ref. Apply vault only after successful upload when result changed; `applyVaultJson` failure must not save new state. `conflicts` returned = unresolved conflicts from resulting state. Update `workingMeta` equal new head meta; `localHead/headDoc`; save state; return `applied` based on canonical vault change.
- `syncFixture.ts`: isolated peer with `MemoryStorageAdapter` (or existing memory adapter), vault storage, state store, `MemorySyncLease`, fake now/newId PRNG, restart support; shared Mock WebDAV server + WebDAV store; helper `sync(peer)`, `edit(peer, fn)`, `converged(peers)`.
- `revisionGraph.ts`: decrypt all `revisions/*.rev` on server, verify filename id, expose nodes/refs/ancestors/orphans.

- [ ] **Step 1: Write failing tests** covering B-01..B-08, C-01..C-13, D-01..D-07, E-01..E-06, E-08, G-08/G-09, INV-3/4/5 basic:
  - single peer first sync creates root revision+ref; second sync zero writes.
  - two peers add different entries both orders converge; same entry different fields merge no conflict; same field conflict same winner/record; delete/modify; delete propagation; tags; 3 peers different sync orders; simultaneous `Promise.all` sync with barriers no overwrite; equivalent merge commits dedupe to min head; refs graph integrity; corrupt revision error zero further writes; wrong password zero write.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement lease helper + engine + fixture + graph helper incrementally; export new modules from `packages/core/src/index.ts` (`types`, `stamps`, `mergeState`, `localCommit`, `conflictResolution`, `revisionDoc`, `stateStore`, `dag`, `gc`, `engine`, `lease`, `syncStore`).**
- [ ] **Step 4: Verify** targeted suites + `pnpm --filter @totp/core typecheck`.
- [ ] **Step 5: Commit** — `feat(core): 实现版本化同步引擎主路径`.

---

### Task 8: 引擎故障恢复、pull 模式、旧格式导入与清理

**Files:**
- Modify: `packages/core/src/sync/versioned/engine.ts`
- Test: `packages/core/test/versionedSync/failureRecovery.test.ts`
- Test: `packages/core/test/versionedSync/tombstone.test.ts`
- Test: `packages/core/test/versionedSync/security.test.ts`
- Test: `packages/core/test/versionedSync/migration.test.ts`
- Test: `packages/core/test/versionedSync/cleanup.test.ts`

**Interfaces:**
- Consumes: Task 7 engine/fixture; `openBackupEnvelope` for legacy v2/v3 old object payload.
- Produces: no new public names beyond engine opts; `legacy` reader contract above; `pendingPublish` semantics; internal `gc` called after successful apply-mode publish when `historyWindow` provided; `mode:'pull'`.

Behavior to add:
- Crash/failure points: revision put 500 after commit, readback mismatch, ref put failure after revision success, local state save failure after apply, apply failure, list delay/hidden ref, ref→missing revision ignored, duplicate/reordered requests idempotent, timeout/network failure, 404/409 list treated empty, cleanup never deletes ref heads/window/current.
- `mode:'pull'`: zero `put`/`delete` calls. Clean + single descendant remote head → apply fast-forward (no ref write); dirty/merge → compute merged snapshot locally as a new local doc (parent localHead, new id), apply vault, save state with `localHead/new headDoc` and `pendingPublish=true`. Next apply-mode run uploads that pending revision and ref before normal reconciliation, then clears flag. If pull fails lease → busy.
- Legacy import (`legacy.load()`): called inside lease before reading refs; if hash equals `legacyImportedHash` skip. If legacy vault exists and state has no head: if local vault empty adopt legacy as initial state; else create root snapshot merging local and legacy via `mergeState(null, snapshot(local), snapshot(legacy))`. If state has head: create synthetic root `RevisionDoc` with unique id/deviceId `legacy-import`, parents `[]`, legacy vault all stamped with its stamp, add as remote head to merge. Never write/delete legacy object; update `legacyImportedHash` after successful processing and persist state.
- Tombstones under missing ancestors / downgraded merge: H-01..H-07; if base unavailable (`synthesizeBaseSnapshot` null) mergeState null rules, no resurrection.
- Security: cloud bytes no plaintext sentinels; wrong password/corrupt revision zero cloud writes and local state unchanged; invalid ref ignored and not deleted; invalid JSON ref ignored.
- GC: after apply-mode success, list revisions, decode all reachable/listed as needed, compute `selectGarbageRevisions(graph, refHeads, historyWindow)`, delete only selected; if own ref not visible in list skip cleanup round; idempotent zero deletes second run; test P-02.

- [ ] **Step 1: Write failing tests** mapped to F-01..F-16, H-01..H-07, M-01..M-07 (engine-level; app migration wiring is Task 14), N-01..N-07, P-02.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement failure-safe ordering, pull mode/pending publish, legacy import, security zero-write guards, GC.**
- [ ] **Step 4: Verify all Task 7/8 suites + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 完善版本化同步故障恢复、迁移与清理`.

---

### Task 9: 宿主跨上下文租约实现

**Files:**
- Create: `apps/extension/src/webLocksSyncLease.ts`
- Create: `apps/extension/test/webLocksSyncLease.test.ts`
- Modify: `apps/desktop/src-tauri/src/lib.rs` (add `acquire_sync_lease`/`release_sync_lease` commands with process-global `Mutex<HashSet<String>>` or map)
- Create: `apps/desktop/src/tauriSyncLease.ts`
- Test: `apps/desktop/test/tauriSyncLease.test.ts`
- Modify: `packages/core/src/index.ts` export lease API (already Task 7/8)

**Interfaces:**
- Consumes: `SyncLease`, `SyncLeaseHandle` from core.
- Produces:
```ts
// extension
export function createWebLocksSyncLease(locks?: LockManager): SyncLease // uses navigator.locks.request(name,{ifAvailable:true}); release() releases via stored callback
// desktop
export function createTauriSyncLease(invoke?: TauriInvoke): SyncLease // acquire invokes 'acquire_sync_lease' {key}, returns handle release invokes 'release_sync_lease' {owner}
```
- Extension: keys prefixed `totp-sync:<sourceId>`; if Web Locks unavailable return `{acquire: async()=>null}` (host falls back old path).
- Desktop: Rust owns exclusivity across webviews; unknown/duplicate release safe; lock auto-released on process death. TS handles invoke failure as null and release failure swallowed after logging.
- Test fakes without real browser; plus Rust unit tests for lease commands if existing test pattern.

- [ ] **Step 1: Write failing tests** K-01..K-06 relevant host unit layers: same key second acquire null; different keys both acquire; release allows reacquire; unavailable API returns null; desktop invoke args/errors.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement extension lease, Rust commands, desktop wrapper.**
- [ ] **Step 4: Verify extension/desktop tests + cargo check/test for Rust crate.**
- [ ] **Step 5: Commit** — `feat(sync): 增加扩展与桌面跨上下文同步租约`.

---

### Task 10: S3 `SyncStore` 适配器

**Files:**
- Create: `packages/core/src/cloud/syncStores/s3SyncStore.ts`
- Modify: `packages/core/src/cloud/syncStore.ts` (enable s3 only after tests)
- Modify: `packages/core/src/cloud/s3.ts` (export signing/URL helpers if needed)
- Test: `packages/core/test/versionedSync/s3Store.test.ts`

**Interfaces:**
- Consumes: `SyncStore`, `resolveSyncRoot`, existing SigV4 helpers (`awsUriEncode`, `sigV4...`) and `cloudFetch`, `S3Cred`; existing S3 test fake patterns in `cloudS3.test.ts`.
- Produces: `export function createS3SyncStore(cred: S3Cred): SyncStore`; `createSyncStore` dispatches s3.
- `list(prefix)` → ListObjectsV2 with `prefix=<syncRoot>/<prefix>`, pagination token until `IsTruncated=false`, strip syncRoot to relative keys; `get` 404 null; `put` PUT bytes; `delete` DELETE (404 success). Preserve endpoint/forcePathStyle/sessionToken/prefix/proxy behavior and SigV4; no conditional headers.

- [ ] **Step 1: Write failing contract tests** O-01..O-05/O-08/O-12/O-13 using fetch fake: >page-size pagination, special chars, concurrency distinct keys, 404 semantics, signed request shape.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement adapter + whitelist s3; update factory tests.**
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 增加 S3 版本化同步存储适配器`.

---

### Task 11: Google Drive / OneDrive `SyncStore` 适配器

**Files:**
- Create: `packages/core/src/cloud/syncStores/gdriveSyncStore.ts`
- Create: `packages/core/src/cloud/syncStores/onedriveSyncStore.ts`
- Modify: `packages/core/src/cloud/syncStore.ts` (enable gdrive/onedrive)
- Test: `packages/core/test/versionedSync/gdriveStore.test.ts`
- Test: `packages/core/test/versionedSync/onedriveStore.test.ts`

**Interfaces:**
- Consumes: `SyncStore`, `GDriveCred`, `OneDriveCred`, `createAuthFetch` from `oauthRefresh.ts`, `cloudFetch/ensureHttpOk`; existing provider tests as patterns.
- Produces:
```ts
export function createGDriveSyncStore(cred: GDriveCred, opts?: { onCredChange?: (cred: GDriveCred) => void }): SyncStore
export function createOneDriveSyncStore(cred: OneDriveCred): SyncStore
```
- Common logical key→folder tree under parent of `objectPath` sync root folder. Drive: ensure folder path with parent query constrained by `name + mimeType='application/vnd.google-apps.folder' + parent + trashed=false`, concurrency retry if duplicate created; list recursive children per folder with `nextPageToken`; get/put media via files API; delete file; 404→null; preserve OAuth refresh. OneDrive: path-based item URLs under `root:/<syncRoot>/<key>:/content` or children pagination; put creates parent folders via MKCOL-equivalent; list recursive children with `@odata.nextLink`; delete 404 success. No ETag/If-Match.

- [ ] **Step 1: Write failing tests** O-09/O-10/O-12/O-13 with fake HTTP APIs: nested key mapping, pagination, concurrent shared parent folder create keeps both keys, name collisions with user files avoided by folder/mime, 404→null, auth header and OAuth refresh regression, delete semantics.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement both adapters, enable whitelist entries.**
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 增加 Google Drive 与 OneDrive 版本化同步适配器`.

---

### Task 12: GitHub Gist `SyncStore` 适配器

**Files:**
- Create: `packages/core/src/cloud/syncStores/gistSyncStore.ts`
- Modify: `packages/core/src/cloud/syncStore.ts` (enable gist)
- Test: `packages/core/test/versionedSync/gistStore.test.ts`

**Interfaces:**
- Consumes: `SyncStore`, `GistCred`, `cloudFetch/ensureHttpOk`; existing `gist.ts` API shape.
- Produces: `export function createGistSyncStore(cred: GistCred): SyncStore`.
- Key encoding: `totp-sync__<base64url(utf8(syncRoot + '/' + key))>` (no `/`, unique/reversible, within GitHub filename limits); list GET gist, filter prefix, decode keys; get file content, if response `truncated:true` throw `同步对象过大：GitHub Gist 返回截断内容`; put PATCH `{files:{[name]:{content}}}` only target file; delete PATCH `{[name]: null}`; 404 get null, delete missing success; never writes other files.

- [ ] **Step 1: Write failing tests** O-11/O-12/O-13: special key roundtrip/no collision/long key, two clients put distinct keys preserve both, delete sets null and list skips, truncated throws, 404 null, PATCH body only target file.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement adapter + enable gist whitelist.**
- [ ] **Step 4: Verify + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 增加 GitHub Gist 版本化同步适配器`.

---

### Task 13: 多源 core 接线（replica 收敛复用 + v2 primary 编排）

**Files:**
- Modify: `packages/core/src/cloud/multiTarget.ts`
- Create: `packages/core/src/sync/versioned/primaryMultiTarget.ts` (or add to multiTarget)
- Test: `packages/core/test/multiTarget.test.ts` (regression)
- Test: `packages/core/test/versionedSync/multiSource.test.ts`

**Interfaces:**
- Consumes: existing `syncMultipleTargets` logic; Task 7/8 `runVersionedSync`, `SyncStore`, `SyncLease`.
- Produces:
```ts
export async function syncReplicaTargets(opts: {
  replicas: MultiTargetInput[]
  vaultJson: string
  password: string
  profile?: KdfProfile
  deviceId: string
  mode?: 'apply' | 'preview'
  onConflictBackup?: (key: string, bytes: Uint8Array) => ConflictBackupResult
}): Promise<{
  results: TargetResult[]
  finalVaultJson: string
  adopted: boolean
  conflicts: EntryConflict[]
  states: Record<string, SourceSyncState>
}>
```
- Extract existing replica convergence loop from `syncMultipleTargets` into exported `syncReplicaTargets` without behavior change; `syncMultipleTargets` calls it after primary.
- Add `isVersionedPrimaryEligible(source, providerId, hasLease): boolean` exported helper: `enabled && role==='primary' && retention.type==='overwrite' && isVersionedSyncProvider(providerId) && hasLease`. `source.kind==='local'` false.
- Add testable orchestration helper:
```ts
export async function syncVersionedPrimaryAndReplicas(opts: {
  primary: { key: string; source: BackupSource; cred: CloudCred; backend: CloudBackend }
  replicas: MultiTargetInput[]
  vaultJson: string; password: string; deviceId: string; profile?: KdfProfile
  lease: SyncLease; now?: () => number; newId?: () => string
  loadVersionedState(id): Promise<VersionedSyncState>
  saveVersionedState(id, state): Promise<void>
  applyVaultJson(json): Promise<void>
  legacy?: VersionedLegacyReader
}): Promise<{ primaryResult: VersionedSyncResult; replica: Awaited<ReturnType<typeof syncReplicaTargets>> | null }>
```
  Runs `runVersionedSync` for primary, then if replicas exist calls `syncReplicaTargets` with the versioned result's vault (applied vault or current vault). If primary busy/fails throws/returns error field; replicas only when primary did not fail? Mirror existing: primary failure still replicates local vault; document behavior in tests.

- [ ] **Step 1: Write failing tests** L-01..L-07: legacy `syncMultipleTargets` regression unchanged; v2 primary + replicas: replicas get final merged vault on old path, no refs/revisions under replica prefix, primary syncRoot untouched by replica; primary busy no writes; primary failure fallback replicates local as before; eligibility matrix primary/overwrite/provider/lease/keep/replica.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Refactor `multiTarget.ts` extract replica helper and add orchestration.**
- [ ] **Step 4: Run full core tests + typecheck.**
- [ ] **Step 5: Commit** — `feat(core): 支持版本化 primary 与旧 replica 收敛编排`.

---

### Task 14: UI/host runner 接线（路由、状态、迁移、旧路径回归）

**Files:**
- Modify: `packages/ui/src/components/cloudRunner.ts`
- Modify: `packages/ui/src/host/cloudRunner.ts`
- Modify: `packages/ui/src/components/cloudSyncShared.ts` (if helper reuse needed)
- Modify: `apps/extension/src/cloudRunnerFactory.ts`
- Modify: `apps/desktop/src/cloudPlatforms.ts` / host store wiring as needed
- Test: `packages/ui/test/cloudRunner.versioned.test.ts` (or existing cloudRunner tests)
- Test: `packages/ui/test/hostCloudRunner.versioned.test.ts`
- Test: `apps/extension/test/cloudRunnerFactory.test.ts`
- Test: `apps/desktop/src/cloudPlatforms.test.ts`

**Interfaces:**
- Consumes: core `syncVersionedPrimaryAndReplicas`, `createSyncStore`, `isVersionedPrimaryEligible`, `loadVersionedSyncState`/`saveVersionedSyncState`, `loadSources`, `createWebLocksSyncLease`/`createTauriSyncLease`, existing `CloudRunnerDeps`.
- Extend `CloudRunnerDeps` optionally (backward-compatible for existing tests mocks):
```ts
makeSyncStore?(cred: CloudCred): SyncStore
makeSyncLease?(sourceId: string): SyncLease   // null/absent => v2 ineligible
loadVersionedState?(sourceId: string): Promise<VersionedSyncState>
saveVersionedState?(sourceId: string, state: VersionedSyncState): Promise<void>
onVersionedConflicts?(records: ConflictRecord[]): void
```
- In `cloudRunner.run`: determine primary eligible (requires all new deps + cred + `isVersionedSyncProvider(kind)` + lease factory returns non-null). If eligible:
  - run `syncVersionedPrimaryAndReplicas` with primary cred and replicas targets built via existing `buildSyncTargets` excluding primary; pass `legacy` reader that GETs old `resolveObjectPath(cred)` through existing backend, decrypts via `openBackupEnvelope` (v2/v3), returns `{vaultJson, hash: await contentHashVault(vaultJson)}`.
  - `applyVaultJson` calls `deps.persistAdopted`.
  - update content hash baseline / state status like existing path; `onVersionedConflicts` fire-and-forget if provided; keep `conflictCount`/onConflicts behavior including legacy ledger count.
  - auto/manual call same flow; manual no preview gate for v2; pull mode passes `mode:'pull'`.
  - If primary not eligible, existing `syncMultipleTargets` flow unchanged.
- Host factory `createCloudSyncRunnerForStore` wires:
  - versioned state sealed with existing `createRevSeal(store)`/same seal helper as legacy state
  - `makeSyncStore: createSyncStore`
  - `makeSyncLease`: extension `createWebLocksSyncLease`; desktop `createTauriSyncLease` (if invoke unavailable returns null lease)
  - `onVersionedConflicts` bridges to conflict store/UI in Task 15 (temporary no-op until then; Task 15 completes).
- Keep extension locked-state zero network, auth failure throw behavior, keep/replica legacy paths unchanged.

- [ ] **Step 1: Write failing tests** R-01/R-02/R-04/R-05/L-07: mock runner deps route eligible primary to v2 with fake store/lease and verify callbacks/state/content hash; ineligible (keep, replica, non-whitelist, no lease) calls legacy; manual v2 no confirm; pull mode zero writes; auth/401 handling; desktop/extension factories inject lease/store/host deps; locked zero requests.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement deps + routing + host factory wiring + factories.**
- [ ] **Step 4: Run ui/extension/desktop relevant tests + typecheck.**
- [ ] **Step 5: Commit** — `feat(ui): 接入版本化 primary 同步路由与宿主装配`.

---

### Task 15: v2 冲突账本、解决动作与字段级冲突 UI

**Files:**
- Create: `packages/core/src/sync/versioned/conflictStore.ts` (load/save `VersionedConflictEntry` mirror list + `VERSIONED_CONFLICTS_KEY`)
- Modify: `packages/ui/src/store/conflictLedger.ts` (add v2 conflict state + resolution hook)
- Modify: `packages/ui/src/store.ts` (expose `versionedConflicts`, `versionedConflictCount`, `addVersionedConflictsOp`, `resolveVersionedConflictOp`, register resolver callback)
- Create: `packages/ui/src/components/VersionedConflictList.vue`
- Modify: `packages/ui/src/components/CloudCard.vue`, `SyncPage.vue`, `SyncHealthBar.vue` (count includes open v2 conflicts; render field-level list)
- Modify: `packages/ui/src/i18n/locales/{zh,en}/common.json`
- Modify: `packages/ui/src/host/cloudRunner.ts` (onVersionedConflicts mirror + resolver registration using primary source state)
- Test: `packages/ui/test/versionedConflicts.test.ts`, `packages/core/test/versionedSync/conflictStore.test.ts`, `packages/ui/test/VersionedConflictList.test.ts`
- Test: `apps/extension/test/cloudRunnerFactory.test.ts` / desktop wiring tests (badge/count)

**Interfaces:**
- Consumes: Task 3 `resolveConflict`; Task 4 state store; Task 14 runner/host; `loadSources`.
- Produces (minimal contract):
```ts
// core conflictStore.ts
export const VERSIONED_CONFLICTS_KEY = 'versionedMergeConflicts'
export interface VersionedConflictEntry { sourceId: string; record: ConflictRecord }
export async function loadVersionedConflictEntries(adapter: StorageAdapter, seal?: Seal): Promise<VersionedConflictEntry[]>
export async function saveVersionedConflictEntries(adapter: StorageAdapter, list: VersionedConflictEntry[], seal?: Seal): Promise<void>
```
- Host runner after v2 sync filters open records (`!resolved`) from result state (or mirrors all records) to store; local storage sealed like legacy conflicts; keep cap consistent (unresolved all, resolved cap 100 from core state; local mirror only needs open + resolved maybe).
- Resolution flow: `store.resolveVersionedConflictOp(conflictId, pick)` invokes registered async resolver `(conflictId, pick) => boolean` set by host runner factory? Implement via store-level hook: `setVersionedConflictResolver(fn)`; host factory registers function that under source lease loads primary state + vault, calls core `resolveConflict(vault, state.workingMeta, id, pick, stamp, now)`, saves state, commits new vault via store commit/replace path, triggers runner `run('auto')` (or persists state; next sync publishes). If no source/v2 active, throw `版本化冲突不存在`.
- UI `VersionedConflictList.vue`: one row per open ConflictRecord showing kind/target (issuer/label if entry), field name, both side values (null=deleted/absent), pick buttons `0/1` emitting resolve(id, pick), disabled while in-flight; i18n zh/en keys; count/badge includes open legacy + open v2 conflicts; CloudCard renders both lists.
- Tests: resolution updates state/vault, only-confirm picks winner no field change still dirty/next sync commits, concurrent remote update creates new conflict id (core test); UI renders sides/resolves.

- [ ] **Step 1: Write failing core store + pure resolution integration tests** and UI component/store tests; ensure existing legacy conflict tests unchanged.
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement core mirror store, store/ledger extension, UI component/i18n/count, host wiring.**
- [ ] **Step 4: Run ui/extension/desktop tests + `pnpm check:i18n` + typecheck.**
- [ ] **Step 5: Commit** — `feat(ui): 支持版本化字段级冲突展示与解决`.

---

### Task 16: 测试基础设施补齐、全局不变量与随机化收敛

**Files:**
- Create: `packages/core/test/versionedSync/helpers/invariants.ts`
- Create: `packages/core/test/versionedSync/helpers/fuzzDriver.ts`
- Test: `packages/core/test/versionedSync/fuzz.test.ts`
- Test: `packages/core/test/versionedSync/lease.test.ts` (if not fully covered Task 7/9)
- Test: remaining scenario files per test design §3.4: `dagBoundary.test.ts`, `conflictLifecycle.test.ts`, `performance.test.ts` (P-01/P-04), `migration`/`failureRecovery` gaps.
- Modify: any test fixtures for intent ledger/restart/crash/log slicing if gaps found.

**Interfaces:**
- Consumes: Tasks 1–15; test design §4 invariants INV-1..INV-12 and §3.3 fixture intent ledger.
- Produces: `assertAllInvariants({instances, server, ledger?, refsBefore?})` checks:
  - INV-1 intent ledger final fate (value in vault or conflict side/base or explicitly superseded);
  - INV-2 no tombstone resurrection unless explicit recreate;
  - INV-3 converged canonical vault/meta/conflict sets across peers;
  - INV-4 stable re-sync zero write (no PUT/DELETE, no revision GET when heads cached);
  - INV-5 ref integrity, immutable revision put-once, parent/generation/logicalTime checks, no cycles;
  - INV-6 encrypted cloud/no plaintext sentinels, ref shape; local sealed state;
  - INV-7 failure doesn't corrupt local state / create ref→missing;
  - INV-8 conflict id symmetry/resolved OR/cap;
  - INV-9 merge algebraic properties;
  - INV-10 DAG validity;
  - INV-11 lease mutual exclusion;
  - INV-12 routing/namespace isolation.
- `fuzzDriver.ts`: seeded PRNG, 3 peers, random edit ops (add/modify scalar/tagIds/matchRules/delete/recreate/resolve conflict/tag edit), random sync victim/order, random faults (`5xx`, afterCommit, delay list, crash/restart, cleanup), reproducible `{seed, ops, plan, faults}` record; shrinker optional basic (drop ops/faults greedily).
- `fuzz.test.ts`: default seed set (at least 20 in normal run, env/CI-full 100 seeds supported via constant; all P0 assertions) and Q-01..Q-06; failures dump seed/plan.

- [ ] **Step 1: Write failing tests** — at minimum fuzz 10 seeds will fail until helpers/engine gaps fixed; add missing scenario tests from matrix mapping §6 (all 19 main matrix items must have a named automated test).
- [ ] **Step 2: Run failing.**
- [ ] **Step 3: Implement invariants/fuzz/replay + fix any engine/merge bugs surfaced; do not weaken invariants to pass.**
- [ ] **Step 4: Run full `pnpm --filter @totp/core test` including coverage? At least `pnpm --filter @totp/core test` + targeted coverage command.**
- [ ] **Step 5: Commit** — `test(sync): 补全版本化同步不变量与随机化收敛测试`.

---

### Task 17: 文档、CHANGELOG、全量验证与 CI 收尾

**Files:**
- Modify: `CHANGELOG.md` (add new version/unreleased entry per project convention; read existing format first)
- Modify: `README.md`, `README_en.md` (document versioned sync behavior, multi-source adapter/primary v2, conflict handling, WebDAV mock debug script)
- Modify: any remaining exports/docs/tests; verify `git status` only intended files
- Test: full repo gate

**Interfaces:**
- Consumes: all prior tasks.

- [ ] **Step 1: Read CHANGELOG top and README relevant sync sections; add concise entries describing 修订 DAG, auto merge, adapters, conflicts, migration, verification.**
- [ ] **Step 2: Run full verification** — `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`, plus coverage gate commands (`pnpm --filter @totp/core test:coverage` if feasible; ensure thresholds not lowered); run `git diff --check`.
- [ ] **Step 3: Fix all failures/minor+ review findings; re-run until green.**
- [ ] **Step 4: Commit docs** — `docs(sync): 更新版本化云同步说明与变更日志` (separate commits for code fixes if any).
- [ ] **Step 5: Push and verify CI** — check origin; per environment use `git push` (local origin) or `push` wrapper (GitHub origin); monitor CI (`gh run list`/`gh run watch` or existing scripts) until all checks pass; if CI fails, fetch logs, fix, commit, push again.

---

## Self-Review Notes

- Spec coverage: main design §§5–9 map to Tasks 1–12 (adapter/format/merge/engine/security), §7.4/§8 multi-source/migration to Tasks 8/13/14, §10 verification to Tasks 6–16, UI/conflict to Task 15, docs/CI to Task 17.
- Scenario coverage authority is `2026-12-30-versioned-sync-test-design.md`; every task lists its scenario IDs; Task 16 maps §6 all 19 main-matrix items and runs invariants/fuzz.
- Interfaces are consistent across tasks: `SyncStore`/`SyncLease`/`Stamp`/`ConflictRecord`/`RevisionDoc`/`VersionedSyncState` defined in Task 1; engine uses them unchanged; adapters only implement `SyncStore`; UI uses core helpers/type names above.
- Review Focus tests: #1 Task 2 symmetry; #2 Tasks 2/8; #3 Tasks 7/8 failure tests; #4 Tasks 7/8/16; #5 Tasks 3/8/15.
