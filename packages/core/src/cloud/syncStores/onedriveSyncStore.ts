// packages/core/src/cloud/syncStores/onedriveSyncStore.ts
// SyncStore 的 OneDrive（Microsoft Graph）适配器：逻辑 key 映射到 root:/<syncRoot>/<key>。
// put 前逐级 POST children 建目录（conflictBehavior=fail，409 视为已存在，天然并发安全）；
// list 递归 children 并跟随 @odata.nextLink 分页；get/put/delete 走 path/item 操作；无锁/无条件请求。
import type { OneDriveCred } from '../backend'
import { ensureHttpOk } from '../backend'
import { encodeDrivePath } from '../onedrive'
import { createAuthFetch } from '../oauthRefresh'
import { resolveSyncRoot } from '../syncStore'
import type { SyncStore } from '../../sync/versioned/types'
import { validateKey, validatePrefix } from './pathValidation'

const LABEL = 'OneDrive'
const GRAPH = 'https://graph.microsoft.com/v1.0'
/** 单个目录 children 列表最多 100 页防服务端异常无限续页。 */
const MAX_LIST_PAGES = 100

interface DriveItem {
  name?: string
  folder?: unknown
}

function couldMatch(dirKey: string, prefix: string): boolean {
  return prefix.startsWith(`${dirKey}/`) || `${dirKey}/`.startsWith(prefix)
}

export function createOneDriveSyncStore(
  cred: OneDriveCred,
  opts: { onCredChange?: (cred: OneDriveCred) => void } = {},
): SyncStore {
  const syncRoot = resolveSyncRoot(cred)
  // opts.onCredChange 与 GDrive 对齐：OAuth 刷新响应含轮转 refresh_token 时经此上抛新凭据供宿主回存。
  const { auth, authFetch } = createAuthFetch(cred, LABEL, opts)

  const contentUrl = (path: string): string => `${GRAPH}/me/drive/root:/${encodeDrivePath(path)}:/content`
  const itemUrl = (path: string): string => `${GRAPH}/me/drive/root:/${encodeDrivePath(path)}:`
  const childrenUrl = (path: string): string =>
    path === '' ? `${GRAPH}/me/drive/root/children` : `${GRAPH}/me/drive/root:/${encodeDrivePath(path)}:/children`

  /** 已确认存在的目录路径缓存（同一 store 实例生命周期内有效；每轮同步新建 store，不跨轮陈旧）：
   *  put 逐级 MKCOL/POST children 后记入，后续 put 复用父目录跳过重复创建请求；失败段不记入（可重试）。 */
  const knownFolders = new Set<string>()
  /** 逐级创建目录：conflictBehavior=fail 遇 409 视为已存在继续（并发建共享父目录两端均可推进）。 */
  async function ensureFolderPath(path: string): Promise<void> {
    if (knownFolders.has(path)) return
    let parent = ''
    for (const segment of path.split('/')) {
      const current = parent === '' ? segment : `${parent}/${segment}`
      if (knownFolders.has(current)) {
        parent = current
        continue
      }
      const res = await authFetch(childrenUrl(parent), {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: segment, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      })
      if (res.status === 409) {
        await res.arrayBuffer()
      } else {
        await ensureHttpOk(LABEL, res, 'POST')
        await res.arrayBuffer()
      }
      knownFolders.add(current)
      parent = current
    }
  }

  /** children 列表：缺失目录（404）返回空；跟随 @odata.nextLink 取全量（防循环与页数失控）。 */
  async function listChildren(folderPath: string): Promise<DriveItem[]> {
    const items: DriveItem[] = []
    const seen = new Set<string>()
    let url: string | null = childrenUrl(folderPath)
    for (let page = 0; url !== null; page++) {
      if (page >= MAX_LIST_PAGES) throw new Error('OneDrive 子项分页超过上限')
      if (seen.has(url)) throw new Error('OneDrive 子项分页续传链接重复')
      seen.add(url)
      const res = await authFetch(url, { method: 'GET', headers: auth })
      if (res.status === 404 && page === 0) {
        await res.arrayBuffer()
        return []
      }
      await ensureHttpOk(LABEL, res, 'GET')
      const json = (await res.json()) as { value?: DriveItem[]; '@odata.nextLink'?: string }
      for (const item of json.value ?? []) items.push(item)
      const next = json['@odata.nextLink']
      url = typeof next === 'string' && next !== '' ? next : null
    }
    return items
  }

  return {
    async get(key) {
      validateKey(key)
      const res = await authFetch(contentUrl(`${syncRoot}/${key}`), { method: 'GET', headers: auth })
      if (res.status === 404) {
        await res.arrayBuffer()
        return null
      }
      await ensureHttpOk(LABEL, res, 'GET')
      return new Uint8Array(await res.arrayBuffer())
    },
    async list(prefix) {
      validatePrefix(prefix)
      const keys: string[] = []
      async function walk(folderPath: string, relDir: string): Promise<void> {
        const children = await listChildren(folderPath)
        for (const child of children) {
          if (typeof child.name !== 'string' || child.name === '') continue
          const rel = relDir === '' ? child.name : `${relDir}/${child.name}`
          if (child.folder !== undefined && child.folder !== null) {
            if (couldMatch(rel, prefix)) await walk(`${folderPath}/${child.name}`, rel)
          } else if (rel.startsWith(prefix)) {
            keys.push(rel)
          }
        }
      }
      await walk(syncRoot, '')
      return [...new Set(keys)].sort()
    },
    async put(key, data) {
      validateKey(key)
      const fullPath = `${syncRoot}/${key}`
      const slash = fullPath.lastIndexOf('/')
      await ensureFolderPath(fullPath.slice(0, slash))
      const res = await authFetch(contentUrl(fullPath), {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(data),
      })
      await ensureHttpOk(LABEL, res, 'PUT')
      await res.arrayBuffer()
    },
    async delete(key) {
      validateKey(key)
      const res = await authFetch(itemUrl(`${syncRoot}/${key}`), { method: 'DELETE', headers: auth })
      if (res.status === 404) {
        await res.arrayBuffer()
        return
      }
      await ensureHttpOk(LABEL, res, 'DELETE')
      await res.arrayBuffer()
    },
  }
}
