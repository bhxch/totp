<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AppSettings } from '@totp/core'
import { httpsTimeSourceIds, ntpTimeSourceIds } from '@totp/core'
import { useI18n } from 'vue-i18n'
import type { DevtoolsPlatform } from '../components/devtoolsPlatform'
import type { McpPlatform } from '../components/mcpCard'
import type { ReleasePlatform } from '../components/releasePlatform'
import type { SecurityPlatform } from '../components/securityPlatform'
import DevtoolsCard from '../components/DevtoolsCard.vue'
import McpServerCard from '../components/McpServerCard.vue'
import ReleaseCard from '../components/ReleaseCard.vue'
import MdButton from '../components/md/MdButton.vue'
import MdCard from '../components/md/MdCard.vue'
import MdSegmentedButton from '../components/md/MdSegmentedButton.vue'
import MdSelect from '../components/md/MdSelect.vue'
import MdSwitch from '../components/md/MdSwitch.vue'
import MdTextField from '../components/md/MdTextField.vue'
import type { VueStore } from '../store'
import { THEME_PALETTES, type ThemeModeValue, useTheme } from '../theme/useTheme'
import { timeSource, timeSourceProfileFor } from '../timeSource'
import { ALIGNED_EPS_MS, useTimeSyncAction } from '../composables/useTimeSyncAction'
import { compareVersions, fetchLatestRelease, type LatestRelease } from '../updateCheck'

const props = withDefaults(defineProps<{
  /** 全局响应式 store（settings 读写源；NavigationShell pageProps 按 /settings 分发） */
  store: VueStore
  /** 安全平台实现；仅其 setClipboardClear 存在才渲染剪贴板自动清除项 */
  securityPlatform?: SecurityPlatform | null
  /** 桌面端宿主 → 渲染失焦自动隐藏（blurHideEnabled 为桌面专属行为） */
  showDesktop?: boolean
  /** 扩展端宿主 → 渲染 URL 过滤开关与 popup 关闭延迟 */
  showExtension?: boolean
  /** MCP 平台实现；null（扩展宿主缺省）时整卡不渲染（桌面专属） */
  mcpPlatform?: McpPlatform | null
  /** 开发者平台实现（桌面宿主桥接 devtools_* 命令）；null 时开发者卡不渲染（桌面专属） */
  devtoolsPlatform?: DevtoolsPlatform | null
  /** 释放策略平台实现（桌面宿主桥接 release_policy_* 命令）；null 时释放卡不渲染（桌面专属） */
  releasePlatform?: ReleasePlatform | null
  /** 本应用版本号（扩展宿主取 manifest version、桌面宿主取 Tauri app version）；缺省显示占位符，
   *  更新检查仍可用（仅展示远端最新版本号） */
  appVersion?: string
}>(), { securityPlatform: null, showDesktop: false, showExtension: false, mcpPlatform: null, devtoolsPlatform: null, releasePlatform: null })

// 解构出顶层 writable computed：模板自动解包，v-model/赋值直达 useTheme 的 set
// （set 内部已写 settings + localStorage 镜像 + commitSettings，无需页面重复处理）
const { mode, color, resolvedMode } = useTheme(props.store)

// D2 抽串：设置页文案走 i18n（settingsPage.*）；选项表为 computed——locale 切换后文案联动
const { t } = useI18n()

const MODE_OPTIONS = computed<Array<{ value: ThemeModeValue; label: string }>>(() => [
  { value: 'auto', label: t('settingsPage.modeAuto') },
  { value: 'light', label: t('settingsPage.modeLight') },
  { value: 'dark', label: t('settingsPage.modeDark') },
])

/** 当前生效模式文案（resolvedMode 由 useTheme 按 auto+系统偏好解析） */
const resolvedLabel = computed(() => (resolvedMode.value === 'dark' ? t('settingsPage.modeDark') : t('settingsPage.modeLight')))

/** 色板显示名（D2）：palettes.json 的 zh label 为数据文件不在 i18n 侧，按 id 映射到 settingsPage.palette.* */
const paletteLabel = (id: string): string => t(`settingsPage.palette.${id}`)

// Task 6 审查裁定：设置项直写 settings + commitSettings，不做「条件否决 v-model」
type BoolKey = 'blurHideEnabled' | 'urlFilterEnabled' | 'clipboardClearEnabled' | 'rememberTagFilter'
async function setBool(key: BoolKey, v: boolean): Promise<void> {
  props.store.settings[key] = v
  await props.store.commitSettings()
}

/** 云同步跟随开关（跨端同步 T3）：syncPrefs 嵌套字段不在顶层 BoolKey 内，单独 setter */
async function setAutoFollow(v: boolean): Promise<void> {
  props.store.settings.syncPrefs.autoFollow = v
  await props.store.commitSettings()
}

// ---------- 语言选择（D1）：MdSelect emit 值为泛化 string|number，赋值前收敛回 AppSettings['locale'] ----------
const LOCALE_OPTIONS = computed<Array<{ value: AppSettings['locale']; label: string }>>(() => [
  { value: 'auto', label: t('settingsPage.localeAuto') },
  { value: 'zh', label: t('settingsPage.localeZh') },
  { value: 'en', label: t('settingsPage.localeEn') },
])
/** 语言切换：写 settings.locale 后 commitSettings 落盘；i18n locale 由 createAppI18n 的 watch 联动 */
async function setLocale(v: string | number): Promise<void> {
  props.store.settings.locale = v as AppSettings['locale']
  await props.store.commitSettings()
}

/** 纯黑（AMOLED）对比度档（Task 20）：开关语义映射到 'standard' | 'amoled'；css 覆盖层仅在暗色观感生效 */
async function setThemeContrast(v: boolean): Promise<void> {
  props.store.settings.themeContrast = v ? 'amoled' : 'standard'
  await props.store.commitSettings()
}

/** popup 关闭延迟（毫秒）：number 语义输入，空串/非法/负值忽略不落盘，小数取整落盘 */
async function setPopupDelay(v: string): Promise<void> {
  if (v.trim() === '') return
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return
  props.store.settings.popupCloseDelayMs = Math.round(n)
  await props.store.commitSettings()
}

// ---------- 时间源卡（plan24 spec §6）：模式切换/首选源/立即同步/状态行 ----------
// 单例可被宿主覆盖安装（桌面 mini 聚焦重载 store 后再装一次）——不捕获实例，一律现取
// timeSource()，避免读到被换掉的旧实例的状态
const { syncing: timeSyncing, syncNow: timeSyncNow } = useTimeSyncAction()

/** 源 id → i18n label 键映射（id 单一事实源在 core；两组合并供状态行「来源 xx」展示，
 *  桌面 SNTP 降级可能命中 taobao-api，故扩展源 label 在桌面状态行同样可达） */
const SOURCE_LABEL_KEYS: Record<string, string> = {
  'taobao-api': 'settingsPage.timeSourceSrcTaobaoApi',
  'suning-api': 'settingsPage.timeSourceSrcSuningApi',
  baidu: 'settingsPage.timeSourceSrcBaidu',
  qq: 'settingsPage.timeSourceSrcQq',
  gitee: 'settingsPage.timeSourceSrcGitee',
  jd: 'settingsPage.timeSourceSrcJd',
  'cloudflare-trace': 'settingsPage.timeSourceSrcCloudflareTrace',
  aliyun: 'settingsPage.timeSourceSrcAliyun',
  tencent: 'settingsPage.timeSourceSrcTencent',
  'tencent-time1': 'settingsPage.timeSourceSrcTencentTime1',
  neu: 'settingsPage.timeSourceSrcNeu',
  'cn-pool': 'settingsPage.timeSourceSrcCnPool',
  tuna: 'settingsPage.timeSourceSrcTuna',
  windows: 'settingsPage.timeSourceSrcWindows',
  // 国际链（2026-11-13 全球链补齐）
  timeapi: 'settingsPage.timeSourceSrcTimeapi',
  'cloudflare-204': 'settingsPage.timeSourceSrcCloudflare204',
  microsoft: 'settingsPage.timeSourceSrcMicrosoft',
  'time-cloudflare': 'settingsPage.timeSourceSrcTimeCloudflare',
  pool: 'settingsPage.timeSourceSrcPool',
  'time-nist': 'settingsPage.timeSourceSrcTimeNist',
  'time-apple': 'settingsPage.timeSourceSrcTimeApple',
  nict: 'settingsPage.timeSourceSrcNict',
  'europe-pool': 'settingsPage.timeSourceSrcEuropePool',
  'asia-pool': 'settingsPage.timeSourceSrcAsiaPool',
  ubuntu: 'settingsPage.timeSourceSrcUbuntu',
}
function sourceLabel(id: string | null): string {
  return id && SOURCE_LABEL_KEYS[id] ? t(SOURCE_LABEL_KEYS[id]!) : (id ?? '')
}

const TIME_SOURCE_MODE_OPTIONS = computed<Array<{ value: 'device' | 'network'; label: string }>>(() => [
  { value: 'device', label: t('settingsPage.timeSourceModeDevice') },
  { value: 'network', label: t('settingsPage.timeSourceModeNetwork') },
])
/** 源链剖面（2026-11-13 全球链）：由界面语言决定——'cn' 大陆链 / 'global' 国际链。
 *  语言设置可运行时切换，剖面随之联动（首选源下拉只列当前链内的源） */
const sourceProfile = computed(() => timeSourceProfileFor(props.store.settings.locale))
/** 首选源 options：auto + 平台源组（桌面=NTP 池，扩展=HTTPS 源），按当前剖面取对应链 */
const PREFERRED_OPTIONS = computed<Array<{ value: string; label: string }>>(() => [
  { value: 'auto', label: t('settingsPage.timeSourcePreferredAuto') },
  ...(props.showDesktop ? ntpTimeSourceIds(sourceProfile.value) : httpsTimeSourceIds(sourceProfile.value))
    .map((id) => ({ value: id, label: sourceLabel(id) })),
])
/** 首选源当前值：已存 id 不在当前链内（语言切换后遗留）→ 显示 auto（端侧同样按内置序兜底，
 *  该 id 仍留在状态里——切回原语言即恢复该偏好） */
const preferredSelectValue = computed(() => {
  const id = timeSource().state.value.preferredSourceId
  if (id === null) return 'auto'
  return PREFERRED_OPTIONS.value.some((o) => o.value === id) ? id : 'auto'
})
async function setTimeSourceMode(v: string) {
  const next = v === 'network' ? 'network' : 'device'
  props.store.settings.timeSource = next
  await props.store.commitSettings()
  // 切到 network 且无有效偏移：立即校准一次（spec §3-②，结果走 toast）
  if (next === 'network' && timeSource().state.value.offsetMs === null) void timeSyncNow()
}
// MdSelect emit 值为泛化 string|number（同 setLocale 先例）：源 id 皆为 string，赋值前收敛
function setPreferredSource(v: string | number) {
  void timeSource().setPreferredSource(v === 'auto' ? null : String(v))
}
/** 状态行（data-test="time-status"）：从未同步 / 失败 / 上次成功（时刻+来源+偏差方向） */
const timeSyncStatus = computed<string | null>(() => {
  const st = timeSource().state.value
  if (st.offsetMs !== null && st.syncedAt !== null) {
    const drift = Math.abs(st.offsetMs) < ALIGNED_EPS_MS
      ? t('settingsPage.timeSourceDriftAligned')
      : st.offsetMs > 0
        ? t('settingsPage.timeSourceDriftBehind', { seconds: (st.offsetMs / 1000).toFixed(1) })
        : t('settingsPage.timeSourceDriftAhead', { seconds: (Math.abs(st.offsetMs) / 1000).toFixed(1) })
    return `${t('settingsPage.timeSourceLastSync', { time: new Date(st.syncedAt).toLocaleTimeString(), source: sourceLabel(st.sourceId) })} · ${drift}`
  }
  if (st.lastAttemptFailed && st.lastAttemptAt !== null) {
    return t('settingsPage.timeSourceLastFailed', { time: new Date(st.lastAttemptAt).toLocaleTimeString() })
  }
  return null
})

// 剪贴板自动清除：与 SecurityCard 内开关同语义，设置页同步提供一份；无该能力的宿主不渲染
const hasClipboardClear = computed(() => typeof props.securityPlatform?.setClipboardClear === 'function')
// 通用卡恒渲染：即使宿主无 desktop/extension/剪贴板能力，也有「记住标签筛选」开关兜底
const hasGeneralItems = computed(() => true)

// ---------- 关于卡：版本展示 + 手动检查 GitHub 最新 release（updateCheck.ts，cloudFetch 通道） ----------
/** 纯手动触发：打开设置页不自动出网（零后台请求，匿名 GET 不涉及用户数据但尊重最小联网原则） */
const checking = ref(false)
const latest = ref<LatestRelease | null>(null)
const checkError = ref('')

async function checkUpdate(): Promise<void> {
  if (checking.value) return
  checking.value = true
  checkError.value = ''
  try {
    latest.value = await fetchLatestRelease()
  } catch (e) {
    // cloudFetch/ensureHttpOk 已把网络/HTTP 错误转成带上下文的消息，原样展示
    checkError.value = e instanceof Error ? e.message : String(e)
  } finally {
    checking.value = false
  }
}

/** 检查结果归类：upToDate=本地不落后远端；newer=远端有新版本（或本地版本未知，仅展示远端号） */
const updateState = computed<'idle' | 'uptodate' | 'newer'>(() => {
  if (!latest.value) return 'idle'
  if (props.appVersion && compareVersions(latest.value.version, props.appVersion) <= 0) return 'uptodate'
  return 'newer'
})
</script>

<template>
  <section class="page">
    <MdCard class="block">
      <template #header>{{ t('settingsPage.appearance') }}</template>
      <div class="appearance-rows">
        <div class="row">
          <span class="row-label">{{ t('settingsPage.themeMode') }}</span>
          <MdSegmentedButton v-model="mode" :options="MODE_OPTIONS" />
        </div>
        <div class="row">
          <span class="row-label">{{ t('settingsPage.themeColor') }}</span>
          <div class="dots" role="group" :aria-label="t('settingsPage.themeColor')">
            <button v-for="p in THEME_PALETTES" :key="p.id" type="button" class="theme-dot md-swatch"
              :class="{ 'theme-dot--selected': color === p.id }" :style="{ background: p.hex }"
              :data-color-id="p.id" :title="paletteLabel(p.id)" :aria-label="paletteLabel(p.id)" :aria-pressed="color === p.id"
              @click="color = p.id"
            >
              <span v-if="color === p.id" class="theme-dot__check" aria-hidden="true">✓</span>
            </button>
          </div>
        </div>
        <div class="row">
          <span class="row-label">{{ t('settingsPage.amoled') }}<span class="row-hint">{{ t('settingsPage.amoledHint') }}</span></span>
          <MdSwitch
            class="set-theme-contrast" :model-value="store.settings.themeContrast === 'amoled'"
            @update:model-value="setThemeContrast"
          />
        </div>
      </div>
      <div class="row">
        <span class="row-label">{{ t('settingsPage.language') }}</span>
        <MdSelect
          class="set-locale" :label="t('settingsPage.uiLanguage')" :aria-label="t('settingsPage.uiLanguage')"
          :model-value="store.settings.locale" :options="LOCALE_OPTIONS" @update:model-value="setLocale"
        />
      </div>
      <p class="theme-resolved">{{ t('settingsPage.resolved', { label: resolvedLabel, suffix: mode === 'auto' ? t('settingsPage.autoSuffix') : '' }) }}</p>
    </MdCard>

    <MdCard class="block">
      <template #header>{{ t('settingsPage.timeSource') }}</template>
      <div class="appearance-rows">
        <div class="row">
          <span class="row-label">{{ t('settingsPage.timeSourceMode') }}<span class="row-hint">{{ t('settingsPage.timeSourceModeHint') }}</span></span>
          <MdSegmentedButton :model-value="store.settings.timeSource" :options="TIME_SOURCE_MODE_OPTIONS" data-test="time-mode" @update:model-value="setTimeSourceMode" />
        </div>
        <template v-if="store.settings.timeSource === 'network'">
          <div class="row">
            <span class="row-label">{{ t('settingsPage.timeSourcePreferred') }}</span>
            <MdSelect
              class="set-time-source" data-test="time-preferred" :label="t('settingsPage.timeSourcePreferred')" :aria-label="t('settingsPage.timeSourcePreferred')"
              :model-value="preferredSelectValue" :options="PREFERRED_OPTIONS" @update:model-value="setPreferredSource"
            />
          </div>
          <div class="row">
            <span class="row-label" data-test="time-status">{{ timeSyncStatus ?? t('settingsPage.timeSourceNeverSynced') }}</span>
            <MdButton data-test="time-sync-now" :disabled="timeSyncing" @click="timeSyncNow">
              {{ timeSyncing ? t('settingsPage.timeSourceSyncing') : t('settingsPage.timeSourceSyncNow') }}
            </MdButton>
          </div>
        </template>
      </div>
    </MdCard>

    <MdCard v-if="hasGeneralItems" class="block">
      <template #header>{{ t('settingsPage.general') }}</template>
      <div v-if="showDesktop" class="row">
        <span class="row-label">{{ t('settingsPage.blurHide') }}</span>
        <MdSwitch
          class="set-blur-hide" :model-value="store.settings.blurHideEnabled"
          @update:model-value="setBool('blurHideEnabled', $event)"
        />
      </div>
      <template v-if="showExtension">
        <div class="row">
          <span class="row-label">{{ t('settingsPage.autoFollow') }}<span class="row-hint">{{ t('settingsPage.autoFollowHint') }}</span></span>
          <MdSwitch
            class="set-auto-follow" :model-value="store.settings.syncPrefs.autoFollow"
            @update:model-value="setAutoFollow"
          />
        </div>
        <div class="row">
          <span class="row-label">{{ t('settingsPage.urlFilter') }}</span>
          <MdSwitch
            class="set-url-filter" :model-value="store.settings.urlFilterEnabled"
            @update:model-value="setBool('urlFilterEnabled', $event)"
          />
        </div>
        <div class="row">
          <span class="row-label">{{ t('settingsPage.popupDelay') }}</span>
          <MdTextField
            class="set-popup-delay" :label="t('settingsPage.popupDelay')" type="number"
            :model-value="String(store.settings.popupCloseDelayMs)" @update:model-value="setPopupDelay"
          />
        </div>
      </template>
      <div v-if="hasClipboardClear" class="row">
        <span class="row-label">{{ t('settingsPage.clipboardClear') }}</span>
        <MdSwitch
          class="set-clipboard-clear" :model-value="store.settings.clipboardClearEnabled"
          @update:model-value="setBool('clipboardClearEnabled', $event)"
        />
      </div>
      <div class="row">
        <span class="row-label">{{ t('settingsPage.rememberTagFilter') }}</span>
        <MdSwitch
          class="set-remember-tag-filter" :model-value="store.settings.rememberTagFilter"
          @update:model-value="setBool('rememberTagFilter', $event)"
        />
      </div>
    </MdCard>

    <!-- 窗口资源释放（桌面专属，spec 批⑧ §7.4-7.5）：两档分钟数（0=禁用）+ 各自锁库开关；Rust tick 每轮现读，改设置即时生效。
         卡内容自持状态/提交协议（R16⑥ 照 McpServerCard 先例抽组件），页面只留 MdCard 边界 -->
    <MdCard v-if="showDesktop && releasePlatform" class="block">
      <ReleaseCard :platform="releasePlatform" />
    </MdCard>

    <!-- MCP 服务器（桌面专属）：卡自带 h2 标题（同 SecurityPage F2 去重惯例），边界由 MdCard outlined 统一 -->
    <MdCard v-if="showDesktop && mcpPlatform" class="block">
      <McpServerCard :platform="mcpPlatform" />
    </MdCard>

    <!-- 开发者（桌面专属，验收条目4）：WebView 远程调试开关；改配置需重启应用（run 最早期环境注入） -->
    <MdCard v-if="showDesktop && devtoolsPlatform" class="block">
      <DevtoolsCard :platform="devtoolsPlatform" />
    </MdCard>

    <!-- 关于（两端恒渲染）：当前版本 + 手动检查 GitHub 最新 release；检查中禁用按钮防重入，
         结果走 hint/独立行（role=alert 错误 / 外链新版本，同 ReleaseCard 卡内反馈形态） -->
    <MdCard class="block about-card">
      <template #header>{{ t('settingsPage.about') }}</template>
      <div class="row">
        <span class="row-label">{{ t('settingsPage.currentVersion') }}</span>
        <span class="version-value" data-test="app-version">{{ appVersion ? `v${appVersion}` : '—' }}</span>
      </div>
      <div class="row">
        <span class="row-label">
          {{ t('settingsPage.latestVersion') }}
          <span v-if="updateState === 'uptodate'" class="row-hint" data-test="update-uptodate">{{ t('settingsPage.upToDate') }}</span>
          <span v-else-if="updateState === 'newer' && !appVersion" class="row-hint" data-test="update-latest-unknown">v{{ latest?.version }}</span>
        </span>
        <MdButton
          class="check-update" variant="outlined" data-test="check-update" :disabled="checking"
          @click="checkUpdate"
        >{{ checking ? t('settingsPage.checking') : t('settingsPage.checkUpdate') }}</MdButton>
      </div>
      <p v-if="checkError" class="update-error" role="alert" data-test="update-error">
        {{ t('settingsPage.checkFailed') }}：{{ checkError }}
      </p>
      <p v-else-if="updateState === 'newer' && appVersion" class="update-note" data-test="update-note">
        <a :href="latest?.url" target="_blank" rel="noopener noreferrer">{{ t('settingsPage.newVersion', { version: `v${latest?.version}` }) }}</a>
      </p>
    </MdCard>
  </section>
</template>

<style scoped>
.page { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
/* 外观卡片行距统一 16px 并对齐行高（验收条目8）：三行主题设置包在同一容器内 */
.appearance-rows { display: flex; flex-direction: column; gap: 16px; }
.appearance-rows .row { min-height: 32px; }
.row-label { font-size: var(--md-sys-typescale-body-medium); }
.row-hint { display: block; font-size: var(--md-sys-typescale-body-small); opacity: .65; }
.dots { display: flex; gap: 8px; flex-wrap: wrap; }
/* 命中层:inset -7px 使 30px 色点达 44px 触达;hover 由 scale(1.1) 改 8% 状态层(去位移抖动,叠 currentColor) */
.theme-dot { width: 30px; height: 30px; border-radius: 50%; border: none; cursor: pointer; padding: 0; position: relative;
  display: inline-flex; align-items: center; justify-content: center; }
.theme-dot::after { content: ''; position: absolute; inset: -7px; border-radius: inherit;
  background: transparent; transition: background-color .15s; }
.theme-dot:hover::after { background: color-mix(in srgb, currentColor var(--md-sys-state-layer-hover), transparent); }
.theme-dot--selected { outline: 2px solid var(--md-sys-color-primary); outline-offset: 2px; }
.theme-dot__check { color: #fff; font-size: var(--md-sys-typescale-body-medium); line-height: 1; text-shadow: 0 0 2px rgba(0, 0, 0, .6); }
.theme-resolved { font-size: var(--md-sys-typescale-body-small); opacity: .65; margin: 0; }
.set-popup-delay { max-width: 220px; }
/* 关于卡：版本值列同 label 字号；结果行同 ReleaseCard 卡内反馈形态（error 色/primary 链接） */
.version-value { font-size: var(--md-sys-typescale-body-medium); font-variant-numeric: tabular-nums; }
.check-update { height: 36px; padding: 0 16px; }
.update-error { color: var(--md-sys-color-error); font-size: var(--md-sys-typescale-body-small); margin: 0; }
.update-note { margin: 0; font-size: var(--md-sys-typescale-body-small); }
.update-note a { color: var(--md-sys-color-primary); }
</style>
