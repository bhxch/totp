// packages/core/src/cloud/syncStores/s3SyncStore.ts
// SyncStore 的 S3 适配器：逻辑 key 映射到 <cred.prefix>/<syncRoot>/<key>，无锁/无条件请求；
// list 使用 ListObjectsV2（continuation-token 分页直到 IsTruncated=false）。
import type { S3Cred } from '../backend'
import { cloudFetch, ensureHttpOk, proxyOf } from '../backend'
import { createS3Signer } from '../s3'
import { resolveSyncRoot } from '../syncStore'
import type { SyncStore } from '../../sync/versioned/types'
import { decodeXmlText } from './xml'
import { validateKey, validatePrefix } from './pathValidation'

const LABEL = 'S3'
/** ListObjectsV2 单页最多 1000 键；上限 100 页（10 万键）防服务端异常无限续页。 */
const MAX_LIST_PAGES = 100

function extractTag(xml: string, tag: string): string | null {
  const matched = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)
  return matched === null ? null : decodeXmlText(matched[1]!)
}

function parseTruncated(xml: string): boolean | null {
  const raw = extractTag(xml, 'IsTruncated')
  if (raw === null) return null
  return raw.trim().toLowerCase() === 'true'
}

export function createS3SyncStore(cred: S3Cred): SyncStore {
  const syncRoot = resolveSyncRoot(cred)
  const signer = createS3Signer(cred)
  const rootSlash = `${signer.keyOf(syncRoot)}/`
  const proxy = proxyOf(cred)
  const urlOf = (key: string): string => signer.urlOf(`${syncRoot}/${key}`)

  async function get(key: string): Promise<Uint8Array | null> {
    validateKey(key)
    const url = urlOf(key)
    const res = await cloudFetch(
      LABEL,
      url,
      { method: 'GET', headers: await signer.signedHeadersOf('GET', url, undefined) },
      proxy,
    )
    if (res.status === 404) {
      await res.arrayBuffer()
      return null
    }
    await ensureHttpOk(LABEL, res, 'GET')
    return new Uint8Array(await res.arrayBuffer())
  }

  async function list(prefix: string): Promise<string[]> {
    validatePrefix(prefix)
    const listPrefix = `${rootSlash}${prefix}`
    const keys: string[] = []
    const seenTokens = new Set<string>()
    let token: string | null = null
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) throw new Error('S3 ListObjectsV2 分页超过上限')
      const query: Record<string, string> = { 'list-type': '2', prefix: listPrefix }
      if (token !== null) query['continuation-token'] = token
      const url = signer.bucketUrl(query)
      const res = await cloudFetch(
        LABEL,
        url,
        { method: 'GET', headers: await signer.signedHeadersOf('GET', url, undefined, query) },
        proxy,
      )
      await ensureHttpOk(LABEL, res, 'GET')
      const xml = await res.text()
      for (const matched of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
        const key = decodeXmlText(matched[1]!)
        if (!key.startsWith(rootSlash)) continue
        const rel = key.slice(rootSlash.length)
        if (rel === '' || !rel.startsWith(prefix)) continue
        keys.push(rel)
      }
      const truncated = parseTruncated(xml)
      const next = extractTag(xml, 'NextContinuationToken')
      if (truncated === false || (truncated === null && next === null)) break
      if (next === null || next === '') throw new Error('S3 ListObjectsV2 分页响应缺少 NextContinuationToken')
      if (seenTokens.has(next)) throw new Error('S3 ListObjectsV2 分页续传 token 重复')
      seenTokens.add(next)
      token = next
    }
    return [...new Set(keys)].sort()
  }

  return {
    list,
    get,
    async put(key, data) {
      validateKey(key)
      const url = urlOf(key)
      const bytes = new Uint8Array(data)
      const res = await cloudFetch(
        LABEL,
        url,
        { method: 'PUT', headers: await signer.signedHeadersOf('PUT', url, bytes), body: bytes },
        proxy,
      )
      await ensureHttpOk(LABEL, res, 'PUT')
      await res.arrayBuffer()
    },
    async delete(key) {
      validateKey(key)
      const url = urlOf(key)
      const res = await cloudFetch(
        LABEL,
        url,
        { method: 'DELETE', headers: await signer.signedHeadersOf('DELETE', url, undefined) },
        proxy,
      )
      if (res.status === 404) {
        await res.arrayBuffer()
        return
      }
      await ensureHttpOk(LABEL, res, 'DELETE')
      await res.arrayBuffer()
    },
  }
}
