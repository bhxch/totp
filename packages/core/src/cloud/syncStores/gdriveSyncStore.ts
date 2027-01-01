// packages/core/src/cloud/syncStores/gdriveSyncStore.ts
// SyncStore 的 Google Drive 适配器：逻辑 key 映射为 <syncRoot>/<key> 目录树（每段一个目录，末段为文件）。
// syncRoot 定位：无 fileId 时在 root 下按 objectPath 各段建树；有 fileId 时其父目录代表 objectPath 父级，
// 只在其中建 basename.sync（fileId 失效时多级 objectPath 按路径解析、平铺 objectPath 抛明确错误）。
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

interface RootLocation {
  /** 同步根目录的容器父目录 id（Drive 根为别名 'root'，或主对象所在父目录 id）。 */
  containerId: string
  /** 相对 containerId 的同步根目录路径各段。 */
  segments: string[]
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
  const syncRootSegments = syncRoot.split('/')
  const syncFolderName = syncRootSegments[syncRootSegments.length - 1]!
  /** syncRoot 的 objectPath 目录段（去掉末段 *.sync）。 */
  const objectDirSegments = syncRootSegments.slice(0, -1)
  const { auth, authFetch } = createAuthFetch(cred, LABEL, opts)
  let rootPromise: Promise<RootLocation> | null = null
  /** 目录（父目录 id + 名称 → 候选子目录 id 升序列表）缓存：同一次 store 生命周期内
   *  put 的逐级建目录/跨重复目录查找与后续 get/list/delete 不再重复 files.list（每轮同步新 store，缓存
   *  不跨轮陈旧；空结果不缓存）。并发新建同名目录的确定性选择语义不变。 */
  const folderCache = new Map<string, string[]>()
  const folderKey = (parentId: string, name: string): string => `${parentId}\u0000${name}`
  const folderIdsOf = (items: DriveItem[]): string[] => {
    const ids = new Set<string>()
    for (const item of items) {
      if (typeof item.id === 'string' && item.id !== '') ids.add(item.id)
    }
    return [...ids].sort()
  }
  async function listFolderCandidates(parentId: string, name: string): Promise<string[]> {
    const key = folderKey(parentId, name)
    const cached = folderCache.get(key)
    if (cached !== undefined) return cached
    const ids = folderIdsOf(await listFiles(folderQuery(name, parentId)))
    // 仅缓存非空候选：空结果不缓存（避免把瞬时缺失/失败后的空列表固化，也不让后续 list 跳过服务端查询）
    if (ids.length > 0) folderCache.set(key, ids)
    return ids
  }

  /** 主对象 fileId 无法定位父目录时的保守语义（不静默迁 root 造成命名空间分裂）：
   *  - 多级 objectPath（有目录段）：按路径从 Drive root 解析完整 syncRoot 各段（与无 fileId 布局一致）；
   *  - 平铺 objectPath（无目录段）：没有可依据的目录信息，抛明确错误。 */
  function fallbackRootLocation(): RootLocation {
    if (objectDirSegments.length > 0) return { containerId: 'root', segments: syncRootSegments }
    throw new Error(
      'Google Drive 无法确定同步根目录位置：主文件（fileId）不存在或缺少父目录信息，且 objectPath 无目录段可解析',
    )
  }

  /** 同步根目录定位：
   *  - 无 fileId：在 Drive root 下按完整 syncRoot 路径各段建目录树（与 objectPath 多级目录一致）；
   *  - 有 fileId 且可取其父目录：主对象父目录即 objectPath 的父级（设计「在对象父目录下建同步根目录树」），
   *    因此只在其中建 basename.sync，不重复嵌套 objectPath 的目录段；
   *  - fileId 404/缺 parents：见 fallbackRootLocation（多级按路径，平铺抛错）。 */
  async function resolveRoot(): Promise<RootLocation> {
    if (!cred.fileId) return { containerId: 'root', segments: syncRootSegments }
    if (rootPromise === null) {
      const fileId = encodeURIComponent(cred.fileId)
      rootPromise = (async (): Promise<RootLocation> => {
        const res = await authFetch(`${DRIVE_API}/files/${fileId}?fields=parents`, { method: 'GET', headers: auth })
        if (res.status === 404) {
          await res.arrayBuffer()
          return fallbackRootLocation()
        }
        await ensureHttpOk(LABEL, res, 'GET')
        const json = (await res.json()) as { parents?: string[] }
        const parent = json.parents?.[0]
        if (typeof parent === 'string' && parent !== '') {
          return { containerId: parent, segments: [syncFolderName] }
        }
        return fallbackRootLocation()
      })().catch((err: unknown) => {
        rootPromise = null
        throw err
      })
    }
    return rootPromise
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

  const UTF8_ENCODER = new TextEncoder()
  /** 新建文件采用 multipart/related 一次请求同时提交元数据与内容，避免先建空文件再上传留下 0 字节
   *  中间态（上传失败/崩溃时云端不会出现空修订对象；已有文件更新仍走 uploadType=media PATCH）。 */
  function buildMultipartBody(
    meta: { name: string; mimeType: string; parents: string[] },
    data: Uint8Array,
  ): { contentType: string; body: Uint8Array } {
    const boundary = `totp-sync-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    const head = UTF8_ENCODER.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
      + `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    )
    const tail = UTF8_ENCODER.encode(`\r\n--${boundary}--\r\n`)
    const body = new Uint8Array(head.length + data.length + tail.length)
    body.set(head, 0)
    body.set(data, head.length)
    body.set(tail, head.length + data.length)
    return { contentType: `multipart/related; boundary=${boundary}`, body }
  }

  async function createFileWithContent(name: string, parent: string, data: Uint8Array): Promise<string> {
    const { contentType, body } = buildMultipartBody({ name, mimeType: FILE_MIME, parents: [parent] }, data)
    const res = await authFetch(`${DRIVE_UPLOAD}/files?uploadType=multipart`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': contentType },
      body: new Uint8Array(body),
    })
    await ensureHttpOk(LABEL, res, 'POST')
    const json = (await res.json()) as { id?: unknown }
    if (typeof json.id !== 'string' || json.id === '') {
      throw new Error('Google Drive 业务字段缺失：files.create 响应缺少文件 id')
    }
    return json.id
  }

  async function ensureFolder(parentId: string, name: string): Promise<string> {
    const key = folderKey(parentId, name)
    const cached = folderCache.get(key)
    if (cached !== undefined && cached.length > 0) return cached[0]!
    const before = cached ?? await listFolderCandidates(parentId, name)
    if (before.length > 0) return before[0]!
    const createdId = await createItem(name, FOLDER_MIME, parentId)
    // 并发建同名目录：创建后重查并把本次创建也纳入候选，按 id 取确定性最小者，避免两端各用各的重复目录互不可见。
    const after = folderIdsOf(await listFiles(folderQuery(name, parentId)))
    const merged = [...new Set([...after, createdId])].sort()
    folderCache.set(key, merged)
    return merged[0]!
  }

  /** 追踪目录路径，返回各层所有同名候选目录（并发建重复目录时可能 >1 个），按 id 升序确定性排列。 */
  async function findFolders(containerId: string, segments: string[]): Promise<string[]> {
    let parentIds = [containerId]
    for (const segment of segments) {
      const next: string[] = []
      for (const parentId of parentIds) {
        const ids = await listFolderCandidates(parentId, segment)
        for (const id of ids) {
          if (!next.includes(id)) next.push(id)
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

  async function ensureFolderPath(containerId: string, segments: string[]): Promise<string> {
    let parentId = containerId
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
      const root = await resolveRoot()
      const { dirs, name } = splitKey(key)
      const folderIds = await findFolders(root.containerId, [...root.segments, ...dirs])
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
      const root = await resolveRoot()
      const rootIds = await findFolders(root.containerId, root.segments)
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
      const root = await resolveRoot()
      const { dirs, name } = splitKey(key)
      const pathSegments = [...root.segments, ...dirs]
      const canonicalParentId = await ensureFolderPath(root.containerId, pathSegments)
      // 与 get 完全相同的跨重复目录候选集 + 全局最小 file id 选择：已有文件（即便只存在于非规范重复目录）
      // 必须就地更新，不能另建到规范目录——否则 get 仍按更小 id 读到旧副本，违反 put→get。
      const folderIds = await findFolders(root.containerId, pathSegments)
      const existing = await findFile(folderIds, name)
      if (existing === null) {
        await createFileWithContent(name, canonicalParentId, data)
      } else {
        await uploadMedia(existing.id, data)
      }
    },
    async delete(key) {
      validateKey(key)
      const root = await resolveRoot()
      const { dirs, name } = splitKey(key)
      const folderIds = await findFolders(root.containerId, [...root.segments, ...dirs])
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
