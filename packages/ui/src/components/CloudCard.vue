<script setup lang="ts">
import type { BackupSource, CloudCred, EntryConflict, OtpEntry, SourceSyncState, Tag, VersionedConflictEntry } from '@totp/core'
import { BACKEND_LABEL, contentHashVault, gistSyncRootFits, openBackupEnvelope, pushEnvelope, resolveObjectPath, resolveSyncRoot, resolveTimestampPath, syncMultipleTargets } from '@totp/core'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { VueStore } from '../store'
import { useConfirmPattern } from '../composables/confirmPattern'
import { useAsyncMessage } from '../composables/useAsyncMessage'
import { useAutoPrefs } from '../composables/useAutoPrefs'
import { blankCred, customProxyUrlError, hasPlaintextUrl, intervalOptions, isBlankCred, newSourceId, retentionOptions } from './cardShared'
import { createCloudBackend } from './cloudPlatform'
import type { CloudPlatform } from './cloudPlatform'
import { actionStatusLabelKey, allTargetsSettled, buildSyncTargets, errorDigest, listCloudBackups, runExclusive, runKeepRetention } from './cloudSyncShared'
import { pendingMergeConfirm, requestMergeConfirm, settleMergeConfirm, syncProgressState } from './cloudSyncBridge'
import CloudCredFields from './CloudCredFields.vue'
import MergeConflictList from './MergeConflictList.vue'
import VersionedConflictList from './VersionedConflictList.vue'
import MergePreviewDialog from './MergePreviewDialog.vue'
import { parseVaultJson } from './parseVaultJson'
import { displaySourceName } from './sourceDisplayNames'
import MdButton from './md/MdButton.vue'
import MdCheckbox from './md/MdCheckbox.vue'
import MdMenu from './md/MdMenu.vue'
import MdSegmentedButton from './md/MdSegmentedButton.vue'
import MdSelect from './md/MdSelect.vue'
import MdSwitch from './md/MdSwitch.vue'
import MdTextField from './md/MdTextField.vue'

const props = withDefaults(defineProps<{
  /** 云同步平台实现；null 时整卡不渲染（popup 不受影响） */
  platform: CloudPlatform | null
  /** 会话备份口令（D1，即备份加密口令）；null 时同步禁用并提示先设置备份口令 */
  sessionSecret: string | null
  /** 全局响应式 store（T11 冲突裁决面：mergeConflicts/resolveMergeConflictOp）；缺省 null=不渲染冲突区块 */
  store?: VueStore | null
  /** [可选] 云凭据失效标志（跨端同步 T4，自 SyncCard 归位）：true 渲染重授权警示（消失途径：
   *  重新授权后手动同步成功 onManualSynced → 宿主复位镜像，或重启宿主页） */
  authFailed?: boolean
}>(), { store: null, authFailed: false })

const { t } = useI18n()

// 可添加后端菜单子集（不含 local——本地源归 BackupCard）；后端 → 用户可见名走 core BACKEND_LABEL 单点（R14）
const BACKENDS = ['webdav', 's3', 'gist', 'gdrive', 'onedrive'] as const
type BackendId = (typeof BACKENDS)[number]

/** 源列表（挂载时 loadSources 回填；卡内编辑=内存副本，「保存凭据」才落盘） */
const sources = ref<BackupSource[]>([])
/** 各源凭据编辑副本（键=sourceId；初始自 platform.creds 拷贝，无已存凭据的源为空白凭据） */
const credDrafts = ref<Record<string, CloudCred>>({})
/** 上次已存凭据字段快照（每 id 浅拷贝）：用于识别 credsCache 因 OAuth 轮转/首推建 fileId 发生变化的字段，
 *  并只把这些字段合并进卡内草稿（保留用户其它未保存编辑；避免后续「保存凭据」用旧草稿覆盖轮转结果） */
const lastSavedCreds = ref<Record<string, CloudCred>>({})
function snapshotCreds(next: Record<string, CloudCred> | undefined | null): Record<string, CloudCred> {
  const out: Record<string, CloudCred> = {}
  if (next) for (const [id, cred] of Object.entries(next)) out[id] = { ...cred }
  return out
}
function mergeSavedCreds(next: Record<string, CloudCred> | undefined | null): void {
  if (!next) return
  const prev = lastSavedCreds.value
  for (const [id, cred] of Object.entries(next)) {
    const old = prev[id] as unknown as Record<string, unknown> | undefined
    const nextRec = cred as unknown as Record<string, unknown>
    const changedKeys = Object.keys(nextRec).filter((k) => old === undefined || old[k] !== nextRec[k])
    if (changedKeys.length === 0) continue
    const draft = credDrafts.value[id]
    if (!draft) {
      credDrafts.value[id] = { ...cred }
      continue
    }
    const merged = { ...(draft as unknown as Record<string, unknown>) }
    for (const k of changedKeys) merged[k] = nextRec[k]
    credDrafts.value[id] = merged as unknown as CloudCred
  }
  lastSavedCreds.value = snapshotCreds(next)
}
/** 当前展开配置的源索引（-1=全部收起；同时只展开一个） */
const expanded = ref(-1)

// busy/三态消息基建收共享组合式（R7，原卡内 busy/msg/msgKind/fail 四件）
const { busy, msg, msgKind, fail } = useAsyncMessage()

/** 各源最近一次手动同步结果文本（键=sourceId） */
const statusMap = ref<Record<string, string>>({})
function statusFor(id: string): string {
  return statusMap.value[id] ?? ''
}

// ---------- T11 冲突裁决面（spec §3/§4 冲突强提示）：条目冲突列表 + extension 冲突副本入口 ----------
/** 未裁决条目冲突（store.mergeConflicts 只读消费；锁定态 store 已清空 → 区块自然隐藏） */
const mergeConflicts = computed<EntryConflict[]>(() => props.store?.mergeConflicts.value ?? [])
/** v2 字段级冲突镜像（只渲染未裁决 open 条目；缺省旧 store 替身无该成员 → 空列表） */
const versionedConflicts = computed<VersionedConflictEntry[]>(() =>
  (props.store?.versionedConflicts?.value ?? []).filter((e) => !e.record.resolved))
/** 合计未裁决数（legacy conflictCount + 账本 versionedConflictCount，无重复计数） */
const conflictCount = computed(() =>
  (props.store?.conflictCount.value ?? 0) + (props.store?.versionedConflictCount?.value ?? 0))
/** 当前 vault 条目/标签：用于 VersionedConflictList 按 targetId 解析 issuer/label/标签名 */
const vaultEntries = computed<OtpEntry[]>(() => props.store?.vault?.entries ?? [])
const vaultTags = computed<Tag[]>(() => props.store?.vault?.tags ?? [])
/** 裁决写回在途（Important 3：legacy 与 v2 两列表共用同一 in-flight 标志——期间全部按钮禁用防
 *  并发裁决互相覆盖；单条 op 含 commit 推进与落盘） */
const resolvingConflict = ref(false)
async function onResolveConflict(entryId: string, pick: 'ours' | 'theirs'): Promise<void> {
  const s = props.store
  if (!s || resolvingConflict.value) return
  resolvingConflict.value = true
  try {
    await s.resolveMergeConflictOp(entryId, pick)
    msg.value = t('cloudCard.conflictResolvedMsg')
    msgKind.value = 'ok'
  } catch (e) {
    fail(e)
  } finally {
    resolvingConflict.value = false
  }
}
async function onResolveVersionedConflict(conflictId: string, pick: 0 | 1, sourceId: string): Promise<void> {
  const s = props.store
  if (!s || resolvingConflict.value) return
  resolvingConflict.value = true
  try {
    await s.resolveVersionedConflictOp(conflictId, pick, sourceId)
    msg.value = t('cloudCard.conflictResolvedMsg')
    msgKind.value = 'ok'
  } catch (e) {
    fail(e)
  } finally {
    resolvingConflict.value = false
  }
}

/** extension 冲突副本视图（platform.listConflictCopies 提供才启用；desktop 副本在备份恢复列表可见，不渲染此区） */
interface ConflictCopyView { name: string; at: number }
const conflictCopies = ref<ConflictCopyView[]>([])
async function refreshConflictCopies(): Promise<void> {
  const p = props.platform
  if (!p?.listConflictCopies) {
    conflictCopies.value = []
    return
  }
  try {
    conflictCopies.value = await p.listConflictCopies()
  } catch {
    conflictCopies.value = [] // 副本属救灾数据：读取失败按空呈现，不阻塞卡内其余功能
  }
}
/** 手动导出（spec §4：唯一下载出口=显式点击；无名=已被滚动清理，如实提示） */
async function onExportCopy(name: string): Promise<void> {
  if (!props.platform?.exportConflictCopy) return
  try {
    const ok = await props.platform.exportConflictCopy(name)
    if (!ok) fail(new Error(t('cloudCard.copyExportMissing')))
  } catch (e) {
    fail(e)
  }
}

// ---------- 云端备份列表（plan23 §1：每源折叠区+按需刷新；core/Rust 零改动，直调既有 backend 成员） ----------
interface CloudBackupView { path: string; base: string; at: number | null }
/** 每源云端备份缓存：手动刷新是唯一更新入口（挂载不自动拉，避免打开页面触发 N 个网络请求）；源移除清空 */
const backupsBySource = ref<Record<string, { items: CloudBackupView[]; complete: boolean }>>({})
const backupsLoading = ref<Record<string, boolean>>({})
const backupsError = ref<Record<string, string>>({})

/** 源凭据解析（onConfirmReset 同口径）：编辑副本非空白优先，回落已存凭据；锁定态缓存空 → undefined */
function credOf(s: BackupSource): CloudCred | undefined {
  const draft = credDrafts.value[s.id]
  return draft && !isBlankCred(draft) ? draft : props.platform?.creds[s.id]
}

/** 拉取该源远端时间戳备份名单：缺凭据行内报错不构造 backend；网络错误行内展示不炸整卡 */
async function refreshBackups(s: BackupSource): Promise<void> {
  if (backupsLoading.value[s.id]) return
  const cred = credOf(s)
  if (!cred || isBlankCred(cred)) {
    backupsError.value[s.id] = t('cloudCard.missingCreds')
    return
  }
  backupsLoading.value[s.id] = true
  backupsError.value[s.id] = ''
  try {
    backupsBySource.value[s.id] = await listCloudBackups(createCloudBackend(cred))
  } catch (e) {
    backupsError.value[s.id] = t('cloudCard.backupsLoadFailed', { message: trunc(String((e as Error)?.message ?? e)) })
  } finally {
    backupsLoading.value[s.id] = false
  }
}

function backupsFor(id: string): { items: CloudBackupView[]; complete: boolean } | null {
  return backupsBySource.value[id] ?? null
}
/** 文件名时间戳 → 本地时间展示（不可解析名恒不出此列，防御兜底空串） */
function backupTime(at: number | null): string {
  return at === null ? '' : new Date(at).toLocaleString()
}

/** 恢复挂起份的解密产物：get/解密/校验全部在进入确认行**之前**完成（spec §2：坏份/错口令
 *  不进入确认流，同 onSync 的 parseVaultJson 先行口径）；确认只做 persistDownloaded */
const pendingRestoreJson = ref('')

/** 导出密文原件（spec §4 唯一下载出口=显式点击）：get 原字节交宿主落盘，**不解密**（离线留存/
 *  迁移语义）；保存名由调用点传入 basename（b.base）。取消（false）静默，与 saveImageFile 同口径 */
async function onBackupExport(s: BackupSource, name: string, base: string): Promise<void> {
  const p = props.platform
  if (!p?.saveBackupFile) return
  const cred = credOf(s)
  if (!cred || isBlankCred(cred)) return
  busy.value = true
  try {
    const bytes = await createCloudBackend(cred).get(name)
    if (bytes === null) throw new Error(t('cloudCard.backupReadEmpty'))
    await p.saveBackupFile(base, bytes)
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

async function onRestoreClick(s: BackupSource, name: string): Promise<void> {
  const p = props.platform
  const cred = credOf(s)
  if (!p || !cred || isBlankCred(cred) || !props.sessionSecret) return
  busy.value = true
  try {
    const secret: string = props.sessionSecret
    const bytes = await createCloudBackend(cred).get(name)
    if (bytes === null) throw new Error(t('cloudCard.backupReadEmpty'))
    const json = await openBackupEnvelope(JSON.parse(new TextDecoder().decode(bytes)), secret)
    parseVaultJson(json) // 恢复校验先行：不合格不进入确认流
    pendingRestoreJson.value = json
    askConfirm('backupRestore', `${s.id}\n${name}`)
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

/** 确认行文案取名单（payload=`${sourceId}\n${name}`；备份名受 BACKUP_NAME_RE 约定无 \n） */
function restoreTargetName(): string {
  const raw = pendingRestore.value ?? ''
  return raw.slice(raw.indexOf('\n') + 1)
}

/** 确认恢复：整体替换本地（adopt 同链路）；**刻意不写基线**——恢复历史份=本地有意偏离云端
 *  最新，基线保持不动，下次同步按既有四分支收敛（本地已改→上传/合并提示），与 adopt 的
 *  pendingStates 机制方向相反（spec §2） */
async function onConfirmBackupRestore(): Promise<void> {
  const p = props.platform
  const json = pendingRestoreJson.value
  if (!p || !json) {
    pendingRestore.value = null
    return
  }
  busy.value = true
  try {
    await p.persistDownloaded(json)
    msg.value = t('cloudCard.backupRestored')
    msgKind.value = 'ok'
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
  pendingRestore.value = null
  pendingRestoreJson.value = ''
}

function onCancelBackupRestore(): void {
  pendingRestore.value = null
  pendingRestoreJson.value = ''
}

/** 确认行解析（payload=`${sourceId}\n${name}`）：name 展示用 + 定位源供 gist 标注/删后刷新 */
function deleteTarget(): { name: string; source: BackupSource | undefined } {
  const raw = pendingDelete.value ?? ''
  const id = raw.slice(0, raw.indexOf('\n'))
  return { name: raw.slice(raw.indexOf('\n') + 1), source: sources.value.find((x) => x.id === id) }
}

/** 确认删除：delete(原名)（与列表同域）→ 成功后自动刷新该源名单。rev 基线不动：删最新份后
 *  下轮同步按既有分支收敛（内容比对/碰撞核验兜底；云端清空走「无对象→续钟重推」），spec §3 */
async function onConfirmBackupDelete(): Promise<void> {
  const { source, name } = deleteTarget()
  const cred = source ? credOf(source) : undefined
  if (!source || !cred || isBlankCred(cred)) {
    pendingDelete.value = null
    return
  }
  busy.value = true
  try {
    await createCloudBackend(cred).delete(name)
    msg.value = t('cloudCard.backupDeleted')
    msgKind.value = 'ok'
    await refreshBackups(source)
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
  pendingDelete.value = null
}

function onCancelBackupDelete(): void {
  pendingDelete.value = null
}

// ---------- T11 角色互斥（spec §2 活动目标单选，T6 遗留收口） ----------
/** 角色选项（MdSegmentedButton；短文案适配行内排版） */
const ROLE_OPTIONS = [
  { value: 'primary', label: t('cloudCard.rolePrimary') },
  { value: 'replica', label: t('cloudCard.roleReplica') },
]
/**
 * 角色选举：把该源选为 primary——其余源（含禁用）全部降 replica（启用源中恒恰一个 primary；
 * 已是 primary 或禁用源点击无效果——让位须选举另一启用源）。同时把该源移到列表首位：
 * loadSources 的 normalizeSourceRoles 按「首个 enabled=primary」归一，非首位保存的 primary
 * 会在下次装载被改写——置首使选择可持久化。仅内存编辑（与名称/保留/启用同通道），
 * 随「保存凭据」整体落盘；展开态按 id 重解析防索引漂移。
 */
function onRoleChange(s: BackupSource, v: string | number): void {
  if (v !== 'primary' || s.role === 'primary' || !s.enabled) return
  const expandedId = expanded.value >= 0 ? sources.value[expanded.value]?.id : null
  sources.value = [
    { ...s, role: 'primary' },
    ...sources.value.filter((x) => x.id !== s.id).map((x) => ({ ...x, role: 'replica' as const })),
  ]
  expanded.value = expandedId !== undefined && expandedId !== null
    ? sources.value.findIndex((x) => x.id === expandedId)
    : -1
}
/** 启用开关切换后的角色归一（对齐 loadSources 归一语义）：存在启用源但无 primary（如唯一 primary
 *  被关闭）→ 首个启用源升 primary，其余降 replica。v-model 先行赋值 s.enabled，此处读到的为 新值 */
function onEnabledToggled(): void {
  if (sources.value.some((x) => x.enabled && x.role === 'primary')) return
  const first = sources.value.find((x) => x.enabled)
  if (!first) return
  sources.value = sources.value.map((x) => ({ ...x, role: x.id === first.id ? ('primary' as const) : ('replica' as const) }))
}

// ---------- T11 合并预览/逐源进度桥（cloudSyncBridge）：宿主 runner 回调 → 卡内 UI ----------
/** 挂起的 manual 合并预览征询（非空=对话框打开）；组件卸载视同取消（runner 记跳过态） */
const pendingConfirm = pendingMergeConfirm()
const progress = syncProgressState()
onUnmounted(() => settleMergeConfirm(false))

// 行内两步确认挂起态组（R7 收 confirmPattern）：adopt=待采纳 vault JSON（同步结果发起，绕过
// ask 直接赋值）、reset/remove=待确认重置/移除的源 id、backupRestore/backupDelete=待确认恢复/
// 删除的云端备份（payload=`${sourceId}\n${name}`，backupDelete Task 5 消费）；ask 互斥=同时至多
// 一个确认行展开
const { slots: confirmSlots, ask: askConfirm, cancel: cancelConfirm, anyPending: confirmPending } =
  useConfirmPattern(['adopt', 'reset', 'remove', 'backupRestore', 'backupDelete'])
const pendingAdopt = confirmSlots.adopt
const pendingReset = confirmSlots.reset
const pendingRemove = confirmSlots.remove
const pendingRestore = confirmSlots.backupRestore
const pendingDelete = confirmSlots.backupDelete // Task 5 消费
// ask 互斥兜底清槽（reset/remove 抢占）不等价于 cancel——watch 兜底同步清空恢复密文，维持「cancel 必清」不变量
watch(pendingRestore, (v) => { if (v === null) pendingRestoreJson.value = '' })
/** 采纳源 rev 基线延后至「采用云端」确认成功才落盘（取消则不写，下次同步重新下载提示） */
const pendingStates = ref<Array<[string, SourceSyncState]>>([])

/** 同步报「口令不匹配」的源 id（换口令后云端为旧口令信封）：提供行内重置救济入口 */
const resettableBackends = ref<string[]>([])

/** 确认行文案用的源名（按 id 解析；行内确认挂起期间该源仍在列表）；迁移默认名按当前语言回落 */
function sourceName(id: string): string {
  const s = sources.value.find((x) => x.id === id)
  return s !== undefined ? displaySourceName(s.name, t) : ''
}

// 自动触发偏好三件套（R7 收 useAutoPrefs）：platform.autoPrefs {get,set} 通道直连；偏好编辑副本
// 挂载时读初值、任一变更整体回写；「上次自动同步」状态文本宿主 loadAutoStatus 提供（缺省「暂无」）
const {
  autoPrefs, autoStatus, load: loadAutoPrefs, refreshStatus: refreshAutoStatus,
  onAutoOnChange, onAutoIntervalToggle, onIntervalChange,
} = useAutoPrefs(
  () => props.platform?.autoPrefs ?? null,
  { onError: fail, loadStatus: () => props.platform?.loadAutoStatus?.() ?? null },
)

/** 「添加源」菜单（plan16：同类型可多份，不再按已存在过滤，菜单恒列全部五种云后端） */
const addableBackends = BACKENDS

/** 「添加源」下拉菜单（MdMenu 负责定位/Esc 关闭；点选或 Esc 后收起） */
const addMenuOpen = ref(false)
const addMenuPos = ref({ x: 0, y: 0 })
/** 触发按钮元素：openAddMenu 时从 currentTarget 捕获（MdButton 透传原生事件，无需组件 ref 透传），
 *  传给 MdMenu 作 triggerEl 供 Esc 关闭回焦 */
const addMenuTrigger = ref<HTMLElement | null>(null)
function openAddMenu(e: MouseEvent): void {
  addMenuTrigger.value = (e.currentTarget as HTMLElement) ?? null
  addMenuPos.value = { x: e.clientX, y: e.clientY }
  addMenuOpen.value = true
}

/** 源 id 工厂 newSourceId 收共享模块 cardShared（R7，与 BackupCard 同款实现单点化） */

/** 添加源：生成 uuid 源（name 默认后端名、覆盖策略、enabled 开）+ 空白凭据副本，并展开其配置 */
function addTarget(b: BackendId): void {
  const id = newSourceId()
  sources.value.push({ id, kind: b, name: BACKEND_LABEL[b], retention: { type: 'overwrite' }, enabled: true, role: 'replica' })
  credDrafts.value[id] = blankCred(b)
  expanded.value = sources.value.length - 1
  addMenuOpen.value = false
}

/** 保留策略二选（MdSegmentedButton 选项；R7 收 cardShared 选项工厂） */
const RETENTION_OPTIONS = retentionOptions(t, 'cloudCard')
/** keep 份数输入 → 源 retention：空串/非数字回落 3（与本地源默认一致），数字钳下限 1；
 *  重建对象带既有 days（③ 天数保护，份数编辑不丢已填保留天数；非 keep 态防御兜底 0） */
function onKeepN(s: BackupSource, v: string | number): void {
  const parsed = v === '' ? NaN : Number(v)
  s.retention = { type: 'keep', n: Number.isFinite(parsed) ? Math.max(1, Math.round(parsed)) : 3, days: s.retention.type === 'keep' ? (s.retention.days ?? 0) : 0 }
}
function onRetentionType(s: BackupSource, v: string | number): void {
  s.retention = v === 'keep' ? { type: 'keep', n: 3 } : { type: 'overwrite' }
}
/** keep 天数输入 → 源 retention（③）：空串/非数字回落 0=仅按份数滚动，数字钳下限 0；随「保存凭据」统一落盘 */
function onKeepDays(s: BackupSource, v: string | number): void {
  if (s.retention.type !== 'keep') return
  const parsed = v === '' ? NaN : Number(v)
  s.retention = { type: 'keep', n: s.retention.n, days: Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : 0 }
}

/**
 * 从 sources 移除该源并同步清理引用它的状态：
 * 可重置集合、采纳基线（挂起确认不再给已移除源写基线）、单源状态行、凭据编辑副本；
 * 展开索引按 id 重解析（删除会使后续索引前移）。
 */
function removeTarget(id: string): void {
  const expandedId = expanded.value >= 0 ? sources.value[expanded.value]?.id : null
  sources.value = sources.value.filter((x) => x.id !== id)
  resettableBackends.value = resettableBackends.value.filter((x) => x !== id)
  pendingStates.value = pendingStates.value.filter(([k]) => k !== id)
  delete statusMap.value[id]
  delete credDrafts.value[id]
  delete backupsBySource.value[id]
  delete backupsLoading.value[id]
  delete backupsError.value[id]
  expanded.value = expandedId !== undefined && expandedId !== null
    ? sources.value.findIndex((x) => x.id === expandedId)
    : -1
}

/** 移除入口：空白凭据源直接删（凭据从未持久化过，不需要 removeCred）；非空走行内两步确认。
 * 锁定态例外：保管区密文不可解、creds 缓存为空，卡片无法区分「从未保存过」与「保存过但缓存空」，
 * 一律走两步确认（防误删已配置源），移除后的遗留凭据由解锁装载时的孤儿对账清理（见 reconcileOrphanCreds）。 */
function askRemove(id: string): void {
  const s = sources.value.find((x) => x.id === id)
  if (!s) return
  const draft = credDrafts.value[id]
  if (props.sessionSecret && isBlankCred(draft ?? blankCred(s.kind as BackendId))) {
    removeTarget(id)
    return
  }
  askConfirm('remove', id) // 三态互斥在槽组内（ask 先清同组其余槽）
}

/** 取消移除：本地存储与列表均不动 */
function onCancelRemove(): void {
  cancelConfirm('remove')
}

/**
 * 确认移除：源元数据=当前内存列表减去该项（与「保存凭据」持久化内存列表的既有语义一致）；
 * 凭据仅在平台凭据缓存中存在时调 removeCred（未保存过的空白源跳过——锁定态缓存为空也不误触
 * 未解锁 reject，此时遗留凭据由解锁装载时的孤儿对账清理，见 reconcileOrphanCreds），云端对象不受影响。
 * 持久化先于内存变更：saveSources 成功才 removeTarget，失败则内存/磁盘天然一致
 * （不会出现「内存已删、盘上仍在」的失配导致重进页面该源复活），错误经既有 fail 通道提示。
 */
async function onConfirmRemove(): Promise<void> {
  const p = props.platform
  const id = pendingRemove.value
  if (!p || !id) {
    pendingRemove.value = null
    return
  }
  const hadSavedCred = !!p.creds[id]
  try {
    await p.saveSources(sources.value.filter((x) => x.id !== id))
    removeTarget(id)
    if (hadSavedCred) await p.removeCred(id)
  } catch (e) {
    fail(e)
  }
  pendingRemove.value = null
}

/** 源列表是否已从平台装载成功：孤儿对账的前置条件（loadSources 失败按空列表回落时无权威可依，绝不对账） */
const sourcesLoaded = ref(false)

/**
 * 孤儿凭据对账（审查 I5-② 兜底）：以现存源列表为唯一权威，把 creds 缓存中「无对应源」的条目
 * 逐个 removeCred 清理——覆盖锁定态移除源后遗留的已存凭据、removeCred 失败残留等场景。
 * 误删防护：仅删「确认无对应源」的条目；添加流程中的草稿 id 必在源列表内（addTarget 先入列表），
 * 且凭据只在源存在于列表时才会写入 creds，天然不入孤儿集合；源列表装载失败时不对账。
 */
async function reconcileOrphanCreds(): Promise<void> {
  const p = props.platform
  if (!p || !sourcesLoaded.value) return
  for (const id of Object.keys(p.creds)) {
    if (sources.value.some((s) => s.id === id)) continue
    try {
      await p.removeCred(id)
    } catch { /* 单条失败不阻塞其余（锁定竞态等）；下次解锁装载重新对账 */ }
  }
}

onMounted(async () => {
  const p = props.platform
  if (!p) return
  try {
    sources.value = await p.loadSources()
    sourcesLoaded.value = true
  } catch {
    sources.value = [] // 回填失败按未存源处理
  }
  lastSavedCreds.value = snapshotCreds(p.creds)
  for (const s of sources.value) {
    const saved = p.creds[s.id]
    credDrafts.value[s.id] = saved ? { ...saved } : blankCred(s.kind as BackendId)
  }
  void reconcileOrphanCreds() // 挂载时已解锁（creds 已装载）即对账；锁定态 creds 为空自然跳过
  await loadAutoPrefs() // 自动偏好初值+状态文本（R7 收 useAutoPrefs；await 兼容同步返回并保持既有装载时序）
  void refreshConflictCopies() // extension 冲突副本列表回填（desktop 无此平台能力 → 恒空不渲染）
})

// 挂载后解锁（或锁定清空）：宿主 creds 为 credsCache 只读视图（getter→ref），解锁装载换新引用即触发
// 对账——锁定态移除源遗留的凭据在此被清（creds 与源列表同以解锁后最新值判定，锁定态空缓存为 no-op）
watch(() => props.platform?.creds, (next) => {
  mergeSavedCreds(next) // OAuth 轮转/首推建 fileId 回写 credsCache → 合并进草稿，防后续保存覆盖
  void reconcileOrphanCreds()
})

/** 任一源草稿存在非本机 http 明文地址：保存按钮旁显示确认勾选框并拦截未确认的保存 */
const needsPlaintextAck = computed(() => sources.value.some((s) => {
  const d = credDrafts.value[s.id]
  return !!d && hasPlaintextUrl(d)
}))
/** 明文传输显式确认（仅卡内内存，不持久化「永久确认」）：保存成功即复位——确认按保存会话独立，再次保存需重新勾选 */
const plaintextAck = ref(false)

/** 云-I2：任一源草稿 custom 代理地址为空/非法 → 整体拦截保存（不落盘任何内容）；字段区已有就地错误行 */
const hasInvalidProxy = computed(() => sources.value.some((s) => customProxyUrlError(credDrafts.value[s.id]?.proxy) !== null))

/** GitHub Gist 目标路径预校验（逐源）：长 objectPath 编码为 gist 文件名（上限 255 字符）会在同步时
 *  才抛「key 过长」，保存前提示缩短；非法路径（NUL/相对段，resolveSyncRoot 抛错）同样返回错误提示，
 *  不抛出中断保存流程（其它源凭据仍可保存）。返回 i18n key 或 null。 */
function gistObjectPathError(cred: CloudCred): 'cloudCard.pathPreviewInvalid' | 'cloudCard.gistObjectPathTooLong' | null {
  if (cred.backend !== 'gist' || isBlankCred(cred)) return null
  let root: string
  try {
    root = resolveSyncRoot(cred)
  } catch {
    return 'cloudCard.pathPreviewInvalid'
  }
  return gistSyncRootFits(root) ? null : 'cloudCard.gistObjectPathTooLong'
}

/**
 * 保存凭据：源元数据整列表落盘 + 逐源把编辑副本写入保管区（含禁用源——凭据与启用态独立，
 * 跳过会造成编辑静默丢失；空白凭据跳过并提示——空白行从未配置过，写入只会污染保管区）。
 * F11：存在非本机 http 明文地址且未勾选确认 → 整体拦截（不落盘任何内容），提示改用 https 或显式确认。
 * 云-I2：存在空/非法自定义代理地址 → 同点整体拦截（落库后该源每个请求才在 reqwest 侧失败，前端即拦）。
 */
async function onSaveCreds(): Promise<void> {
  const p = props.platform
  if (!p) return
  if (needsPlaintextAck.value && !plaintextAck.value) {
    msg.value = t('cloudCard.plaintextAckWarn')
    msgKind.value = 'err'
    return
  }
  if (hasInvalidProxy.value) {
    msg.value = t('cloudCard.proxyUrlSaveBlocked')
    msgKind.value = 'err'
    return
  }
  try {
    await p.saveSources(sources.value)
    let skipped = 0
    let firstGistError: string | null = null
    for (const s of sources.value) {
      const draft = credDrafts.value[s.id]
      if (!draft || isBlankCred(draft)) {
        skipped++
        continue
      }
      const gistError = gistObjectPathError(draft)
      if (gistError !== null) {
        // 该源路径非法/过长：跳过其凭据保存并显示错误，不阻断其它源保存
        if (firstGistError === null) firstGistError = gistError
        continue
      }
      await p.saveCred(s.id, draft)
    }
    if (firstGistError !== null) {
      msg.value = t(firstGistError)
      msgKind.value = 'err'
    } else {
      msg.value = skipped > 0 ? t('cloudCard.credsSavedWithSkipped', { count: skipped }) : t('cloudCard.credsSaved')
      msgKind.value = 'ok'
      plaintextAck.value = false // per-save-session：确认不复用，下次保存重新勾选
    }
  } catch (e) {
    fail(e)
  }
}

// R2-M3：错误摘要「归一空白+截断」下沉 cloudSyncShared.errorDigest 双通道共用（手动通道
// 此前只截断不归一，CloudHttpError message 内嵌换行+bodySnippet 会把换行带进状态行）
const trunc = (s: string, n = 60) => errorDigest(s, n)

/**
 * 手动多源同步（复用 core syncMultipleTargets）：仅 enabled 源参与；凭据取编辑副本（无则已存凭据）。
 * 无凭据（锁定态缓存空/编辑副本空白）的启用源报错跳过：状态行「缺少凭据：解锁后保存凭据后再同步」，
 * 不阻塞其余源。R1 起与 runner 通道共享同构底座（cloudSyncShared）：targets 组装（keep 源
 * readPath=远端最新份，读最新份/写新时间戳份分离）、动作文案表、keep 滚动清理、single-flight 链。
 * 基线回写时机（有意语义差异，沿用旧卡确认流，不与 runner apply 通道合并）：非采纳源立即回写；
 * 下载/冲突采纳源的基线在「采用云端」确认成功后才写——取消则保持旧基线，下次同步仍会重新
 * 下载提示，不会出现「基线=云端但本地为旧数据」的静默僵持。
 */
async function onSync(): Promise<void> {
  const p = props.platform
  if (!p) return
  if (!props.sessionSecret) return fail(new Error(t('cloudCard.setPwFirst'))) // 按钮已禁用，防御兜底
  const enabled = sources.value.filter((s) => s.enabled)
  if (enabled.length === 0) return fail(new Error(t('cloudCard.noEnabledSources')))
  busy.value = true
  msg.value = ''
  statusMap.value = {}
  // 会话口令快照（上方已收窄非空）：single-flight 链内闭包不保留 props 属性收窄，显式捕获
  const secret: string = props.sessionSecret
  let usedVersionedEntry = false
  try {
    // 版本化手动入口（Task 14 评审）：宿主提供时优先经同一 runner 实例的 manual 轮——runner 按准入矩阵
    // 路由 v2（只写 refs/revisions、无预览确认门、不写旧对象/旧 rev 基线）或返回 null 交回下方旧流程。
    // 注意：入口自带 runner 的 single-flight 链，须在卡内 runExclusive 之外调用（否则同链自等死锁）
    if (p.runVersionedManualSync) {
      usedVersionedEntry = true
      // 传卡内当前 pairs（未保存的 enabled/role/retention 与凭据草稿优先，空白/缺凭据源跳过并留缺失态；
      // 全缺凭据交旧流程统一 allCredsMissing 提示），不读宿主盘上旧配置
      const draftPairs: Array<{ source: BackupSource; cred: CloudCred }> = []
      for (const s of enabled) {
        const cred = credDrafts.value[s.id] ?? p.creds[s.id]
        if (!cred || isBlankCred(cred)) {
          statusMap.value[s.id] = t('cloudCard.missingCreds')
          continue
        }
        draftPairs.push({ source: s, cred })
      }
      const v2 = draftPairs.length > 0 ? await p.runVersionedManualSync(draftPairs) : null
      // 轮转凭据（OAuth refresh_token/fileId/public 探测）经宿主回写 credsCache：刷新/合并进卡内草稿，
      // 避免随后「保存凭据」以旧草稿覆盖；入口返回 null（回退旧流程）时也合并，旧流程用合并后的草稿
      mergeSavedCreds(p.creds)
      if (v2 !== null) {
        resettableBackends.value = []
        pendingStates.value = []
        await refreshAutoStatus() // runner 已写 cloudAutoStatus 摘要（v2 通道状态行）
        void refreshConflictCopies() // v2 合并可能产出冲突记录；副本列表同步刷新
        if (v2.ok) {
          try {
            p.onManualSynced?.()
          } catch { /* 宿主通知失败不影响同步结果呈现 */ }
        } else if (v2.reason === 'busy') {
          // 另一上下文占用租约（可重试）：与 legacy 跳过提示同风格，显式卡内反馈
          msg.value = t('cloudCard.syncBusy')
          msgKind.value = 'hint'
        } else {
          // 同步失败（primary/replica 目标失败或入口抛错）：复用 legacy 失败文案格式展示错误摘要
          msg.value = v2.detail !== undefined && v2.detail !== ''
            ? t('cloudCard.failed', { message: trunc(v2.detail) })
            : t('cloudCard.syncFailed')
          msgKind.value = 'err'
        }
        return
      }
    }
    // single-flight 共享链（R1）：手动直调与 runner 各轮（auto/manual/pull）同链互斥排队——
    // 不再与自动轮并发；预览确认挂起期间自动轮排队等确认（bridge 60s 超时保证链自愈）
    await runExclusive(async () => {
      // targets 组装收敛 cloudSyncShared.buildSyncTargets（R1）：缺凭据源报错跳过不阻塞其余源；
      // keep 源补 readPath（名单内最新份）——缺 readPath 则手动通道永远收不到 keep 源远端最新份
      const pairs: Array<{ source: BackupSource; cred: CloudCred }> = []
      for (const s of enabled) {
        const cred = credDrafts.value[s.id] ?? p.creds[s.id]
        if (!cred || isBlankCred(cred)) {
          statusMap.value[s.id] = t('cloudCard.missingCreds') // 锁定态缓存为空同此口径
          continue
        }
        pairs.push({ source: s, cred })
      }
      const inputs = await buildSyncTargets({
        pairs,
        makeBackend: (cred, id) => createCloudBackend(cred, (next) => {
          // GDrive 首推自动建文件回存 fileId / 后端探测回写：按 sourceId 更新编辑副本（本会话继续可用）
          if (credDrafts.value[id]) credDrafts.value[id] = { ...next }
          // 持久化=单源保管区 op（未保存的其他行编辑不外溢落盘）
          void p.saveCred(id, next).catch((e) => console.warn('[CloudCard] 凭据回存失败:', e))
        }),
        loadState: (id) => p.loadSourceState(id),
      })
      if (inputs.length === 0) throw new Error(t('cloudCard.allCredsMissing'))
      // 手动合并预览（spec §3/§4，T11F 补齐直调路径合规缺口）：先 mode:'preview' 只读跑一轮（core
      // 预览零写云/零副本/零 state 推导），任一目标 merged 时经 cloudSyncBridge 的 requestMergeConfirm
      // 挂起征询——与宿主 runner 的 onManualConfirm 桥同槽互斥，复用卡内同一 MergePreviewDialog；
      // 确认=false 中止（预览只读两端零痕迹，提示已跳过），true 以同一 inputs 重跑 apply（keep 源
      // 时间戳路径两轮一致，预览即所见即所写）。无 merged 不弹窗直接 apply。代价：手动同步恒多一轮
      // 只读预览请求，与 runner manual 通道（runOnce 'manual' 先 preview 后 apply）同构同价
      const baseOpts = {
        targets: inputs,
        vaultJson: p.readVaultJson(),
        password: secret,
        deviceId: await p.deviceId(),
        onConflictBackup: (key: string, bytes: Uint8Array) => p.saveConflictBackup?.(key, bytes),
        profile: p.kdfProfile?.(),
      }
      const pv = await syncMultipleTargets({ ...baseOpts, mode: 'preview' })
      const mergedResults = pv.results.filter((x) => x.outcome?.action === 'merged')
      if (mergedResults.length > 0) {
        const ok = await requestMergeConfirm({
          conflicts: pv.conflicts,
          mergeDegraded: mergedResults.some((x) => x.outcome?.mergeDegraded === true),
          sourceName: mergedResults.map((x) => sourceName(x.key)).join('; '),
        })
        if (!ok) {
          msg.value = t('cloudRunner.manualSkipped') // 复用 runner 跳过态文案（common.json 同域键）
          msgKind.value = 'hint'
          return
        }
      }
      const r = await syncMultipleTargets({ ...baseOpts, mode: 'apply' })
      resettableBackends.value = []
      pendingStates.value = []
      // 结果归纳第一段（R1 与 runner 共享动作文案表 cloudSyncShared.actionStatusLabelKey，含
      // merged 降级专用文案）+ 基线分流：失败源不落盘（states=原样，回写幂等）——下轮按原基线重做
      for (const res of r.results) {
        if (!res.outcome) {
          const errMsg = res.error ?? ''
          if (errMsg.includes('口令不匹配')) {
            // 换口令后云端为旧口令信封：专用状态 + 行内重置救济入口
            statusMap.value[res.key] = t('cloudCard.failedPassphrase')
            resettableBackends.value.push(res.key)
          } else {
            statusMap.value[res.key] = t('cloudCard.failed', { message: trunc(errMsg) })
          }
          continue
        }
        statusMap.value[res.key] = t(actionStatusLabelKey(res.outcome))
        if (res.convergeError) statusMap.value[res.key] += t('cloudCard.convergeFailed', { message: trunc(res.convergeError) })
        const st = r.states[res.key]
        if (res.outcome.action === 'downloaded' || res.outcome.action === 'merged') {
          if (st) pendingStates.value.push([res.key, st]) // 采纳源基线延后至「采用云端」确认成功
        } else if (st) {
          await p.saveSourceState(res.key, st)
        }
      }
      // keep 源滚动清理（R1 收敛 cloudSyncShared.runKeepRetention，与 runner 逐源隔离同构）：
      // 结果附到状态行——deleted>0 显示清理份数；-1=后端不支持自动清理，提示累积风险与替代选项；
      // 0=未超额不刷屏；单源清理抛错仅附失败提示（下轮重试），不改写该源上传成功状态
      await runKeepRetention(
        inputs,
        r.results,
        (id, deleted, truncated) => {
          if (deleted > 0) statusMap.value[id] += t('cloudCard.retentionCleaned', { count: deleted })
          else if (deleted < 0) statusMap.value[id] += t('cloudCard.retentionUnsupported')
          // F6:名单来自截断分页(达单页上限仍有续页)——滚动删除可能不完整,状态行附加手动清理告警
          if (truncated) statusMap.value[id] += t('cloudCard.retentionTruncated')
        },
        (id) => { statusMap.value[id] += t('cloudCard.retentionFailed') },
      )
      await refreshAutoStatus() // 手动完成后刷新自动状态行（读取失败保持旧值，不影响同步）
      void refreshConflictCopies() // 手动同步可能新增冲突副本：刷新列表（extension）
      // 跨端同步审查 I1：全部目标成功（共享谓词 allTargetsSettled：无目标级失败/收敛失败）才算
      // 「手动同步成功」——通知宿主复位云凭据失效警示并重启跟随轮询（重新授权闭环）；部分失败
      // （如 401 仍在）不通知，警示保留
      if (allTargetsSettled(r.results)) {
        try {
          p.onManualSynced?.()
        } catch { /* 宿主通知失败不影响同步结果呈现 */ }
      }
      if (r.adopted) {
        parseVaultJson(r.finalVaultJson) // 远端内容先过恢复校验，不合格不进入确认流程
        pendingAdopt.value = r.finalVaultJson
      }
    })
  } catch (e) {
    fail(e)
    // Low3：版本化入口凭据失效经 host authFailureThrows 抛错时，runner 已写 cloudAutoStatus 失败摘要，
    // 补刷新自动状态行使失败现场可见（旧流程既有路径行为不变）
    if (usedVersionedEntry) {
      try {
        await refreshAutoStatus()
      } catch { /* 状态刷新失败不覆盖原错误提示 */ }
    }
  } finally {
    busy.value = false
  }
}

/** 确认采用云端：整体替换本地存储（replaceAllOp 链路），成功后落采纳源基线 */
async function onConfirmAdopt(): Promise<void> {
  const p = props.platform
  const json = pendingAdopt.value
  if (!p || !json) return
  busy.value = true
  try {
    await p.persistDownloaded(json)
    for (const [key, st] of pendingStates.value) await p.saveSourceState(key, st)
    pendingAdopt.value = null
    pendingStates.value = []
    msg.value = t('cloudCard.adopted')
    msgKind.value = 'ok'
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

/** 取消采用：本地不动、采纳基线不写（下次同步仍会重新下载提示），提示冲突副本已保留 */
function onCancelAdopt(): void {
  pendingAdopt.value = null
  pendingStates.value = []
  msg.value = t('cloudCard.adoptCanceled')
  msgKind.value = 'hint'
}

/** 口令不匹配救济第一步：进入行内两步确认（挂起期间同步/重置按钮禁用，同 pendingAdopt 模式） */
function askReset(id: string): void {
  askConfirm('reset', id) // 三态互斥在槽组内（ask 先清同组其余槽）
}

/** 取消重置：不触碰云端，仅退出确认行 */
function onCancelReset(): void {
  cancelConfirm('reset')
}

/**
 * 确认重置（§3.2 换口令救济，T9 后走新 rev 通道）：以当前会话备份口令把本地 vault 重新加密覆盖云端
 * 该源对象（keep 源按 retention 写新时间戳文件，overwrite 源覆盖固定对象），信封带 v3 sync 头——
 * rev 从该源 lastKnownRemoteRev+1 续起（时钟单调，不因重置回退/清零），base 声明与 core 编排
 * uploaded 分支同语义（baseRev=已知远端 rev、baseContentHash=基线快照 hash，无快照回落本地内容 hash）；
 * 成功后推进该源 rev 基线（baseSnapshot=本次上传内容）。对端下轮同步见 rev 变化 → 按合并/下载路径
 * 收敛，不走旧 v2 无头信封的保守降级。busy 期间防重入。
 */
async function onConfirmReset(): Promise<void> {
  const p = props.platform
  const id = pendingReset.value
  const s = sources.value.find((x) => x.id === id)
  // 空白草稿（用户清空后未保存）回落已存凭据：与 onSync 的 isBlankCred 守护同口径，
  // 防止用空白凭据构造 backend 发请求只换来网络错
  const draft = s ? credDrafts.value[s.id] : undefined
  // p 非空先行（类型层：p 可能为 null；运行时本卡 platform null 整卡不渲染，此处不触达）
  const cred = p && s ? (draft && !isBlankCred(draft) ? draft : p.creds[s.id]) : undefined
  if (!p || !s || !cred || !props.sessionSecret) {
    pendingReset.value = null
    return
  }
  busy.value = true
  try {
    // 版本化 primary：旧式重置（pushEnvelope 覆盖旧单对象 + 写旧 rev 基线）会绕过 v2 命名空间并可能
    // 破坏版本化状态 → 拒绝并交用户按 v2 同步/口令流程处理，不得写旧对象/旧 SourceSyncState
    if (p.isVersionedPrimarySource && await p.isVersionedPrimarySource(s.id)) {
      pendingReset.value = null
      fail(new Error(t('cloudCard.resetVersionedUnsupported')))
      return
    }
    const st = await p.loadSourceState(s.id)
    const knownRev = st.lastKnownRemoteRev ?? 0
    const vaultJson = p.readVaultJson()
    await pushEnvelope({
      backend: createCloudBackend(cred),
      path: s.retention.type === 'keep' ? resolveTimestampPath(cred, new Date()) : resolveObjectPath(cred),
      vaultJson,
      password: props.sessionSecret,
      profile: p.kdfProfile?.(),
      sync: { rev: knownRev + 1, deviceId: await p.deviceId(), baseRev: knownRev, baseContentHash: await contentHashVault(st.baseSnapshot ?? vaultJson) },
    })
    await p.saveSourceState(s.id, {
      ...st,
      lastKnownRemoteRev: knownRev + 1,
      baseSnapshot: vaultJson,
    })
    statusMap.value[s.id] = t('cloudCard.reset')
    resettableBackends.value = resettableBackends.value.filter((x) => x !== s.id)
    pendingReset.value = null
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

/** 定时同步间隔选项（value=分钟数，number 直传回写不再经字符串转换；F6 收口换 MdSelect；R7 收 cardShared 选项工厂） */
const INTERVAL_OPTIONS = intervalOptions(t, 'cloudCard')
/** 同 (kind, name) 组内出现重复名称才提示（审查 Minor）：同名源无法凭名称区分需改名；
 *  不同 kind 同名/各源异名均无需提示（原判定「任两源不同名即提示」与文案语义相反） */
const hasDuplicateNames = computed(() => {
  const counts = new Map<string, number>()
  for (const s of sources.value) {
    const k = `${s.kind}\n${s.name}`
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return [...counts.values()].some((n) => n > 1)
})
</script>

<template>
  <section v-if="platform" class="card cloud">
    <h2>{{ t('cloudCard.title') }}</h2>
    <!-- T4 云凭据失效警示（自 SyncCard 归位，spec §5 ⑤）：消失途径=重新授权后手动同步成功
         （platform.onManualSynced → 宿主复位镜像）或重启宿主页——本组件只读渲染，复位在宿主 -->
    <p v-if="authFailed" class="warn" role="alert">{{ t('cloudCard.authFailed') }}</p>
    <!-- 冲突强提示区块（spec §4，T11）：条目裁决列表置顶于源行之前；无 store（popup 等宿主）或
         锁定态（store 已清空）自然隐藏。副本列表仅 extension（listConflictCopies 平台能力）渲染 -->
    <div v-if="conflictCount > 0" class="conflict-block" role="alert">
      <p class="block-title">{{ t('cloudCard.conflictTitle') }}</p>
      <p class="conflict-banner">{{ t('cloudCard.conflictBanner', { count: conflictCount }) }}</p>
      <!-- 仅渲染非空列表（Minor 3：v2-only 时不再输出空 legacy ul）；两列表共用 in-flight 禁用 -->
      <MergeConflictList v-if="mergeConflicts.length > 0" :conflicts="mergeConflicts" :disabled="resolvingConflict" @resolve="onResolveConflict" />
      <template v-if="versionedConflicts.length > 0">
        <p class="conflict-subtitle">{{ t('cloudCard.versionedConflictTitle') }}</p>
        <VersionedConflictList
          :conflicts="versionedConflicts"
          :entries="vaultEntries"
          :tags="vaultTags"
          :disabled="resolvingConflict"
          @resolve="onResolveVersionedConflict"
        />
      </template>
    </div>
    <div v-if="conflictCopies.length > 0" class="copies-block">
      <p class="block-title">{{ t('cloudCard.copiesTitle') }}</p>
      <div v-for="c in conflictCopies" :key="c.name" class="copy-row">
        <span class="copy-name">{{ c.name }}</span>
        <MdButton variant="text" class="copy-export" :aria-label="t('cloudCard.copyExportAria', { name: c.name })" @click="onExportCopy(c.name)">{{ t('cloudCard.copyExport') }}</MdButton>
      </div>
    </div>
    <div v-for="(s, i) in sources" :key="s.id" class="target">
      <div class="target-head">
        <MdSwitch v-model="s.enabled" :aria-label="t('cloudCard.ariaEnabled', { name: displaySourceName(s.name, t) })" @update:model-value="onEnabledToggled" />
        <strong>{{ displaySourceName(s.name, t) }}</strong>
        <!-- 角色互斥展示/切换（spec §2 活动目标单选）：选举 primary 时原 primary 自动降 replica -->
        <MdSegmentedButton
          class="target-role" :options="ROLE_OPTIONS" :model-value="s.role"
          :aria-label="t('cloudCard.roleAria', { name: displaySourceName(s.name, t) })"
          @update:model-value="onRoleChange(s, $event)"
        />
        <MdButton variant="text" class="target-toggle" @click="expanded = expanded === i ? -1 : i">{{ expanded === i ? t('cloudCard.collapse') : t('cloudCard.configure') }}</MdButton>
        <MdButton variant="text" danger class="target-remove" :disabled="busy || pendingAdopt !== null" @click="askRemove(s.id)">{{ t('cloudCard.remove') }}</MdButton>
      </div>
      <template v-if="expanded === i">
        <div class="fields">
          <MdTextField v-model="s.name" :label="t('cloudCard.nameLabel')" :placeholder="t('cloudCard.namePlaceholder')" :aria-label="t('cloudCard.sourceNameAria')" autocomplete="off" />
          <!-- F3/D4:gdrive 后端时间戳文件名不生效,keep 等价覆盖——隐藏保留策略配置消歧义
               (README 已知限制②;多对象保留挂账) -->
          <div v-if="s.kind !== 'gdrive'" class="retention-row">
            <MdSegmentedButton
              :options="RETENTION_OPTIONS" :model-value="s.retention.type" :aria-label="t('cloudCard.retentionAria')"
              @update:model-value="onRetentionType(s, $event)"
            />
            <MdTextField
              v-if="s.retention.type === 'keep'" class="keep-n"
              :model-value="String(s.retention.n)" type="number" :label="t('cloudCard.keepCountLabel')" :aria-label="t('cloudCard.keepCountLabel')"
              :disabled="busy" @update:model-value="onKeepN(s, $event)"
            />
            <!-- ③ 保留天数：>0 时仅删「超份数且超龄」的云端旧份（days=0=仅按份数），随保存凭据统一落盘 -->
            <MdTextField
              v-if="s.retention.type === 'keep'" class="keep-days"
              :model-value="String(s.retention.days ?? 0)" type="number" :min="0" :label="t('cloudCard.keepDaysLabel')" :aria-label="t('cloudCard.keepDaysLabel')"
              :disabled="busy" @update:model-value="onKeepDays(s, $event)"
            />
          </div>
        </div>
        <!-- 单源凭据字段区抽 CloudCredFields 子组件（R7）：gdrive/onedrive 两段逐字模板经
             isOAuthCapableDraft 守卫合并为一段（token 文案按 backend 三元取键）；嵌套字段就地
             编辑=编辑副本语义不变，草稿整体替换仍在父级 credDrafts；retention 供目标路径预览分支 -->
        <CloudCredFields :draft="credDrafts[s.id]" :busy="busy" :retention="s.retention" :proxy-support="platform.proxySupport === true" />
        <!-- 云端备份区块（plan23 §1）：手动刷新按需加载；空态按保留模式分流说明 -->
        <div class="cloud-backups">
          <div class="cloud-backups-head">
            <span class="cloud-backups-title">{{ t('cloudCard.backupsTitle') }}</span>
            <MdButton variant="text" class="backup-refresh" :disabled="busy || confirmPending || backupsLoading[s.id] === true" @click="refreshBackups(s)">{{ t('cloudCard.backupsRefresh') }}</MdButton>
          </div>
          <p v-if="backupsError[s.id]" class="hint">{{ backupsError[s.id] }}</p>
          <template v-if="backupsFor(s.id)">
            <p v-if="backupsFor(s.id)!.items.length === 0" class="hint">
              {{ s.retention.type === 'overwrite' ? t('cloudCard.backupsEmptyOverwrite') : t('cloudCard.backupsEmpty') }}
            </p>
            <template v-else>
              <p v-if="!backupsFor(s.id)!.complete" class="hint">{{ t('cloudCard.backupsTruncated') }}</p>
              <ul class="cloud-backup-list">
                <li v-for="b in backupsFor(s.id)!.items" :key="b.path">
                  <span class="bname">{{ b.base }}</span>
                  <span v-if="b.at !== null" class="btime">{{ backupTime(b.at) }}</span>
                  <MdButton variant="text" class="backup-restore" :disabled="busy || confirmPending || !sessionSecret" @click="onRestoreClick(s, b.path)">{{ t('cloudCard.backupRestore') }}</MdButton>
                  <MdButton v-if="platform.saveBackupFile" variant="text" class="backup-export" :disabled="busy || confirmPending" @click="onBackupExport(s, b.path, b.base)">{{ t('cloudCard.backupExport') }}</MdButton>
                  <MdButton variant="text" danger class="backup-delete" :disabled="busy || confirmPending" @click="askConfirm('backupDelete', `${s.id}\n${b.path}`)">{{ t('cloudCard.backupDelete') }}</MdButton>
                </li>
              </ul>
            </template>
          </template>
        </div>
      </template>
      <span v-if="statusFor(s.id)" class="target-status">{{ statusFor(s.id) }}</span>
      <MdButton
        v-if="resettableBackends.includes(s.id)" variant="text" danger class="cloud-reset"
        :disabled="busy || pendingAdopt !== null" @click="askReset(s.id)"
      >{{ t('cloudCard.resetCloud') }}</MdButton>
    </div>
    <div class="actions">
      <MdButton variant="text" class="target-add" aria-haspopup="menu" :aria-expanded="addMenuOpen ? 'true' : 'false'" @click="openAddMenu">{{ t('cloudCard.addSource') }}</MdButton>
      <!-- MdMenu 只在 open 时渲染；定位/Esc 关闭由组件负责，点选收起在 addTarget 内；triggerEl 供 Esc 回焦 -->
      <MdMenu :x="addMenuPos.x" :y="addMenuPos.y" :open="addMenuOpen" :trigger-el="addMenuTrigger" @close="addMenuOpen = false">
        <MdButton v-for="b in addableBackends" :key="b" variant="text" class="menu-item" @click="addTarget(b)">{{ BACKEND_LABEL[b] }}</MdButton>
      </MdMenu>
      <!-- F11：存在非本机 http 明文地址时保存前要求显式确认（勾选随保存复位，复用需重新勾选） -->
      <MdCheckbox
        v-if="needsPlaintextAck" :model-value="plaintextAck" :disabled="busy"
        :label="t('cloudCard.plaintextAckLabel')" :aria-label="t('cloudCard.plaintextAckLabel')" @update:model-value="plaintextAck = $event"
      />
      <MdButton class="creds-save" :disabled="busy" @click="onSaveCreds">{{ t('cloudCard.saveCreds') }}</MdButton>
      <!-- 挂起禁用收 confirmPattern.anyPending（R7）：adopt/reset/remove 任一确认行展开即禁用 -->
      <MdButton class="cloud-sync" :disabled="busy || !sessionSecret || confirmPending" :title="t('cloudCard.syncNowHint')" @click="onSync">{{ t('cloudCard.syncNow') }}</MdButton>
    </div>
    <!-- 逐源进度（spec §5 ⑥，T11）：宿主 runner onProgress 经 cloudSyncBridge 驱动；
         done<total 才显示（轮末 (total,total) 自动隐藏），自动/跟随轮与手动预览轮同样可见 -->
    <p v-if="progress !== null && progress.done < progress.total" class="sync-progress" role="status">
      <span class="spinner" aria-hidden="true" />{{ t('cloudCard.progressOf', { done: progress.done, total: progress.total }) }}
    </p>
    <p v-if="!sessionSecret" class="hint">{{ t('cloudCard.setPwHint') }}</p>
    <p v-if="hasDuplicateNames" class="hint">{{ t('cloudCard.duplicateNamesHint') }}</p>
    <div v-if="platform.autoPrefs" class="auto-block">
      <p class="hint">{{ t('cloudCard.autoHint') }}</p>
      <div class="auto-row">
        <div class="auto-item">
          <MdSwitch :model-value="autoPrefs.onChange" :aria-label="t('cloudCard.autoOnChange')" @update:model-value="onAutoOnChange" />
          <span>{{ t('cloudCard.autoOnChange') }}</span>
        </div>
        <div class="auto-item">
          <MdSwitch :model-value="autoPrefs.onInterval" :aria-label="t('cloudCard.autoInterval')" @update:model-value="onAutoIntervalToggle" />
          <span>{{ t('cloudCard.autoInterval') }}</span>
        </div>
        <div class="auto-item">
          <MdSelect
            :model-value="autoPrefs.intervalMinutes" :options="INTERVAL_OPTIONS"
            :label="t('cloudCard.intervalLabel')" :aria-label="t('cloudCard.intervalAria')" @update:model-value="onIntervalChange"
          />
        </div>
      </div>
      <span v-if="platform.loadAutoStatus" class="auto-status">{{ t('cloudCard.lastAuto', { status: autoStatus ?? t('cloudCard.none') }) }}</span>
    </div>
    <div v-if="pendingAdopt" class="confirm-row">
      <span>{{ t('cloudCard.adoptConfirm') }}</span>
      <MdButton danger :disabled="busy" @click="onConfirmAdopt">{{ t('cloudCard.adoptBtn') }}</MdButton>
      <MdButton variant="text" :disabled="busy" @click="onCancelAdopt">{{ t('cloudCard.cancel') }}</MdButton>
    </div>
    <div v-if="pendingReset" class="confirm-row reset-confirm-row">
      <span>{{ t('cloudCard.resetConfirm', { name: sourceName(pendingReset) }) }}</span>
      <MdButton danger :disabled="busy" @click="onConfirmReset">{{ t('cloudCard.confirmReset') }}</MdButton>
      <MdButton variant="text" :disabled="busy" @click="onCancelReset">{{ t('cloudCard.cancel') }}</MdButton>
    </div>
    <div v-if="pendingRestore" class="confirm-row backup-restore-row">
      <span>{{ t('cloudCard.backupRestoreConfirm', { name: restoreTargetName() }) }}</span>
      <MdButton danger class="backup-restore-confirm" :disabled="busy || !sessionSecret" @click="onConfirmBackupRestore">{{ t('cloudCard.backupRestoreBtn') }}</MdButton>
      <MdButton variant="text" class="backup-restore-cancel" :disabled="busy" @click="onCancelBackupRestore">{{ t('cloudCard.cancel') }}</MdButton>
    </div>
    <div v-if="pendingDelete" class="confirm-row backup-delete-row">
      <span>{{ t('cloudCard.backupDeleteConfirm', { name: deleteTarget().name }) }}</span>
      <!-- gist 伪删如实标注（spec §3）：PATCH content='' 非真删，骨架残留但列表/滚动清理即刻不可见 -->
      <span v-if="deleteTarget().source?.kind === 'gist'" class="hint gist-delete-note">{{ t('cloudCard.gistDeleteNote') }}</span>
      <MdButton danger class="backup-delete-confirm" :disabled="busy" @click="onConfirmBackupDelete">{{ t('cloudCard.confirmDelete') }}</MdButton>
      <MdButton variant="text" class="backup-delete-cancel" :disabled="busy" @click="onCancelBackupDelete">{{ t('cloudCard.cancel') }}</MdButton>
    </div>
    <div v-if="pendingRemove" class="confirm-row remove-confirm-row">
      <!-- 锁定态无法立即删除保管区凭据（缓存为空不误触未解锁 reject）：如实提示改由解锁后对账清理 -->
      <span v-if="sessionSecret">{{ t('cloudCard.removeConfirmUnlocked', { name: sourceName(pendingRemove) }) }}</span>
      <span v-else>{{ t('cloudCard.removeConfirmLocked', { name: sourceName(pendingRemove) }) }}</span>
      <MdButton danger :disabled="busy" @click="onConfirmRemove">{{ t('cloudCard.confirmRemove') }}</MdButton>
      <MdButton variant="text" :disabled="busy" @click="onCancelRemove">{{ t('cloudCard.cancel') }}</MdButton>
    </div>
    <div v-if="msg" :class="msgKind" role="status">{{ msg }}</div>
    <!-- manual 合并预览对话框（spec §4）：槽位驱动（cloudSyncBridge 挂起征询非空即打开）；
         确认=runner 重跑 apply，取消/卸载=runner 记跳过态（预览只读，两端零痕迹） -->
    <MergePreviewDialog :open="pendingConfirm !== null" :preview="pendingConfirm?.preview ?? null" @confirm="settleMergeConfirm(true)" @cancel="settleMergeConfirm(false)" />
  </section>
</template>

<style scoped>
/* 卡片边界由外层 MdCard outlined 统一提供(M3 双描边裁定,2026-09-16 审查 X1);本组件只负责内容排版 */
.card { display: flex; flex-direction: column; gap: 8px; }
h2 { font-size: var(--md-sys-typescale-title-medium); margin: 0; }
.target { display: flex; flex-direction: column; gap: 6px; border-bottom: 1px solid var(--md-sys-color-outline-variant); padding-bottom: 6px; }
.target-head { display: flex; align-items: center; gap: 8px; font-size: var(--md-sys-typescale-body-medium); }
.target-head strong { flex: 1; }
.target-status { font-size: var(--md-sys-typescale-body-small); opacity: .8; }
.fields { display: flex; flex-direction: column; gap: 6px; }
.retention-row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
.keep-n { width: 120px; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.auto-block { display: flex; flex-direction: column; gap: 4px; }
.auto-row { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
.auto-item { display: flex; align-items: center; gap: 8px; font-size: var(--md-sys-typescale-body-medium); }
.auto-status { font-size: var(--md-sys-typescale-body-small); opacity: .65; }
.confirm-row { display: flex; align-items: center; gap: 8px; font-size: var(--md-sys-typescale-body-medium); flex-wrap: wrap; }
/* 「添加源」菜单项（MdMenu 容器自带定位与外观；MdButton text 形收紧为菜单项排版，同 CodesPage ctx-item）：
 * 高度收口 menu-surface 48px 基线（原 36px 与 ctx-item 48px 不一致，Task 3） */
.menu-item { display: block; width: 100%; min-height: 48px; justify-content: flex-start; border-radius: 0; font-size: var(--md-sys-typescale-body-medium); text-align: left; padding: 0 14px; }
.hint { font-size: var(--md-sys-typescale-body-small); opacity: .65; margin: 0; }
.ok { color: var(--md-sys-color-primary); font-size: var(--md-sys-typescale-body-medium); }
.err { color: var(--md-sys-color-error); font-size: var(--md-sys-typescale-body-medium); }
.warn { color: var(--md-sys-color-tertiary); font-size: var(--md-sys-typescale-body-medium); margin: 0; }
/* 冲突强提示区块（spec §4）：error 容器底色 + 顶部置位，弱感知小字升级为显眼块 */
.conflict-block { display: flex; flex-direction: column; gap: 6px; padding: 10px; border-radius: 12px;
  background: var(--md-sys-color-error-container); color: var(--md-sys-color-on-error-container); }
.block-title { margin: 0; font-size: var(--md-sys-typescale-title-small); font-weight: 500; }
.conflict-banner { margin: 0; font-size: var(--md-sys-typescale-body-medium); }
.conflict-subtitle { margin: 4px 0 0; font-size: var(--md-sys-typescale-title-small); font-weight: 500; }
.copies-block { display: flex; flex-direction: column; gap: 4px; }
.copy-row { display: flex; align-items: center; gap: 8px; font-size: var(--md-sys-typescale-body-small); }
.copy-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .8; }
/* 逐源进度行（spec §5 ⑥）：CSS spinner + 「x/y 源完成」 */
.sync-progress { display: flex; align-items: center; gap: 8px; margin: 0; font-size: var(--md-sys-typescale-body-medium); }
.spinner { width: 14px; height: 14px; border-radius: 50%; flex: none;
  border: 2px solid var(--md-sys-color-primary); border-top-color: transparent;
  animation: cloud-spin 1s linear infinite; }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
@keyframes cloud-spin { to { transform: rotate(360deg); } }
/* 云端备份区块（plan23 §1）：标题行+刷新；列表行名+时间小字（对齐 BackupCard.backup-list 观感） */
.cloud-backups { display: flex; flex-direction: column; gap: 4px; }
.cloud-backups-head { display: flex; align-items: center; gap: 8px; }
.cloud-backups-title { font-size: var(--md-sys-typescale-title-small); font-weight: 500; }
.cloud-backup-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.cloud-backup-list li { display: flex; align-items: center; gap: 8px; font-size: var(--md-sys-typescale-body-small); }
.cloud-backup-list .bname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cloud-backup-list .btime { opacity: .65; flex: none; }
</style>
