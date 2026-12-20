<script setup lang="ts">
import { applyImport, dedupeWithinFile, getBuiltinIcons, planImport, type BuiltinIcon, type OtpEntry, type Tag } from '@totp/core'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { toParsedEntry } from '../clipboardImport'
import BatchPastePanel from './BatchPastePanel.vue'
import EntryForm from './EntryForm.vue'
import type { EntryFormData } from './entryForm'
import MdButton from './md/MdButton.vue'
import MdDialog from './md/MdDialog.vue'
import MdSegmentedButton from './md/MdSegmentedButton.vue'
import type { IconStore } from '../iconStore'
import type { VueStore } from '../store'

const { t } = useI18n()

const props = defineProps<{
  open: boolean
  /** 编辑目标；null = 新建。EntryForm 以 uuid 为 key，切换目标时表单重建回填 */
  editing: OtpEntry | null
  tags: Tag[]
  /** 内联快速建 tag 透传（CodesPage 接 store.addTagOp）；缺省时 EntryForm 不渲染内联建行 */
  createTag?: (name: string) => Promise<string>
  /** EntryForm 图标数据源（builtin 全集 + stored dataUrl 映射） */
  icons: { builtin: Record<string, BuiltinIcon>; stored: Readonly<Record<string, string>> }
  /** 图标存储：上传/URL 拉取需要写能力；缺省时 EntryForm 隐藏上传与 URL 拉取 */
  iconStore?: IconStore
  /** 智能粘贴 Tab 数据源（14b）：BatchPastePanel 解析落库直写 store */
  store: VueStore
}>()

/** 剪贴板多条批量入库（spec 批⑧ §6）：批内先去重（同 URI 粘两遍不双写），再过库级去重
 *  （planImport 判 identical=与库内条目全字段相同 → 剔除，防重复粘贴同一段文本全量翻倍），
 *  剩余条目（new/suspect/conflict）全部按新增落库（applyImport 'skip' 策略 + 空冲突集，既有语义）；
 *  与粘贴 Tab 不同点：无预览确认，直接入库并上抛实际落库条数（全 identical 返回 0，宿主照常提示） */
async function importBatchEntries(entries: OtpEntry[]): Promise<number> {
  const parsed = entries.map(toParsedEntry)
  const { kept } = dedupeWithinFile(parsed)
  let added = 0
  await props.store.commit((v) => {
    // planImport 返回 { kinds, ... }，kinds 下标与 kept 对齐（BatchPastePanel 同款用法）
    const plan = planImport(v, kept)
    const toAdd = kept.filter((_, i) => plan.kinds[i] !== 'identical')
    added = toAdd.length
    return applyImport(v, toAdd, 'skip', new Set<number>())
  })
  return added
}

// save 只透传表单数据并由父组件关弹；新建默认值分支（algorithm/digits/period/counter/order/createdAt）留在父组件 onSave。
// batch-added：粘贴 Tab 落库条数上抛，宿主收后关弹窗（同 close 口径）
const emit = defineEmits<{ save: [data: EntryFormData]; close: []; 'batch-added': [count: number] }>()

/** 双 Tab（14b）：manual 渲染原 EntryForm（现状不动），paste 渲染 BatchPastePanel。
 *  BatchPastePanel 外层 v-if：切走即卸载——Dialog 重开/切回时上次粘贴内容自动清空；
 *  EntryForm :key 保持 uuid 口径，切回手动时按 key 重建回填 */
const tab = ref<'manual' | 'paste'>('manual')
const TAB_OPTIONS: Array<{ value: 'manual' | 'paste'; label: string }> = [
  { value: 'manual', label: t('entryFormDialog.tabManual') },
  { value: 'paste', label: t('entryFormDialog.tabPaste') },
]

/** 动作区迁 MdDialog `#actions` 槽（spec §2.11，消除双套按钮排布）：保存钮经 ref 调 EntryForm
 *  暴露的 submit（校验 + emit save 行为不变），取消钮直发 close（原 cancel→close 链路等价）。
 *  按钮文案沿 EntryForm isNew 口径：预填哑值 uuid（URI 导入）按新建显示「添加」 */
const entryFormRef = ref<InstanceType<typeof EntryForm> | null>(null)
const saveLabel = computed(() => (props.editing?.uuid ? t('entryForm.save') : t('entryForm.add')))
function submitEntryForm(): void {
  entryFormRef.value?.submit()
}
</script>

<template>
  <MdDialog :open="open" :headline="editing ? t('entryFormDialog.headlineEdit') : t('entryFormDialog.headlineNew')" @close="emit('close')">
    <MdSegmentedButton v-model="tab" :options="TAB_OPTIONS" :aria-label="t('entryFormDialog.tabsAria')" class="entry-tabs" />
    <EntryForm
      v-if="tab === 'manual'" ref="entryFormRef"
      :key="editing?.uuid ?? 'new'"
      :initial="editing"
      :tags="tags"
      :create-tag="createTag"
      :icons="icons"
      :icon-store="iconStore"
      :import-batch="importBatchEntries"
      @save="(data) => emit('save', data)"
      @cancel="emit('close')"
      @batch-imported="(count) => emit('batch-added', count)"
    />
    <BatchPastePanel v-else :store="store" @added="(count) => emit('batch-added', count)" />
    <!-- 动作区仅手动填写 Tab 需要（粘贴 Tab 自带解析/入库按钮）；EntryForm 卸载期保存钮不渲染 -->
    <template v-if="tab === 'manual'" #actions>
      <MdButton variant="text" @click="emit('close')">{{ t('entryForm.cancel') }}</MdButton>
      <MdButton @click="submitEntryForm">{{ saveLabel }}</MdButton>
    </template>
  </MdDialog>
</template>

<style scoped>
.entry-tabs { margin-bottom: 12px; }
</style>
