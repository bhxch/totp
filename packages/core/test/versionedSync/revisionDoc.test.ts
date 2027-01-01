// packages/core/test/versionedSync/revisionDoc.test.ts
// Task 4：RevisionDoc 信封编解码、修订校验、Ref 编解码
import { describe, expect, it } from 'vitest'
import { createBackupEnvelope } from '../../src/backup/envelope'
import { base64ToBytes, bytesToBase64 } from '../../src/crypto/aesgcm'
import type { RevisionDoc, StampTable } from '../../src/sync/versioned/types'
import { snapshotFromVault } from '../../src/sync/versioned/stamps'
import {
  decodeRevisionDoc,
  encodeRevisionDoc,
  parseRef,
  serializeRef,
  validateRevisionDoc,
  validateSyncMetaState,
} from '../../src/sync/versioned/revisionDoc'
import { clone, conflict, deepFreeze, entry, st, tag, vault } from './helpers/task3Fixtures'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function makeDoc(overrides: Partial<RevisionDoc> = {}): RevisionDoc {
  const stamp = st(3, 'dev-a')
  const snap = snapshotFromVault(vault([entry()], [tag('t1', 'Work')], 900), stamp)
  return {
    format: 1,
    id: 'r1',
    parents: [],
    deviceId: 'dev-a',
    generation: 1,
    logicalTime: 3,
    createdAt: 1000,
    vault: snap.vault,
    tombstones: [{ kind: 'entry', id: 'gone', stamp: st(2, 'dev-a') }],
    conflicts: [conflict({ id: 'c1', resolved: true, resolvedStamp: st(4, 'dev-b') })],
    stamps: snap.stamps,
    ...overrides,
  }
}

function omit(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...obj }
  delete copy[key]
  return copy
}

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text)
}

async function encodeRawPlaintext(plain: string): Promise<Uint8Array> {
  const env = await createBackupEnvelope(plain, '口令', 'fast')
  return bytesOf(JSON.stringify(env))
}

describe('encodeRevisionDoc / decodeRevisionDoc', () => {
  it('fast 档位往返：解码结果与文档等价，输出为 v2 信封 UTF-8 字节', async () => {
    const doc = makeDoc()
    const frozen = deepFreeze(clone(doc))
    const bytes = await encodeRevisionDoc(frozen, '口令', 'fast')
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(frozen).toEqual(doc)

    const env = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>
    expect(env['v']).toBe(2)
    expect((env['kdf'] as Record<string, unknown>)['profile']).toBe('fast')

    const beforeDecode = bytes.slice()
    const decoded = await decodeRevisionDoc(bytes, '口令')
    expect(decoded).toEqual(doc)
    expect(bytes).toEqual(beforeDecode)
  })

  it('expectedId 匹配通过，不匹配拒绝', async () => {
    const bytes = await encodeRevisionDoc(makeDoc(), '口令', 'fast')
    await expect(decodeRevisionDoc(bytes, '口令', 'r1')).resolves.toEqual(makeDoc())
    await expect(decodeRevisionDoc(bytes, '口令', 'r2')).rejects.toThrow(/修订 ID 不匹配/)
  })

  it('冲突 base 与 sides.value 为 null 或复合值时编码解码往返保持', async () => {
    const c = conflict({
      id: 'c-roundtrip',
      base: { nested: ['x', null, 1] },
      sides: [
        { value: null, stamp: st(1, 'dev-a') },
        { value: { label: 'new', arr: [1, 2] }, stamp: st(2, 'dev-a') },
      ],
      winner: 1,
      resolved: false,
      resolvedStamp: null,
    })
    const doc = makeDoc({ conflicts: [c] })
    const decoded = await decodeRevisionDoc(await encodeRevisionDoc(doc, '口令', 'fast'), '口令')
    expect(decoded.conflicts).toEqual([c])
  })

  it('vault 顶层 rev 校验放行且解码后剔除', async () => {
    const doc = makeDoc({
      vault: { ...vault([entry()], [tag('t1', 'Work')], 900), rev: 7 },
    })
    const bytes = await encodeRevisionDoc(doc, '口令', 'fast')
    const decoded = await decodeRevisionDoc(bytes, '口令')
    expect(decoded.vault.rev).toBeUndefined()
    expect(decoded.vault).toEqual(vault([entry()], [tag('t1', 'Work')], 900))
  })

  it('错误口令与篡改密文复用信封错误', async () => {
    const bytes = await encodeRevisionDoc(makeDoc(), '口令', 'fast')
    await expect(decodeRevisionDoc(bytes, '错误口令')).rejects.toThrow('bad password or corrupted backup')

    const env = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>
    const ct = base64ToBytes(env['ciphertext'] as string)
    ct[0]! ^= 1
    env['ciphertext'] = bytesToBase64(ct)
    await expect(decodeRevisionDoc(bytesOf(JSON.stringify(env)), '口令')).rejects.toThrow(
      'bad password or corrupted backup',
    )
  })

  it('信封 JSON 损坏 / 明文非 JSON / 明文非法文档均抛中文错误', async () => {
    await expect(decodeRevisionDoc(bytesOf('{bad'), '口令')).rejects.toThrow('修订信封格式无效')
    await expect(decodeRevisionDoc(await encodeRawPlaintext('not-json'), '口令')).rejects.toThrow(
      '修订文档 JSON 无效',
    )
    const badDoc = JSON.stringify({ ...makeDoc(), format: 2 })
    await expect(decodeRevisionDoc(await encodeRawPlaintext(badDoc), '口令')).rejects.toThrow(
      /修订文档无效：不支持的修订格式/,
    )
  })

  it('encode 先校验：非法文档拒绝且不修改入参', async () => {
    const bad = deepFreeze(clone({ ...makeDoc(), id: '' }))
    await expect(encodeRevisionDoc(bad, '口令', 'fast')).rejects.toThrow('修订 ID 无效')
    expect(bad.id).toBe('')
  })

  it('缺失 stamps 时以文档 stamp 补齐条目/标签与字段戳', async () => {
    const base = makeDoc()
    const raw = clone(base) as unknown as Record<string, unknown>
    delete raw['stamps']
    const bytes = await encodeRevisionDoc(raw as unknown as RevisionDoc, '口令', 'fast')
    const decoded = await decodeRevisionDoc(bytes, '口令')
    const fallback = { logicalTime: base.logicalTime, deviceId: base.deviceId }
    const e1 = decoded.stamps.entries['e1']!
    expect(e1.present).toEqual(fallback)
    expect(e1.fields.type).toEqual(fallback)
    expect(e1.fields.label).toEqual(fallback)
    expect(decoded.stamps.tags['t1']).toEqual({ present: fallback, name: fallback })
  })

  it('部分 stamps 保留已有戳，缺失字段与标签 name 用回退戳补齐', async () => {
    const base = makeDoc()
    const doc = clone(base)
    doc.stamps = {
      entries: {
        e1: {
          present: st(9, 'dev-x'),
          fields: { label: st(8, 'dev-y') },
        } as StampTable['entries'][string],
      },
      tags: { t1: { present: st(7, 'dev-z') } as StampTable['tags'][string] },
    } as StampTable
    const bytes = await encodeRevisionDoc(doc, '口令', 'fast')
    const decoded = await decodeRevisionDoc(bytes, '口令')
    const fallback = { logicalTime: base.logicalTime, deviceId: base.deviceId }
    const e1 = decoded.stamps.entries['e1']!
    expect(e1.present).toEqual(st(9, 'dev-x'))
    expect(e1.fields.label).toEqual(st(8, 'dev-y'))
    expect(e1.fields.type).toEqual(fallback)
    expect(decoded.stamps.tags['t1']!.present).toEqual(st(7, 'dev-z'))
    expect(decoded.stamps.tags['t1']!.name).toEqual(fallback)
  })

  it('重复相同冲突解码稳定排序', async () => {
    const c = conflict({ id: 'same', base: 'x' })
    const doc = makeDoc({ conflicts: [clone(c), clone(c)] })
    const bytes = await encodeRevisionDoc(doc, '口令', 'fast')
    const decoded = await decodeRevisionDoc(bytes, '口令')
    expect(decoded.conflicts).toEqual([c, c])
  })

  it('解码对墓碑与冲突确定性排序', async () => {
    const doc = makeDoc({
      tombstones: [
        { kind: 'tag', id: 'tgone', stamp: st(1, 'dev-a') },
        { kind: 'entry', id: 'b', stamp: st(2, 'dev-a') },
        { kind: 'entry', id: 'a', stamp: st(1, 'dev-a') },
      ],
      conflicts: [
        conflict({ id: 'c1', base: 'a' }),
        conflict({ id: 'c1', base: 'b' }),
        conflict({ id: 'c2', winner: 0 }),
        conflict({ id: 'c1', base: 'a' }),
      ],
    })
    const bytes = await encodeRevisionDoc(doc, '口令', 'fast')
    const decoded = await decodeRevisionDoc(bytes, '口令')
    expect(decoded.tombstones.map((t) => `${t.kind}:${t.id}`)).toEqual(['entry:a', 'entry:b', 'tag:tgone'])
    expect(decoded.conflicts.map((c) => `${c.id}:${c.base}`)).toEqual(['c1:a', 'c1:a', 'c1:b', 'c2:base'])
    expect(decoded.conflicts[3]!.winner).toBe(0)
  })
})

describe('validateRevisionDoc', () => {
  const valid = makeDoc()

  it('接受合法文档、期望 id 匹配、vault rev、0 戳/空设备戳 stamp 与缺省 stamps', () => {
    expect(() => validateRevisionDoc(valid)).not.toThrow()
    expect(() => validateRevisionDoc(valid, 'r1')).not.toThrow()
    expect(() => validateRevisionDoc({ ...valid, stamps: {} })).not.toThrow()
    expect(() => validateRevisionDoc({ ...valid, stamps: undefined })).not.toThrow()
    expect(() =>
      validateRevisionDoc({
        ...valid,
        tombstones: [{ kind: 'entry', id: 'x', stamp: { logicalTime: 0, deviceId: '' } }],
      }),
    ).not.toThrow()
    expect(() =>
      validateRevisionDoc({
        ...valid,
        stamps: {
          entries: {
            e1: {},
            e2: { fields: { label: undefined } },
          },
          tags: { t1: {} },
        },
      }),
    ).not.toThrow()
    expect(() =>
      validateRevisionDoc({
        ...valid,
        conflicts: [
          conflict({
            id: 'c-null',
            winner: 0,
            resolved: false,
            resolvedStamp: null,
          }),
          conflict({
            id: 'c-side-null',
            base: null,
            sides: [
              { value: null, stamp: st(1) },
              { value: { k: 'v' }, stamp: st(2) },
            ],
          }),
          conflict({
            id: 'c-equal-stamp-ordered',
            sides: [
              { value: 'a', stamp: st(5, 'dev-a') },
              { value: 'b', stamp: st(5, 'dev-a') },
            ],
          }),
          conflict({
            id: 'c-equal-stamp-same-value',
            sides: [
              { value: null, stamp: st(5, 'dev-a') },
              { value: null, stamp: st(5, 'dev-a') },
            ],
          }),
        ],
      }),
    ).not.toThrow()
  })

  it('expectedId 不匹配抛中文错误', () => {
    expect(() => validateRevisionDoc(valid, 'r2')).toThrow(/修订 ID 不匹配/)
  })

  it('validateSyncMetaState 拒绝非对象元数据', () => {
    expect(() => validateSyncMetaState(null)).toThrow('同步元数据无效')
    expect(() => validateSyncMetaState(valid)).not.toThrow()
  })

  it('拒绝非对象、格式、标识、parents、计数、vault 非法形状', () => {
    const cases: unknown[] = [
      null,
      undefined,
      42,
      'x',
      [],
      omit(valid as unknown as Record<string, unknown>, 'format'),
      { ...valid, format: 2 },
      { ...valid, format: '1' },
      { ...valid, id: '' },
      { ...valid, id: 5 },
      { ...valid, id: 'a/b' },
      { ...valid, id: 'a\\b' },
      { ...valid, id: 'a..b' },
      { ...valid, parents: 'x' },
      { ...valid, parents: [''] },
      { ...valid, parents: [5] },
      { ...valid, parents: ['a/b'] },
      { ...valid, parents: ['r1'] },
      { ...valid, parents: ['a', 'r1'] },
      { ...valid, parents: ['b', 'a'] },
      { ...valid, parents: ['a', 'a'] },
      { ...valid, deviceId: '' },
      { ...valid, deviceId: 1 },
      { ...valid, generation: 0 },
      { ...valid, generation: 1.5 },
      { ...valid, generation: '1' },
      { ...valid, logicalTime: 0 },
      { ...valid, logicalTime: 1.5 },
      { ...valid, logicalTime: '1' },
      { ...valid, createdAt: '1' },
      { ...valid, createdAt: Number.NaN },
      { ...valid, createdAt: Infinity },
      { ...valid, vault: { version: 1 } },
    ]
    for (const item of cases) {
      expect(() => validateRevisionDoc(item)).toThrow()
    }
  })

  it('拒绝非法墓碑与非法冲突形状', () => {
    const validTomb = valid.tombstones[0]!
    const validConflict = valid.conflicts[0]!
    const side = validConflict.sides[0]!
    const withTomb = (t: unknown) => ({ ...valid, tombstones: [t] })
    const withConflict = (c: unknown) => ({ ...valid, conflicts: [c] })
    const withSide = (s: unknown) => withConflict({ ...validConflict, sides: [s, validConflict.sides[1]] })
    const cases: unknown[] = [
      { ...valid, tombstones: 'x' },
      withTomb(null),
      withTomb([]),
      withTomb({ ...validTomb, kind: 'x' }),
      withTomb({ ...validTomb, id: '' }),
      withTomb({ ...validTomb, id: 1 }),
      withTomb({ ...validTomb, stamp: null }),
      withTomb({ ...validTomb, stamp: { logicalTime: '1', deviceId: 'a' } }),
      withTomb({ ...validTomb, stamp: { logicalTime: 1.5, deviceId: 'a' } }),
      withTomb({ ...validTomb, stamp: { logicalTime: -1, deviceId: 'a' } }),
      withTomb({ ...validTomb, stamp: { logicalTime: 1, deviceId: 1 } }),
      { ...valid, conflicts: {} },
      withConflict(null),
      withConflict([]),
      withConflict({ ...validConflict, id: '' }),
      withConflict({ ...validConflict, id: 1 }),
      withConflict({ ...validConflict, kind: 'x' }),
      withConflict({ ...validConflict, targetId: '' }),
      withConflict({ ...validConflict, field: '' }),
      withConflict(omit(validConflict as unknown as Record<string, unknown>, 'base')),
      withConflict({ ...validConflict, sides: 'x' }),
      withConflict({ ...validConflict, sides: [side] }),
      withConflict({ ...validConflict, sides: [side, side, side] }),
      withSide(null),
      withSide([]),
      withSide(omit(side as unknown as Record<string, unknown>, 'value')),
      withSide({ ...side, stamp: { logicalTime: 1 } }),
      withConflict({ ...validConflict, winner: 2 }),
      withConflict({ ...validConflict, winner: '0' }),
      withConflict({ ...validConflict, resolved: 'yes' }),
      withConflict({ ...validConflict, resolvedStamp: {} }),
      withConflict(omit(validConflict as unknown as Record<string, unknown>, 'resolvedStamp')),
      withConflict({ ...validConflict, base: undefined }),
      withConflict(
        Object.assign(
          Object.create({ base: 'inherited' }) as Record<string, unknown>,
          omit(validConflict as unknown as Record<string, unknown>, 'base'),
        ),
      ),
      withSide({ ...side, value: undefined }),
      withSide(
        Object.assign(
          Object.create({ value: 'inherited' }) as Record<string, unknown>,
          { stamp: side.stamp },
        ),
      ),
      withConflict({
        ...validConflict,
        sides: [
          { value: 'left', stamp: st(2, 'dev-a') },
          { value: 'right', stamp: st(1, 'dev-a') },
        ],
      }),
      withConflict({
        ...validConflict,
        sides: [
          { value: 'b', stamp: st(1, 'dev-a') },
          { value: 'a', stamp: st(1, 'dev-a') },
        ],
      }),
    ]
    for (const item of cases) {
      expect(() => validateRevisionDoc(item)).toThrow()
    }
  })

  it('拒绝非法 stamps 形状', () => {
    const withStamps = (stamps: unknown) => ({ ...valid, stamps })
    const cases: unknown[] = [
      withStamps(null),
      withStamps([]),
      withStamps('x'),
      withStamps({ entries: null }),
      withStamps({ entries: [] }),
      withStamps({ entries: { e1: null } }),
      withStamps({ entries: { e1: [] } }),
      withStamps({ entries: { e1: { present: {} } } }),
      withStamps({ entries: { e1: { fields: null } } }),
      withStamps({ entries: { e1: { fields: [] } } }),
      withStamps({ entries: { e1: { fields: { label: 1 } } } }),
      withStamps({ tags: null }),
      withStamps({ tags: [] }),
      withStamps({ tags: { t1: null } }),
      withStamps({ tags: { t1: { present: 1 } } }),
      withStamps({ tags: { t1: { name: {} } } }),
    ]
    for (const item of cases) {
      expect(() => validateRevisionDoc(item)).toThrow()
    }
  })
})

describe('parseRef / serializeRef', () => {
  it('serializeRef 输出规范 JSON UTF-8 字节，parseRef 读回一致', () => {
    const bytes = serializeRef('r1', 123)
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(decoder.decode(bytes)).toBe('{"format":1,"head":"r1","updatedAt":123}')
    expect(parseRef(bytes)).toEqual({ format: 1, head: 'r1', updatedAt: 123 })
  })

  it('serializeRef 对小数 updatedAt 向下取整（负数/非有限/NaN 归 0），产物始终可被 parseRef 解析', () => {
    expect(decoder.decode(serializeRef('r1', 123.9))).toBe('{"format":1,"head":"r1","updatedAt":123}')
    expect(parseRef(serializeRef('r1', 1700000000000.75))).toEqual({
      format: 1,
      head: 'r1',
      updatedAt: 1700000000000,
    })
    for (const bad of [-1, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const parsed = parseRef(serializeRef('r1', bad))!
      expect(parsed).not.toBeNull()
      expect(parsed.updatedAt).toBe(0)
      expect(Object.is(parsed.updatedAt, 0)).toBe(true)
    }
  })

  it('parseRef 忽略额外字段，updatedAt 须为非负整数（拒绝小数/负数/非有限；-0 归一 0）', () => {
    expect(
      parseRef(bytesOf(JSON.stringify({ format: 1, head: 'r1', updatedAt: 9, extra: 'x' }))),
    ).toEqual({ format: 1, head: 'r1', updatedAt: 9 })
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":0}'))).toEqual({
      format: 1,
      head: 'r1',
      updatedAt: 0,
    })
    // 毫秒时间戳允许大整数与安全整数边界
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":1700000000000}'))).toEqual({
      format: 1,
      head: 'r1',
      updatedAt: 1700000000000,
    })
    // -0 是数学整数：归一为 +0，保证规范序列化与确定性
    const negZero = parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":-0}'))!
    expect(negZero).toEqual({ format: 1, head: 'r1', updatedAt: 0 })
    expect(Object.is(negZero.updatedAt, 0)).toBe(true)
    expect(parseRef(bytesOf(JSON.stringify({ format: 1, head: 'r1' })))).toBeNull()
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":"bad"}'))).toBeNull()
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":1e999}'))).toBeNull()
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":-1}'))).toBeNull()
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":1.5}'))).toBeNull()
    expect(parseRef(bytesOf('{"format":1,"head":"r1","updatedAt":-0.5}'))).toBeNull()
  })

  it('parseRef 对畸形字节/非对象/错格式/非法 head 返回 null 且不抛错', () => {
    const invalid: Uint8Array[] = [
      bytesOf('{bad'),
      bytesOf(JSON.stringify(null)),
      bytesOf(JSON.stringify('x')),
      bytesOf(JSON.stringify(42)),
      bytesOf(JSON.stringify([])),
      bytesOf(JSON.stringify({ format: 2, head: 'r1', updatedAt: 1 })),
      bytesOf(JSON.stringify({ head: 'r1' })),
      bytesOf(JSON.stringify({ format: 1, head: '', updatedAt: 1 })),
      bytesOf(JSON.stringify({ format: 1, head: 5, updatedAt: 1 })),
      bytesOf(JSON.stringify({ format: 1, head: 'a/b', updatedAt: 1 })),
      bytesOf(JSON.stringify({ format: 1, head: 'a\\b', updatedAt: 1 })),
      bytesOf(JSON.stringify({ format: 1, head: 'a..b', updatedAt: 1 })),
      new Uint8Array([0xff, 0xfe, 0x00]),
    ]
    for (const bytes of invalid) {
      expect(parseRef(bytes)).toBeNull()
    }
    expect(parseRef(null as unknown as Uint8Array)).toBeNull()
  })
})
