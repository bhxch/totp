<!--
  v2 字段级冲突裁决列表（Task 15）：渲染 store.versionedConflicts 的未裁决 ConflictRecord 镜像。
  每行 = 目标（条目 issuer/label 或标签名，缺失时回退 targetId）+ 字段名 + 两侧值（null=已删除/不存在）
  与各自 stamp + 「取 A 方/取 B 方」按钮（emit resolve(conflictId, 0|1)，写回走宿主
  store.resolveVersionedConflictOp）。两侧按 core 约定 compareStamp 升序（与参数交换对称）；null 侧
  仍可选（确认该侧删除/不存在语义由 core resolveConflict 落地）。
-->
<script setup lang="ts">
import type { OtpEntry, Tag, VersionedConflictEntry } from '@totp/core'
import { useI18n } from 'vue-i18n'
import MdButton from './md/MdButton.vue'

const props = withDefaults(defineProps<{
  /** 未裁决 v2 冲突条目列表（store.versionedConflicts 的 open 子集快照） */
  conflicts: VersionedConflictEntry[]
  /** 当前 vault 条目（用于按 targetId 解析 issuer/label；缺省回退 targetId） */
  entries?: OtpEntry[]
  /** 当前 vault 标签（用于按 targetId 解析标签名；缺省回退 targetId） */
  tags?: Tag[]
  /** 裁决在途禁用（防重入；单条 op 期间全列表按钮禁用） */
  disabled?: boolean
}>(), { entries: () => [], tags: () => [], disabled: false })

const emit = defineEmits<{ resolve: [conflictId: string, pick: 0 | 1] }>()
const { t } = useI18n()

/** 目标显示名：条目 issuer + label（命中当前 vault 时）；标签名；未命中回退 targetId */
function describeTarget(entry: VersionedConflictEntry): string {
  const r = entry.record
  if (r.kind === 'entry') {
    const hit = props.entries.find((e) => e.uuid === r.targetId)
    if (hit) return `${hit.issuer} ${hit.label}`.trim()
  } else {
    const hit = props.tags.find((x) => x.id === r.targetId)
    if (hit) return hit.name
  }
  return r.targetId
}

/** 字段显示名：present 冲突用「存在性」文案，其余字段名原样显示 */
function fieldText(field: string): string {
  return field === 'present' ? t('cloudCard.versionedFieldPresent') : field
}

/** 侧值渲染：字符串原样，其余（数字/布尔/对象/数组）JSON 形态 */
function formatValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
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
          :class="`versioned-side-${idx}`"
        >
          <span class="versioned-side-label">{{ t(idx === 0 ? 'cloudCard.versionedSide0' : 'cloudCard.versionedSide1') }}</span>
          <span v-if="side.value == null" class="versioned-side-absent">{{ t('cloudCard.versionedSideAbsent') }}</span>
          <span v-else class="versioned-side-value">{{ formatValue(side.value) }}</span>
          <span class="versioned-stamp">{{ side.stamp.logicalTime }} · {{ side.stamp.deviceId }}</span>
        </div>
      </div>
      <div class="conflict-actions">
        <MdButton
          variant="text" class="versioned-conflict-pick versioned-pick-0" :disabled="disabled"
          :aria-label="t('cloudCard.versionedPick0Aria', { target: describeTarget(e), field: fieldText(e.record.field) })"
          @click="emit('resolve', e.record.id, 0)"
        >{{ t('cloudCard.versionedPick0') }}</MdButton>
        <MdButton
          variant="text" class="versioned-conflict-pick versioned-pick-1" :disabled="disabled"
          :aria-label="t('cloudCard.versionedPick1Aria', { target: describeTarget(e), field: fieldText(e.record.field) })"
          @click="emit('resolve', e.record.id, 1)"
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
.versioned-side-label { font-weight: 500; opacity: .8; }
.versioned-side-absent { color: var(--md-sys-color-tertiary); }
.versioned-side-value { font-family: var(--md-sys-typescale-body-small-font, monospace); word-break: break-all; }
.versioned-stamp { opacity: .6; }
.conflict-actions { display: flex; gap: 4px; }
</style>
