<script setup lang="ts" generic="T extends string">
import { ref } from 'vue'
const props = defineProps<{ options: { value: T; label: string }[]; modelValue: T }>()
const emit = defineEmits<{ 'update:modelValue': [value: T] }>()
const rootRef = ref<HTMLElement | null>(null)
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
  const idx = props.options.findIndex(o => o.value === props.modelValue)
  const next = Math.min(props.options.length - 1, Math.max(0, idx + (e.key === 'ArrowRight' ? 1 : -1)))
  if (next === idx) return
  emit('update:modelValue', props.options[next]!.value)
  // 焦点跟随选中项(roving tabindex)
  rootRef.value?.querySelectorAll<HTMLButtonElement>('.md-seg__item')[next]?.focus()
}
</script>
<template>
  <div ref="rootRef" class="md-seg" role="radiogroup" @keydown="onKeydown">
    <button v-for="o in options" :key="o.value" type="button" class="md-seg__item" role="radio"
      :tabindex="o.value === modelValue ? 0 : -1" :aria-checked="o.value === modelValue"
      :class="{ 'md-seg__item--selected': o.value === modelValue }"
      @click="emit('update:modelValue', o.value)">
      <span v-if="o.value === modelValue" class="md-seg__check" aria-hidden="true" />{{ o.label }}
    </button>
  </div>
</template>
<style scoped>
.md-seg { display: inline-flex; font: inherit; vertical-align: middle; position: relative; border-radius: 100px; }
/* M3 outlined 分段按钮:整组 1px outline + 全圆端(审查 X8);::after 置于段背景之上,保证选中段填充不吃掉描边 */
.md-seg::after { content: ''; position: absolute; inset: 0; border-radius: inherit; pointer-events: none;
  box-shadow: inset 0 0 0 1px var(--md-sys-color-outline); }
.md-seg__item { border: none; cursor: pointer; background: transparent; color: var(--md-sys-color-on-surface);
  height: 40px; padding: 0 16px; font: inherit; font-size: var(--md-sys-typescale-body-medium); font-weight: 500;
  display: inline-flex; align-items: center; gap: 6px; position: relative;
  transition: background-color .15s; }
/* 选中段填充延伸到胶囊圆端（验收条目7）：首/末段与唯一段贴合外层 100px 圆角 */
.md-seg__item:first-child { border-radius: 100px 0 0 100px; }
.md-seg__item:last-child { border-radius: 0 100px 100px 0; }
.md-seg__item:only-child { border-radius: 100px; }
.md-seg__item + .md-seg__item { box-shadow: inset 1px 0 0 var(--md-sys-color-outline); }
/* 命中层兼状态层(M3 状态层定义于触达区):inset -4px 使 40px 段达 MD3 48dp 触达目标(相邻段命中带
 * 重叠,MD3 允许);radius 跟随段圆端;不得设 pointer-events:none——否则命中扩展失效 */
.md-seg__item::after { content: ''; position: absolute; inset: -4px; border-radius: inherit;
  background: transparent; transition: background-color .15s; }
.md-seg__item:hover::after { background: color-mix(in srgb, var(--md-sys-color-on-surface) var(--md-sys-state-layer-hover), transparent); }
/* M3 状态层:pressed 12% / focus 12%(focus 同时保留 3px focus ring) */
.md-seg__item:active::after,
.md-seg__item:focus-visible::after { background: color-mix(in srgb, var(--md-sys-color-on-surface) var(--md-sys-state-layer-pressed), transparent); }
.md-seg__item:focus-visible { outline: 3px solid var(--md-sys-color-primary); outline-offset: 2px; }
.md-seg__item--selected { background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container); box-shadow: none; }
.md-seg__item--selected + .md-seg__item { box-shadow: none; }
.md-seg__check { width: 12px; height: 7px; margin-left: -4px;
  border-left: 2px solid var(--md-sys-color-on-secondary-container);
  border-bottom: 2px solid var(--md-sys-color-on-secondary-container);
  transform: rotate(-45deg); flex: none; }
</style>
