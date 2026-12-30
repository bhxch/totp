// packages/core/test/versionedSync/helpers/task3Fixtures.ts
// Task 3 测试共享夹具（localCommit.test / conflictResolution.test）
import type { OtpEntry, Tag, Vault } from '../../../src/model'
import type { ConflictRecord, Stamp } from '../../../src/sync/versioned/types'

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v)
  }
  return value
}

export function clone<T>(value: T): T {
  return structuredClone(value)
}

export function st(logicalTime: number, deviceId = 'dev-a'): Stamp {
  return { logicalTime, deviceId }
}

export function entry(overrides: Partial<OtpEntry> = {}): OtpEntry {
  return {
    uuid: 'e1',
    type: 'totp',
    issuer: 'GitHub',
    label: 'alice',
    secret: 'JBSWY3DPEHPK3PXP',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    tagIds: [],
    order: 0,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  }
}

export function tag(id: string, name: string): Tag {
  return { id, name }
}

export function vault(entries: OtpEntry[] = [], tags: Tag[] = [], updatedAt = 1000, rev?: number): Vault {
  return {
    version: 2,
    entries,
    tags,
    updatedAt,
    ...(rev !== undefined ? { rev } : {}),
  }
}

export function conflict(overrides: Partial<ConflictRecord> & { id: string }): ConflictRecord {
  return {
    kind: 'entry',
    targetId: 'e1',
    field: 'note',
    base: 'base',
    sides: [
      { value: 'left', stamp: st(1, 'dev-a') },
      { value: 'right', stamp: st(2, 'dev-b') },
    ],
    winner: 1,
    resolved: false,
    resolvedStamp: null,
    ...overrides,
  }
}
