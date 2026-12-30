// packages/core/src/cloud/syncStores/webdavSyncStore.ts
// SyncStore 的 WebDAV 适配器：逻辑 key 映射到 <syncRoot>/<key>，无锁/无条件请求，
// list 逐层 PROPFIND Depth:1，put 逐级 MKCOL + PUT + GET 回读字节校验。
import type { WebdavCred } from '../backend'
import { cloudFetch, ensureHttpOk, proxyOf } from '../backend'
import { encodeBasicAuth } from '../basicAuth'
import type { SyncStore } from '../../sync/versioned/types'
import { resolveSyncRoot } from '../syncStore'

const LABEL = 'WebDAV'
const KEY_ERROR = '无效的同步 key'
const PREFIX_ERROR = '无效的同步前缀'

/** 校验逻辑 key/前缀：拒绝空值、空段、前后斜杠、`.`/`..` 段与反斜杠，防路径穿越与碰撞。
 *  前缀允许单个尾斜杠（`refs/` 是合法前缀边界，如 REF_PREFIX）。 */
function validateSegments(value: string, label: string, allowTrailingSlash: boolean): void {
  const body = allowTrailingSlash && value.endsWith('/') ? value.slice(0, -1) : value
  if (body === '' || value.includes('\\') || value.startsWith('/')) throw new Error(label)
  for (const segment of body.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw new Error(label)
  }
}

function validateKey(key: string): void {
  validateSegments(key, KEY_ERROR, false)
}

function validatePrefix(prefix: string): void {
  if (prefix === '') return
  validateSegments(prefix, PREFIX_ERROR, true)
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/g, (_m, ref: string) => {
    if (ref[0] === '#') {
      const isHex = ref.charAt(1).toLowerCase() === 'x'
      const code = Number.parseInt(ref.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m
    }
    return XML_ENTITIES[ref]!
  })
}

/** 解码 href 文本：CDATA 段原样保留，其余部分解码 XML 实体（命名与数字字符引用）。 */
function decodeXmlText(raw: string): string {
  let out = ''
  let last = 0
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g
  for (const match of raw.matchAll(cdataRe)) {
    const index = match.index!
    out += decodeXmlEntities(raw.slice(last, index)) + match[1]!
    last = index + match[0].length
  }
  return out + decodeXmlEntities(raw.slice(last))
}

interface DavEntry {
  /** 相对 syncRoot 的逻辑 key（集合自身为 ''）。 */
  key: string
  isCollection: boolean
}

function relativeUnderRoot(segments: string[], rootCandidates: string[][]): string | null {
  for (const rootSegments of rootCandidates) {
    if (segments.length < rootSegments.length) continue
    let matched = true
    for (let i = 0; i < rootSegments.length; i++) {
      if (segments[i] !== rootSegments[i]) {
        matched = false
        break
      }
    }
    if (matched) return segments.slice(rootSegments.length).join('/')
  }
  return null
}

function hrefToKey(href: string, rootCandidates: string[][], currentDir: string): string | null {
  if (href === '') return null
  const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(href)
  if (isAbsolute || href.startsWith('/')) {
    let pathname = href
    if (isAbsolute) {
      try {
        pathname = new URL(href).pathname
      } catch {
        return null
      }
    }
    pathname = pathname.split(/[?#]/)[0]!
    const segments = pathname.split('/').filter((s) => s !== '').map(safeDecode)
    return relativeUnderRoot(segments, rootCandidates)
  }
  const relSegments = href.split(/[?#]/)[0]!.split('/').filter((s) => s !== '').map(safeDecode)
  const rel = relativeUnderRoot(relSegments, rootCandidates)
  if (rel !== null) return rel
  const dirSegments = currentDir === '' ? [] : currentDir.split('/')
  return [...dirSegments, ...relSegments].join('/')
}

/** 解析 resourcetype：缺失时按 href 尾斜杠兜底判定集合。 */
function parseCollectionFlag(block: string, href: string): boolean {
  const rt = /<(?:[\w.-]+:)?resourcetype(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?resourcetype\s*>)/i.exec(block)
  if (rt === null) return href.split(/[?#]/)[0]!.endsWith('/')
  return /<(?:[\w.-]+:)?collection(?:\s[^>]*)?\/?>/.test(rt[1] ?? '')
}

/** 解析 207 multistatus：命名空间前缀无关，识别 href 与 resourcetype/collection。 */
function parseMultiStatus(xml: string, rootCandidates: string[][], currentDir: string): DavEntry[] {
  const out: DavEntry[] = []
  const responseRe = /<(?:[\w.-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi
  for (const match of xml.matchAll(responseRe)) {
    const block = match[1]!
    const hrefMatch = /<(?:[\w.-]+:)?href(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?href\s*>/i.exec(block)
    if (hrefMatch === null) continue
    const href = decodeXmlText(hrefMatch[1]!.trim())
    const isCollection = parseCollectionFlag(block, href)
    const key = hrefToKey(href, rootCandidates, currentDir)
    if (key === null) continue
    out.push({ key, isCollection })
  }
  return out
}

function couldMatch(dirKey: string, prefix: string): boolean {
  return prefix.startsWith(`${dirKey}/`) || `${dirKey}/`.startsWith(prefix)
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** serverUrl 的路径前缀（如 /dav、Nextcloud /remote.php/dav/files/u）按解码后的段返回。 */
function serverBaseSegments(serverUrl: string): string[] {
  try {
    return new URL(serverUrl).pathname.split('/').filter((s) => s !== '').map(safeDecode)
  } catch {
    return []
  }
}

export function createWebdavSyncStore(cred: WebdavCred): SyncStore {
  const syncRoot = resolveSyncRoot(cred)
  const rootSegments = syncRoot.split('/').filter((s) => s !== '')
  const baseSegments = serverBaseSegments(cred.serverUrl)
  // 优先按「serverUrl 路径前缀 + syncRoot」匹配 href；同时保留 syncRoot-only 兜底（服务端剥离前缀的场景）
  const rootCandidates: string[][] = baseSegments.length > 0
    ? [[...baseSegments, ...rootSegments], rootSegments]
    : [rootSegments]
  const auth = encodeBasicAuth(cred.username, cred.password)
  const proxy = proxyOf(cred)
  const base = cred.serverUrl.replace(/\/+$/, '')

  const urlOf = (path: string, trailingSlash = false): string => {
    const encoded = path.split('/').map((s) => encodeURIComponent(s)).join('/')
    return `${base}/${encoded}${trailingSlash ? '/' : ''}`
  }
  const fullKey = (key: string): string => `${syncRoot}/${key}`

  async function ensureParents(dir: string): Promise<void> {
    let acc = ''
    for (const seg of dir.split('/')) {
      acc = acc === '' ? seg : `${acc}/${seg}`
      const res = await cloudFetch(LABEL, urlOf(acc), { method: 'MKCOL', headers: { Authorization: auth } }, proxy)
      if (res.status === 405) {
        await res.arrayBuffer()
        continue
      }
      await ensureHttpOk(LABEL, res, 'MKCOL')
      await res.arrayBuffer()
    }
  }

  async function get(key: string): Promise<Uint8Array | null> {
    validateKey(key)
    const res = await cloudFetch(LABEL, urlOf(fullKey(key)), { method: 'GET', headers: { Authorization: auth } }, proxy)
    if (res.status === 404 || res.status === 409) {
      await res.arrayBuffer()
      return null
    }
    await ensureHttpOk(LABEL, res, 'GET')
    return new Uint8Array(await res.arrayBuffer())
  }

  async function list(prefix: string): Promise<string[]> {
    validatePrefix(prefix)
    const keys: string[] = []
    async function walk(dirPath: string, relDir: string): Promise<void> {
      const res = await cloudFetch(LABEL, urlOf(dirPath, true), {
        method: 'PROPFIND',
        headers: { Authorization: auth, Depth: '1' },
      }, proxy)
      if (res.status === 404 || res.status === 409) {
        await res.arrayBuffer()
        return
      }
      await ensureHttpOk(LABEL, res, 'PROPFIND')
      const entries = parseMultiStatus(await res.text(), rootCandidates, relDir)
      for (const entry of entries) {
        // 跳过集合自身（根目录自身 key 为 ''，子目录自身 key 等于 relDir）
        if (entry.key === relDir) continue
        if (entry.isCollection) {
          if (couldMatch(entry.key, prefix)) await walk(`${syncRoot}/${entry.key}`, entry.key)
        } else if (entry.key.startsWith(prefix)) {
          keys.push(entry.key)
        }
      }
    }
    await walk(syncRoot, '')
    return keys.sort()
  }

  return {
    list,
    get,
    async put(key, data) {
      validateKey(key)
      const target = fullKey(key)
      await ensureParents(target.slice(0, target.lastIndexOf('/')))
      const res = await cloudFetch(LABEL, urlOf(target), {
        method: 'PUT',
        headers: { Authorization: auth },
        body: new Uint8Array(data),
      }, proxy)
      await ensureHttpOk(LABEL, res, 'PUT')
      await res.arrayBuffer()
      const readBack = await get(key)
      if (readBack === null || !bytesEqual(readBack, data)) {
        throw new Error('云端校验失败：上传内容与回读不一致')
      }
    },
    async delete(key) {
      validateKey(key)
      const res = await cloudFetch(LABEL, urlOf(fullKey(key)), { method: 'DELETE', headers: { Authorization: auth } }, proxy)
      if (res.status === 404) {
        await res.arrayBuffer()
        return
      }
      await ensureHttpOk(LABEL, res, 'DELETE')
      await res.arrayBuffer()
    },
  }
}
