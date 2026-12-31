// packages/core/test/versionedSync/s3Store.test.ts
// Task 10：S3 SyncStore 适配器契约（O-01..O-05/O-08/O-12/O-13）与 fake HTTP 行为测试。
import { createHash, createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { CloudHttpError, __resetCloudFetchForTest, isAuthError, setCloudFetch } from '../../src/cloud/backend'
import type { CloudCred, CloudProxy, S3Cred } from '../../src/cloud/backend'
import { awsUriEncode } from '../../src/cloud/s3'
import { createS3SyncStore, createSyncStore, isVersionedSyncProvider, resolveSyncRoot } from '../../src/cloud/syncStore'
import { runStoreContract } from './storeContract'

const AKID = 'AKIDEXAMPLE'
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'

afterEach(() => {
  __resetCloudFetchForTest()
})

function defaultCred(over: Partial<S3Cred> = {}): S3Cred {
  return {
    backend: 's3',
    region: 'us-east-1',
    bucket: 'mybucket',
    accessKeyId: AKID,
    secretAccessKey: SECRET,
    ...over,
  }
}

function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

interface FakeCall {
  label: string
  method: string
  url: string
  /** URL pathname 解码后的物理对象 key（ListObjectsV2 为 ''） */
  key: string
  query: Record<string, string>
  headers: Record<string, string>
  body: Uint8Array | null
  proxy: CloudProxy | undefined
}

type FakeOverride = (call: FakeCall, objects: Map<string, Uint8Array>) => Response | null

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function notFoundResponse(): Response {
  return new Response(
    '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>not found</Message></Error>',
    { status: 404, headers: { 'Content-Type': 'application/xml' } },
  )
}

/** 内存 fake S3：解析 HTTP→对象 key、ListObjectsV2 可配置每页大小（continuation-token=pg/<offset>+x==）。 */
class FakeS3 {
  readonly objects = new Map<string, Uint8Array>()
  calls: FakeCall[] = []
  pageSize: number
  pathStyle: boolean
  bucket: string
  override: FakeOverride | null = null

  constructor(opts: { pageSize?: number; pathStyle?: boolean; bucket?: string } = {}) {
    this.pageSize = opts.pageSize ?? 3
    this.pathStyle = opts.pathStyle ?? false
    this.bucket = opts.bucket ?? 'mybucket'
  }

  install(): void {
    setCloudFetch(async (label, url, init, proxy) => {
      const u = new URL(url)
      const method = init?.method ?? 'GET'
      const query = Object.fromEntries(u.searchParams.entries())
      const headers = { ...((init?.headers as Record<string, string> | undefined) ?? {}) }
      const body = init?.body === undefined || init.body === null ? null : new Uint8Array(init.body as Uint8Array)
      const call: FakeCall = { label, method, url, key: this.decodeKey(u.pathname), query, headers, body, proxy }
      this.calls.push(call)
      if (this.override !== null) {
        const overrideRes = this.override(call, this.objects)
        if (overrideRes !== null) return overrideRes
      }
      if (method === 'GET' && query['list-type'] === '2') return this.listResponse(query)
      if (method === 'PUT') {
        this.objects.set(call.key, body!.slice())
        return new Response(null, { status: 200 })
      }
      if (method === 'GET') {
        const data = this.objects.get(call.key)
        if (data === undefined) return notFoundResponse()
        return new Response(data.slice(), { status: 200 })
      }
      if (method === 'DELETE') {
        if (!this.objects.has(call.key)) return notFoundResponse()
        this.objects.delete(call.key)
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 405 })
    })
  }

  private decodeKey(pathname: string): string {
    let raw = pathname
    if (this.pathStyle) {
      const bucketPath = `/${this.bucket}`
      if (raw === bucketPath || raw === `${bucketPath}/`) return ''
      if (raw.startsWith(`${bucketPath}/`)) raw = raw.slice(bucketPath.length + 1)
      else raw = raw.replace(/^\/+/, '')
    } else {
      raw = raw.replace(/^\/+/, '')
    }
    return decodeURIComponent(raw)
  }

  private listResponse(query: Record<string, string>): Response {
    const prefix = query.prefix ?? ''
    const token = query['continuation-token']
    const all = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort()
    let offset = 0
    if (token !== undefined) {
      const matched = /^pg\/(\d+)\+x==$/.exec(token)
      if (matched === null) return new Response('<Error><Code>InvalidToken</Code></Error>', { status: 400 })
      offset = Number(matched[1])
    }
    const page = all.slice(offset, offset + this.pageSize)
    const nextOffset = offset + this.pageSize
    const truncated = nextOffset < all.length
    const nextToken = truncated ? `pg/${nextOffset}+x==` : null
    const contents = page
      .map((key) => `<Contents><Key>${escapeXml(key)}</Key><Size>${this.objects.get(key)!.length}</Size></Contents>`)
      .join('\n')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
<Name>${escapeXml(this.bucket)}</Name>
<Prefix>${escapeXml(prefix)}</Prefix>
<KeyCount>${page.length}</KeyCount>
<MaxKeys>${this.pageSize}</MaxKeys>
<IsTruncated>${truncated}</IsTruncated>
${nextToken === null ? '' : `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>`}
${contents}
</ListBucketResult>`
    return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml' } })
  }
}

/** 独立按 AWS SigV4 步骤复算 Authorization（与实现完全独立）。 */
function expectedAuthorization(
  method: string,
  url: string,
  body: Uint8Array | undefined,
  cred: Pick<S3Cred, 'accessKeyId' | 'secretAccessKey' | 'region' | 'sessionToken'>,
  amzDate: string,
  canonicalQuery: string,
): string {
  const payloadHash = createHash('sha256').update(body ?? new Uint8Array()).digest('hex')
  const u = new URL(url)
  const headers: Array<[string, string]> = [
    ['host', u.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ]
  if (cred.sessionToken) headers.push(['x-amz-security-token', cred.sessionToken])
  headers.sort(([a], [b]) => (a < b ? -1 : 1))
  const canonicalHeaders = headers.map(([name, value]) => `${name}:${value}`).join('\n')
  const signedHeaders = headers.map(([name]) => name).join(';')
  const canonical = [
    method,
    u.pathname,
    canonicalQuery,
    canonicalHeaders,
    '',
    signedHeaders,
    payloadHash,
  ].join('\n')
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${cred.region}/s3/aws4_request`
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${createHash('sha256').update(canonical).digest('hex')}`
  let key = createHmac('sha256', `AWS4${cred.secretAccessKey}`).update(dateStamp).digest()
  key = createHmac('sha256', key).update(cred.region).digest()
  key = createHmac('sha256', key).update('s3').digest()
  key = createHmac('sha256', key).update('aws4_request').digest()
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

function assertNoConditional(call: FakeCall): void {
  const conditional = Object.keys(call.headers).filter((name) => /^if-(match|none-match)$/i.test(name))
  expect(conditional, `${call.method} ${call.url} 不得发送条件头`).toEqual([])
}

function assertSignedShape(call: FakeCall, cred: S3Cred): void {
  expect(call.label).toBe('S3')
  expect(call.headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/)
  const amzDate = call.headers['x-amz-date']!
  const payloadHash = createHash('sha256').update(call.body ?? new Uint8Array()).digest('hex')
  expect(call.headers['x-amz-content-sha256']).toBe(payloadHash)
  const u = new URL(call.url)
  expect(call.headers.Authorization).toBe(
    expectedAuthorization(call.method, call.url, call.body ?? undefined, cred, amzDate, u.search.slice(1)),
  )
  const expectedNames = ['Authorization', 'x-amz-content-sha256', 'x-amz-date']
  if (cred.sessionToken) {
    expect(call.headers['x-amz-security-token']).toBe(cred.sessionToken)
    expectedNames.push('x-amz-security-token')
  } else {
    expect(call.headers['x-amz-security-token']).toBeUndefined()
  }
  expect(Object.keys(call.headers).sort()).toEqual([...expectedNames].sort())
}

function makeSetup(credOver: Partial<S3Cred> = {}, fakeOpts: { pageSize?: number; pathStyle?: boolean } = {}) {
  const cred = defaultCred(credOver)
  const fake = new FakeS3({
    ...fakeOpts,
    pathStyle: fakeOpts.pathStyle ?? (!!cred.endpoint || !!cred.forcePathStyle),
  })
  fake.install()
  const store = createS3SyncStore(cred)
  return { fake, cred, store, root: resolveSyncRoot(cred) }
}

function runS3Contract(
  credOver: Partial<S3Cred> = {},
  fakeOpts: { pageSize?: number; pathStyle?: boolean } = {},
): void {
  const fake = new FakeS3(fakeOpts)
  let cred: S3Cred
  runStoreContract(() => createSyncStore(cred), {
    beforeEach() {
      fake.objects.clear()
      fake.calls = []
      fake.override = null
      fake.install()
      cred = defaultCred(credOver)
    },
    assertWire() {
      expect(fake.calls.length).toBeGreaterThan(0)
      const configured = cred
      const syncRoot = resolveSyncRoot(configured)
      const normalizedPrefix = configured.prefix?.replace(/^\/+|\/+$/g, '') ?? ''
      const physicalRoot = normalizedPrefix ? `${normalizedPrefix}/${syncRoot}` : syncRoot
      for (const call of fake.calls) {
        expect(call.proxy).toEqual(configured.proxy ?? { mode: 'none' })
        assertNoConditional(call)
        assertSignedShape(call, configured)
        if (call.query['list-type'] === '2') {
          expect(call.query.prefix?.startsWith(`${physicalRoot}/`)).toBe(true)
        }
      }
    },
  })
}

// 契约套件 A：默认 AWS virtual-host endpoint，每页 3 键（>页大小分页）。
runS3Contract({}, { pageSize: 3 })
// 契约套件 B：自定义 path-style endpoint + cred.prefix + 多级 objectPath，每页 2 键。
runS3Contract(
  { endpoint: 'http://minio.local:9000/', prefix: '/backups/sub/', objectPath: 'nested/dir/totp-backup.totpbackup' },
  { pageSize: 2, pathStyle: true },
)

describe('S3 SyncStore 工厂与 provider 白名单（O-13）', () => {
  it('createSyncStore 分发 s3；isVersionedSyncProvider 仅放行 webdav/s3，其余仍抛未实现', () => {
    const store = createSyncStore(defaultCred())
    expect(typeof store.list).toBe('function')
    expect(typeof store.get).toBe('function')
    expect(typeof store.put).toBe('function')
    expect(typeof store.delete).toBe('function')
    const direct = createS3SyncStore(defaultCred())
    expect(typeof direct.list).toBe('function')
    expect(isVersionedSyncProvider('s3')).toBe(true)
    expect(isVersionedSyncProvider('webdav')).toBe(true)
    for (const provider of ['gdrive', 'onedrive', 'gist'] as const) {
      expect(isVersionedSyncProvider(provider)).toBe(false)
    }
    const unsupported: CloudCred[] = [
      { backend: 'gdrive', accessToken: 't' },
      { backend: 'onedrive', accessToken: 't' },
      { backend: 'gist', token: 't', gistId: 'g' },
    ]
    for (const cred of unsupported) expect(() => createSyncStore(cred)).toThrow('同步适配器尚未实现')
    expect(() => createSyncStore({ backend: 'ftp' } as unknown as CloudCred)).toThrow('未知的同步 provider')
  })
})

describe('S3 SyncStore 路径映射与协议行为（O-05/O-08）', () => {
  it('O-08 ListObjectsV2 continuation-token 分页直到 IsTruncated=false，query 前缀与签名正确', async () => {
    const { fake, store, root, cred } = makeSetup({ objectPath: 'nested/dir/totp-backup.totpbackup' }, { pageSize: 2 })
    const keys = [
      'refs/a.json',
      'refs/b c.json',
      'refs/中文+%.json',
      'revisions/rev 1.rev',
      'revisions/rev 2.rev',
      'deep/a/b/c.rev',
      'other/a&b.json',
    ]
    for (const [index, key] of keys.entries()) fake.objects.set(`${root}/${key}`, textBytes(`v${index}`))

    expect(await store.list('')).toEqual([...keys].sort())
    expect(fake.calls).toHaveLength(Math.ceil(keys.length / 2)) // 7 keys / pageSize 2 → 4 页
    const prefixParam = awsUriEncode(`${root}/`)
    expect(fake.calls[0]!.url).toBe(
      `https://mybucket.s3.us-east-1.amazonaws.com/?list-type=2&prefix=${prefixParam}`,
    )
    expect(fake.calls[0]!.query).toEqual({ 'list-type': '2', prefix: `${root}/` })
    // 第 2 页 token 原样透传：编码进 URL 且 canonical query 按编码键名排序参与签名
    expect(fake.calls[1]!.query['continuation-token']).toBe('pg/2+x==')
    expect(fake.calls[1]!.url).toBe(
      `https://mybucket.s3.us-east-1.amazonaws.com/?continuation-token=pg%2F2%2Bx%3D%3D&list-type=2&prefix=${prefixParam}`,
    )
    for (const call of fake.calls) {
      expect(call.method).toBe('GET')
      assertNoConditional(call)
      assertSignedShape(call, cred)
    }

    // 非空 prefix：服务端前缀 = mapped syncRoot + prefix；仅返回前缀内 key
    fake.calls = []
    expect(await store.list('refs/')).toEqual(['refs/a.json', 'refs/b c.json', 'refs/中文+%.json'])
    expect(fake.calls[0]!.query.prefix).toBe(`${root}/refs/`)
    expect(fake.calls).toHaveLength(2)
  })

  it('O-08 特殊字符/中文 key 往返与 URL 编码；并发异 key 均保留', async () => {
    const { fake, store, root, cred } = makeSetup({}, { pageSize: 2 })
    const keys = [
      'refs/a b.json',
      '中文/标签 名称.json',
      'pct/%2F+plus.json',
      'and/a&b.json',
      'lt/a<b>c.json',
    ]
    const bodies = keys.map((_, index) => textBytes(`body-${index}`))
    await Promise.all(keys.map((key, index) => store.put(key, bodies[index]!)))
    for (let index = 0; index < keys.length; index++) {
      expect(await store.get(keys[index]!)).toEqual(bodies[index])
    }
    expect(await store.list('')).toEqual([...keys].sort())
    expect(fake.objects.size).toBe(keys.length)
    for (const key of keys) expect(fake.objects.has(`${root}/${key}`)).toBe(true)

    const putUrls = fake.calls.filter((call) => call.method === 'PUT').map((call) => call.url)
    const base = `https://mybucket.s3.us-east-1.amazonaws.com/${root}/`
    expect(putUrls).toContain(`${base}${awsUriEncode('中文/标签 名称.json', false)}`)
    expect(putUrls).toContain(`${base}${awsUriEncode('pct/%2F+plus.json', false)}`)
    for (const call of fake.calls) assertSignedShape(call, cred)
  })

  it('校验 key/prefix：拒绝空值/空段/前后斜杠/相对段/反斜杠且不发任何请求，旧单对象未改', async () => {
    const { fake, store } = makeSetup({ objectPath: 'dir/target.totpbackup' })
    const legacy = textBytes('legacy-single-object')
    fake.objects.set('dir/target.totpbackup', legacy)
    fake.calls = []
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
    expect(fake.objects.get('dir/target.totpbackup')).toEqual(legacy)

    // 合法边界：空 prefix、单尾斜杠前缀、含 '..' 字符（非相对段）的 key
    expect(await store.list('')).toEqual([])
    await store.put('a..b/rev..1.rev', textBytes('ok'))
    expect(await store.list('a..b/')).toEqual(['a..b/rev..1.rev'])
    expect(await store.list('a..b')).toEqual(['a..b/rev..1.rev'])
    expect(fake.objects.get('dir/target.totpbackup')).toEqual(legacy)
  })

  it('O-08 list 跨页重复 key 去重', async () => {
    const { fake, store, root } = makeSetup()
    const pages = [
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next&amp;1</NextContinuationToken><Contents><Key>${root}/refs/a.json</Key></Contents></ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${root}/refs/a.json</Key></Contents><Contents><Key>${root}/refs/b.json</Key></Contents></ListBucketResult>`,
    ]
    fake.override = (call) => {
      if (call.method === 'GET' && call.query['list-type'] === '2') {
        return new Response(pages[call.query['continuation-token'] === undefined ? 0 : 1]!, { status: 200 })
      }
      return null
    }
    expect(await store.list('refs/')).toEqual(['refs/a.json', 'refs/b.json'])
    expect(fake.calls).toHaveLength(2)
  })

  it('O-05 objectPath 派生 syncRoot、旧单对象并存、不同源隔离、尾斜杠归一、forcePathStyle', async () => {
    const { fake, store, root } = makeSetup({ objectPath: 'dir/target.totpbackup' })
    const legacy = textBytes('legacy-single-object')
    fake.objects.set('dir/target.totpbackup', legacy)
    expect(root).toBe('dir/target.totpbackup.sync')

    const bytesA = textBytes('A')
    const bytesB = textBytes('B')
    await store.put('refs/dev-a.json', bytesA)
    const credB = defaultCred({ objectPath: 'dir/other.totpbackup' })
    const storeB = createS3SyncStore(credB)
    const rootB = resolveSyncRoot(credB)
    await storeB.put('refs/dev-a.json', bytesB)

    expect(fake.objects.get('dir/target.totpbackup')).toEqual(legacy)
    expect(await store.get('refs/dev-a.json')).toEqual(bytesA)
    expect(await storeB.get('refs/dev-a.json')).toEqual(bytesB)
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(await storeB.list('')).toEqual(['refs/dev-a.json'])
    expect([...fake.objects.keys()].filter((key) => key.startsWith(`${root}/`))).toEqual([`${root}/refs/dev-a.json`])
    expect([...fake.objects.keys()].filter((key) => key.startsWith(`${rootB}/`))).toEqual([`${rootB}/refs/dev-a.json`])

    // 尾斜杠 objectPath 视为目录意向：syncRoot 落在目录内
    const credTrail = defaultCred({ objectPath: 'trail/' })
    const storeTrail = createS3SyncStore(credTrail)
    expect(resolveSyncRoot(credTrail)).toBe('trail/totp-backup.totpbackup.sync')
    await storeTrail.put('revisions/r1.rev', bytesA)
    expect(await storeTrail.list('revisions/')).toEqual(['revisions/r1.rev'])
    expect(fake.objects.has('trail/totp-backup.totpbackup.sync/revisions/r1.rev')).toBe(true)

    // forcePathStyle（无自定义 endpoint）→ AWS host + /{bucket}/ 路径
    const credPath = defaultCred({ forcePathStyle: true })
    const storePath = createS3SyncStore(credPath)
    fake.pathStyle = true
    fake.calls = []
    await storePath.put('p.json', bytesB)
    expect(fake.calls[0]!.url).toBe(
      'https://mybucket.s3.us-east-1.amazonaws.com/mybucket/totp-backup.totpbackup.sync/p.json',
    )
    assertSignedShape(fake.calls[0]!, credPath)
  })

  it('O-08 cred.prefix 归一 + endpoint path-style + sessionToken 参与签名，list 前缀含 mapped syncRoot', async () => {
    const cred = defaultCred({
      region: 'ap-east-1',
      endpoint: 'http://minio.local:9000///',
      prefix: '/backups/sub/',
      objectPath: 'nested/dir/target.totpbackup',
      sessionToken: 'TOKEN+123/abc==',
    })
    const fake = new FakeS3({ pathStyle: true })
    fake.install()
    const store = createS3SyncStore(cred)
    const data = textBytes('payload')
    await store.put('refs/dev-a.json', data)
    expect(fake.calls[0]!.url).toBe(
      'http://minio.local:9000/mybucket/backups/sub/nested/dir/target.totpbackup.sync/refs/dev-a.json',
    )
    expect(fake.objects.get('backups/sub/nested/dir/target.totpbackup.sync/refs/dev-a.json')).toEqual(data)
    assertSignedShape(fake.calls[0]!, cred)
    expect(fake.calls[0]!.headers['x-amz-security-token']).toBe('TOKEN+123/abc==')

    expect(await store.list('refs/')).toEqual(['refs/dev-a.json'])
    const listCall = fake.calls.find((call) => call.method === 'GET')!
    expect(listCall.query.prefix).toBe('backups/sub/nested/dir/target.totpbackup.sync/refs/')
    const listUrl = new URL(listCall.url)
    expect(listUrl.origin + listUrl.pathname).toBe('http://minio.local:9000/mybucket/')
    assertSignedShape(listCall, cred)
  })
})

describe('S3 SyncStore 错误语义、代理与分页防护（O-12/O-08）', () => {
  it('O-12 get 404→null、delete 404 幂等成功且响应体消费；list/put 404 按错误处理', async () => {
    const { fake, store } = makeSetup()
    const responses: Response[] = []
    fake.override = (call) => {
      if (call.method === 'GET' && call.query['list-type'] === '2') {
        const res = new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 })
        responses.push(res)
        return res
      }
      if (call.method === 'PUT') {
        const res = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 404 })
        responses.push(res)
        return res
      }
      if (call.method === 'GET') {
        const res = notFoundResponse()
        responses.push(res)
        return res
      }
      if (call.method === 'DELETE') {
        const res = notFoundResponse()
        responses.push(res)
        return res
      }
      return null
    }
    expect(await store.get('missing')).toBeNull()
    expect(await store.delete('gone')).toBeUndefined()
    for (const op of [() => store.list(''), () => store.put('x', textBytes('x'))]) {
      let err: unknown
      try {
        await op()
      } catch (caught) {
        err = caught
      }
      expect(err).toBeInstanceOf(CloudHttpError)
      expect((err as CloudHttpError).status).toBe(404)
      expect((err as Error).message).toContain('S3 请求失败（HTTP 404）')
    }
    expect(responses).toHaveLength(4)
    expect(responses.every((res) => res.bodyUsed)).toBe(true)
  })

  it('O-12 401/403/5xx 抛带数字 status 的 CloudHttpError，isAuthError 可判', async () => {
    for (const status of [401, 403, 503]) {
      const fake = new FakeS3()
      fake.override = () => new Response(`<Error><Code>Err${status}</Code></Error>`, { status })
      fake.install()
      const store = createS3SyncStore(defaultCred())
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
        expect((err as Error).message).toContain(`S3 请求失败（HTTP ${status}）`)
      }
      expect(fake.calls).toHaveLength(4)
    }
  })

  it('O-12 网络失败错误仅含 host+pathname，不含 query/token；CORS 提示与超时分支', async () => {
    const fake = new FakeS3()
    fake.override = () => {
      throw new TypeError('fetch failed')
    }
    fake.install()
    const cred = defaultCred({ objectPath: 'dir/target.totpbackup' })
    const store = createS3SyncStore(cred)
    const root = resolveSyncRoot(cred)
    let err: Error | null = null
    try {
      await store.list('refs/')
    } catch (caught) {
      err = caught as Error
    }
    expect(err).not.toBeNull()
    expect(err!.message).toContain('S3 网络请求失败：fetch failed')
    expect(err!.message).toContain('请检查服务端 CORS 配置')
    expect(err!.message).toContain('mybucket.s3.us-east-1.amazonaws.com')
    expect(err!.message).not.toContain('list-type')
    expect(err!.message).not.toContain('prefix')
    expect(err!.message).not.toContain('continuation-token')
    expect(err!.message).not.toContain(AKID)
    expect(err!.message).not.toContain(SECRET)

    fake.override = () => {
      throw new Error('request timed out')
    }
    let timeoutErr: Error | null = null
    try {
      await store.put('refs/a.json', textBytes('a'))
    } catch (caught) {
      timeoutErr = caught as Error
    }
    expect(timeoutErr!.message).toContain('S3 网络请求失败：request timed out')
    expect(timeoutErr!.message).toContain(`mybucket.s3.us-east-1.amazonaws.com/${root}/refs/a.json`)
    expect(timeoutErr!.message).not.toContain('CORS')
  })

  it('O-12 cred.proxy 经 cloudFetch 透传到注入层（list/get/put/delete）', async () => {
    const proxy: CloudProxy = { mode: 'custom', url: 'socks5h://127.0.0.1:7890' }
    const { fake, store, cred } = makeSetup({ proxy })
    fake.objects.set('totp-backup.totpbackup.sync/k', textBytes('v'))
    expect(await store.list('')).toEqual(['k'])
    expect(await store.get('k')).toEqual(textBytes('v'))
    await store.put('k2', textBytes('v2'))
    await store.delete('k')
    expect(fake.calls.length).toBeGreaterThanOrEqual(4)
    expect(fake.calls.every((call) => call.proxy === proxy)).toBe(true)
    for (const call of fake.calls) {
      assertNoConditional(call)
      assertSignedShape(call, cred)
    }
  })

  it('O-08 XML 实体/数字引用/CDATA 解析、越界 key 与前缀过滤、缺 IsTruncated 停止', async () => {
    const { fake, store, root } = makeSetup()
    const xmlKeys = [
      `${root}/refs/a&amp;b.json`,
      `${root}/refs/num&#38;dec.json`,
      `${root}/refs/hex&#x26;ref.json`,
      `<![CDATA[${root}/refs/cdata 名.json]]>`,
      `${root}/refs2/sibling.json`,
      `${root}/`,
      `${root}`,
      `other/${root}/refs/outside.json`,
    ]
    const xml = `<ListBucketResult>${xmlKeys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('')}</ListBucketResult>`
    fake.override = (call) => {
      if (call.method === 'GET' && call.query['list-type'] === '2') return new Response(xml, { status: 200 })
      return null
    }
    expect(await store.list('refs/')).toEqual([
      'refs/a&b.json',
      'refs/cdata 名.json',
      'refs/hex&ref.json',
      'refs/num&dec.json',
    ])
    expect(fake.calls).toHaveLength(1)
  })

  it('O-08 分页防护：token 重复、截断缺 token/空 token、页数超限；缺 IsTruncated 凭 token 续页', async () => {
    const cred = defaultCred()

    // 1) token 重复（服务端循环下发同一 token）→ 第二次即抛错
    const repeatFake = new FakeS3()
    let repeatCalls = 0
    repeatFake.override = (call) => {
      if (call.method !== 'GET') return null
      repeatCalls++
      return new Response(
        '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>',
        { status: 200 },
      )
    }
    repeatFake.install()
    await expect(createS3SyncStore(cred).list('')).rejects.toThrow('S3 ListObjectsV2 分页续传 token 重复')
    expect(repeatCalls).toBe(2)

    // 2) IsTruncated=true 但缺 token
    const missingFake = new FakeS3()
    missingFake.override = () => new Response(
      '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
      { status: 200 },
    )
    missingFake.install()
    await expect(createS3SyncStore(cred).list('')).rejects.toThrow('S3 ListObjectsV2 分页响应缺少 NextContinuationToken')

    // 3) 空 token 等价缺失
    const emptyTokenFake = new FakeS3()
    emptyTokenFake.override = () => new Response(
      '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken></NextContinuationToken></ListBucketResult>',
      { status: 200 },
    )
    emptyTokenFake.install()
    await expect(createS3SyncStore(cred).list('')).rejects.toThrow('S3 ListObjectsV2 分页响应缺少 NextContinuationToken')

    // 4) 无限唯一 token → 100 页上限抛错（防服务端异常失控）
    const endlessFake = new FakeS3()
    let tokenSeq = 0
    endlessFake.override = () => new Response(
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok${++tokenSeq}</NextContinuationToken></ListBucketResult>`,
      { status: 200 },
    )
    endlessFake.install()
    await expect(createS3SyncStore(cred).list('')).rejects.toThrow('S3 ListObjectsV2 分页超过上限')
    expect(endlessFake.calls).toHaveLength(100)

    // 5) 缺 IsTruncated 但带 token：凭 token 续页；token 实体解码后编码进下一请求 query 并参与签名
    const pages = [
      '<ListBucketResult><Contents><Key>totp-backup.totpbackup.sync/a</Key></Contents><NextContinuationToken>tok&amp;1+abc==</NextContinuationToken></ListBucketResult>',
      '<ListBucketResult><Contents><Key>totp-backup.totpbackup.sync/b</Key></Contents></ListBucketResult>',
    ]
    const tokenFake = new FakeS3()
    tokenFake.override = (call) => {
      if (call.method !== 'GET') return null
      const page = call.query['continuation-token'] === undefined ? 0 : 1
      return new Response(pages[page]!, { status: 200 })
    }
    tokenFake.install()
    expect(await createS3SyncStore(cred).list('')).toEqual(['a', 'b'])
    expect(tokenFake.calls).toHaveLength(2)
    expect(tokenFake.calls[1]!.query['continuation-token']).toBe('tok&1+abc==')
    expect(tokenFake.calls[1]!.url).toContain('continuation-token=tok%261%2Babc%3D%3D')
    assertSignedShape(tokenFake.calls[1]!, cred)

    // 6) IsTruncated=false 即便带 NextContinuationToken 也终止
    const finishedFake = new FakeS3()
    finishedFake.override = () => new Response(
      '<ListBucketResult><IsTruncated>false</IsTruncated><NextContinuationToken>ignored</NextContinuationToken></ListBucketResult>',
      { status: 200 },
    )
    finishedFake.install()
    expect(await createS3SyncStore(cred).list('')).toEqual([])
    expect(finishedFake.calls).toHaveLength(1)
  })
})
