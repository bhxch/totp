import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { ConflictRecord, OtpEntry, Tag, VersionedConflictEntry } from '@totp/core'
import VersionedConflictList from '../src/components/VersionedConflictList.vue'
import { createTestI18n } from './helpers/i18n'

const entry = (uuid: string, over: Partial<OtpEntry> = {}): OtpEntry => ({
  uuid, type: 'totp', issuer: 'GitHub', label: 'me@example.com', secret: 'JBSWY3DPEHPK3PXP',
  algorithm: 'SHA1', digits: 6, period: 30, tagIds: [], order: 0, createdAt: 0, updatedAt: 0, ...over,
})

const vEntry = (id: string, over: Partial<ConflictRecord> = {}, sourceId = 's1'): VersionedConflictEntry => ({
  sourceId,
  record: {
    id,
    kind: 'entry',
    targetId: 'e1',
    field: 'label',
    base: 'base',
    sides: [
      { value: 'left', stamp: { logicalTime: 1, deviceId: 'dev-a' } },
      { value: 'right', stamp: { logicalTime: 2, deviceId: 'dev-b' } },
    ],
    winner: 1,
    resolved: false,
    resolvedStamp: null,
    ...over,
  },
})

function mountList(props: {
  conflicts: VersionedConflictEntry[]
  entries?: OtpEntry[]
  tags?: Tag[]
  disabled?: boolean
}) {
  return mount(VersionedConflictList, {
    global: { plugins: [createTestI18n()] },
    props: { entries: [entry('e1')], tags: [{ id: 't1', name: 'Work' }], ...props },
  })
}

describe('VersionedConflictList（v2 字段级冲突）', () => {
  it('渲染条目冲突行：kind/target（issuer+label）/字段名/两侧值与 stamp/两枚裁决按钮', () => {
    const w = mountList({ conflicts: [vEntry('c1')] })
    expect(w.findAll('.versioned-conflict-row')).toHaveLength(1)
    const row = w.find('.versioned-conflict-row')
    expect(row.find('.versioned-kind').text()).toBe('条目')
    expect(row.find('.versioned-target').text()).toBe('GitHub me@example.com')
    expect(row.find('.versioned-field').text()).toContain('字段：label')
    expect(row.find('.versioned-side-0 .versioned-side-label').text()).toBe('A 方')
    expect(row.find('.versioned-side-0 .versioned-side-value').text()).toBe('left')
    expect(row.find('.versioned-side-0 .versioned-stamp').text()).toContain('1 · dev-a')
    expect(row.find('.versioned-side-1 .versioned-side-label').text()).toBe('B 方')
    expect(row.find('.versioned-side-1 .versioned-side-value').text()).toBe('right')
    expect(row.find('.versioned-side-1 .versioned-stamp').text()).toContain('2 · dev-b')
    const buttons = w.findAll('button.versioned-conflict-pick')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.text()).toBe('取 A 方')
    expect(buttons[1]!.text()).toBe('取 B 方')
  })

  it('点两侧按钮分别 emit resolve(id, 0) / resolve(id, 1)', async () => {
    const w = mountList({ conflicts: [vEntry('c-42')] })
    const buttons = w.findAll('button.versioned-conflict-pick')
    await buttons[0]!.trigger('click')
    await buttons[1]!.trigger('click')
    expect(w.emitted('resolve')).toEqual([['c-42', 0], ['c-42', 1]])
  })

  it('side 为 null → 显示「已删除或不存在」；present 字段显示「存在性」；非字符串值 JSON 化', () => {
    const w = mountList({
      conflicts: [
        vEntry('c-null', {
          field: 'present',
          sides: [
            { value: null, stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: { uuid: 'e1', label: 'X' }, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
        vEntry('c-arr', {
          field: 'tagIds',
          sides: [
            { value: ['t1'], stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: 42, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
      ],
    })
    const rows = w.findAll('.versioned-conflict-row')
    expect(rows[0]!.find('.versioned-field').text()).toContain('存在性')
    expect(rows[0]!.find('.versioned-side-0 .versioned-side-absent').text()).toBe('已删除或不存在')
    expect(rows[0]!.find('.versioned-side-1 .versioned-side-value').text()).toContain('"label":"X"')
    expect(rows[1]!.find('.versioned-side-0 .versioned-side-value').text()).toBe('["t1"]')
    expect(rows[1]!.find('.versioned-side-1 .versioned-side-value').text()).toBe('42')
  })

  it('标签冲突渲染标签名；目标缺失回退 targetId（条目/标签皆可）', () => {
    const w = mountList({
      conflicts: [
        vEntry('c-tag', { kind: 'tag', targetId: 't1', field: 'name' }),
        vEntry('c-tag-miss', { kind: 'tag', targetId: 't-gone', field: 'name' }),
        vEntry('c-entry-miss', { targetId: 'e-gone', field: 'label' }),
      ],
      entries: [],
    })
    const rows = w.findAll('.versioned-conflict-row')
    expect(rows[0]!.find('.versioned-kind').text()).toBe('标签')
    expect(rows[0]!.find('.versioned-target').text()).toBe('Work')
    expect(rows[1]!.find('.versioned-target').text()).toBe('t-gone')
    expect(rows[2]!.find('.versioned-target').text()).toBe('e-gone')
  })

  it('disabled=true：全部裁决按钮禁用；空列表不渲染行', () => {
    const w = mountList({ conflicts: [vEntry('c1')], disabled: true })
    for (const b of w.findAll('button.versioned-conflict-pick')) expect(b.attributes('disabled')).toBeDefined()
    const empty = mountList({ conflicts: [] })
    expect(empty.findAll('.versioned-conflict-row')).toHaveLength(0)
  })
})
