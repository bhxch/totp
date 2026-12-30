// packages/core/src/cloud/basicAuth.ts
// Basic 认证头编码：凭据按 UTF-8 编码后 base64（兼容非 Latin1 用户名/口令）。
export function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return `Basic ${btoa(binary)}`
}
