// packages/core/src/cloud/syncStores/webdavSyncStore.ts
// SyncStore 的 WebDAV 适配器：逻辑 key 映射到 <syncRoot>/<key>，无锁/无条件请求，
// list 逐层 PROPFIND Depth:1，put 逐级 MKCOL + PUT + GET 回读字节校验。
import type { WebdavCred } from '../backend'
import { cloudFetch, ensureHttpOk, proxyOf } from '../backend'
import type { SyncStore } from '../../sync/versioned/types'
import { resolveSyncRoot } from '../syncStore'

const LABEL = 'WebDAV'

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_m, name: string) => XML_ENTITIES[name]!)
}

interface DavEntry {
  /** 相对 syncRoot 的逻辑 key（集合自身为 ''）。 */
  key: string
  isCollection: boolean
}

function relativeUnderRoot(segments: string[], rootSegments: string[]): string | null {
  if (segments.length < rootSegments.length) return null
  for (let i = 0; i < rootSegments.length; i++) {
    if (segments[i] !== rootSegments[i]) return null
  }
  return segments.slice(rootSegments.length).join('/')
}

function hrefToKey(href: string, rootSegments: string[], currentDir: string): string | null {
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
    return relativeUnderRoot(segments, rootSegments)
  }
  const relSegments = href.split(/[?#]/)[0]!.split('/').filter((s) => s !== '').map(safeDecode)
  const rel = relativeUnderRoot(relSegments, rootSegments)
  if (rel !== null) return rel
  const dirSegments = currentDir === '' ? [] : currentDir.split('/')
  return [...dirSegments, ...relSegments].join('/')
}

/** 解析 207 multistatus：命名空间前缀无关，识别 href 与 resourcetype/collection。 */
function parseMultiStatus(xml: string, rootSegments: string[], currentDir: string): DavEntry[] {
  const out: DavEntry[] = []
  const responseRe = /<(?:[\w.-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi
  for (const match of xml.matchAll(responseRe)) {
    const block = match[1]!
    const hrefMatch = /<(?:[\w.-]+:)?href(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?href\s*>/i.exec(block)
    if (hrefMatch === null) continue
    const isCollection = /<(?:[\w.-]+:)?collection(?:\s[^>]*)?\/?>/i.test(block)
    const href = decodeXmlEntities(hrefMatch[1]!.trim())
    const key = hrefToKey(href, rootSegments, currentDir)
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

export function createWebdavSyncStore(cred: WebdavCred): SyncStore {
  const syncRoot = resolveSyncRoot(cred)
  const rootSegments = syncRoot.split('/').filter((s) => s !== '')
  const auth = `Basic ${btoa(`${cred.username}:${cred.password}`)}`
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
      if (res.status === 405) continue
      await ensureHttpOk(LABEL, res, 'MKCOL')
    }
  }

  async function get(key: string): Promise<Uint8Array | null> {
    const res = await cloudFetch(LABEL, urlOf(fullKey(key)), { method: 'GET', headers: { Authorization: auth } }, proxy)
    if (res.status === 404 || res.status === 409) {
      await res.arrayBuffer()
      return null
    }
    await ensureHttpOk(LABEL, res, 'GET')
    return new Uint8Array(await res.arrayBuffer())
  }

  async function list(prefix: string): Promise<string[]> {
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
      const entries = parseMultiStatus(await res.text(), rootSegments, relDir)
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
      const target = fullKey(key)
      await ensureParents(target.slice(0, target.lastIndexOf('/')))
      const res = await cloudFetch(LABEL, urlOf(target), {
        method: 'PUT',
        headers: { Authorization: auth },
        body: new Uint8Array(data),
      }, proxy)
      await ensureHttpOk(LABEL, res, 'PUT')
      const readBack = await get(key)
      if (readBack === null || !bytesEqual(readBack, data)) {
        throw new Error('云端校验失败：上传内容与回读不一致')
      }
    },
    async delete(key) {
      const res = await cloudFetch(LABEL, urlOf(fullKey(key)), { method: 'DELETE', headers: { Authorization: auth } }, proxy)
      if (res.status === 404) {
        await res.arrayBuffer()
        return
      }
      await ensureHttpOk(LABEL, res, 'DELETE')
    },
  }
}
