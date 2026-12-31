// packages/core/src/cloud/syncStores/gdriveSyncStore.ts
// SyncStore 的 Google Drive 适配器：逻辑 key 映射为 <syncRoot 各段目录>/<key 各段目录>/<末段文件>。
// files.list 按 parent + trashed=false 圈定范围（目录/文件按名查询另加 mimeType 限定），跟随 nextPageToken 分页；
// 目录创建后重查并按 id 取确定性最小者，化解并发建同名目录竞争；无锁/无条件请求；OAuth 刷新经 createAuthFetch。
import type { GDriveCred } from '../backend'
import { ensureHttpOk } from '../backend'
import { createAuthFetch } from '../oauthRefresh'
import { resolveSyncRoot } from '../syncStore'
import type { SyncStore } from '../../sync/versioned/types'
import { validateKey, validatePrefix } from './pathValidation'

const LABEL = 'Google Drive'
const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const FILE_MIME = 'application/json'
/** 单次 files.list 最多 100 页防服务端异常无限续页。 */
const MAX_LIST_PAGES = 100

interface DriveItem {
  id?: string
  name?: string
  mimeType?: string
}

function escapeQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function couldMatch(dirKey: string, prefix: string): boolean {
  return prefix.startsWith(`${dirKey}/`) || `${dirKey}/`.startsWith(prefix)
}

/** 同名条目多候选时按 id 字典序取最小者（确定性，供并发重复建目录两端收敛到同一目录）。 */
function pickItem(items: DriveItem[]): (DriveItem & { id: string }) | null {
  let best: (DriveItem & { id: string }) | null = null
  for (const item of items) {
    if (typeof item.id !== 'string' || item.id === '') continue
    if (best === null || item.id < best.id) best = { ...item, id: item.id }
  }
  return best
}

export function createGDriveSyncStore(
  cred: GDriveCred,
  opts: { onCredChange?: (cred: GDriveCred) => void } = {},
): SyncStore {
  const syncRoot = resolveSyncRoot(cred)
  const rootSegments = syncRoot.split('/')
  const { auth, authFetch } = createAuthFetch(cred, LABEL, opts)
  let containerPromise: Promise<string> | null = null

  /** 同步根目录的容器父目录：主对象有 fileId 时取其所在父目录（在对象父目录下建树），否则 Drive 根。 */
  async function containerId(): Promise<string> {
    if (!cred.fileId) return 'root'
    if (containerPromise === null) {
      const fileId = encodeURIComponent(cred.fileId)
      containerPromise = (async () => {
        const res = await authFetch(`${DRIVE_API}/files/${fileId}?fields=parents`, { method: 'GET', headers: auth })
        if (res.status === 404) {
          await res.arrayBuffer()
          return 'root'
        }
        await ensureHttpOk(LABEL, res, 'GET')
        const json = (await res.json()) as { parents?: string[] }
        return json.parents?.[0] ?? 'root'
      })().catch((err: unknown) => {
        containerPromise = null
        throw err
      })
    }
    return containerPromise
  }

  /** files.list：按 q 过滤并跟随 nextPageToken 取全量（防 token 重复循环与页数失控）。 */
  async function listFiles(q: string): Promise<DriveItem[]> {
    const items: DriveItem[] = []
    const seenTokens = new Set<string>()
    let pageToken: string | undefined
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) throw new Error('Google Drive 文件列表分页超过上限')
      const tokenQs = pageToken === undefined ? '' : `&pageToken=${encodeURIComponent(pageToken)}`
      const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}`
        + `&fields=${encodeURIComponent('files(id,name,mimeType),nextPageToken')}${tokenQs}`
      const res = await authFetch(url, { method: 'GET', headers: auth })
      await ensureHttpOk(LABEL, res, 'GET')
      const json = (await res.json()) as { files?: DriveItem[]; nextPageToken?: string }
      for (const item of json.files ?? []) items.push(item)
      const next = json.nextPageToken
      if (typeof next !== 'string' || next === '') break
      if (seenTokens.has(next)) throw new Error('Google Drive 文件列表分页续传 token 重复')
      seenTokens.add(next)
      pageToken = next
    }
    return items
  }

  const folderQuery = (name: string, parent: string): string =>
    `name='${escapeQueryValue(name)}' and mimeType='${FOLDER_MIME}' and '${escapeQueryValue(parent)}' in parents and trashed=false`
  const fileQuery = (name: string, parent: string): string =>
    `name='${escapeQueryValue(name)}' and mimeType='${FILE_MIME}' and '${escapeQueryValue(parent)}' in parents and trashed=false`

  async function createItem(name: string, mimeType: string, parent: string): Promise<string> {
    const res = await authFetch(`${DRIVE_API}/files`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType, parents: [parent] }),
    })
    await ensureHttpOk(LABEL, res, 'POST')
    const json = (await res.json()) as { id?: unknown }
    if (typeof json.id !== 'string' || json.id === '') {
      throw new Error('Google Drive 业务字段缺失：files.create 响应缺少文件 id')
    }
    return json.id
  }

  async function ensureFolder(parentId: string, name: string): Promise<string> {
    const before = pickItem(await listFiles(folderQuery(name, parentId)))
    if (before !== null) return before.id
    const createdId = await createItem(name, FOLDER_MIME, parentId)
    // 并发建同名目录：创建后重查并把本次创建也纳入候选，按 id 取确定性最小者，避免两端各用各的重复目录互不可见。
    const after = pickItem([...await listFiles(folderQuery(name, parentId)), { id: createdId }])
    return after!.id
  }

  /** 追踪目录路径，返回各层所有同名候选目录（并发建重复目录时可能 >1 个），按 id 升序确定性排列。 */
  async function findFolders(segments: string[]): Promise<string[]> {
    let parentIds = [await containerId()]
    for (const segment of segments) {
      const next: string[] = []
      for (const parentId of parentIds) {
        const items = await listFiles(folderQuery(segment, parentId))
        for (const item of items) {
          if (typeof item.id !== 'string' || item.id === '' || next.includes(item.id)) continue
          next.push(item.id)
        }
      }
      if (next.length === 0) return []
      parentIds = next.sort()
    }
    return parentIds
  }

  /** 在候选父目录中查找同名文件，取 id 最小者（跨重复目录确定性选择）。 */
  async function findFile(folderIds: string[], name: string): Promise<(DriveItem & { id: string }) | null> {
    let best: (DriveItem & { id: string }) | null = null
    for (const parentId of folderIds) {
      const found = pickItem(await listFiles(fileQuery(name, parentId)))
      if (found !== null && (best === null || found.id < best.id)) best = found
    }
    return best
  }

  async function ensureFolderPath(segments: string[]): Promise<string> {
    let parentId = await containerId()
    for (const segment of segments) parentId = await ensureFolder(parentId, segment)
    return parentId
  }

  async function uploadMedia(id: string, data: Uint8Array): Promise<void> {
    const res = await authFetch(`${DRIVE_UPLOAD}/files/${encodeURIComponent(id)}?uploadType=media`, {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(data),
    })
    await ensureHttpOk(LABEL, res, 'PATCH')
    await res.arrayBuffer()
  }

  async function deleteFile(id: string): Promise<void> {
    const res = await authFetch(`${DRIVE_API}/files/${encodeURIComponent(id)}`, { method: 'DELETE', headers: auth })
    if (res.status === 404) {
      await res.arrayBuffer()
      return
    }
    await ensureHttpOk(LABEL, res, 'DELETE')
    await res.arrayBuffer()
  }

  function splitKey(key: string): { dirs: string[]; name: string } {
    const segments = key.split('/')
    const name = segments.pop()!
    return { dirs: segments, name }
  }

  return {
    async get(key) {
      validateKey(key)
      const { dirs, name } = splitKey(key)
      const folderIds = await findFolders([...rootSegments, ...dirs])
      if (folderIds.length === 0) return null
      const file = await findFile(folderIds, name)
      if (file === null) return null
      const res = await authFetch(`${DRIVE_API}/files/${encodeURIComponent(file.id)}?alt=media`, {
        method: 'GET',
        headers: auth,
      })
      if (res.status === 404) {
        await res.arrayBuffer()
        return null
      }
      await ensureHttpOk(LABEL, res, 'GET')
      return new Uint8Array(await res.arrayBuffer())
    },
    async list(prefix) {
      validatePrefix(prefix)
      const rootIds = await findFolders(rootSegments)
      if (rootIds.length === 0) return []
      const keys: string[] = []
      async function walk(folderId: string, relDir: string): Promise<void> {
        const children = await listFiles(`'${escapeQueryValue(folderId)}' in parents and trashed=false`)
        for (const child of children) {
          if (typeof child.id !== 'string' || child.id === '' || typeof child.name !== 'string' || child.name === '') continue
          const rel = relDir === '' ? child.name : `${relDir}/${child.name}`
          if (child.mimeType === FOLDER_MIME) {
            if (couldMatch(rel, prefix)) await walk(child.id, rel)
          } else if (child.mimeType === FILE_MIME && rel.startsWith(prefix)) {
            keys.push(rel)
          }
        }
      }
      for (const rootId of rootIds) await walk(rootId, '')
      return [...new Set(keys)].sort()
    },
    async put(key, data) {
      validateKey(key)
      const { dirs, name } = splitKey(key)
      const parentId = await ensureFolderPath([...rootSegments, ...dirs])
      const existing = pickItem(await listFiles(fileQuery(name, parentId)))
      const id = existing === null ? await createItem(name, FILE_MIME, parentId) : existing.id
      await uploadMedia(id, data)
    },
    async delete(key) {
      validateKey(key)
      const { dirs, name } = splitKey(key)
      const folderIds = await findFolders([...rootSegments, ...dirs])
      if (folderIds.length === 0) return
      const doomed = new Set<string>()
      for (const parentId of folderIds) {
        const items = await listFiles(fileQuery(name, parentId))
        for (const item of items) {
          if (typeof item.id === 'string' && item.id !== '') doomed.add(item.id)
        }
      }
      for (const id of doomed) await deleteFile(id)
    },
  }
}
