<!--
  v2 字段级冲突裁决列表（Task 15）：渲染 store.versionedConflicts 的未裁决 ConflictRecord 镜像。
  每行 = 目标（条目 issuer/label 或标签名，缺失时回退 targetId / 侧值实体识别信息）+ 字段名 +
  两侧值（null=已删除/不存在；winner 侧标注「当前生效」）与各自 stamp + 「取 A 方/取 B 方」按钮
  （emit resolve(conflictId, 0|1, sourceId)，写回走宿主 store.resolveVersionedConflictOp）。
  展示安全（Important 2）：secret 字段默认掩码、显式按钮切换显示；present 冲突的整实体值只展示
  issuer/label（或标签名）识别信息，不输出 secret/note 等明细；超长值截断可展开。
-->
<script setup lang="ts">
import type { OtpEntry, Tag, VersionedConflictEntry } from '@totp/core'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import MdButton from './md/MdButton.vue'

const props = withDefaults(defineProps<{
  /** 未裁决 v2 冲突条目列表（store.versionedConflicts 的 open 子集快照） */
  conflicts: VersionedConflictEntry[]
  /** 当前 vault 条目（用于按 targetId 解析 issuer/label；缺省回退侧值实体/targetId） */
  entries?: OtpEntry[]
  /** 当前 vault 标签（用于按 targetId 解析标签名；缺省回退侧值实体/targetId） */
  tags?: Tag[]
  /** 裁决在途禁用（防重入；与 legacy 列表共用同一 in-flight 标志） */
  disabled?: boolean
}>(), { entries: () => [], tags: () => [], disabled: false })

const emit = defineEmits<{ resolve: [conflictId: string, pick: 0 | 1, sourceId: string] }>()
const { t } = useI18n()

/** 超长值预览上限（字符）；超过则截断并显示展开/收起按钮 */
const VALUE_PREVIEW_LIMIT = 80
/** 每侧 UI 状态（secret 显示切换 / 长值展开），键 = sourceId:conflictId:sideIndex */
const sideUi = ref<Record<string, { revealed?: boolean; expanded?: boolean }>>({})

function sideKey(e: VersionedConflictEntry, idx: number): string {
  return `${e.sourceId}:${e.record.id}:${idx}`
}
function isRevealed(e: VersionedConflictEntry, idx: number): boolean {
  return sideUi.value[sideKey(e, idx)]?.revealed === true
}
function isExpanded(e: VersionedConflictEntry, idx: number): boolean {
  return sideUi.value[sideKey(e, idx)]?.expanded === true
}
function toggleSide(e: VersionedConflictEntry, idx: number, prop: 'revealed' | 'expanded'): void {
  const key = sideKey(e, idx)
  const cur = sideUi.value[key] ?? {}
  sideUi.value = { ...sideUi.value, [key]: { ...cur, [prop]: !cur[prop] } }
}

/** 实体识别信息：条目取 issuer + label（trim），标签取 name；非对象/缺字段返回 '' */
function identityFromValue(kind: 'entry' | 'tag', value: unknown): string {
  if (value === null || typeof value !== 'object') return ''
  const rec = value as Record<string, unknown>
  if (kind === 'tag') return typeof rec.name === 'string' ? rec.name : ''
  const issuer = typeof rec.issuer === 'string' ? rec.issuer : ''
  const label = typeof rec.label === 'string' ? rec.label : ''
  return `${issuer} ${label}`.trim()
}

/** 目标显示名：当前 vault 命中 → 侧值实体识别（条目被删后仍可从冲突侧识别）→ targetId */
function describeTarget(e: VersionedConflictEntry): string {
  const r = e.record
  const fromVault = r.kind === 'entry'
    ? props.entries.find((x) => x.uuid === r.targetId)
    : props.tags.find((x) => x.id === r.targetId)
  const direct = identityFromValue(r.kind, fromVault)
  if (direct) return direct
  for (const side of r.sides) {
    const id = identityFromValue(r.kind, side.value)
    if (id) return id
  }
  return r.targetId
}

/** 字段显示名：present 冲突用「存在性」文案，其余字段名原样显示 */
function fieldText(field: string): string {
  return field === 'present' ? t('cloudCard.versionedFieldPresent') : field
}

function isSecretField(field: string): boolean {
  // 仅 secret 掩码；pin（Yandex PIN）沿用既有 EntryForm 明文展示口径不掩码（如需一致掩码可在此扩展）
  return field === 'secret'
}

/** 侧值渲染（full）：字符串原样，其余 JSON；present 只展示识别信息（不泄漏整实体明细） */
function sideText(e: VersionedConflictEntry, value: unknown): string {
  if (e.record.field === 'present') {
    return identityFromValue(e.record.kind, value) || t('cloudCard.versionedPresentUnnamed')
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function isTruncatable(e: VersionedConflictEntry, idx: number, value: unknown): boolean {
  if (isSecretField(e.record.field) && !isRevealed(e, idx)) return false
  return sideText(e, value).length > VALUE_PREVIEW_LIMIT
}

/** 实际可见文本：secret 未显式显示 → 掩码；超长未展开 → 截断加省略号 */
function visibleText(e: VersionedConflictEntry, idx: number, value: unknown): string {
  if (isSecretField(e.record.field) && !isRevealed(e, idx)) return t('cloudCard.versionedSecretMasked')
  const full = sideText(e, value)
  if (isExpanded(e, idx) || full.length <= VALUE_PREVIEW_LIMIT) return full
  return `${full.slice(0, VALUE_PREVIEW_LIMIT)}…`
}
</script>

<template>
  <ul class="versioned-conflict-list">
    <li
      v-for="e in conflicts"
      :key="`${e.sourceId}:${e.record.id}`"
      class="versioned-conflict-row"
      :data-conflict-id="e.record.id"
    >
      <div class="conflict-meta">
        <span class="versioned-kind">{{ t(e.record.kind === 'tag' ? 'cloudCard.versionedKindTag' : 'cloudCard.versionedKindEntry') }}</span>
        <strong class="versioned-target">{{ describeTarget(e) }}</strong>
        <span class="versioned-field">{{ t('cloudCard.versionedField', { field: fieldText(e.record.field) }) }}</span>
      </div>
      <div class="versioned-sides">
        <div
          v-for="(side, idx) in e.record.sides"
          :key="idx"
          class="versioned-side"
          :class="[`versioned-side-${idx}`, { 'versioned-side-winner': idx === e.record.winner }]"
        >
          <span class="versioned-side-label">{{ t(idx === 0 ? 'cloudCard.versionedSide0' : 'cloudCard.versionedSide1') }}</span>
          <span v-if="idx === e.record.winner" class="versioned-winner-badge">{{ t('cloudCard.versionedWinnerBadge') }}</span>
          <span v-if="side.value == null" class="versioned-side-absent">{{ t('cloudCard.versionedSideAbsent') }}</span>
          <span
            v-else
            class="versioned-side-value"
            :class="{ 'versioned-secret-masked': isSecretField(e.record.field) && !isRevealed(e, idx) }"
          >{{ visibleText(e, idx, side.value) }}</span>
          <MdButton
            v-if="isSecretField(e.record.field)"
            variant="text" class="versioned-secret-toggle"
            :aria-label="isRevealed(e, idx) ? t('cloudCard.versionedHideSecret') : t('cloudCard.versionedShowSecret')"
            @click="toggleSide(e, idx, 'revealed')"
          >{{ isRevealed(e, idx) ? t('cloudCard.versionedHideSecret') : t('cloudCard.versionedShowSecret') }}</MdButton>
          <MdButton
            v-if="isTruncatable(e, idx, side.value)"
            variant="text" class="versioned-expand-toggle"
            :aria-label="isExpanded(e, idx) ? t('cloudCard.versionedCollapse') : t('cloudCard.versionedExpand')"
            @click="toggleSide(e, idx, 'expanded')"
          >{{ isExpanded(e, idx) ? t('cloudCard.versionedCollapse') : t('cloudCard.versionedExpand') }}</MdButton>
          <span class="versioned-stamp">{{ side.stamp.logicalTime }} · {{ side.stamp.deviceId }}</span>
        </div>
      </div>
      <div class="conflict-actions">
        <MdButton
          variant="text" class="versioned-conflict-pick versioned-pick-0" :disabled="disabled"
          :aria-label="t('cloudCard.versionedPick0Aria', { target: describeTarget(e), field: fieldText(e.record.field) })"
          @click="emit('resolve', e.record.id, 0, e.sourceId)"
        >{{ t('cloudCard.versionedPick0') }}</MdButton>
        <MdButton
          variant="text" class="versioned-conflict-pick versioned-pick-1" :disabled="disabled"
          :aria-label="t('cloudCard.versionedPick1Aria', { target: describeTarget(e), field: fieldText(e.record.field) })"
          @click="emit('resolve', e.record.id, 1, e.sourceId)"
        >{{ t('cloudCard.versionedPick1') }}</MdButton>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.versioned-conflict-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.versioned-conflict-row { display: flex; flex-direction: column; gap: 4px; border-bottom: 1px solid var(--md-sys-color-outline-variant); padding-bottom: 6px; }
.conflict-meta { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: var(--md-sys-typescale-body-medium); }
.versioned-kind { font-size: var(--md-sys-typescale-body-small); color: var(--md-sys-color-on-surface-variant); }
.versioned-sides { display: flex; gap: 12px; flex-wrap: wrap; font-size: var(--md-sys-typescale-body-small); }
.versioned-side { display: inline-flex; align-items: baseline; gap: 4px; flex-wrap: wrap; }
.versioned-side-winner { font-weight: 500; }
.versioned-winner-badge { font-size: var(--md-sys-typescale-label-small); font-weight: 500;
  background: var(--md-sys-color-secondary-container); color: var(--md-sys-color-on-secondary-container);
  border-radius: 100px; padding: 0 6px; }
.versioned-side-label { font-weight: 500; opacity: .8; }
.versioned-side-absent { color: var(--md-sys-color-tertiary); }
.versioned-side-value { font-family: var(--md-sys-typescale-body-small-font, monospace); word-break: break-all; }
.versioned-secret-masked { letter-spacing: 1px; }
.versioned-stamp { opacity: .6; }
.conflict-actions { display: flex; gap: 4px; }
</style>
