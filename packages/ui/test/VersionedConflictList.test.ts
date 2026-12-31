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
  it('渲染条目冲突行：kind/target（issuer+label）/字段名/两侧值与 stamp/两枚裁决按钮/winner 标注', () => {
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
    // winner 侧（record.winner=1）标注「当前生效」
    expect(row.find('.versioned-side-1 .versioned-winner-badge').text()).toBe('当前生效')
    expect(row.find('.versioned-side-0 .versioned-winner-badge').exists()).toBe(false)
    const buttons = w.findAll('button.versioned-conflict-pick')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.text()).toBe('取 A 方')
    expect(buttons[1]!.text()).toBe('取 B 方')
  })

  it('点两侧按钮分别 emit resolve(id, 0, sourceId) / resolve(id, 1, sourceId)', async () => {
    const w = mountList({ conflicts: [vEntry('c-42', {}, 's9')] })
    const buttons = w.findAll('button.versioned-conflict-pick')
    await buttons[0]!.trigger('click')
    await buttons[1]!.trigger('click')
    expect(w.emitted('resolve')).toEqual([['c-42', 0, 's9'], ['c-42', 1, 's9']])
  })

  it('side 为 null → 显示「已删除或不存在」；present 字段仅展示识别信息（不泄漏 secret/note）', () => {
    const w = mountList({
      conflicts: [
        vEntry('c-present', {
          field: 'present',
          sides: [
            { value: { uuid: 'e1', issuer: 'GitHub', label: 'alice@ex.com', secret: 'TOPSECRET', note: 'PRIVATE-NOTE' }, stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: null, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
        vEntry('c-present-unnamed', {
          field: 'present',
          kind: 'tag',
          targetId: 't-gone',
          sides: [
            { value: { id: 't-gone' }, stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: null, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
        vEntry('c-tag-present', {
          field: 'present',
          kind: 'tag',
          targetId: 't1',
          sides: [
            { value: { id: 't1', name: 'Work' }, stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: null, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
      ],
    })
    const rows = w.findAll('.versioned-conflict-row')
    expect(rows[0]!.find('.versioned-field').text()).toContain('存在性')
    expect(rows[0]!.find('.versioned-side-0 .versioned-side-value').text()).toBe('GitHub alice@ex.com')
    expect(rows[0]!.text()).not.toContain('TOPSECRET')
    expect(rows[0]!.text()).not.toContain('PRIVATE-NOTE')
    expect(rows[0]!.find('.versioned-side-1 .versioned-side-absent').text()).toBe('已删除或不存在')
    expect(rows[1]!.find('.versioned-side-0 .versioned-side-value').text()).toBe('（未命名）')
    expect(rows[2]!.find('.versioned-target').text()).toBe('Work')
    expect(rows[2]!.find('.versioned-side-0 .versioned-side-value').text()).toBe('Work')
  })

  it('secret 字段默认掩码；点击显示切换明文，再点隐藏', async () => {
    const w = mountList({
      conflicts: [vEntry('c-secret', {
        field: 'secret',
        sides: [
          { value: 'JBSWSECRET', stamp: { logicalTime: 1, deviceId: 'dev-a' } },
          { value: 'OTHERSECRET', stamp: { logicalTime: 2, deviceId: 'dev-b' } },
        ],
      })],
    })
    expect(w.text()).not.toContain('JBSWSECRET')
    expect(w.text()).not.toContain('OTHERSECRET')
    expect(w.find('.versioned-side-0 .versioned-side-value').text()).toBe('••••••')
    const toggles = w.findAll('button.versioned-secret-toggle')
    expect(toggles).toHaveLength(2)
    await toggles[0]!.trigger('click')
    expect(w.find('.versioned-side-0 .versioned-side-value').text()).toBe('JBSWSECRET')
    expect(w.find('.versioned-side-1 .versioned-side-value').text()).toBe('••••••')
    expect(w.find('.versioned-side-0 .versioned-secret-toggle').text()).toBe('隐藏')
    await w.find('.versioned-side-0 .versioned-secret-toggle').trigger('click')
    expect(w.find('.versioned-side-0 .versioned-side-value').text()).toBe('••••••')
  })

  it('超长值截断并可展开/收起；非字符串值 JSON 化', async () => {
    const long = 'x'.repeat(120)
    const w = mountList({
      conflicts: [vEntry('c-long', {
        field: 'note',
        sides: [
          { value: long, stamp: { logicalTime: 1, deviceId: 'dev-a' } },
          { value: ['t1'], stamp: { logicalTime: 2, deviceId: 'dev-b' } },
        ],
      })],
    })
    const side0 = w.find('.versioned-side-0')
    expect(side0.find('.versioned-side-value').text()).toBe(`${'x'.repeat(80)}…`)
    expect(side0.find('button.versioned-expand-toggle').text()).toBe('展开')
    expect(w.find('.versioned-side-1 .versioned-side-value').text()).toBe('["t1"]')
    await side0.find('button.versioned-expand-toggle').trigger('click')
    expect(w.find('.versioned-side-0 .versioned-side-value').text()).toBe(long)
    expect(w.find('.versioned-side-0 .versioned-expand-toggle').text()).toBe('收起')
    await w.find('.versioned-side-0 .versioned-expand-toggle').trigger('click')
    expect(w.find('.versioned-side-0 .versioned-side-value').text()).toBe(`${'x'.repeat(80)}…`)
  })

  it('标签冲突渲染标签名；目标缺失时从侧值实体解析识别信息，再回退 targetId', () => {
    const w = mountList({
      conflicts: [
        vEntry('c-tag', { kind: 'tag', targetId: 't1', field: 'name' }),
        vEntry('c-tag-side', {
          kind: 'tag', targetId: 't-gone', field: 'name',
          sides: [
            { value: { id: 't-gone', name: 'FromSide' }, stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: null, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
        vEntry('c-tag-miss', { kind: 'tag', targetId: 't-ghost', field: 'name' }),
        vEntry('c-entry-side', {
          targetId: 'e-gone', field: 'label',
          sides: [
            { value: 'plain', stamp: { logicalTime: 1, deviceId: 'dev-a' } },
            { value: { uuid: 'e-gone', issuer: 'DeletedIssuer', label: 'deleted@ex.com' }, stamp: { logicalTime: 2, deviceId: 'dev-b' } },
          ],
        }),
        vEntry('c-entry-miss', { targetId: 'e-ghost', field: 'label' }),
      ],
      entries: [],
    })
    const rows = w.findAll('.versioned-conflict-row')
    expect(rows[0]!.find('.versioned-kind').text()).toBe('标签')
    expect(rows[0]!.find('.versioned-target').text()).toBe('Work')
    expect(rows[1]!.find('.versioned-target').text()).toBe('FromSide')
    expect(rows[2]!.find('.versioned-target').text()).toBe('t-ghost')
    expect(rows[3]!.find('.versioned-target').text()).toBe('DeletedIssuer deleted@ex.com')
    expect(rows[4]!.find('.versioned-target').text()).toBe('e-ghost')
  })

  it('disabled=true：全部裁决按钮禁用；空列表不渲染行', () => {
    const w = mountList({ conflicts: [vEntry('c1')], disabled: true })
    for (const b of w.findAll('button.versioned-conflict-pick')) expect(b.attributes('disabled')).toBeDefined()
    const empty = mountList({ conflicts: [] })
    expect(empty.findAll('.versioned-conflict-row')).toHaveLength(0)
  })
})
