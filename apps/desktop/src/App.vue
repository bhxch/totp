<script setup lang="ts">
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { StorageAdapter } from '@totp/core'
import { LockScreen, NavigationShell, PersistErrorBanner, ToastHost, type IconStore, type VueStore, useToast } from '@totp/ui'
import { computed, onMounted, onScopeDispose, ref, shallowRef } from 'vue'
import { createDesktopAutoChannels } from './autoBackup'
import { createBackupPlatform, createImportSchemesApi } from './backupPlatform'
import { createCloudPlatform, createDesktopCloudSync } from './cloudPlatforms'
import { createDesktopCopy } from './desktopCopy'
import McpConsentDialog from './McpConsentDialog.vue'
import {
  createDesktopApprovalQueue, createDesktopMcpDeps, createDesktopShell, createDevtoolsPlatform, createLegacyMigrations,
  createMcpConsentFlow, createMcpPlatform, createReleasePlatform, persistFailed, useDesktopI18n,
} from './desktopShell'
import { createSecurityPlatform } from './securityPlatform'
import { desktopUaFlags, unlockNamingFor } from './unlockNaming'

// store 必须浅包装（T14 审查根修）：深 ref 会对值做 reactive 深代理，代理 get 对嵌套
// ref/computed 成员自动解包——闭包 `store.value.locked.value` / 组件 prop `props.store.X.value`
// 在深 ref 下全部得 undefined/TypeError（探针 storeWrap.test 实证），曾致自动备份/云同步恒跳过、
// creds/kdfProfile/锁定判定全族失效。shallowRef 下 .value 即原始对象，成员保持真 ref 语义；
// vault/settings 自身是 reactive，响应式不受影响。模板顶层解包只解一层，locked 经下方 computed 暴露。
// P4 拆分后本组件为薄壳：模板消费的响应式宿主 + i18n 胶水 + 各工厂装配 + 壳层编排挂载。
const store = shallowRef<VueStore | null>(null)
/** 模板锁定态（shallowRef 嵌套成员不再被模板隐式解包，显式顶层暴露） */
const locked = computed(() => store.value?.locked.value ?? false)
const icons = ref<IconStore | null>(null)
const loadError = ref('')
// i18n 胶水收敛至 desktopShell.useDesktopI18n(R13,与 MiniApp 同款实现):
// app 引用在 setup 同步段捕获;插件只能装入一次,mountI18n 重复调用为 no-op
const { tr, mountI18n } = useDesktopI18n()

// ---------- 共享闭包（各平台工厂的单一事实源）----------
// adapter 在壳层 init（createTauriFs）就绪后经 setAdapter 赋值；工厂闭包实时读取
// （旧单页 仅在 store 就绪后渲染，不会读到 null）
let fsAdapter: StorageAdapter | null = null
const getAdapter = (): StorageAdapter | null => fsAdapter
const getStore = (): VueStore | null => store.value

// ---------- 平台与 runner 装配（各工厂模块，setup 期一次性装配）----------
// 导入映射方案存取（坏 JSON → 空表容错）与备份平台 18 成员（含 lastImportPick 成对缓存、
// 对话框过滤器调用时取词）抽至 backupPlatform.ts
const schemesApi = createImportSchemesApi({ getAdapter })
const backupPlatform = createBackupPlatform({ getStore, getAdapter, tr })
// 云平台与自动云 runner（revSeal 三态/retentionNotes 拼接后清空内聚工厂）抽至 cloudPlatforms.ts
// cloudSync 先行创建：cloudPlatform 的版本化手动入口/重置判定闭包引用同一 runner 实例
const cloudSync = createDesktopCloudSync({ getStore, getAdapter, tr })
const cloudPlatform = createCloudPlatform({
  getStore, getAdapter, tr,
  runVersionedManualSync: (pairs) => cloudSync.runVersionedManual(pairs),
  isVersionedPrimarySource: (id) => cloudSync.isVersionedPrimarySource(id),
})
// 自动备份双通道装配抽至 autoBackup.ts：store 未就绪时 isLocked 兜底 true → decideAutoRun skip，
// 保证锁定态/未初始化永不自动写
const auto = createDesktopAutoChannels({ getStore, getAdapter, doCloudSync: () => cloudSync.run() })
// 安全平台（dpapi 通道/F3 迁移/UA 命名）抽至 securityPlatform.ts + unlockNaming.ts；
// naming 保持「调用时求值」：computed 求值与 label getter 读取均在 i18n 装入后，
// 经 tr 内部 locale ref 建立响应依赖（locale 切换联动）
const ua = navigator.userAgent
const uaFlags = desktopUaFlags(ua)
const unlockNaming = () => unlockNamingFor(uaFlags, tr)
const securityFactory = createSecurityPlatform({ getStore, tr, naming: unlockNaming, flags: uaFlags, ua })
const dpapiOps = securityFactory.dpapi
// ABE 通道直传 LockScreen（§0.3/T7 静默解锁 abe 优先 dpapi 回退；与 SecurityCard :abe 共用同一对象）
const abeOps = securityFactory.abe
const securityPlatform = securityFactory.platform
const migrateDekWrapToEntropyBound = securityFactory.migrateDekWrapToEntropyBound
// 旧数据迁移编排（双汇合点：壳层 initStore 后 + LockScreen @unlocked）抽至 desktopShell.ts
const runLegacyMigrations = createLegacyMigrations({ getStore, getAdapter, migrateDekWrapToEntropyBound })

// ---------- 复制编排 / 审批队列 / 配置平台 ----------
// 复制编排（stage + 30s 清剪贴板武装）抽至 desktopCopy.ts；Rust 边界在此接线。
// R3-I1：复制成败反馈上移宿主——desktopCopy 按写入结果 resolve boolean，此处 toast
// （成功「已复制」/失败 error toast），替代原 copyFailed 横幅（设计 §3.2，三宿主一致）；
// CodesPage emit 无回执不再自弹成功提示，任何失败路径不再出现成功 toast
const toast = useToast()
const { copyToClipboard } = createDesktopCopy({
  isEnabled: () => store.value?.settings.clipboardClearEnabled === true,
  stage: (value) => invoke('stage_clipboard_write', { value }).then(() => {}),
  clearIfStaged: () => invoke('clipboard_clear_if_staged').then(() => {}),
})
async function onCopy(code: string) {
  const ok = await copyToClipboard(code)
  if (ok) toast.show(tr('desktop.copied'))
  else toast.show(tr('desktop.copyFailed'), 'error')
}
// 首连审批队列（原单槽位 approval 的并发根修，见 mcpApprovalQueue.ts）。审批窗独立于锁定态
// （锁定时取码在桥内报 vault locked，属预期）；队列创建与回执接线抽至 desktopShell.ts
const approvalQueue = createDesktopApprovalQueue()
/** 模板消费的队首待审批；null=无待审批 */
const approval = approvalQueue.current
const { onApprovalAction, onToolAllow, onConsentClose } = createMcpConsentFlow(approvalQueue)
// MCP/远程调试/释放策略配置平台适配器抽至 desktopShell.ts；MCP 卡复制成功反馈走卡内
// 「已复制」标签，失败（原全局横幅兜底，R3-I1 移除）此处补 error toast 不回退为静默
const mcpPlatform = createMcpPlatform({
  copyText: async (value) => {
    if (!(await copyToClipboard(value))) toast.show(tr('desktop.copyFailed'), 'error')
  },
})
const devtoolsPlatform = createDevtoolsPlatform()
const releasePlatform = createReleasePlatform()
// MCP 桥依赖（requireEntries 锁定门控/tagsOf/triggers 前置判定）抽至 desktopShell.ts
const mcpDeps = createDesktopMcpDeps({
  getStore,
  runSync: () => cloudSync.run('manual'),
  runBackup: () => auto.runBackupNow(),
})

// ---------- 壳层编排（onMounted 初始化全编排 + 卸载清理，时序=行为契约）----------
const shell = createDesktopShell({
  store,
  icons,
  loadError,
  setAdapter: (a) => { fsAdapter = a },
  auto,
  mountI18n,
  runLegacyMigrations,
  approvalQueue,
  mcpDeps,
  // Critical 1：store onMounted 就绪后懒绑定 v2 冲突解决器（setup 期 getStore() 仍为 null）
  onStoreReady: () => cloudSync.ensureVersionedConflictResolver(),
})
onMounted(() => { void shell.init() })
onScopeDispose(() => shell.dispose())

// 设置页「关于」卡版本号（core:default capability 已含 getVersion 许可）；失败静默，页面显示占位符
const appVersion = ref('')
onMounted(() => {
  getVersion().then((v) => { appVersion.value = v }).catch((e) => console.warn('[appVersion]', e))
})

/** Rail 底部「隐藏到托盘」：原 header 按钮迁移为 Shell 动作（失焦自动隐藏开关迁至设置页）。
 *  label 用 getter 读取时取词（Shell 渲染期晚于 i18n 装入，随 locale 联动） */
const railActions = [{ get label() { return tr('desktop.hideToTray') }, onClick: () => void getCurrentWindow().hide() }]
</script>
<template>
  <!-- R16⑤（评审 A2 方案 a）：落盘失败常驻告警，与主体并列不互斥 -->
  <PersistErrorBanner :show="persistFailed" :text="tr('app.persistError')" />
  <div v-if="loadError && !store" class="error">{{ tr('desktop.loadFailed', { message: loadError }) }}</div>
  <!-- 解锁成功回调补跑迁移（plan16 T14，幂等）：口令/PRF 解锁各路径在 LockScreen 内 emit unlocked -->
  <LockScreen v-else-if="store && locked" :store="store" :dpapi="dpapiOps" :abe="abeOps" @unlocked="runLegacyMigrations" />
  <NavigationShell v-else-if="store" :store="store" :platform="backupPlatform" :security-platform="securityPlatform" :cloud-platform="cloudPlatform" :icons="icons" :schemes-api="schemesApi" :rail-actions="railActions" :mcp-platform="mcpPlatform" :devtools-platform="devtoolsPlatform" :release-platform="releasePlatform" :app-version="appVersion" @copy="onCopy" />
  <!-- MCP 首连审批/工具确认独立于上方 v-if 链：锁定态也要能弹（plan17 T10）；t 走壳层 tr（desktop 无 useI18n 注入） -->
  <!-- 关闭（Esc/遮罩/工具 Deny）按通道分流 deny：首连回执进 60s 冷却，工具确认回 result:false（逐次即焚）——
       否则 "approval pending" 诱导 AI 每 10s 重试、对话框反复重开抢焦点 -->
  <McpConsentDialog :open="approval !== null" :request="approval" :t="tr" @resolve="onApprovalAction" @allow="onToolAllow" @close="onConsentClose" />
  <!-- 全局 toast 渲染端（P3 item-layout toast 设计）：无 props 直读模块态，固定底部居中悬浮 -->
  <ToastHost />
</template>

<style>
body { font-family: system-ui, sans-serif; margin: 0; }
.error { color: var(--md-sys-color-error); padding: 16px; }
</style>
