// packages/core/src/sync/versioned/keys.ts
// 云端逻辑布局 key：refs/<deviceId>.json 与 revisions/<id>.rev（spec §6.1）
export const REF_PREFIX = 'refs/'
export const REV_PREFIX = 'revisions/'

const MAX_SEGMENT_LENGTH = 256

/** key 片段安全校验：拒绝空值、超长、路径分隔符、`..`、控制字符与 `%`（防编码穿越歧义） */
function isSafeSegment(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SEGMENT_LENGTH) return false
  if (value.includes('/') || value.includes('\\') || value.includes('..') || value.includes('%')) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function validateSegment(value: string, label: string): void {
  if (!isSafeSegment(value)) throw new Error(`无效的${label}`)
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
  if (!isSafeSegment(deviceId)) return null
  return deviceId
}
