// packages/core/src/sync/versioned/keys.ts
// 云端逻辑布局 key：refs/<deviceId>.json 与 revisions/<id>.rev（spec §6.1）
export const REF_PREFIX = 'refs/'
export const REV_PREFIX = 'revisions/'

function validateSegment(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..')
  ) {
    throw new Error(`无效的${label}`)
  }
}

export function refKey(deviceId: string): string {
  validateSegment(deviceId, '设备 ID')
  return `${REF_PREFIX}${deviceId}.json`
}

export function revisionKey(id: string): string {
  validateSegment(id, '修订 ID')
  return `${REV_PREFIX}${id}.rev`
}

/** 解析 `refs/<deviceId>.json`；非 ref key 或含非法片段时返回 null（不抛错） */
export function refDeviceOf(key: string): string | null {
  if (
    typeof key !== 'string' ||
    !key.startsWith(REF_PREFIX) ||
    !key.endsWith('.json')
  ) {
    return null
  }
  const deviceId = key.slice(REF_PREFIX.length, -'.json'.length)
  if (
    deviceId.length === 0 ||
    deviceId.includes('/') ||
    deviceId.includes('\\') ||
    deviceId.includes('..')
  ) {
    return null
  }
  return deviceId
}
