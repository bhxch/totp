// packages/core/src/cloud/syncStores/pathValidation.ts
// SyncStore 逻辑 key/前缀校验（WebDAV/S3 共用）：拒绝空值、空段、前后斜杠、`.`/`..` 段与反斜杠，
// 防路径穿越与碰撞。前缀允许单个尾斜杠（`refs/` 是合法前缀边界，如 REF_PREFIX）。
const KEY_ERROR = '无效的同步 key'
const PREFIX_ERROR = '无效的同步前缀'

function validateSegments(value: string, label: string, allowTrailingSlash: boolean): void {
  const body = allowTrailingSlash && value.endsWith('/') ? value.slice(0, -1) : value
  if (body === '' || value.includes('\\') || value.startsWith('/')) throw new Error(label)
  for (const segment of body.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw new Error(label)
  }
}

export function validateKey(key: string): void {
  validateSegments(key, KEY_ERROR, false)
}

export function validatePrefix(prefix: string): void {
  if (prefix === '') return
  validateSegments(prefix, PREFIX_ERROR, true)
}
