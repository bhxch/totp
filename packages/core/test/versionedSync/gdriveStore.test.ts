// packages/core/test/versionedSync/gdriveStore.test.ts
// Task 11：Google Drive SyncStore 适配器契约（O-01..O-05/O-09/O-12/O-13）与 fake HTTP 行为测试。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CloudHttpError, __resetCloudFetchForTest, isAuthError, setCloudFetch } from '../../src/cloud/backend'
import type { CloudCred, CloudProxy, GDriveCred } from '../../src/cloud/backend'
import { __resetOAuthCacheForTest } from '../../src/cloud/oauthRefresh'
import { createGDriveSyncStore, createSyncStore, isVersionedSyncProvider, resolveSyncRoot } from '../../src/cloud/syncStore'
import { runStoreContract } from './storeContract'
import {
  assertNoConditional,
  bodyBytesOf,
  bytesEqual,
  headersOf,
  jsonRes,
  parseJsonBody,
  textBytes,
} from './helpers/cloudStoreTestUtils'
import type { BaseFakeCall } from './helpers/cloudStoreTestUtils'

const GDRIVE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const FILE_MIME = 'application/json'

afterEach(() => {
  __resetCloudFetchForTest()
})

function defaultCred(over: Partial<GDriveCred> = {}): GDriveCred {
  return { backend: 'gdrive', accessToken: 'tok', ...over }
}

interface MultipartMeta {
  name: string
  mimeType: string
  parents: string[]
}

interface MultipartPayload {
  meta: MultipartMeta
  content: Uint8Array
}

type FakeCall = BaseFakeCall & { multipart?: MultipartPayload }

/** 解析 multipart/related 请求体（metadata JSON 段 + 二进制内容段）；格式不符返回 null。 */
function parseMultipartCall(contentType: string, body: Uint8Array | null): MultipartPayload | null {
  if (body === null) return null
  const matched = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  const boundary = (matched?.[1] ?? matched?.[2] ?? '').trim()
  if (boundary === '') return null
  const text = new TextDecoder('latin1').decode(body)
  const delim = `--${boundary}`
  const parts: Array<{ headers: string; body: Uint8Array }> = []
  let pos = text.indexOf(delim)
  while (pos !== -1) {
    let after = pos + delim.length
    if (text.startsWith('--', after)) break
    if (text.startsWith('\r\n', after)) after += 2
    const next = text.indexOf(delim, after)
    if (next === -1) break
    let end = next
    if (text.slice(end - 2, end) === '\r\n') end -= 2
    const sep = text.indexOf('\r\n\r\n', after)
    if (sep === -1 || sep > end) return null
    parts.push({
      headers: text.slice(after, sep),
      body: body.slice(sep + 4, end),
    })
    pos = next
  }
  if (parts.length < 2) return null
  let meta: unknown
  try {
    meta = JSON.parse(new TextDecoder().decode(parts[0]!.body))
  } catch {
    return null
  }
  if (
    meta === null || typeof meta !== 'object'
    || typeof (meta as MultipartMeta).name !== 'string'
    || typeof (meta as MultipartMeta).mimeType !== 'string'
    || !Array.isArray((meta as MultipartMeta).parents)
    || typeof (meta as MultipartMeta).parents[0] !== 'string'
  ) {
    return null
  }
  return { meta: meta as MultipartMeta, content: parts[1]!.body }
}

interface FakeNode {
  id: string
  name: string
  mimeType: string
  parents: string[]
  content: Uint8Array | null
  trashed: boolean
}

interface GDriveQuery {
  name?: string
  mimeType?: string
  parent?: string
}

function splitAndClauses(q: string): string[] {
  const clauses: string[] = []
  let start = 0
  let i = 0
  let quoted = false
  while (i < q.length) {
    const ch = q[i]!
    if (quoted && ch === '\\') {
      i += 2
      continue
    }
    if (ch === "'") {
      quoted = !quoted
    } else if (!quoted && q.startsWith(' and ', i)) {
      clauses.push(q.slice(start, i))
      i += 5
      start = i
      continue
    }
    i++
  }
  clauses.push(q.slice(start))
  return clauses
}

function unescapeQueryValue(raw: string): string {
  return raw.replace(/\\(.)/g, '$1')
}

function parseGDriveQuery(q: string): GDriveQuery {
  const out: GDriveQuery = {}
  for (const raw of splitAndClauses(q)) {
    const clause = raw.trim()
    let matched = /^name='((?:\\.|[^'])*)'$/.exec(clause)
    if (matched !== null) {
      out.name = unescapeQueryValue(matched[1]!)
      continue
    }
    matched = /^mimeType='([^']*)'$/.exec(clause)
    if (matched !== null) {
      out.mimeType = matched[1]!
      continue
    }
    matched = /^'((?:\\.|[^'])*)' in parents$/.exec(clause)
    if (matched !== null) out.parent = unescapeQueryValue(matched[1]!)
  }
  return out
}

/** 内存 fake Google Drive：支持 files.list（q 解析 + nextPageToken 分页）、创建、上传、读取、删除、父目录查询。 */
class FakeGDrive {
  readonly nodes = new Map<string, FakeNode>()
  calls: FakeCall[] = []
  pageSize: number
  seq = 0
  override: ((call: FakeCall) => Response | null) | null = null
  tokenJson: unknown = { access_token: 'refreshed-token', expires_in: 3600 }
  tokenResponse: (() => Response) | null = null

  constructor(opts: { pageSize?: number } = {}) {
    this.pageSize = opts.pageSize ?? 2
  }

  reset(): void {
    this.nodes.clear()
    this.calls = []
    this.seq = 0
    this.override = null
    this.tokenJson = { access_token: 'refreshed-token', expires_in: 3600 }
    this.tokenResponse = null
  }

  private nextId(): string {
    this.seq += 1
    return `f${String(this.seq).padStart(6, '0')}`
  }

  addFolder(name: string, parent = 'root', id?: string): FakeNode {
    const node: FakeNode = { id: id ?? this.nextId(), name, mimeType: FOLDER_MIME, parents: [parent], content: null, trashed: false }
    this.nodes.set(node.id, node)
    return node
  }

  addFile(name: string, mimeType: string, parent = 'root', content: Uint8Array | null = null, id?: string): FakeNode {
    const node: FakeNode = { id: id ?? this.nextId(), name, mimeType, parents: [parent], content, trashed: false }
    this.nodes.set(node.id, node)
    return node
  }

  /** 按父目录 + 名称查找目录（排错/断言用）。 */
  foldersNamed(name: string, parent: string): FakeNode[] {
    return [...this.nodes.values()]
      .filter((n) => !n.trashed && n.mimeType === FOLDER_MIME && n.parents.includes(parent) && n.name === name)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /** 按父目录 + 名称查找文件（排错/断言用）。 */
  filesNamed(name: string, parent: string): FakeNode[] {
    return [...this.nodes.values()]
      .filter((n) => !n.trashed && n.mimeType === FILE_MIME && n.parents.includes(parent) && n.name === name)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  install(): void {
    setCloudFetch(async (label, url, init, proxy) => this.handle(label, url, init, proxy))
  }

  private handle(label: string, url: string, init: RequestInit | undefined, proxy: CloudProxy | undefined): Response {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const headers = headersOf(init)
    const body = bodyBytesOf(init)
    const json = parseJsonBody(headers, body)
    const multipart = /^multipart\/related/i.test(headers['Content-Type'] ?? '')
      ? parseMultipartCall(headers['Content-Type'] ?? '', body)
      : undefined
    const call: FakeCall = {
      label,
      method,
      url,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams.entries()),
      headers,
      body,
      proxy,
      json,
      ...(multipart !== undefined ? { multipart } : {}),
    }
    this.calls.push(call)
    if (Object.keys(headers).some((name) => /^if-(match|none-match)$/i.test(name))) {
      return new Response('conditional headers rejected', { status: 412 })
    }
    if (this.override !== null) {
      const overridden = this.override(call)
      if (overridden !== null) return overridden
    }
    return this.route(call, u)
  }

  private route(call: FakeCall, u: URL): Response {
    if (u.origin + u.pathname === GDRIVE_TOKEN_URL) {
      if (this.tokenResponse !== null) return this.tokenResponse()
      return jsonRes(this.tokenJson)
    }
    if (u.origin === 'https://www.googleapis.com' && u.pathname === '/drive/v3/files') {
      if (call.method === 'GET') return this.listFiles(call)
      if (call.method === 'POST') return this.createItem(call)
    }
    if (u.origin === 'https://www.googleapis.com' && u.pathname.startsWith('/drive/v3/files/')) {
      const id = decodeURIComponent(u.pathname.slice('/drive/v3/files/'.length))
      if (call.method === 'GET') return this.getItem(id, call)
      if (call.method === 'DELETE') return this.deleteItem(id)
    }
    if (u.origin === 'https://www.googleapis.com' && u.pathname === '/upload/drive/v3/files') {
      if (call.method === 'POST' && call.query.uploadType === 'multipart') return this.createMultipart(call)
    }
    if (u.origin === 'https://www.googleapis.com' && u.pathname.startsWith('/upload/drive/v3/files/')) {
      const id = decodeURIComponent(u.pathname.slice('/upload/drive/v3/files/'.length))
      if (call.method === 'PATCH') return this.uploadMedia(id, call)
    }
    throw new Error(`意外请求：${call.method} ${call.url}`)
  }

  private createMultipart(call: FakeCall): Response {
    const payload = call.multipart
    if (payload === undefined || payload === null) return new Response('bad multipart', { status: 400 })
    const { meta, content } = payload
    const parent = meta.parents[0]!
    if (parent !== 'root') {
      const parentNode = this.nodes.get(parent)
      if (parentNode === undefined || parentNode.trashed || parentNode.mimeType !== FOLDER_MIME) {
        return new Response('parent not found', { status: 404 })
      }
    }
    const node: FakeNode = {
      id: this.nextId(),
      name: meta.name,
      mimeType: meta.mimeType,
      parents: [parent],
      content: content.slice(),
      trashed: false,
    }
    this.nodes.set(node.id, node)
    return jsonRes({ id: node.id, name: node.name, mimeType: node.mimeType, parents: node.parents })
  }

  private listFiles(call: FakeCall): Response {
    const parsed = parseGDriveQuery(call.query.q ?? '')
    const matched = [...this.nodes.values()]
      .filter((node) => {
        if (node.trashed) return false
        if (parsed.name !== undefined && node.name !== parsed.name) return false
        if (parsed.mimeType !== undefined && node.mimeType !== parsed.mimeType) return false
        if (parsed.parent !== undefined && !node.parents.includes(parsed.parent)) return false
        return true
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    let offset = 0
    const token = call.query.pageToken
    if (token !== undefined) {
      const matchedToken = /^pg\/(\d+)\+x==$/.exec(token)
      if (matchedToken === null) return new Response('bad token', { status: 400 })
      offset = Number(matchedToken[1])
    }
    const page = matched.slice(offset, offset + this.pageSize)
    const nextOffset = offset + this.pageSize
    const next = nextOffset < matched.length ? `pg/${nextOffset}+x==` : undefined
    return jsonRes({
      files: page.map((node) => ({ id: node.id, name: node.name, mimeType: node.mimeType })),
      ...(next === undefined ? {} : { nextPageToken: next }),
    })
  }

  private createItem(call: FakeCall): Response {
    const body = call.json as { name?: unknown; mimeType?: unknown; parents?: unknown } | null
    if (
      body === null
      || typeof body.name !== 'string'
      || typeof body.mimeType !== 'string'
      || !Array.isArray(body.parents)
      || typeof body.parents[0] !== 'string'
    ) {
      return new Response('bad request', { status: 400 })
    }
    const parent = body.parents[0]
    if (parent !== 'root') {
      const parentNode = this.nodes.get(parent)
      if (parentNode === undefined || parentNode.trashed || parentNode.mimeType !== FOLDER_MIME) {
        return new Response('parent not found', { status: 404 })
      }
    }
    const node: FakeNode = {
      id: this.nextId(),
      name: body.name,
      mimeType: body.mimeType,
      parents: [parent],
      content: null,
      trashed: false,
    }
    this.nodes.set(node.id, node)
    return jsonRes({ id: node.id, name: node.name, mimeType: node.mimeType, parents: node.parents })
  }

  private getItem(id: string, call: FakeCall): Response {
    const node = this.nodes.get(id)
    if (node === undefined || node.trashed) return new Response('not found', { status: 404 })
    if (call.query.alt === 'media') {
      if (node.mimeType === FOLDER_MIME) return new Response('not media', { status: 404 })
      return new Response(node.content === null ? new Uint8Array() : node.content.slice(), { status: 200 })
    }
    if (call.query.fields === 'parents') return jsonRes({ parents: node.parents })
    return jsonRes({ id: node.id, name: node.name, mimeType: node.mimeType, parents: node.parents })
  }

  private uploadMedia(id: string, call: FakeCall): Response {
    const node = this.nodes.get(id)
    if (node === undefined || node.trashed) return new Response('not found', { status: 404 })
    node.content = call.body === null ? new Uint8Array() : call.body.slice()
    return jsonRes({ id: node.id })
  }

  private deleteItem(id: string): Response {
    const node = this.nodes.get(id)
    if (node === undefined || node.trashed) return new Response(null, { status: 404 })
    const doomed = new Set([id])
    let changed = true
    while (changed) {
      changed = false
      for (const candidate of this.nodes.values()) {
        if (!doomed.has(candidate.id) && candidate.parents.some((parent) => doomed.has(parent))) {
          doomed.add(candidate.id)
          changed = true
        }
      }
    }
    for (const doomedId of doomed) this.nodes.delete(doomedId)
    return new Response(null, { status: 204 })
  }
}

function callJson(call: FakeCall): Record<string, unknown> {
  return call.json as Record<string, unknown>
}

function runGDriveContract(credOver: Partial<GDriveCred> = {}, fakeOpts: { pageSize?: number } = {}): void {
  const fake = new FakeGDrive(fakeOpts)
  let cred: GDriveCred
  runStoreContract(() => createSyncStore(cred), {
    beforeEach() {
      fake.reset()
      fake.install()
      cred = defaultCred(credOver)
    },
    assertWire() {
      expect(fake.calls.length).toBeGreaterThan(0)
      const configured = cred
      for (const call of fake.calls) {
        expect(call.proxy).toEqual(configured.proxy ?? { mode: 'none' })
        expect(call.label).toBe('Google Drive')
        expect(call.headers.Authorization).toBe(`Bearer ${configured.accessToken}`)
        assertNoConditional(call)
        expect(call.url.startsWith('https://www.googleapis.com/')).toBe(true)
        if (call.method === 'GET' && call.path === '/drive/v3/files') {
          const q = call.query.q ?? ''
          expect(q).toContain(' in parents and trashed=false')
          if (q.startsWith('name=')) {
            expect(q.includes(`mimeType='${FOLDER_MIME}'`) || q.includes(`mimeType='${FILE_MIME}'`)).toBe(true)
          }
        }
        if (call.method === 'POST' && call.path === '/drive/v3/files') {
          const body = callJson(call)
          expect(typeof body.name).toBe('string')
          expect(body.mimeType).toBe(FOLDER_MIME)
          expect(Array.isArray(body.parents)).toBe(true)
        }
        if (call.method === 'POST' && call.path === '/upload/drive/v3/files') {
          expect(call.query.uploadType).toBe('multipart')
          expect(call.headers['Content-Type']).toMatch(/^multipart\/related; boundary=/)
          expect(call.multipart).toBeDefined()
        }
        if (call.method === 'PATCH') {
          expect(call.path.startsWith('/upload/drive/v3/files/')).toBe(true)
          expect(call.query.uploadType).toBe('media')
          expect(call.headers['Content-Type']).toBe('application/octet-stream')
        }
      }
    },
  })
}

// 契约套件 A：默认 objectPath（syncRoot 单段），每页 2 项。
runGDriveContract({}, { pageSize: 2 })
// 契约套件 B：多级 objectPath（syncRoot 多段目录）+ 自定义 proxy，每页 3 项。
runGDriveContract(
  { objectPath: 'nested/dir/totp-backup.totpbackup', proxy: { mode: 'custom', url: 'http://127.0.0.1:8080' } },
  { pageSize: 3 },
)

describe('Google Drive SyncStore 工厂与 provider 白名单（O-13）', () => {
  it('createSyncStore 分发 gdrive；isVersionedSyncProvider 放行全部五个 provider', () => {
    const store = createSyncStore(defaultCred())
    expect(typeof store.list).toBe('function')
    expect(typeof store.get).toBe('function')
    expect(typeof store.put).toBe('function')
    expect(typeof store.delete).toBe('function')
    const direct = createGDriveSyncStore(defaultCred())
    expect(typeof direct.list).toBe('function')
    for (const provider of ['webdav', 's3', 'gdrive', 'onedrive', 'gist'] as const) {
      expect(isVersionedSyncProvider(provider)).toBe(true)
    }
    expect(() => createSyncStore({ backend: 'ftp' } as unknown as CloudCred)).toThrow('未知的同步 provider')
  })
})

describe('Google Drive SyncStore 路径映射与协议行为（O-05/O-09）', () => {
  function setup(credOver: Partial<GDriveCred> = {}, fakeOpts: { pageSize?: number } = {}) {
    const fake = new FakeGDrive(fakeOpts)
    fake.install()
    const cred = defaultCred(credOver)
    const store = createGDriveSyncStore(cred)
    return { fake, cred, store, root: resolveSyncRoot(cred) }
  }

  it('O-09 多段 key 映射为父子目录树；创建/查询/上传 URL 与 body 形状正确', async () => {
    const { fake, store, root } = setup()
    const bytesA = textBytes('alpha')
    const bytesB = textBytes('beta')
    await store.put('refs/dev-a.json', bytesA)
    await store.put('deep/a/b/c.rev', bytesB)

    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    expect(rootFolder.mimeType).toBe(FOLDER_MIME)
    const refsFolder = fake.foldersNamed('refs', rootFolder.id)[0]!
    const devFile = fake.filesNamed('dev-a.json', refsFolder.id)[0]!
    expect(devFile.mimeType).toBe(FILE_MIME)
    expect(bytesEqual(devFile.content, bytesA)).toBe(true)
    const deep = fake.foldersNamed('deep', rootFolder.id)[0]!
    const a = fake.foldersNamed('a', deep.id)[0]!
    const b = fake.foldersNamed('b', a.id)[0]!
    const c = fake.filesNamed('c.rev', b.id)[0]!
    expect(bytesEqual(c.content, bytesB)).toBe(true)

    // 创建根目录：POST /drive/v3/files，body 显式 mimeType=folder + parents=[root]
    const createRoot = fake.calls.find((call) => call.method === 'POST' && callJson(call).name === root)!
    expect(createRoot.url).toBe(`${DRIVE_API}/files`)
    expect(createRoot.headers['Content-Type']).toBe('application/json')
    expect(callJson(createRoot)).toEqual({ name: root, mimeType: FOLDER_MIME, parents: ['root'] })
    // 新建文件用 multipart/related 一次请求提交元数据+内容（不先建 0 字节空文件、无后续 PATCH）
    const createFile = fake.calls.find(
      (call) => call.method === 'POST' && call.path === '/upload/drive/v3/files'
        && call.multipart?.meta.name === 'dev-a.json',
    )!
    expect(createFile.url).toBe(`${DRIVE_UPLOAD}/files?uploadType=multipart`)
    expect(createFile.headers['Content-Type']).toMatch(/^multipart\/related; boundary=/)
    expect(createFile.headers.Authorization).toBe('Bearer tok')
    expect(createFile.multipart!.meta).toEqual({ name: 'dev-a.json', mimeType: FILE_MIME, parents: [refsFolder.id] })
    expect(bytesEqual(createFile.multipart!.content, bytesA)).toBe(true)
    expect(fake.calls.some((call) => call.method === 'PATCH')).toBe(false)
    // 文件查找 query 精确限定 parent + name + mimeType + trashed=false
    const lookup = fake.calls.find(
      (call) => call.method === 'GET' && call.path === '/drive/v3/files' && call.query.q?.startsWith("name='dev-a.json'"),
    )!
    expect(lookup.query.q).toBe(
      `name='dev-a.json' and mimeType='${FILE_MIME}' and '${refsFolder.id}' in parents and trashed=false`,
    )
    expect(lookup.query.fields).toBe('files(id,name,mimeType),nextPageToken')
    // 目录查找 query 限定 folder mimeType
    const folderLookup = fake.calls.find(
      (call) => call.method === 'GET' && call.query.q?.startsWith(`name='${root}'`),
    )!
    expect(folderLookup.query.q).toBe(
      `name='${root}' and mimeType='${FOLDER_MIME}' and 'root' in parents and trashed=false`,
    )

    expect(bytesEqual(await store.get('refs/dev-a.json'), bytesA)).toBe(true)
    expect(bytesEqual(await store.get('deep/a/b/c.rev'), bytesB)).toBe(true)
    const media = fake.calls.find((call) => call.method === 'GET' && call.query.alt === 'media')!
    expect(media.url).toBe(`${DRIVE_API}/files/${devFile.id}?alt=media`)
    expect(await store.list('')).toEqual(['deep/a/b/c.rev', 'refs/dev-a.json'])
  })

  it('O-09 同 key 覆盖走已有文件 PATCH（不重复创建）；删除后 get null/list 不含/可重新 put', async () => {
    const { fake, store, root } = setup()
    const first = textBytes('v1')
    const second = textBytes('v2')
    await store.put('refs/dev-a.json', first)
    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    const refsFolder = fake.foldersNamed('refs', rootFolder.id)[0]!
    await store.put('refs/dev-a.json', second)
    expect(fake.filesNamed('dev-a.json', refsFolder.id)).toHaveLength(1)
    expect(bytesEqual(await store.get('refs/dev-a.json'), second)).toBe(true)
    // 首次新建走 multipart（1 次 POST），覆盖更新走 media PATCH（1 次），不重复建文件
    expect(fake.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1)
    expect(fake.calls.filter(
      (call) => call.method === 'POST' && call.path === '/upload/drive/v3/files'
        && call.multipart?.meta.name === 'dev-a.json',
    )).toHaveLength(1)

    const fileId = fake.filesNamed('dev-a.json', refsFolder.id)[0]!.id
    await store.delete('refs/dev-a.json')
    expect(await store.get('refs/dev-a.json')).toBeNull()
    expect(await store.list('refs/')).toEqual([])
    const del = fake.calls.find((call) => call.method === 'DELETE')!
    expect(del.url).toBe(`${DRIVE_API}/files/${fileId}`)
    // 删除不存在的 key 幂等成功（父目录/文件缺失均不抛）
    await expect(store.delete('refs/dev-a.json')).resolves.toBeUndefined()
    await expect(store.delete('missing-dir/x')).resolves.toBeUndefined()

    await store.put('refs/dev-a.json', first)
    expect(bytesEqual(await store.get('refs/dev-a.json'), first)).toBe(true)
    expect(await store.list('refs/')).toEqual(['refs/dev-a.json'])
  })

  it('O-09 特殊字符/中文 key 往返、Drive 查询单引号转义、目录名任意', async () => {
    const { fake, store } = setup()
    const keys = [
      "it's/a'b.json",
      '中文/标签 名称.json',
      'pct/%2F+plus.json',
      'and/a and b.json',
    ]
    const bodies = keys.map((_, i) => textBytes(`body-${i}`))
    for (let i = 0; i < keys.length; i++) await store.put(keys[i]!, bodies[i]!)
    for (let i = 0; i < keys.length; i++) {
      expect(bytesEqual(await store.get(keys[i]!), bodies[i]!), `往返 ${keys[i]}`).toBe(true)
    }
    expect(await store.list('')).toEqual([...keys].sort())
    expect(await store.list('中文/')).toEqual(['中文/标签 名称.json'])
    expect(await store.list('pct/')).toEqual(['pct/%2F+plus.json'])

    const quoted = fake.calls.find((call) => call.method === 'GET' && call.query.q?.startsWith("name='it\\'s'"))
    expect(quoted).toBeDefined()
    expect(quoted!.query.q).toContain(`name='it\\'s' and mimeType='${FOLDER_MIME}'`)
    const apostropheFile = fake.calls.find((call) => call.method === 'GET' && call.query.q?.startsWith("name='a\\'b.json'"))
    expect(apostropheFile).toBeDefined()
    // 含 " and " 的目录名不被误切（query 中该值仍带引号完整出现）
    const andLookup = fake.calls.find(
      (call) => call.method === 'POST' && call.path === '/upload/drive/v3/files'
        && call.multipart?.meta.name === 'a and b.json',
    )
    expect(andLookup).toBeDefined()
    expect(await store.list('and/')).toEqual(['and/a and b.json'])
  })

  it('O-09 同名用户文件/非本适配器 mime 不被匹配或覆盖；legacy/用户数据保持原样', async () => {
    const { fake, store, root } = setup()
    // 根目录预置用户同名文本文件（name=syncRoot，非 folder mime）：不得被当作同步根目录
    const userRootFile = fake.addFile(root, 'text/plain', 'root', textBytes('user-root'))
    await store.put('refs/dev-a.json', textBytes('mine'))
    expect(bytesEqual(userRootFile.content, textBytes('user-root'))).toBe(true)
    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    expect(rootFolder.id).not.toBe(userRootFile.id)

    // 同步根目录内预置用户同名文本文件：get/list/put/delete 只认 mimeType=application/json
    const refsFolder = fake.foldersNamed('refs', rootFolder.id)[0]!
    const userFile = fake.addFile('dev-a.json', 'text/plain', refsFolder.id, textBytes('user-file'))
    expect(bytesEqual(await store.get('refs/dev-a.json'), textBytes('mine'))).toBe(true)
    expect(await store.list('refs/')).toEqual(['refs/dev-a.json'])
    await store.put('refs/dev-a.json', textBytes('mine-2'))
    expect(bytesEqual(await store.get('refs/dev-a.json'), textBytes('mine-2'))).toBe(true)
    expect(bytesEqual(userFile.content, textBytes('user-file'))).toBe(true)
    await store.delete('refs/dev-a.json')
    expect(await store.get('refs/dev-a.json')).toBeNull()
    expect(bytesEqual(userFile.content, textBytes('user-file'))).toBe(true)

    // 用户同名文本文件占据目录名位置：建目录忽略非 folder mime，目录正常创建，用户文件不动
    const userDirNameFile = fake.addFile('refs2', 'text/plain', rootFolder.id, textBytes('user-refs2'))
    await store.put('refs2/x.json', textBytes('x'))
    expect(bytesEqual(userDirNameFile.content, textBytes('user-refs2'))).toBe(true)
    expect(await store.list('refs2/')).toEqual(['refs2/x.json'])
    // trashed 节点不出现在 list/get
    const trashed = fake.addFile('gone.json', FILE_MIME, refsFolder.id, textBytes('gone'))
    trashed.trashed = true
    expect(await store.get('refs/gone.json')).toBeNull()
    expect(await store.list('refs/')).toEqual([])
  })

  it('O-09 两客户端并发 put 不同 key 于同一新建父目录：目录创建去重收敛，两端均可见可读', async () => {
    const fake = new FakeGDrive({ pageSize: 2 })
    fake.install()
    const cred = defaultCred()
    const storeA = createGDriveSyncStore(cred)
    const storeB = createGDriveSyncStore(cred)
    const bytesA = textBytes('A')
    const bytesB = textBytes('B')
    await Promise.all([storeA.put('shared/a', bytesA), storeB.put('shared/b', bytesB)])

    expect(await storeA.list('shared/')).toEqual(['shared/a', 'shared/b'])
    expect(await storeB.list('shared/')).toEqual(['shared/a', 'shared/b'])
    expect(bytesEqual(await storeA.get('shared/a'), bytesA)).toBe(true)
    expect(bytesEqual(await storeA.get('shared/b'), bytesB)).toBe(true)
    expect(bytesEqual(await storeB.get('shared/a'), bytesA)).toBe(true)
    expect(bytesEqual(await storeB.get('shared/b'), bytesB)).toBe(true)

    // 三客户端并发写同父目录不同 key 仍全部保留
    const stores = [createGDriveSyncStore(cred), createGDriveSyncStore(cred), createGDriveSyncStore(cred)]
    const keys = ['race/x.json', 'race/y.json', 'race/z.json']
    await Promise.all(stores.map((store, i) => store.put(keys[i]!, textBytes(`v${i}`))))
    expect(await stores[0]!.list('race/')).toEqual([...keys].sort())
    for (let i = 0; i < keys.length; i++) {
      expect(bytesEqual(await stores[2]!.get(keys[i]!), textBytes(`v${i}`))).toBe(true)
    }
  })

  it('O-09 已存在重复同名目录：查询/写入按最小 id 确定性选取，list/get/delete 跨重复目录合并', async () => {
    const { fake, store, root } = setup()
    await store.put('seed/init.json', textBytes('init'))
    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    const dupA = fake.addFolder('dup', rootFolder.id, 'zzz-dup')
    const dupB = fake.addFolder('dup', rootFolder.id, 'aaa-dup')
    fake.addFile('old.json', FILE_MIME, dupA.id, textBytes('old'))
    await store.put('dup/new.json', textBytes('new'))
    expect(fake.filesNamed('new.json', dupB.id)).toHaveLength(1)
    expect(fake.filesNamed('new.json', dupA.id)).toHaveLength(0)
    expect(await store.list('dup/')).toEqual(['dup/new.json', 'dup/old.json'])
    expect(bytesEqual(await store.get('dup/old.json'), textBytes('old'))).toBe(true)
    expect(bytesEqual(await store.get('dup/new.json'), textBytes('new'))).toBe(true)

    // 双重复目录都有同名文件：findFile 跨候选目录取 id 最小者（第二候选 id 更大时不覆盖）
    const firstFile = fake.addFile('both.json', FILE_MIME, dupB.id, textBytes('B'))
    fake.addFile('both.json', FILE_MIME, dupA.id, textBytes('A'))
    expect(bytesEqual(await store.get('dup/both.json'), textBytes('B'))).toBe(true)
    // delete 删除所有重复目录中的同名文件，删除后 get null / list 不含
    await store.delete('dup/both.json')
    expect(fake.filesNamed('both.json', dupB.id)).toHaveLength(0)
    expect(fake.filesNamed('both.json', dupA.id)).toHaveLength(0)
    expect(await store.get('dup/both.json')).toBeNull()
    expect(firstFile.id).toBeTruthy()
  })

  it('O-09 文件仅在非规范重复目录：put 复用与 get 相同的跨目录 findFile 选择并更新旧文件，put 后 get 得新字节', async () => {
    const { fake, store, root } = setup()
    await store.put('seed/init.json', textBytes('init'))
    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    const canonical = fake.addFolder('dup', rootFolder.id, 'aaa-dup')
    const nonCanonical = fake.addFolder('dup', rootFolder.id, 'zzz-dup')
    const oldFile = fake.addFile('key.json', FILE_MIME, nonCanonical.id, textBytes('old'))
    // oldFile id 小于随后新建文件的 id：若 put 新建到规范目录，get 按全局最小 id 仍会读到旧副本
    await store.put('dup/key.json', textBytes('new'))
    expect(fake.filesNamed('key.json', canonical.id)).toHaveLength(0)
    const updated = fake.filesNamed('key.json', nonCanonical.id)
    expect(updated).toHaveLength(1)
    expect(updated[0]!.id).toBe(oldFile.id)
    expect(bytesEqual(updated[0]!.content, textBytes('new'))).toBe(true)
    expect(bytesEqual(await store.get('dup/key.json'), textBytes('new'))).toBe(true)
    // put 未新建文件：仅一次 PATCH upload（无文件创建请求）
    expect(fake.calls.filter(
      (call) => call.method === 'POST' && call.path === '/upload/drive/v3/files'
        && call.multipart?.meta.name === 'key.json',
    )).toHaveLength(0)
  })

  it('O-09 候选列表异常条目容错：缺 id/空 id 跳过、重复目录 id 去重、新建后列表仍空回落本次创建 id', async () => {
    // 1) 重复目录列表含缺 id / 空 id / 重复 id：过滤去重后按最小 id 选目录
    const fake = new FakeGDrive()
    const rootFolder = fake.addFolder('totp-backup.totpbackup.sync', 'root', 'zzz-root')
    fake.addFolder('totp-backup.totpbackup.sync', 'root', 'aaa-root')
    const rootQ = `name='totp-backup.totpbackup.sync' and mimeType='${FOLDER_MIME}' and 'root' in parents and trashed=false`
    fake.override = (call) => {
      if (call.method === 'GET' && call.query.q === rootQ) {
        return jsonRes({
          files: [
            { name: 'totp-backup.totpbackup.sync', mimeType: FOLDER_MIME },
            { id: '', name: 'totp-backup.totpbackup.sync', mimeType: FOLDER_MIME },
            { id: 'zzz-root', name: 'totp-backup.totpbackup.sync', mimeType: FOLDER_MIME },
            { id: 'zzz-root', name: 'totp-backup.totpbackup.sync', mimeType: FOLDER_MIME },
            { id: 'aaa-root', name: 'totp-backup.totpbackup.sync', mimeType: FOLDER_MIME },
          ],
        })
      }
      if (call.method === 'GET' && call.query.q?.startsWith("name='del.json'")) {
        return jsonRes({ files: [{ name: 'del.json', mimeType: FILE_MIME }, { id: '', name: 'del.json', mimeType: FILE_MIME }] })
      }
      return null
    }
    fake.install()
    const store = createGDriveSyncStore(defaultCred())
    await store.put('k.json', textBytes('k'))
    expect(fake.filesNamed('k.json', 'aaa-root')).toHaveLength(1)
    expect(fake.filesNamed('k.json', 'zzz-root')).toHaveLength(0)
    expect(rootFolder.id).toBe('zzz-root')
    // delete 查询返回的条目均无有效 id：忽略且不发起 DELETE
    fake.calls = []
    await expect(store.delete('del.json')).resolves.toBeUndefined()
    expect(fake.calls.some((call) => call.method === 'DELETE')).toBe(false)

    // 2) 新建目录后重查仍为空（列表最终一致滞后）：回落本次创建返回的 id
    const fake2 = new FakeGDrive()
    let newdirQueries = 0
    fake2.override = (call) => {
      if (
        call.method === 'GET'
        && call.path === '/drive/v3/files'
        && call.query.q?.startsWith("name='newdir'")
      ) {
        newdirQueries++
        return jsonRes({ files: [] })
      }
      return null
    }
    fake2.install()
    const store2 = createGDriveSyncStore(defaultCred())
    await store2.put('newdir/f.json', textBytes('f'))
    expect(newdirQueries).toBe(2) // ensureFolder 前查 + 后查各一次；findFolders 复用目录缓存不再查询
    const syncFolder = fake2.foldersNamed('totp-backup.totpbackup.sync', 'root')[0]!
    const newdirFolder = fake2.foldersNamed('newdir', syncFolder.id)[0]!
    expect(fake2.filesNamed('f.json', newdirFolder.id)).toHaveLength(1)

    // 3) 创建后重查只看到另一同名目录（id 更大）：本次创建 id 更小仍应确定性选本次创建
    const fake3 = new FakeGDrive()
    const rootFolder3 = fake3.addFolder('totp-backup.totpbackup.sync', 'root')
    fake3.addFolder('pickdir', rootFolder3.id, 'zzz-pickdir')
    let pickQueries = 0
    fake3.override = (call) => {
      if (
        call.method === 'GET'
        && call.path === '/drive/v3/files'
        && call.query.q?.startsWith("name='pickdir'")
      ) {
        pickQueries++
        return jsonRes({ files: pickQueries === 1 ? [] : [{ id: 'zzz-pickdir', name: 'pickdir', mimeType: FOLDER_MIME }] })
      }
      return null
    }
    fake3.install()
    const store3 = createGDriveSyncStore(defaultCred())
    await store3.put('pickdir/f.json', textBytes('f'))
    const createdDir = fake3.foldersNamed('pickdir', rootFolder3.id).find((node) => node.id !== 'zzz-pickdir')!
    expect(createdDir).toBeDefined()
    expect(fake3.filesNamed('f.json', createdDir.id)).toHaveLength(1)
    expect(fake3.filesNamed('f.json', 'zzz-pickdir')).toHaveLength(0)
  })

  it('O-05 objectPath 派生多级 syncRoot；尾斜杠归一；不同源隔离；旧单对象与 fileId 父目录都不被触碰/覆盖', async () => {
    const fake = new FakeGDrive()
    fake.install()
    const legacy = fake.addFile('legacy.totpbackup', FILE_MIME, 'root', textBytes('legacy'))
    const cred = defaultCred({ objectPath: 'nested/dir/target.totpbackup' })
    const store = createGDriveSyncStore(cred)
    expect(resolveSyncRoot(cred)).toBe('nested/dir/target.totpbackup.sync')
    await store.put('refs/dev-a.json', textBytes('A'))

    const nested = fake.foldersNamed('nested', 'root')[0]!
    const dir = fake.foldersNamed('dir', nested.id)[0]!
    const syncFolder = fake.foldersNamed('target.totpbackup.sync', dir.id)[0]!
    expect(syncFolder).toBeDefined()
    const refs = fake.foldersNamed('refs', syncFolder.id)[0]!
    expect(fake.filesNamed('dev-a.json', refs.id)).toHaveLength(1)
    expect(bytesEqual(legacy.content, textBytes('legacy'))).toBe(true)
    expect(fake.calls.some((call) => call.method !== 'GET' && call.path.includes(`/files/${legacy.id}`))).toBe(false)

    const credB = defaultCred({ objectPath: 'other/target.totpbackup' })
    const storeB = createGDriveSyncStore(credB)
    await storeB.put('refs/dev-a.json', textBytes('B'))
    expect(bytesEqual(await store.get('refs/dev-a.json'), textBytes('A'))).toBe(true)
    expect(bytesEqual(await storeB.get('refs/dev-a.json'), textBytes('B'))).toBe(true)
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(await storeB.list('')).toEqual(['refs/dev-a.json'])

    // 尾斜杠 objectPath 视为目录意向：syncRoot 落在目录内
    const credTrail = defaultCred({ objectPath: 'trail/' })
    const storeTrail = createGDriveSyncStore(credTrail)
    expect(resolveSyncRoot(credTrail)).toBe('trail/totp-backup.totpbackup.sync')
    await storeTrail.put('revisions/r1.rev', textBytes('R'))
    expect(await storeTrail.list('revisions/')).toEqual(['revisions/r1.rev'])
    const trail = fake.foldersNamed('trail', 'root')[0]!
    expect(fake.foldersNamed('totp-backup.totpbackup.sync', trail.id)).toHaveLength(1)

    // 显式 fileId：同步根目录建在主对象父目录（不触碰 fileId 文件本身）
    const area = fake.addFolder('area', 'root', 'pid9')
    const primary = fake.addFile('primary.totpbackup', FILE_MIME, area.id, textBytes('primary'), 'legacy1')
    const credParent = defaultCred({ fileId: 'legacy1', objectPath: 'target.totpbackup' })
    const storeParent = createGDriveSyncStore(credParent)
    await storeParent.put('refs/a.json', textBytes('P'))
    const parentSyncFolder = fake.foldersNamed('target.totpbackup.sync', area.id)[0]!
    expect(parentSyncFolder).toBeDefined()
    const parentRefs = fake.foldersNamed('refs', parentSyncFolder.id)[0]!
    expect(fake.filesNamed('a.json', parentRefs.id)).toHaveLength(1)
    expect(bytesEqual(primary.content, textBytes('primary'))).toBe(true)
    const parentsLookup = fake.calls.find((call) => call.method === 'GET' && call.path === '/drive/v3/files/legacy1')!
    expect(parentsLookup.query.fields).toBe('parents')
    expect(fake.calls.some(
      (call) => call.method === 'DELETE'
        || (call.method === 'POST' && call.path === '/upload/drive/v3/files'),
    )).toBe(true)
    expect(
      fake.calls.some(
        (call) => (call.method === 'PATCH' || call.method === 'DELETE') && call.path.includes('/files/legacy1'),
      ),
    ).toBe(false)

    // fileId 指向已删文件（404）+ 平铺 objectPath：无目录段可依据 → 抛明确错误，不静默迁 root 造成命名空间分裂
    const credGone = defaultCred({ fileId: 'gone-id', objectPath: 'gone-target.totpbackup' })
    const storeGone = createGDriveSyncStore(credGone)
    await expect(storeGone.put('k.json', textBytes('G'))).rejects.toThrow('无法确定同步根目录位置')
    await expect(storeGone.list('')).rejects.toThrow('无法确定同步根目录位置')
    expect(fake.foldersNamed('gone-target.totpbackup.sync', 'root')).toHaveLength(0)

    // fileId 元数据响应缺 parents 字段 + 平铺 objectPath：同样保守抛错，不迁 root
    fake.addFile('primary2.totpbackup', FILE_MIME, 'root', textBytes('p2'), 'legacy2')
    fake.override = (call) => {
      if (call.method === 'GET' && call.path === '/drive/v3/files/legacy2') return jsonRes({})
      return null
    }
    const storeNoParents = createGDriveSyncStore(defaultCred({ fileId: 'legacy2', objectPath: 'noparents.totpbackup' }))
    await expect(storeNoParents.put('k.json', textBytes('N'))).rejects.toThrow('无法确定同步根目录位置')
    expect(fake.foldersNamed('noparents.totpbackup.sync', 'root')).toHaveLength(0)
    fake.override = null

    // 多级 objectPath + fileId 404：按路径从 root 解析完整 syncRoot 各段（与无 fileId 的路径布局一致）
    const storeGoneNested = createGDriveSyncStore(
      defaultCred({ fileId: 'gone-id', objectPath: 'nested/dir/gone.totpbackup' }),
    )
    await storeGoneNested.put('k.json', textBytes('N'))
    const goneNested = fake.foldersNamed('nested', 'root')[0]!
    const goneDir = fake.foldersNamed('dir', goneNested.id)[0]!
    const goneSync = fake.foldersNamed('gone.totpbackup.sync', goneDir.id)[0]!
    expect(goneSync).toBeDefined()
    expect(await storeGoneNested.list('')).toEqual(['k.json'])
  })

  it('O-05 多级 objectPath + fileId：fileId 父目录代表 objectPath 父级，只在其中建 basename.sync（不重复嵌套目录段）', async () => {
    const fake = new FakeGDrive()
    fake.install()
    const leveled = fake.addFolder('nested', 'root')
    const container = fake.addFolder('dir', leveled.id, 'pid-multi')
    const primary = fake.addFile('target.totpbackup', FILE_MIME, container.id, textBytes('legacy'), 'fid-multi')
    const cred = defaultCred({ fileId: 'fid-multi', objectPath: 'nested/dir/target.totpbackup' })
    const store = createGDriveSyncStore(cred)
    await store.put('refs/dev-a.json', textBytes('A'))

    // 父目录 dir 已代表 objectPath 的父级：只在其中建 target.totpbackup.sync，不再重复嵌套 nested/dir
    const syncFolder = fake.foldersNamed('target.totpbackup.sync', container.id)[0]!
    expect(syncFolder).toBeDefined()
    expect(fake.foldersNamed('nested', container.id)).toHaveLength(0)
    expect(fake.foldersNamed('nested', 'root')).toHaveLength(1)
    expect(fake.foldersNamed('target.totpbackup.sync', 'root')).toHaveLength(0)
    const refs = fake.foldersNamed('refs', syncFolder.id)[0]!
    expect(fake.filesNamed('dev-a.json', refs.id)).toHaveLength(1)
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(bytesEqual(await store.get('refs/dev-a.json'), textBytes('A'))).toBe(true)
    expect(bytesEqual(primary.content, textBytes('legacy'))).toBe(true)
    // fileId 父目录只解析一次（缓存）：后续 list/get 不再查询 fileId 元数据
    fake.calls = []
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(fake.calls.some((call) => call.path === '/drive/v3/files/fid-multi')).toBe(false)
  })

  it('O-09 多页 nextPageToken 完整跟随：跨根目录与子目录分页；pageToken URL 编码透传', async () => {
    const { fake, store, root } = setup({}, { pageSize: 2 })
    // 根目录直接放 5 个 key（先在 syncRoot 下直接放文件，避免额外目录分散分页）
    const keys = ['a.json', 'b.json', 'c.json', 'd.json', 'e.json']
    for (const key of keys) await store.put(key, textBytes(key))
    // 再放入子目录多文件（refs 下 3 个，跨 2 页）
    const refKeys = ['refs/1.json', 'refs/2.json', 'refs/3.json']
    for (const key of refKeys) await store.put(key, textBytes(key))

    // 新建 store 实例（模拟下一轮同步新 store：无目录缓存）验证根目录查找 + 全量分页
    fake.calls = []
    const fresh = createGDriveSyncStore(defaultCred())
    expect(await fresh.list('')).toEqual([...keys, ...refKeys].sort())
    const tokenCalls = fake.calls.filter((call) => call.query.pageToken !== undefined)
    expect(tokenCalls.length).toBeGreaterThanOrEqual(3)
    expect(tokenCalls.some((call) => call.query.pageToken === 'pg/2+x==')).toBe(true)
    expect(tokenCalls.some((call) => call.url.includes('pageToken=pg%2F2%2Bx%3D%3D'))).toBe(true)
    for (const call of fake.calls) {
      assertNoConditional(call)
      expect(call.headers.Authorization).toBe('Bearer tok')
      expect(call.proxy).toEqual({ mode: 'none' })
    }
    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    expect(fake.calls[0]!.query.q).toBe(
      `name='${root}' and mimeType='${FOLDER_MIME}' and 'root' in parents and trashed=false`,
    )
    // 复用目录缓存：store.list 不再查询根目录/refs 目录，只列 children；前缀过滤正确
    fake.calls = []
    expect(await store.list('refs/')).toEqual(refKeys.sort())
    expect(await store.list('refs/1')).toEqual(['refs/1.json'])
    expect(await store.list('missing/')).toEqual([])
    expect(fake.calls.every((call) => call.method === 'GET')).toBe(true)
    expect(fake.calls.some((call) => call.query.q?.startsWith(`name='${root}'`))).toBe(false)
    expect(fake.calls.some((call) => call.query.q?.includes(`'${rootFolder.id}' in parents`))).toBe(true)
  })

  it('O-09 目录 id 缓存：同 store 同目录后续 put/get/list 不再重复目录查找；新子目录仅首次解析', async () => {
    const { fake, store, root } = setup()
    await store.put('refs/a.json', textBytes('a'))
    const rootFolder = fake.foldersNamed(root, 'root')[0]!
    const refsFolder = fake.foldersNamed('refs', rootFolder.id)[0]!
    fake.calls = []
    await store.put('refs/b.json', textBytes('b'))
    expect(fake.calls.some((call) => call.method === 'GET' && call.query.q?.includes(`mimeType='${FOLDER_MIME}'`))).toBe(false)
    expect(fake.calls.some((call) => call.method === 'GET' && call.query.q === `name='b.json' and mimeType='${FILE_MIME}' and '${refsFolder.id}' in parents and trashed=false`)).toBe(true)
    fake.calls = []
    expect(await store.get('refs/a.json')).not.toBeNull()
    expect(fake.calls.some((call) => call.method === 'GET' && call.query.q?.includes(`mimeType='${FOLDER_MIME}'`))).toBe(false)
    // 新子目录：只解析缺失层一次并缓存
    fake.calls = []
    await store.put('deep/sub/x.rev', textBytes('x'))
    const folderQueries = fake.calls.filter((call) => call.method === 'GET' && call.query.q?.includes(`mimeType='${FOLDER_MIME}'`))
    expect(folderQueries).toHaveLength(4) // deep + sub 各前查/建后复核一次（root sync 已缓存）
    fake.calls = []
    await store.put('deep/sub/y.rev', textBytes('y'))
    expect(fake.calls.some((call) => call.method === 'GET' && call.query.q?.includes(`mimeType='${FOLDER_MIME}'`))).toBe(false)
    expect(await store.list('deep/sub/')).toEqual(['deep/sub/x.rev', 'deep/sub/y.rev'])
  })

  it('O-09 分页防护：nextPageToken 重复/空串/缺 files/无限续页与条目缺字段容错', async () => {
    const { fake, store, root } = setup()
    const rootFolder = fake.addFolder(root, 'root')
    const folderQ = `name='${root}' and mimeType='${FOLDER_MIME}' and 'root' in parents and trashed=false`
    const childrenQ = `'${rootFolder.id}' in parents and trashed=false`

    // 1) token 重复 → 抛错
    let repeatCalls = 0
    fake.override = (call) => {
      if (call.query.q === folderQ) return jsonRes({ files: [{ id: rootFolder.id, name: root, mimeType: FOLDER_MIME }] })
      if (call.query.q === childrenQ) {
        repeatCalls++
        return jsonRes({ nextPageToken: 'same-token' })
      }
      return null
    }
    await expect(store.list('')).rejects.toThrow('Google Drive 文件列表分页续传 token 重复')
    expect(repeatCalls).toBe(2)

    // 2) 空串 nextPageToken 视为无续页（仅 1 次 children 请求）
    let emptyCalls = 0
    fake.override = (call) => {
      if (call.query.q === folderQ) return jsonRes({ files: [{ id: rootFolder.id, name: root, mimeType: FOLDER_MIME }] })
      if (call.query.q === childrenQ) {
        emptyCalls++
        return jsonRes({
          files: [
            { id: 'ok', name: 'ok.json', mimeType: FILE_MIME },
            { id: '', name: 'noid.json', mimeType: FILE_MIME },
            { id: 'noname', mimeType: FILE_MIME },
            { id: 'weird', name: 'weird.json', mimeType: 'text/plain' },
          ],
          nextPageToken: '',
        })
      }
      return null
    }
    expect(await store.list('')).toEqual(['ok.json'])
    expect(emptyCalls).toBe(1)

    // 3) 缺 files 字段但带 token 仍续页；翻页后聚合
    let pageCalls = 0
    fake.override = (call) => {
      if (call.query.q === folderQ) return jsonRes({ files: [{ id: rootFolder.id, name: root, mimeType: FOLDER_MIME }] })
      if (call.query.q === childrenQ) {
        pageCalls++
        if (call.query.pageToken === undefined) return jsonRes({ nextPageToken: 'tok&1+abc==' })
        expect(call.query.pageToken).toBe('tok&1+abc==')
        return jsonRes({ files: [{ id: 'f2', name: 'two.json', mimeType: FILE_MIME }] })
      }
      return null
    }
    expect(await store.list('')).toEqual(['two.json'])
    expect(pageCalls).toBe(2)

    // 4) 唯一 token 无限续页 → 100 页上限抛错（children 请求恰 100 次）
    let endlessCalls = 0
    fake.override = (call) => {
      if (call.query.q === folderQ) return jsonRes({ files: [{ id: rootFolder.id, name: root, mimeType: FOLDER_MIME }] })
      if (call.query.q === childrenQ) {
        endlessCalls++
        return jsonRes({ nextPageToken: `tok${endlessCalls}` })
      }
      return null
    }
    await expect(store.list('')).rejects.toThrow('Google Drive 文件列表分页超过上限')
    expect(endlessCalls).toBe(100)
  })

  it('O-12 get 404→null、delete 404→success、list/put 404 按错误处理；404 响应体均被消费', async () => {
    const { fake, store } = setup()
    const responses: Response[] = []
    const rootFolder = fake.addFolder('totp-backup.totpbackup.sync', 'root')
    const file = fake.addFile('a.json', FILE_MIME, rootFolder.id, textBytes('a'))
    fake.override = (call) => {
      if (call.method === 'GET' && call.query.alt === 'media') {
        const res = new Response('gone', { status: 404 })
        responses.push(res)
        return res
      }
      if (call.method === 'DELETE') {
        const res = new Response('gone', { status: 404 })
        responses.push(res)
        return res
      }
      return null
    }
    expect(await store.get('a.json')).toBeNull()
    expect(await store.delete('a.json')).toBeUndefined()
    expect(responses).toHaveLength(2)
    expect(responses.every((res) => res.bodyUsed)).toBe(true)
    expect(fake.nodes.has(file.id)).toBe(true)

    fake.override = () => {
      const res = new Response('not found', { status: 404 })
      responses.push(res)
      return res
    }
    for (const op of [() => store.list(''), () => store.put('x', textBytes('x'))]) {
      let err: unknown
      try {
        await op()
      } catch (caught) {
        err = caught
      }
      expect(err).toBeInstanceOf(CloudHttpError)
      expect((err as CloudHttpError).status).toBe(404)
      expect((err as Error).message).toContain('Google Drive 请求失败（HTTP 404）')
    }
    expect(responses).toHaveLength(4)
    expect(responses.every((res) => res.bodyUsed)).toBe(true)
  })

  it('O-12 401/403/503 抛带数字 status 的 CloudHttpError，isAuthError 可判', async () => {
    for (const status of [401, 403, 503]) {
      const fake = new FakeGDrive()
      fake.override = () => new Response(`err${status}`, { status })
      fake.install()
      const store = createGDriveSyncStore(defaultCred())
      const ops: Array<() => Promise<unknown>> = [
        () => store.list(''),
        () => store.get('x'),
        () => store.put('x', textBytes('x')),
        () => store.delete('x'),
      ]
      for (const op of ops) {
        let err: unknown
        try {
          await op()
        } catch (caught) {
          err = caught
        }
        expect(err).toBeInstanceOf(CloudHttpError)
        expect((err as CloudHttpError).status).toBe(status)
        expect(isAuthError(err)).toBe(status === 401 || status === 403)
        expect((err as Error).message).toContain(`Google Drive 请求失败（HTTP ${status}）`)
      }
      expect(fake.calls).toHaveLength(4)
    }
  })

  it('O-12 网络失败错误仅含 host+pathname，不含 query/token；CORS 与超时分支', async () => {
    const fake = new FakeGDrive()
    fake.override = () => {
      throw new TypeError('fetch failed')
    }
    fake.install()
    const cred = defaultCred({ objectPath: 'dir/target.totpbackup' })
    const store = createGDriveSyncStore(cred)
    let err: Error | null = null
    try {
      await store.list('refs/')
    } catch (caught) {
      err = caught as Error
    }
    expect(err).not.toBeNull()
    expect(err!.message).toContain('Google Drive 网络请求失败：fetch failed')
    expect(err!.message).toContain('请检查服务端 CORS 配置')
    expect(err!.message).toContain('www.googleapis.com/drive/v3/files')
    expect(err!.message).not.toContain('q=')
    expect(err!.message).not.toContain('mimeType')
    expect(err!.message).not.toContain('tok')

    fake.override = () => {
      throw new Error('request timed out')
    }
    let timeoutErr: Error | null = null
    try {
      await store.put('refs/a.json', textBytes('a'))
    } catch (caught) {
      timeoutErr = caught as Error
    }
    expect(timeoutErr!.message).toContain('Google Drive 网络请求失败：request timed out')
    expect(timeoutErr!.message).toContain('www.googleapis.com/drive/v3/files')
    expect(timeoutErr!.message).not.toContain('CORS')
  })

  it('O-12 cred.proxy 经 cloudFetch 透传到注入层；全部方法均无条件下头', async () => {
    const proxy: CloudProxy = { mode: 'custom', url: 'socks5h://127.0.0.1:7890' }
    const { fake, store } = setup({ proxy })
    await store.put('k.json', textBytes('v'))
    expect(bytesEqual(await store.get('k.json'), textBytes('v'))).toBe(true)
    expect(await store.list('')).toEqual(['k.json'])
    await store.delete('k.json')
    expect(fake.calls.length).toBeGreaterThanOrEqual(4)
    expect(fake.calls.every((call) => call.proxy === proxy)).toBe(true)
    for (const call of fake.calls) {
      assertNoConditional(call)
      expect(call.headers.Authorization).toBe('Bearer tok')
    }
  })

  it('key/prefix 校验：非法值零请求；合法边界（空 prefix/尾斜杠/含 .. 字符）正常工作', async () => {
    const { fake, store } = setup()
    const badKeys = ['', '/a', 'a/', 'a//b', 'a/./b', 'a/../b', '.', '..', 'a\\b', '../target.totpbackup']
    for (const key of badKeys) {
      await expect(store.get(key), `get ${key}`).rejects.toThrow('无效的同步 key')
      await expect(store.put(key, textBytes('x')), `put ${key}`).rejects.toThrow('无效的同步 key')
      await expect(store.delete(key), `delete ${key}`).rejects.toThrow('无效的同步 key')
    }
    const badPrefixes = ['/refs/', 'refs//', 'refs/./x', 'refs/../x', 'a\\b', '.', '..', '/', 'a//', '../']
    for (const prefix of badPrefixes) {
      await expect(store.list(prefix), `list ${prefix}`).rejects.toThrow('无效的同步前缀')
    }
    expect(fake.calls).toEqual([])

    expect(await store.list('')).toEqual([])
    await store.put('a..b/rev..1.rev', textBytes('ok'))
    expect(await store.list('a..b/')).toEqual(['a..b/rev..1.rev'])
    expect(await store.list('a..b')).toEqual(['a..b/rev..1.rev'])
    expect(await store.list('rev')).toEqual([])
  })

  it('O-12 files.create 响应缺 id / 列表响应非法 JSON 抛中文错误', async () => {
    const fake = new FakeGDrive()
    fake.override = (call) => {
      if (call.method === 'POST' && call.path === '/drive/v3/files') return jsonRes({})
      return null
    }
    fake.install()
    const store = createGDriveSyncStore(defaultCred())
    await expect(store.put('a.json', textBytes('a'))).rejects.toThrow('Google Drive 业务字段缺失：files.create 响应缺少文件 id')

    fake.override = (call) => {
      if (call.method === 'GET' && call.path === '/drive/v3/files') return new Response('not-json {{', { status: 200 })
      return null
    }
    await expect(store.list('')).rejects.toThrow()
    await expect(store.get('a.json')).rejects.toThrow()
  })

  it('O-12 新建 multipart 上传失败或响应缺 id：不留 0 字节中间文件；缺 id 抛业务字段缺失', async () => {
    const fake = new FakeGDrive()
    fake.override = (call) => {
      if (call.method === 'POST' && call.path === '/upload/drive/v3/files') return new Response('boom', { status: 500 })
      return null
    }
    fake.install()
    const store = createGDriveSyncStore(defaultCred())
    await expect(store.put('refs/a.json', textBytes('payload'))).rejects.toThrow('Google Drive 请求失败（HTTP 500）')
    const rootFolder = fake.foldersNamed('totp-backup.totpbackup.sync', 'root')[0]!
    const refsFolder = fake.foldersNamed('refs', rootFolder.id)[0]!
    expect(fake.filesNamed('a.json', refsFolder.id)).toHaveLength(0)
    expect([...fake.nodes.values()].some((node) => node.mimeType === FILE_MIME)).toBe(false)

    fake.override = (call) => {
      if (call.method === 'POST' && call.path === '/upload/drive/v3/files') return jsonRes({})
      return null
    }
    await expect(store.put('refs/b.json', textBytes('b'))).rejects.toThrow(
      'Google Drive 业务字段缺失：files.create 响应缺少文件 id',
    )
    expect(fake.filesNamed('b.json', refsFolder.id)).toHaveLength(0)
  })

  it('fileId 父目录查询瞬时失败后重置缓存可重试（不永久缓存失败）', async () => {
    const fake = new FakeGDrive()
    const area = fake.addFolder('area', 'root', 'pid9')
    fake.addFile('primary', FILE_MIME, area.id, textBytes('p'), 'legacy1')
    let parentCalls = 0
    fake.override = (call) => {
      if (call.method === 'GET' && call.path === '/drive/v3/files/legacy1') {
        parentCalls++
        if (parentCalls === 1) return new Response('boom', { status: 503 })
      }
      return null
    }
    fake.install()
    const store = createGDriveSyncStore(defaultCred({ fileId: 'legacy1' }))
    await expect(store.get('missing.json')).rejects.toThrow('Google Drive 请求失败（HTTP 503）')
    expect(await store.get('missing.json')).toBeNull()
    expect(parentCalls).toBe(2)
    // 成功解析后缓存父目录：第三次操作不再查询 fileId
    expect(await store.list('')).toEqual([])
    expect(parentCalls).toBe(2)
  })
})

describe('Google Drive SyncStore OAuth 刷新回归与错误语义（O-12）', () => {
  const OAUTH = { clientId: 'cid-1', clientSecret: 'sec-1', refreshToken: 'rtok-1' }

  beforeEach(() => {
    __resetOAuthCacheForTest()
    __resetCloudFetchForTest()
  })

  it('请求 401 且带 oauth → POST token 端点刷新并重试一次；轮转 refresh_token 经 onCredChange 上抛', async () => {
    const fake = new FakeGDrive()
    fake.tokenJson = { access_token: 'newtok', refresh_token: 'rtok-2', expires_in: 3600 }
    let apiCalls = 0
    const apiAuths: string[] = []
    fake.override = (call) => {
      if (call.label === 'Google Drive') {
        apiCalls++
        apiAuths.push(call.headers.Authorization ?? '')
        if (apiCalls === 1) return new Response('unauthorized', { status: 401 })
      }
      return null
    }
    fake.install()
    const onCredChange = vi.fn()
    const cred = defaultCred({ accessToken: 'stale', oauth: OAUTH })
    const store = createGDriveSyncStore(cred, { onCredChange })
    expect(await store.get('missing.json')).toBeNull()
    expect(apiAuths).toEqual(['Bearer stale', 'Bearer newtok'])
    const tokenCalls = fake.calls.filter((call) => call.label === 'oauth')
    expect(tokenCalls).toHaveLength(1)
    expect(tokenCalls[0]!.url).toBe(GDRIVE_TOKEN_URL)
    expect(tokenCalls[0]!.method).toBe('POST')
    expect(tokenCalls[0]!.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    const tokenBody = tokenCalls[0]!.body
    expect(tokenBody).not.toBeNull()
    const form = new URLSearchParams(new TextDecoder().decode(tokenBody!))
    expect(form.get('grant_type')).toBe('refresh_token')
    expect(form.get('client_id')).toBe('cid-1')
    expect(form.get('client_secret')).toBe('sec-1')
    expect(form.get('refresh_token')).toBe('rtok-1')
    expect(onCredChange).toHaveBeenCalledOnce()
    expect(onCredChange).toHaveBeenCalledWith({
      backend: 'gdrive',
      accessToken: 'stale',
      oauth: { clientId: 'cid-1', clientSecret: 'sec-1', refreshToken: 'rtok-2' },
    })
    expect(JSON.stringify(onCredChange.mock.calls[0]![0])).not.toContain('rtok-1')
  })

  it('重试仍 401 → 抛 CloudHttpError 401（API 恰两次、token 恰一次）；无 oauth → 401 直接抛', async () => {
    const fake = new FakeGDrive()
    fake.override = (call) => (call.label === 'Google Drive' ? new Response('no', { status: 401 }) : null)
    fake.install()
    const store = createGDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
    const err = await store.get('x').then(() => null, (caught: unknown) => caught)
    expect(err).toBeInstanceOf(CloudHttpError)
    expect((err as CloudHttpError).status).toBe(401)
    expect(isAuthError(err)).toBe(true)
    expect((err as Error).message).toContain('Google Drive 请求失败（HTTP 401）')
    expect(fake.calls.filter((call) => call.label === 'Google Drive')).toHaveLength(2)
    expect(fake.calls.filter((call) => call.label === 'oauth')).toHaveLength(1)

    __resetOAuthCacheForTest()
    const directFake = new FakeGDrive()
    directFake.override = () => new Response('no', { status: 401 })
    directFake.install()
    const noOauth = createGDriveSyncStore(defaultCred({ accessToken: 'stale' }))
    await expect(noOauth.get('x')).rejects.toThrow('Google Drive 请求失败（HTTP 401）')
    expect(directFake.calls.filter((call) => call.label === 'Google Drive')).toHaveLength(1)
    expect(directFake.calls.filter((call) => call.label === 'oauth')).toHaveLength(0)
  })

  it('刷新失败：token 端点 4xx → 结构化 401（isAuthError 真）；5xx → 普通 Error（isAuthError 假）', async () => {
    const fake = new FakeGDrive()
    fake.tokenResponse = () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
    fake.override = (call) => (call.label === 'Google Drive' ? new Response('no', { status: 401 }) : null)
    fake.install()
    const store = createGDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
    const err = await store.get('x').then(() => null, (caught: unknown) => caught)
    expect(isAuthError(err)).toBe(true)
    expect((err as Error).message).toContain('（HTTP 401）')
    expect(fake.calls.filter((call) => call.label === 'Google Drive')).toHaveLength(1)
    expect(fake.calls.filter((call) => call.label === 'oauth')).toHaveLength(1)

    __resetOAuthCacheForTest()
    const fake502 = new FakeGDrive()
    fake502.tokenResponse = () => new Response('upstream error', { status: 502 })
    fake502.override = (call) => (call.label === 'Google Drive' ? new Response('no', { status: 401 }) : null)
    fake502.install()
    const store502 = createGDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
    const err502 = await store502.get('x').then(() => null, (caught: unknown) => caught)
    expect(err502).toBeInstanceOf(Error)
    expect(err502).not.toBeInstanceOf(CloudHttpError)
    expect(isAuthError(err502)).toBe(false)
    expect((err502 as Error).message).toContain('Google Drive OAuth 刷新服务暂时不可用（HTTP 502）')
    expect(fake502.calls.filter((call) => call.label === 'Google Drive')).toHaveLength(1)
  })
})
