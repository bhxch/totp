// packages/core/src/cloud/syncStores/gistSyncStore.ts
// SyncStore 的 GitHub Gist 适配器：逻辑 key 映射到单个 gist 内的文件名
// `totp-sync__<base64url(utf8(syncRoot + '/' + key))>`（无 '/'、唯一可逆、按 syncRoot 隔离、避开保留名）。
// 文件内容是文本：载荷统一编码为 `TOTP-SYNC-V1:<base64(原始字节)>`，保证任意二进制字节保真；
// 不做读-改-写：put/delete 的 PATCH 仅提交目标文件名（null 删除），不重发其他文件、不依赖条件头。
// GET /gists/{id} 顶层 truncated=true 表示文件清单被截断（>300 文件）：list 明确报错，get 缺失目标时保守报错；
// 目标文件级 truncated=true 时抛明确错误，绝不静默返回截断内容。
import type { GistCred } from '../backend'
import { cloudFetch, ensureHttpOk, proxyOf } from '../backend'
import { resolveSyncRoot } from '../syncStore'
import type { SyncStore } from '../../sync/versioned/types'
import { base64ToBytes, bytesToBase64 } from '../../crypto/aesgcm'
import { validateKey, validatePrefix } from './pathValidation'

const LABEL = 'Gist'
const GIST_URL = 'https://api.github.com/gists'
const FILE_PREFIX = 'totp-sync__'
const PAYLOAD_PREFIX = 'TOTP-SYNC-V1:'
/** GitHub Gist 文件名长度上限：超过时本地提前抛错，不发起请求。 */
export const GIST_SYNC_MAX_FILENAME_LENGTH = 255
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const TRUNCATED_ERROR = '同步对象过大：GitHub Gist 单文件超过 1MB 被截断，无法读取完整内容'
const LIST_TRUNCATED_ERROR = '同步对象过多：GitHub Gist 文件列表超过 300 个被截断，无法完整列出'
const INVALID_PAYLOAD_B64_ERROR = '同步对象格式错误：GitHub Gist 文件载荷不是合法 base64'

interface GistFileMeta {
  content?: string
  truncated?: boolean
}

interface GistApiResponse {
  files?: Record<string, GistFileMeta | null | undefined>
  /** 顶层 truncated：gist 文件数超过 API 单次返回上限（300）时仅返回部分文件清单。 */
  truncated?: boolean
}

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(encoded: string): Uint8Array {
  if (!BASE64URL_RE.test(encoded) || encoded.length % 4 === 1) throw new Error('invalid base64url')
  const b64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
  return base64ToBytes(`${b64}${'='.repeat((4 - (b64.length % 4)) % 4)}`)
}

function fileNameForScoped(scoped: string): string {
  return `${FILE_PREFIX}${bytesToBase64Url(UTF8_ENCODER.encode(scoped))}`
}

function fileNameOf(syncRoot: string, key: string): string {
  const name = fileNameForScoped(`${syncRoot}/${key}`)
  if (name.length > GIST_SYNC_MAX_FILENAME_LENGTH) {
    throw new Error(`同步 key 过长：GitHub Gist 文件名超过 ${GIST_SYNC_MAX_FILENAME_LENGTH} 字符`)
  }
  return name
}

/** 给定 syncRoot 下最长常规版本化逻辑 key（`revisions/<36 位修订 UUID>.rev`）编码后的 gist 文件名长度。
 *  用于凭据保存前预校验长 objectPath 是否会让同步修订文件名超过 255 字符上限（其余 key 更短）。 */
export function gistSyncMaxRevisionFileNameLength(syncRoot: string): number {
  return fileNameForScoped(`${syncRoot}/revisions/${'0'.repeat(36)}.rev`).length
}

/** 凭据保存前预校验：syncRoot 下版本化同步 key 编码后的 gist 文件名是否能容纳于 255 字符上限。 */
export function gistSyncRootFits(syncRoot: string): boolean {
  return gistSyncMaxRevisionFileNameLength(syncRoot) <= GIST_SYNC_MAX_FILENAME_LENGTH
}

/** 文件名 → 完整 scoped 字符串（syncRoot + '/' + key）；非本前缀/非法编码/非规范编码返回 null。 */
function decodeFileName(name: string): string | null {
  if (!name.startsWith(FILE_PREFIX)) return null
  try {
    const scoped = UTF8_DECODER.decode(base64UrlToBytes(name.slice(FILE_PREFIX.length)))
    return fileNameForScoped(scoped) === name ? scoped : null
  } catch {
    return null
  }
}

function encodePayload(data: Uint8Array): string {
  return `${PAYLOAD_PREFIX}${bytesToBase64(new Uint8Array(data))}`
}

function decodePayload(content: string): Uint8Array {
  if (!content.startsWith(PAYLOAD_PREFIX)) {
    throw new Error('同步对象格式错误：GitHub Gist 文件缺少同步载荷标记')
  }
  const b64 = content.slice(PAYLOAD_PREFIX.length)
  if (!BASE64_RE.test(b64)) throw new Error(INVALID_PAYLOAD_B64_ERROR)
  const decoded = base64ToBytes(b64)
  // 拒绝非规范尾比特（atob 会静默忽略末组未用比特）：解码后重编码必须与原文完全一致。
  if (bytesToBase64(decoded) !== b64) throw new Error(INVALID_PAYLOAD_B64_ERROR)
  return decoded
}

export function createGistSyncStore(cred: GistCred): SyncStore {
  const syncRoot = resolveSyncRoot(cred)
  const url = `${GIST_URL}/${encodeURIComponent(cred.gistId)}`
  const proxy = proxyOf(cred)
  const headersOf = (extra: Record<string, string> = {}): Record<string, string> => ({
    Authorization: `Bearer ${cred.token}`,
    ...extra,
  })

  async function readGist(res: Response): Promise<GistApiResponse> {
    await ensureHttpOk(LABEL, res, 'GET')
    return (await res.json()) as GistApiResponse
  }

  async function patchFiles(
    files: Record<string, { content: string } | null>,
    notFoundAsSuccess: boolean,
  ): Promise<void> {
    const res = await cloudFetch(LABEL, url, {
      method: 'PATCH',
      headers: headersOf({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ files }),
    }, proxy)
    if (notFoundAsSuccess && res.status === 404) {
      await res.arrayBuffer()
      return
    }
    await ensureHttpOk(LABEL, res, 'PATCH')
    await res.arrayBuffer()
  }

  return {
    async get(key) {
      validateKey(key)
      const name = fileNameOf(syncRoot, key)
      const res = await cloudFetch(LABEL, url, { method: 'GET', headers: headersOf() }, proxy)
      if (res.status === 404) {
        await res.arrayBuffer()
        return null
      }
      const json = await readGist(res)
      const meta = json.files?.[name]
      if (!meta) {
        // 顶层文件清单被截断时，目标缺失并不代表不存在：保守报错而不是误判 null。
        if (json.truncated === true) throw new Error(LIST_TRUNCATED_ERROR)
        return null
      }
      if (meta.truncated === true) throw new Error(TRUNCATED_ERROR)
      if (!meta.content) return null
      return decodePayload(meta.content)
    },
    async list(prefix) {
      validatePrefix(prefix)
      const res = await cloudFetch(LABEL, url, { method: 'GET', headers: headersOf() }, proxy)
      const json = await readGist(res)
      if (json.truncated === true) throw new Error(LIST_TRUNCATED_ERROR)
      const scopedPrefix = `${syncRoot}/${prefix}`
      const keys = new Set<string>()
      for (const [name, meta] of Object.entries(json.files ?? {})) {
        if (!meta?.content) continue
        const scoped = decodeFileName(name)
        if (scoped === null || !scoped.startsWith(scopedPrefix)) continue
        const key = scoped.slice(syncRoot.length + 1)
        if (key === '') continue
        keys.add(key)
      }
      return [...keys].sort()
    },
    async put(key, data) {
      validateKey(key)
      const name = fileNameOf(syncRoot, key)
      await patchFiles({ [name]: { content: encodePayload(data) } }, false)
    },
    async delete(key) {
      validateKey(key)
      const name = fileNameOf(syncRoot, key)
      await patchFiles({ [name]: null }, true)
    },
  }
}
