// packages/core/test/versionedSync/conflictRecord.test.ts
// Task 1：冲突记录确定性身份 makeConflictId
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../../src/cloud/canonical'
import { makeConflictId } from '../../src/sync/versioned/stamps'
import type { Stamp } from '../../src/sync/versioned/types'

describe('makeConflictId', () => {
  const s1: Stamp = { logicalTime: 1, deviceId: 'a' }
  const s2: Stamp = { logicalTime: 2, deviceId: 'b' }

  it('同一输入稳定且为 64 位小写 hex', async () => {
    const id = await makeConflictId('entry', 'e1', 'note', [s1, s2])
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(await makeConflictId('entry', 'e1', 'note', [s1, s2])).toBe(id)
  })

  it('交换双方 stamp 得到同一 id（按 compareStamp 排序后哈希）', async () => {
    expect(await makeConflictId('entry', 'e1', 'note', [s2, s1])).toBe(await makeConflictId('entry', 'e1', 'note', [s1, s2]))
  })

  it('同 logicalTime 时按 deviceId 排序保证交换对称', async () => {
    const a: Stamp = { logicalTime: 5, deviceId: 'a' }
    const b: Stamp = { logicalTime: 5, deviceId: 'b' }
    expect(await makeConflictId('tag', 't1', 'name', [b, a])).toBe(await makeConflictId('tag', 't1', 'name', [a, b]))
  })

  it('与 canonicalJson({kind,targetId,field,sides: sorted}) 的 sha256 精确一致', async () => {
    const expected = await sha256Hex(canonicalJson({ kind: 'entry', targetId: 'e1', field: 'note', sides: [s1, s2] }))
    expect(await makeConflictId('entry', 'e1', 'note', [s2, s1])).toBe(expected)
    const tiedA: Stamp = { logicalTime: 5, deviceId: 'a' }
    const tiedB: Stamp = { logicalTime: 5, deviceId: 'b' }
    const tiedExpected = await sha256Hex(canonicalJson({ kind: 'tag', targetId: 't1', field: 'name', sides: [tiedA, tiedB] }))
    expect(await makeConflictId('tag', 't1', 'name', [tiedB, tiedA])).toBe(tiedExpected)
  })

  it('kind / targetId / field / 任一方 stamp 不同均得到不同 id', async () => {
    const base = await makeConflictId('entry', 'e1', 'note', [s1, s2])
    expect(await makeConflictId('tag', 'e1', 'note', [s1, s2])).not.toBe(base)
    expect(await makeConflictId('entry', 'e2', 'note', [s1, s2])).not.toBe(base)
    expect(await makeConflictId('entry', 'e1', 'label', [s1, s2])).not.toBe(base)
    expect(await makeConflictId('entry', 'e1', 'note', [{ logicalTime: 1, deviceId: 'z' }, s2])).not.toBe(base)
    expect(await makeConflictId('entry', 'e1', 'note', [s1, { logicalTime: 3, deviceId: 'b' }])).not.toBe(base)
    expect(await makeConflictId('entry', 'e1', 'note', [s1, { logicalTime: 2, deviceId: 'a' }])).not.toBe(base)
  })

  it('两方 stamp 完全相同时交换仍一致', async () => {
    const a = await makeConflictId('entry', 'e1', 'note', [s1, s1])
    const b = await makeConflictId('entry', 'e1', 'note', [{ ...s1 }, { ...s1 }])
    expect(a).toBe(b)
  })

  it('等戳不同值时按 canonicalJson(value) 决胜且参数交换得到同一 id（与 mergeState 同口径）', async () => {
    const s: Stamp = { logicalTime: 5, deviceId: 'same' }
    const ab = await makeConflictId('entry', 'e1', 'note', [s, s], ['AAA', 'BBB'])
    const ba = await makeConflictId('entry', 'e1', 'note', [s, s], ['BBB', 'AAA'])
    expect(ab).toBe(ba)
    expect(ab).toBe(await sha256Hex(canonicalJson({ kind: 'entry', targetId: 'e1', field: 'note', sides: [s, s] })))
    // 值不同不影响 stamp-only 哈希口径；缺省 sideValues 与显式相同值结果一致
    expect(await makeConflictId('entry', 'e1', 'note', [s, s])).toBe(ab)
    const other: Stamp = { logicalTime: 5, deviceId: 'other' }
    expect(await makeConflictId('entry', 'e1', 'note', [other, s], ['BBB', 'AAA'])).toBe(
      await makeConflictId('entry', 'e1', 'note', [s, other], ['AAA', 'BBB']),
    )
  })
})
