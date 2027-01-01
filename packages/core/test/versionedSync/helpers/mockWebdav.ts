// packages/core/test/versionedSync/helpers/mockWebdav.ts
// 带版本同步测试用进程内 Mock WebDAV（测试设计 §3.1/§3.2）：
// 真实 Node HTTP 临时端口 + 内存目录树 + XML 变体 + 故障注入/屏障/请求日志/管理面。
// 仅测试辅助，不进入产品包；scripts/mock-webdav.ts 亦直接复用本模块（Node strip-types 可直接执行）。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

export type MockWebdavHrefMode = 'absolute' | 'path'
export type MockWebdavHrefEncoding = 'percent' | 'none'

export interface MockWebdavHooks {
  /** 已认证请求进入处理前调用；抛错将返回 500。 */
  onRequest?: (entry: RequestLogEntry, body: Uint8Array) => void | Promise<void>
  /** 写操作（PUT/DELETE/MKCOL）提交落盘后调用（在 afterCommit 故障与响应之前）。 */
  onCommit?: (entry: RequestLogEntry, body: Uint8Array) => void | Promise<void>
}

export interface HideOptions {
  /** 隐藏 N 次 list；缺省=直到手工释放/过期。 */
  lists?: number
  /** 隐藏时间窗口（毫秒）；到期后自动可见。 */
  durationMs?: number
}

export interface MockWebdavOptions {
  /** 监听端口，0=临时端口（默认）。 */
  port?: number
  /** 监听地址，默认 127.0.0.1。 */
  host?: string
  /** 允许的 Basic 认证用户名→口令；空对象=免认证（client 记为 anonymous）。缺省 { user: 'pass' }。 */
  users?: Record<string, string>
  /** PROPFIND 是否返回 getetag（默认 false，证明协议不依赖 ETag）。 */
  etag?: boolean
  /** 207 XML 命名空间前缀，如 'D'、'd'、''（默认 'D'）。 */
  xmlNamespacePrefix?: string
  /** href 形态：absolute=完整 URL；path=根相对路径（默认 absolute）。 */
  hrefMode?: MockWebdavHrefMode
  /** href 路径百分号编码（默认 percent）。none=原样输出，仅用于解析容错契约（简单 key，且规避
   *  字面 % 序列与百分号解码的歧义），不是通用等价配置。 */
  hrefEncoding?: MockWebdavHrefEncoding
  /** 集合 href 是否带尾斜杠（默认 true）。 */
  trailingSlashCollections?: boolean
  /** 父集合缺失时 GET/DELETE 是否返回 409（模拟坚果云 AncestorsNotFound；默认 false→404）。 */
  ancestorsNotFound?: boolean
  /** PUT 是否自动补建父集合（默认 false→父缺失 409，用于检验适配器逐级 MKCOL）。 */
  autoCreateParents?: boolean
  /** 携带 If-Match/If-None-Match 时是否直接 412（默认 false，仅记录日志）。 */
  rejectConditionalHeaders?: boolean
  /** PROPFIND 响应前固定延迟（毫秒，默认 0）。 */
  listDelayMs?: number
  /** 请求钩子（观察/阻塞/意图记账）。 */
  hooks?: MockWebdavHooks
  /** 持久目录（缺省=内存模式）：对象/集合落盘，重启自动加载。 */
  persistDir?: string
  /** 每条请求日志完成时回调（独立脚本打印用）。 */
  onLog?: (entry: RequestLogEntry) => void
  /** 隐藏时间窗口（hideFromList durationMs）使用的时钟（缺省 performance.now）；测试可注入确定性假时钟。 */
  now?: () => number
}

export type FaultPhase = 'beforeRead' | 'afterRead' | 'beforeCommit' | 'afterCommit' | 'beforeResponse'
export type FaultOccurrence = number | 'every' | { from?: number; to?: number }

export interface FaultMatcher {
  /** 方法（字符串或数组，大小写不敏感）。 */
  method?: string | string[]
  /** 路径匹配：精确、尾 '*' 前缀、尾 '/' 前缀；或正则。 */
  path?: string | RegExp
  /** path 的别名。 */
  pathPattern?: string | RegExp
  /** 认证用户名标记。 */
  client?: string
  /** 第 n 次匹配 / 每 n 次...；缺省 1（一次性）。对屏障忽略。 */
  occurrence?: FaultOccurrence
  /** 是否要求（或禁止）携带条件头。 */
  hasConditionalHeader?: boolean
  predicate?: (entry: RequestLogEntry, body: Uint8Array) => boolean
}

export type FaultAction =
  | { type: 'status'; status: number; body?: string; afterCommit?: boolean }
  | { type: 'dropConnection'; afterCommit?: boolean }
  | { type: 'delay'; ms: number }
  | { type: 'hang' }
  | { type: 'truncate'; bytes: number }
  | { type: 'flipByte'; index: number }
  | { type: 'replaceBody'; bytes: string | Uint8Array }
  | { type: 'hideFromList'; lists?: number; durationMs?: number }
  | { type: 'staleList' }
  | { type: 'rejectConditionalHeader' }

export interface FaultRule {
  match: FaultMatcher
  action: FaultAction
  phase?: FaultPhase
}

export interface FaultRuleHandle {
  readonly id: number
  /** 放行挂起请求并解除本规则隐藏的 key（规则本身仍在）。 */
  release(): void
  /** 撤销规则（含放行/解除隐藏）。 */
  dispose(): void
}

export interface BarrierOptions {
  match: FaultMatcher
  /** 需要到达的匹配请求数。 */
  count: number
  /** 到达 count 后自动全部放行（默认 true）；false=必须显式 releaseNext/releaseAll。 */
  autoRelease?: boolean
  phase?: FaultPhase
}

export interface BarrierHandle {
  readonly id: number
  readonly arrived: number
  waitArrived(): Promise<void>
  releaseNext(): void
  releaseAll(): void
  dispose(): void
}

/** 确定性调度表槽位：匹配请求在 phase 挂起，按显式顺序/依赖放行。 */
export interface ScheduleStep {
  match: FaultMatcher
  /** 到达阈值（waitArrived 判定用，默认 1）。 */
  count?: number
  /** 释放前必须先释放的槽位索引（0-based）；缺省无依赖。 */
  releaseAfter?: number | number[]
  phase?: FaultPhase
}

export interface ScheduleHandle {
  readonly id: number
  /** 各槽位当前到达请求数。 */
  readonly arrived: readonly number[]
  /** 所有槽位到达阈值时 resolve。 */
  waitArrived(): Promise<void>
  /** 尽力放行指定槽位一个挂起请求（需满足 releaseAfter 依赖）。 */
  release(step: number): boolean
  /** 按声明顺序放行下一个可放行槽位的一个请求。 */
  releaseNext(): boolean
  /** 放行全部挂起请求并解除调度（后续匹配请求直接通过）。 */
  releaseAll(): void
  dispose(): void
}

export interface ViolationEntry {
  seq: number
  type: 'conditional-header' | 'depth-infinity' | 'revision-immutable' | 'protected-delete'
  method: string
  path: string
  client: string | null
  detail?: string
}

export interface ConditionalHeaders { ifMatch?: string; ifNoneMatch?: string }

export interface RequestLogEntry {
  seq: number
  method: string
  /** 百分号解码后的逻辑路径（无前导斜杠）。 */
  path: string
  query: string
  depth: string | null
  /** 认证用户名（实例标记）。 */
  client: string | null
  /** HTTP 状态码；dropConnection 时为 0。 */
  status: number
  /** 写操作是否已提交（afterCommit 失败仍为 true）。 */
  committed: boolean
  dropped: boolean
  requestBytes: number
  responseBytes: number
  requestSha256: string
  responseSha256: string | null
  conditionalHeaders: ConditionalHeaders | null
  startedAt: number
  endedAt: number
  durationMs: number
  faultIds: number[]
  depthInfinityViolation: boolean
  /** 本次 PROPFIND 命中删除-列出竞争返回删除前快照。 */
  deleteListRace: boolean
}

export interface HiddenSnapshot {
  path: string
  remaining: number
  expiresAt?: number
  ruleId: number | null
}

export interface MockWebdavSnapshot {
  objects: Array<[string, Uint8Array]>
  collections: string[]
  hidden: HiddenSnapshot[]
}

export interface MockWebdavControl {
  inject(rule: FaultRule): FaultRuleHandle
  clearFaults(): void
  barrier(options: BarrierOptions): BarrierHandle
  schedule(steps: ScheduleStep[]): ScheduleHandle
  /** 管理面直接隐藏对象（不被 PROPFIND 列出，GET 仍可见）。 */
  hideFromList(path: string, lists?: number | HideOptions): void
  clearHidden(): void
  /** 注册 DELETE 保护监视器：命中即记违规（不阻断请求），返回撤销函数。 */
  protectDeletes(match: FaultMatcher, label?: string): () => void
  clearProtections(): void
  /** 删除-列出竞争：下一次匹配 DELETE 提交时捕获删除前快照，交给后续对父目录的 PROPFIND 返回一次。 */
  raceDeleteWithList(match?: string | RegExp): void
  setHooks(hooks: MockWebdavHooks): void
  setListDelay(ms: number): void
  setOptions(partial: Partial<Omit<MockWebdavOptions, 'onLog'>>): void
}

interface InternalOptions {
  port: number
  host: string
  users: Record<string, string>
  etag: boolean
  xmlNamespacePrefix: string
  hrefMode: MockWebdavHrefMode
  hrefEncoding: MockWebdavHrefEncoding
  trailingSlashCollections: boolean
  ancestorsNotFound: boolean
  autoCreateParents: boolean
  rejectConditionalHeaders: boolean
  listDelayMs: number
  persistDir?: string
  onLog?: (entry: RequestLogEntry) => void
  now?: () => number
}

interface PersistedState {
  version: 1
  collections: string[]
  objects: Array<[string, string]>
}

interface TreeSnapshot {
  objects: Map<string, Uint8Array>
  collections: Set<string>
}

interface HiddenState { remaining: number; expiresAt?: number; ruleId: number | null }

interface RuleState {
  id: number
  rule: FaultRule
  matchCount: number
  waiters: Array<() => void>
  hiddenPaths: Set<string>
  snapshot: TreeSnapshot | null
}

interface BarrierState {
  id: number
  options: BarrierOptions
  arrived: number
  waiting: Array<() => void>
  arrivedResolvers: Array<() => void>
  open: boolean
  disposed: boolean
}

interface ScheduleSlotState {
  arrived: number
  waiting: Array<() => void>
}

interface ScheduleState {
  id: number
  steps: ScheduleStep[]
  states: ScheduleSlotState[]
  releasedSteps: Set<number>
  arrivedResolvers: Array<() => void>
  open: boolean
}

interface ProtectionState {
  id: number
  match: FaultMatcher
  label?: string
}

interface Resp {
  status: number
  headers: Record<string, string>
  body: Uint8Array
}

interface Ctx {
  entry: RequestLogEntry
  method: string
  path: string
  body: Uint8Array
  hasConditional: boolean
  resp: Resp | null
  drop: boolean
  shortCircuit: boolean
  committed: boolean
  overrideTree: TreeSnapshot | null
}

interface XmlEntry {
  href: string
  isCollection: boolean
  length?: number
  etag?: string
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizePath(path: string): string {
  return path.split('/').filter((s) => s !== '').join('/')
}

function parentOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '' : path.slice(0, idx)
}

function isWriteMethod(method: string): boolean {
  return method === 'PUT' || method === 'DELETE' || method === 'MKCOL'
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  return Array.isArray(value) ? value.join(', ') : value
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function textResp(status: number, text: string): Resp {
  return { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: utf8(text) }
}

function xmlResp(status: number, xml: string): Resp {
  return { status, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: utf8(xml) }
}

function parseRequestUrl(rawUrl: string): { path: string; query: string } {
  const u = new URL(rawUrl, 'http://mock.local')
  const segments: string[] = []
  for (const raw of u.pathname.split('/')) {
    if (raw === '') continue
    try {
      segments.push(decodeURIComponent(raw))
    } catch {
      segments.push(raw)
    }
  }
  return { path: segments.join('/'), query: u.search.replace(/^\?/, '') }
}

function conditionalOf(req: IncomingMessage): ConditionalHeaders | null {
  const ifMatch = headerString(req.headers['if-match'])
  const ifNoneMatch = headerString(req.headers['if-none-match'])
  if (ifMatch === undefined && ifNoneMatch === undefined) return null
  const out: ConditionalHeaders = {}
  if (ifMatch !== undefined) out.ifMatch = ifMatch
  if (ifNoneMatch !== undefined) out.ifNoneMatch = ifNoneMatch
  return out
}

function matchPath(pattern: string | RegExp, path: string): boolean {
  if (pattern instanceof RegExp) return pattern.test(path)
  if (pattern.endsWith('*')) return path.startsWith(pattern.slice(0, -1))
  if (pattern.endsWith('/')) return path.startsWith(pattern)
  return path === pattern
}

function matchesMatcher(m: FaultMatcher, ctx: Ctx): boolean {
  if (m.method !== undefined) {
    const methods = Array.isArray(m.method) ? m.method : [m.method]
    if (!methods.some((x) => x.toUpperCase() === ctx.method)) return false
  }
  const pattern = m.path ?? m.pathPattern
  if (pattern !== undefined && !matchPath(pattern, ctx.path)) return false
  if (m.client !== undefined && m.client !== ctx.entry.client) return false
  if (m.hasConditionalHeader !== undefined && m.hasConditionalHeader !== ctx.hasConditional) return false
  if (m.predicate !== undefined && !m.predicate(ctx.entry, ctx.body)) return false
  return true
}

function occurs(occ: FaultOccurrence | undefined, count: number): boolean {
  if (occ === undefined) return count === 1
  if (occ === 'every') return true
  if (typeof occ === 'number') return count === occ
  const from = occ.from ?? 1
  const to = occ.to ?? Number.POSITIVE_INFINITY
  return count >= from && count <= to
}

function effectivePhase(rule: FaultRule, method: string): FaultPhase {
  if (rule.phase !== undefined) return rule.phase
  const write = isWriteMethod(method)
  const action = rule.action
  switch (action.type) {
    case 'status':
    case 'dropConnection':
      if (!write) return 'beforeResponse'
      return action.afterCommit === true ? 'afterCommit' : 'beforeCommit'
    case 'hideFromList':
      return 'afterCommit'
    case 'staleList':
      return 'beforeRead'
    case 'delay':
    case 'hang':
      return write ? 'beforeCommit' : 'beforeRead'
    case 'truncate':
    case 'flipByte':
    case 'replaceBody':
    case 'rejectConditionalHeader':
      return 'beforeResponse'
  }
}

function barrierPhase(options: BarrierOptions, method: string): FaultPhase {
  if (options.phase !== undefined) return options.phase
  return isWriteMethod(method) ? 'beforeCommit' : 'beforeRead'
}

function ensureResp(ctx: Ctx): Resp {
  if (ctx.resp === null) ctx.resp = { status: 200, headers: {}, body: new Uint8Array() }
  return ctx.resp
}

function resolveOptions(opts: MockWebdavOptions): InternalOptions {
  return {
    port: opts.port ?? 0,
    host: opts.host ?? '127.0.0.1',
    users: opts.users ?? { user: 'pass' },
    etag: opts.etag ?? false,
    xmlNamespacePrefix: opts.xmlNamespacePrefix ?? 'D',
    hrefMode: opts.hrefMode ?? 'absolute',
    hrefEncoding: opts.hrefEncoding ?? 'percent',
    trailingSlashCollections: opts.trailingSlashCollections ?? true,
    ancestorsNotFound: opts.ancestorsNotFound ?? false,
    autoCreateParents: opts.autoCreateParents ?? false,
    rejectConditionalHeaders: opts.rejectConditionalHeaders ?? false,
    listDelayMs: opts.listDelayMs ?? 0,
    persistDir: opts.persistDir,
    onLog: opts.onLog,
    now: opts.now,
  }
}

export class MockWebdav {
  options: InternalOptions
  hooks: MockWebdavHooks = {}
  log: RequestLogEntry[] = []
  control: MockWebdavControl
  objects: Map<string, Uint8Array> = new Map()
  collections: Set<string> = new Set([''])
  hidden: Map<string, HiddenState> = new Map()
  server: Server | null = null
  portNumber = 0
  seqCounter = 0
  ruleCounter = 0
  barrierCounter = 0
  scheduleCounter = 0
  protectCounter = 0
  rules: Map<number, RuleState> = new Map()
  barriers: Map<number, BarrierState> = new Map()
  schedules: Map<number, ScheduleState> = new Map()
  violations: ViolationEntry[] = []
  revisionHashes: Map<string, string> = new Map()
  protectedDeletes: ProtectionState[] = []
  raceDeleteArmed: Array<string | RegExp | null> = []
  pendingStaleLists: Array<{ snapshot: TreeSnapshot; path: string }> = []
  inFlight = 0
  idleWaiters: Array<() => void> = []
  depthInfinityViolations = 0

  constructor(opts: MockWebdavOptions = {}) {
    this.options = resolveOptions(opts)
    this.hooks = { ...(opts.hooks ?? {}) }
    this.control = {
      inject: (rule) => this.inject(rule),
      clearFaults: () => this.clearFaults(),
      barrier: (options) => this.createBarrier(options),
      schedule: (steps) => this.createSchedule(steps),
      hideFromList: (path, lists) => this.hideFromList(path, lists),
      clearHidden: () => this.clearHidden(),
      protectDeletes: (match, label) => this.protectDeletes(match, label),
      clearProtections: () => this.clearProtections(),
      raceDeleteWithList: (match) => this.raceDeleteWithList(match),
      setHooks: (hooks) => { this.setHooks(hooks) },
      setListDelay: (ms) => { this.options.listDelayMs = ms },
      setOptions: (partial) => { this.setOptions(partial) },
    }
  }

  setHooks(hooks: MockWebdavHooks): void {
    this.hooks = { ...hooks }
  }

  setOptions(partial: Partial<Omit<MockWebdavOptions, 'onLog'>>): void {
    const { hooks, ...rest } = partial
    if (hooks !== undefined) this.hooks = { ...hooks }
    this.options = resolveOptions({ ...this.options, ...rest, onLog: this.options.onLog })
  }

  async start(): Promise<void> {
    if (this.server !== null) return
    this.loadPersist()
    await new Promise<void>((resolve, reject) => {
      const server = createServer((req, res) => { this.dispatch(req, res) })
      this.server = server
      server.once('error', (err) => {
        this.server = null
        reject(err)
      })
      server.listen(this.options.port, this.options.host, () => {
        this.portNumber = (server.address() as AddressInfo).port
        resolve()
      })
    })
  }

  async close(): Promise<void> {
    const server = this.server
    if (server === null) return
    this.server = null
    this.clearFaults()
    const done = new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    server.closeAllConnections()
    await done
    this.portNumber = 0
  }

  port(): number {
    return this.portNumber
  }

  url(): string {
    return `http://${this.options.host}:${this.portNumber}`
  }

  // ---------- 管理面（进程内直接调用） ----------

  seedObject(path: string, data: Uint8Array | string): void {
    const p = normalizePath(path)
    const bytes = typeof data === 'string' ? utf8(data) : new Uint8Array(data)
    if (!this.ensureParentsInMemory(p)) throw new Error(`父路径已是对象：${p}`)
    this.objects.set(p, bytes)
    this.savePersist()
  }

  readObject(path: string): Uint8Array | null {
    const data = this.objects.get(normalizePath(path))
    return data === undefined ? null : new Uint8Array(data)
  }

  listKeys(prefix = '', opts: { includeHidden?: boolean } = {}): string[] {
    const norm = normalizePath(prefix)
    const queryPrefix = norm === '' ? '' : prefix.endsWith('/') ? `${norm}/` : norm
    return [...this.objects.keys()]
      .filter((k) => k.startsWith(queryPrefix))
      .filter((k) => opts.includeHidden === true || !this.isHidden(k))
      .sort()
  }

  deleteObject(path: string): void {
    this.objects.delete(normalizePath(path))
    this.savePersist()
  }

  corruptObject(path: string, fn: (data: Uint8Array) => Uint8Array): void {
    const p = normalizePath(path)
    const cur = this.objects.get(p)
    if (cur === undefined) throw new Error(`对象不存在：${p}`)
    this.objects.set(p, new Uint8Array(fn(new Uint8Array(cur))))
    this.savePersist()
  }

  snapshot(): MockWebdavSnapshot {
    return {
      objects: [...this.objects.entries()].map(([k, v]) => [k, new Uint8Array(v)]),
      collections: [...this.collections],
      hidden: [...this.hidden.entries()].map(([path, h]) => ({
        path,
        remaining: h.remaining,
        expiresAt: h.expiresAt,
        ruleId: h.ruleId,
      })),
    }
  }

  restore(snap: MockWebdavSnapshot): void {
    this.objects = new Map(snap.objects.map(([k, v]) => [k, new Uint8Array(v)]))
    this.collections = new Set(snap.collections)
    this.hidden = new Map(snap.hidden.map((h) => [h.path, {
      remaining: h.remaining,
      expiresAt: h.expiresAt,
      ruleId: h.ruleId,
    }]))
    this.savePersist()
  }

  /** 仅清空请求日志（及与日志同步计数的 depthInfinityViolations）；不清 violations / revisionHashes。
   *  监控面（违规记录、修订不可变哈希表）为跨日志的全局不变量，需清空时显式调用 resetMonitor()。 */
  resetLog(): void {
    this.log.length = 0
    this.depthInfinityViolations = 0
  }

  /** 清空监控面：违规记录与修订不可变哈希表（与 resetLog 分离，避免静默丢失违例证据）。 */
  resetMonitor(): void {
    this.violations.length = 0
    this.revisionHashes.clear()
  }

  clearViolations(): void {
    this.violations.length = 0
  }

  /** 隐藏时间窗口时钟（可注入假时钟保证确定性，不依赖真实 sleep）。 */
  hideNow(): number {
    return this.options.now ? this.options.now() : performance.now()
  }

  mark(): number {
    return this.log.length
  }

  since(mark: number): RequestLogEntry[] {
    return this.log.slice(mark)
  }

  waitIdle(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve()
    return new Promise((resolve) => { this.idleWaiters.push(resolve) })
  }

  hideFromList(path: string, lists?: number | HideOptions): void {
    const opts: HideOptions = typeof lists === 'number' ? { lists } : (lists ?? {})
    this.hidden.set(normalizePath(path), {
      remaining: opts.lists === undefined ? Infinity : opts.lists,
      expiresAt: opts.durationMs === undefined ? undefined : this.hideNow() + opts.durationMs,
      ruleId: null,
    })
  }

  clearHidden(): void {
    this.hidden.clear()
  }

  hiddenState(path: string): HiddenState | null {
    const h = this.hidden.get(path)
    if (h === undefined) return null
    if (h.expiresAt !== undefined && this.hideNow() >= h.expiresAt) {
      this.hidden.delete(path)
      return null
    }
    return h
  }

  isHidden(path: string): boolean {
    return this.hiddenState(path) !== null
  }

  /** 逐级确保父集合存在；若某级父路径已是对象则返回 false（不伪造集合）。 */
  ensureParentsInMemory(path: string): boolean {
    const segments = path.split('/')
    segments.pop()
    let acc = ''
    for (const seg of segments) {
      acc = acc === '' ? seg : `${acc}/${seg}`
      if (this.objects.has(acc)) return false
      this.collections.add(acc)
    }
    return true
  }

  loadPersist(): void {
    const dir = this.options.persistDir
    if (dir === undefined) return
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'mock-webdav-state.json')
    if (!existsSync(file)) return
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as PersistedState
    this.collections = new Set(parsed.collections)
    if (!this.collections.has('')) this.collections.add('')
    this.objects = new Map(parsed.objects.map(([k, b64]) => [k, new Uint8Array(Buffer.from(b64, 'base64'))]))
  }

  savePersist(): void {
    const dir = this.options.persistDir
    if (dir === undefined) return
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'mock-webdav-state.json')
    const tmp = `${file}.tmp`
    const payload: PersistedState = {
      version: 1,
      collections: [...this.collections],
      objects: [...this.objects.entries()].map(([k, v]) => [k, Buffer.from(v).toString('base64')]),
    }
    writeFileSync(tmp, JSON.stringify(payload))
    renameSync(tmp, file)
  }

  snapshotTree(): TreeSnapshot {
    return {
      objects: new Map([...this.objects.entries()].map(([k, v]) => [k, new Uint8Array(v)])),
      collections: new Set(this.collections),
    }
  }

  recordViolation(type: ViolationEntry['type'], entry: RequestLogEntry, detail?: string): void {
    this.violations.push({ seq: entry.seq, type, method: entry.method, path: entry.path, client: entry.client, detail })
  }

  monitorRevisionPut(ctx: Ctx, path: string): void {
    if (!/(?:^|\/)revisions\/[^/]+$/.test(path)) return
    const hash = ctx.entry.requestSha256
    const prev = this.revisionHashes.get(path)
    if (prev === undefined) {
      this.revisionHashes.set(path, hash)
    } else if (prev !== hash) {
      this.recordViolation('revision-immutable', ctx.entry, `修订 ${path} 不同字节重复 PUT`)
    }
  }

  protectDeletes(match: FaultMatcher, label?: string): () => void {
    const id = ++this.protectCounter
    const state: ProtectionState = { id, match, label }
    this.protectedDeletes.push(state)
    return () => { this.protectedDeletes = this.protectedDeletes.filter((p) => p !== state) }
  }

  clearProtections(): void {
    this.protectedDeletes = []
  }

  checkProtectedDeletes(ctx: Ctx): void {
    for (const p of [...this.protectedDeletes]) {
      if (!matchesMatcher(p.match, ctx)) continue
      this.recordViolation('protected-delete', ctx.entry, p.label ?? `DELETE 受保护路径 ${ctx.path}`)
    }
  }

  raceDeleteWithList(match?: string | RegExp): void {
    this.raceDeleteArmed.push(match ?? null)
  }

  captureDeleteListRace(path: string): void {
    const idx = this.raceDeleteArmed.findIndex((m) => m === null || matchPath(m, path))
    if (idx === -1) return
    this.raceDeleteArmed.splice(idx, 1)
    this.pendingStaleLists.push({ snapshot: this.snapshotTree(), path: parentOf(path) })
  }

  // ---------- 故障注入 / 屏障 / 调度控制 ----------

  inject(rule: FaultRule): FaultRuleHandle {
    const id = ++this.ruleCounter
    const state: RuleState = {
      id,
      rule,
      matchCount: 0,
      waiters: [],
      hiddenPaths: new Set(),
      snapshot: rule.action.type === 'staleList' ? this.snapshotTree() : null,
    }
    this.rules.set(id, state)
    return {
      id,
      release: () => { this.releaseRule(state) },
      dispose: () => { this.disposeRule(state) },
    }
  }

  releaseRule(state: RuleState): void {
    for (const w of state.waiters.splice(0)) w()
    for (const p of state.hiddenPaths) {
      const h = this.hidden.get(p)
      if (h !== undefined && h.ruleId === state.id) this.hidden.delete(p)
    }
    state.hiddenPaths.clear()
  }

  disposeRule(state: RuleState): void {
    this.releaseRule(state)
    this.rules.delete(state.id)
  }

  clearFaults(): void {
    for (const state of [...this.rules.values()]) this.disposeRule(state)
    for (const b of [...this.barriers.values()]) this.disposeBarrier(b)
    for (const s of [...this.schedules.values()]) this.disposeSchedule(s)
  }

  createSchedule(steps: ScheduleStep[]): ScheduleHandle {
    const id = ++this.scheduleCounter
    const state: ScheduleState = {
      id,
      steps,
      states: steps.map(() => ({ arrived: 0, waiting: [] })),
      releasedSteps: new Set(),
      arrivedResolvers: [],
      open: false,
    }
    this.schedules.set(id, state)
    return {
      id,
      get arrived() { return state.states.map((s) => s.arrived) },
      waitArrived: () => (this.scheduleAllArrived(state)
        ? Promise.resolve()
        : new Promise((resolve) => { state.arrivedResolvers.push(resolve) })),
      release: (step) => this.releaseScheduleStep(state, step),
      releaseNext: () => {
        for (let i = 0; i < state.states.length; i++) {
          if (this.releaseScheduleStep(state, i)) return true
        }
        return false
      },
      releaseAll: () => { this.releaseScheduleAll(state) },
      dispose: () => { this.disposeSchedule(state) },
    }
  }

  scheduleAllArrived(s: ScheduleState): boolean {
    for (let i = 0; i < s.steps.length; i++) {
      if (s.states[i]!.arrived < (s.steps[i]!.count ?? 1)) return false
    }
    return true
  }

  scheduleDepsSatisfied(s: ScheduleState, index: number): boolean {
    const ra = s.steps[index]!.releaseAfter
    if (ra === undefined) return true
    const deps = Array.isArray(ra) ? ra : [ra]
    for (const dep of deps) {
      if (!s.releasedSteps.has(dep)) return false
    }
    return true
  }

  releaseScheduleStep(s: ScheduleState, index: number): boolean {
    if (s.open) return false
    const slot = s.states[index]
    if (slot === undefined || slot.waiting.length === 0) return false
    if (!this.scheduleDepsSatisfied(s, index)) return false
    const resolve = slot.waiting.shift()!
    s.releasedSteps.add(index)
    resolve()
    return true
  }

  releaseScheduleAll(s: ScheduleState): void {
    s.open = true
    for (const st of s.states) {
      for (const r of st.waiting.splice(0)) r()
    }
    for (const r of s.arrivedResolvers.splice(0)) r()
  }

  disposeSchedule(s: ScheduleState): void {
    this.releaseScheduleAll(s)
    this.schedules.delete(s.id)
  }

  async runSchedules(phase: FaultPhase, ctx: Ctx): Promise<void> {
    for (const s of [...this.schedules.values()]) {
      if (s.open) continue
      for (let i = 0; i < s.steps.length; i++) {
        const step = s.steps[i]!
        const stepPhase = step.phase ?? (isWriteMethod(ctx.method) ? 'beforeCommit' : 'beforeRead')
        if (stepPhase !== phase) continue
        if (!matchesMatcher(step.match, ctx)) continue
        const slot = s.states[i]!
        slot.arrived++
        if (this.scheduleAllArrived(s)) {
          for (const r of s.arrivedResolvers.splice(0)) r()
        }
        await new Promise<void>((resolve) => { slot.waiting.push(resolve) })
        break
      }
    }
  }

  createBarrier(options: BarrierOptions): BarrierHandle {
    const id = ++this.barrierCounter
    const b: BarrierState = {
      id,
      options,
      arrived: 0,
      waiting: [],
      arrivedResolvers: [],
      open: false,
      disposed: false,
    }
    this.barriers.set(id, b)
    return {
      id,
      get arrived() { return b.arrived },
      waitArrived: () => (b.arrived >= options.count
        ? Promise.resolve()
        : new Promise((resolve) => { b.arrivedResolvers.push(resolve) })),
      releaseNext: () => {
        const next = b.waiting.shift()
        if (next !== undefined) next()
      },
      releaseAll: () => { this.releaseBarrierAll(b) },
      dispose: () => { this.disposeBarrier(b) },
    }
  }

  releaseBarrierAll(b: BarrierState): void {
    b.open = true
    for (const r of b.waiting.splice(0)) r()
  }

  disposeBarrier(b: BarrierState): void {
    if (b.disposed) return
    b.disposed = true
    b.open = true
    for (const r of b.waiting.splice(0)) r()
    for (const r of b.arrivedResolvers.splice(0)) r()
    this.barriers.delete(b.id)
  }

  // ---------- HTTP 传输 ----------

  dispatch(req: IncomingMessage, res: ServerResponse): void {
    this.inFlight++
    void (async () => {
      let body: Uint8Array = new Uint8Array()
      try {
        body = await this.readBody(req)
      } catch {
        return
      }
      await this.process(req, res, body)
    })().finally(() => {
      this.inFlight--
      if (this.inFlight === 0) {
        for (const w of this.idleWaiters.splice(0)) w()
      }
    })
  }

  readBody(req: IncomingMessage): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      req.on('end', () => { resolve(new Uint8Array(Buffer.concat(chunks))) })
      req.on('error', (err) => { reject(err) })
    })
  }

  authenticate(header: string | undefined): { ok: boolean; client: string | null } {
    if (Object.keys(this.options.users).length === 0) return { ok: true, client: 'anonymous' }
    if (header === undefined || !/^basic /i.test(header)) return { ok: false, client: null }
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    if (idx === -1) return { ok: false, client: null }
    const client = decoded.slice(0, idx)
    const password = decoded.slice(idx + 1)
    if (Object.prototype.hasOwnProperty.call(this.options.users, client) && this.options.users[client] === password) {
      return { ok: true, client }
    }
    return { ok: false, client: null }
  }

  async process(req: IncomingMessage, res: ServerResponse, body: Uint8Array): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsed = parseRequestUrl(req.url ?? '/')
    const conditionalHeaders = conditionalOf(req)
    const seq = ++this.seqCounter
    const entry: RequestLogEntry = {
      seq,
      method,
      path: parsed.path,
      query: parsed.query,
      depth: headerString(req.headers.depth) ?? null,
      client: null,
      status: 0,
      committed: false,
      dropped: false,
      requestBytes: body.length,
      responseBytes: 0,
      requestSha256: sha256Hex(body),
      responseSha256: null,
      conditionalHeaders,
      startedAt: performance.now(),
      endedAt: 0,
      durationMs: 0,
      faultIds: [],
      depthInfinityViolation: false,
      deleteListRace: false,
    }
    const ctx: Ctx = {
      entry,
      method,
      path: parsed.path,
      body,
      hasConditional: conditionalHeaders !== null,
      resp: null,
      drop: false,
      shortCircuit: false,
      committed: false,
      overrideTree: null,
    }
    let logged = false
    const finish = (): void => {
      if (logged) return
      logged = true
      const resp = ctx.resp ?? textResp(500, 'Internal mock error')
      const sentBody = ctx.drop || method === 'HEAD' ? new Uint8Array() : resp.body
      entry.status = ctx.drop ? 0 : resp.status
      entry.committed = ctx.committed
      entry.dropped = ctx.drop
      entry.responseBytes = sentBody.length
      entry.responseSha256 = ctx.drop ? null : sha256Hex(sentBody)
      entry.endedAt = performance.now()
      entry.durationMs = entry.endedAt - entry.startedAt
      this.log.push(entry)
      if (this.options.onLog !== undefined) this.options.onLog(entry)
      if (ctx.drop) {
        req.socket.destroy()
        return
      }
      res.statusCode = resp.status
      for (const [k, v] of Object.entries(resp.headers)) res.setHeader(k, v)
      res.setHeader('Content-Length', String(method === 'HEAD' ? resp.body.length : sentBody.length))
      res.end(method === 'HEAD' ? undefined : Buffer.from(sentBody))
    }
    try {
      const auth = this.authenticate(headerString(req.headers.authorization))
      entry.client = auth.client
      if (conditionalHeaders !== null) {
        this.recordViolation('conditional-header', entry, `携带条件头 ${JSON.stringify(conditionalHeaders)}`)
      }
      if (!auth.ok) {
        ctx.resp = {
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="mock-webdav"', 'Content-Type': 'text/plain; charset=utf-8' },
          body: utf8('Unauthorized'),
        }
        return finish()
      }
      if (this.hooks.onRequest !== undefined) await this.hooks.onRequest(entry, body)
      if (method === 'PROPFIND' && (entry.depth === null || entry.depth.toLowerCase() === 'infinity')) {
        entry.depthInfinityViolation = true
        this.depthInfinityViolations++
        this.recordViolation('depth-infinity', entry, `Depth: ${entry.depth ?? '(missing)'}`)
        ctx.resp = xmlResp(403, '<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>')
        return finish()
      }
      if (this.options.rejectConditionalHeaders && ctx.hasConditional) {
        ctx.resp = textResp(412, 'Precondition Failed')
        return finish()
      }
      if (isWriteMethod(method)) {
        if (method === 'DELETE') this.checkProtectedDeletes(ctx)
        await this.runPhase('beforeCommit', ctx)
        if (!ctx.shortCircuit) {
          const result = this.performWrite(method, ctx)
          ctx.committed = result.committed
          if (ctx.committed) {
            entry.committed = true
            this.savePersist()
            if (this.hooks.onCommit !== undefined) await this.hooks.onCommit(entry, body)
          }
          ctx.resp = { status: result.status, headers: result.headers ?? {}, body: result.body ?? new Uint8Array() }
        }
        if (ctx.committed) await this.runPhase('afterCommit', ctx)
        if (!ctx.drop) await this.runPhase('beforeResponse', ctx)
      } else {
        await this.runPhase('beforeRead', ctx)
        if (!ctx.shortCircuit) {
          if (method === 'PROPFIND' && this.options.listDelayMs > 0) await sleep(this.options.listDelayMs)
          ctx.resp = this.performRead(method, ctx)
          await this.runPhase('afterRead', ctx)
        }
        if (!ctx.drop) await this.runPhase('beforeResponse', ctx)
      }
      finish()
    } catch (err) {
      if (!logged) {
        ctx.resp = textResp(500, `Internal mock error: ${String(err)}`)
        finish()
      }
    }
  }

  async runPhase(phase: FaultPhase, ctx: Ctx): Promise<void> {
    await this.runBarriers(phase, ctx)
    await this.runSchedules(phase, ctx)
    for (const state of [...this.rules.values()]) {
      const rule = state.rule
      if (effectivePhase(rule, ctx.method) !== phase) continue
      if (!matchesMatcher(rule.match, ctx)) continue
      state.matchCount++
      if (!occurs(rule.match.occurrence, state.matchCount)) continue
      ctx.entry.faultIds.push(state.id)
      const terminal = await this.applyAction(state, rule.action, ctx)
      if (terminal) break
    }
  }

  async runBarriers(phase: FaultPhase, ctx: Ctx): Promise<void> {
    for (const b of [...this.barriers.values()]) {
      if (barrierPhase(b.options, ctx.method) !== phase) continue
      if (!matchesMatcher(b.options.match, ctx)) continue
      b.arrived++
      if (b.arrived >= b.options.count) {
        for (const r of b.arrivedResolvers.splice(0)) r()
        if (b.options.autoRelease !== false) {
          this.releaseBarrierAll(b)
          continue
        }
      }
      if (b.open) continue
      await new Promise<void>((resolve) => { b.waiting.push(resolve) })
    }
  }

  async applyAction(state: RuleState, action: FaultAction, ctx: Ctx): Promise<boolean> {
    switch (action.type) {
      case 'status': {
        ctx.resp = {
          status: action.status,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: utf8(action.body ?? ''),
        }
        ctx.shortCircuit = true
        return true
      }
      case 'dropConnection':
        ctx.drop = true
        ctx.shortCircuit = true
        return true
      case 'delay':
        await sleep(action.ms)
        return false
      case 'hang':
        await new Promise<void>((resolve) => { state.waiters.push(resolve) })
        return false
      case 'truncate': {
        const resp = ensureResp(ctx)
        resp.body = resp.body.slice(0, Math.max(0, action.bytes))
        return false
      }
      case 'flipByte': {
        const resp = ensureResp(ctx)
        if (resp.body.length > 0) {
          const copy = new Uint8Array(resp.body)
          const idx = ((action.index % copy.length) + copy.length) % copy.length
          copy[idx] = copy[idx]! ^ 0xff
          resp.body = copy
        }
        return false
      }
      case 'replaceBody': {
        const resp = ensureResp(ctx)
        resp.body = typeof action.bytes === 'string' ? utf8(action.bytes) : new Uint8Array(action.bytes)
        return false
      }
      case 'hideFromList': {
        const remaining = action.lists === undefined ? Infinity : action.lists
        const expiresAt = action.durationMs === undefined ? undefined : this.hideNow() + action.durationMs
        this.hidden.set(ctx.path, { remaining, expiresAt, ruleId: state.id })
        state.hiddenPaths.add(ctx.path)
        return false
      }
      case 'staleList':
        ctx.overrideTree = state.snapshot
        return false
      case 'rejectConditionalHeader':
        if (ctx.hasConditional) {
          ctx.resp = textResp(412, 'Precondition Failed')
          ctx.shortCircuit = true
          return true
        }
        return false
    }
  }

  performRead(method: string, ctx: Ctx): Resp {
    if (method === 'OPTIONS') {
      return {
        status: 200,
        headers: {
          DAV: '1',
          Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND',
          'MS-Author-Via': 'DAV',
        },
        body: new Uint8Array(),
      }
    }
    const path = ctx.path
    if (method === 'PROPFIND') {
      let tree: TreeSnapshot
      if (ctx.overrideTree !== null) {
        tree = ctx.overrideTree
      } else {
        const raceIdx = this.pendingStaleLists.findIndex((p) => p.path === path)
        if (raceIdx !== -1) {
          tree = this.pendingStaleLists.splice(raceIdx, 1)[0]!.snapshot
          ctx.entry.deleteListRace = true
        } else {
          tree = { objects: this.objects, collections: this.collections }
        }
      }
      return this.propfind(path, ctx.entry.depth ?? '1', tree)
    }
    const tree = ctx.overrideTree ?? { objects: this.objects, collections: this.collections }
    const obj = tree.objects.get(path)
    if (obj !== undefined) {
      const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
      if (this.options.etag) headers.ETag = `"${sha256Hex(obj)}"`
      return { status: 200, headers, body: new Uint8Array(obj) }
    }
    if (tree.collections.has(path)) return textResp(405, 'Method Not Allowed')
    if (this.options.ancestorsNotFound && !tree.collections.has(parentOf(path))) return textResp(409, 'Conflict')
    return textResp(404, 'Not Found')
  }

  propfind(path: string, depth: string, tree: TreeSnapshot): Resp {
    if (!tree.collections.has(path) && !tree.objects.has(path)) {
      if (this.options.ancestorsNotFound && !tree.collections.has(parentOf(path))) return textResp(409, 'Conflict')
      return textResp(404, 'Not Found')
    }
    const entries: XmlEntry[] = [this.xmlEntry(path, tree)]
    if (tree.collections.has(path) && depth !== '0') {
      const children: string[] = []
      for (const c of tree.collections) if (c !== path && parentOf(c) === path) children.push(c)
      for (const o of tree.objects.keys()) if (parentOf(o) === path) children.push(o)
      children.sort()
      for (const child of children) {
        if (tree.objects.has(child) && this.consumeHidden(child)) continue
        entries.push(this.xmlEntry(child, tree))
      }
    }
    return xmlResp(207, this.buildMultiStatus(entries))
  }

  consumeHidden(path: string): boolean {
    const h = this.hiddenState(path)
    if (h === null) return false
    if (h.remaining !== Infinity) {
      h.remaining--
      if (h.remaining <= 0) this.hidden.delete(path)
    }
    return true
  }

  xmlEntry(path: string, tree: TreeSnapshot): XmlEntry {
    const obj = tree.objects.get(path)
    const isCollection = obj === undefined
    return {
      href: this.hrefOf(path, isCollection),
      isCollection,
      length: obj?.length,
      etag: obj !== undefined && this.options.etag ? `"${sha256Hex(obj)}"` : undefined,
    }
  }

  hrefOf(path: string, isCollection: boolean): string {
    const enc = this.options.hrefEncoding === 'percent'
      ? path.split('/').map((s) => encodeURIComponent(s)).join('/')
      : path
    const slash = isCollection && this.options.trailingSlashCollections ? '/' : ''
    const rel = enc === '' ? '' : `${enc}${slash}`
    if (this.options.hrefMode === 'absolute') return `${this.url()}/${rel}`
    return `/${rel}`
  }

  buildMultiStatus(entries: XmlEntry[]): string {
    const p = this.options.xmlNamespacePrefix
    const tag = (name: string): string => (p === '' ? name : `${p}:${name}`)
    const xmlns = p === '' ? 'xmlns="DAV:"' : `xmlns:${p}="DAV:"`
    const parts: string[] = [`<?xml version="1.0" encoding="utf-8"?>`, `<${tag('multistatus')} ${xmlns}>`]
    for (const e of entries) {
      const rt = e.isCollection
        ? `<${tag('resourcetype')}><${tag('collection')}/></${tag('resourcetype')}>`
        : `<${tag('resourcetype')}/>`
      const len = e.length !== undefined ? `<${tag('getcontentlength')}>${e.length}</${tag('getcontentlength')}>` : ''
      const et = e.etag !== undefined ? `<${tag('getetag')}>${escapeXml(e.etag)}</${tag('getetag')}>` : ''
      parts.push(
        `<${tag('response')}><${tag('href')}>${escapeXml(e.href)}</${tag('href')}>`
        + `<${tag('propstat')}><${tag('prop')}>${rt}${len}${et}</${tag('prop')}>`
        + `<${tag('status')}>HTTP/1.1 200 OK</${tag('status')}></${tag('propstat')}></${tag('response')}>`,
      )
    }
    parts.push(`</${tag('multistatus')}>`)
    return parts.join('\n')
  }

  performWrite(method: string, ctx: Ctx): { committed: boolean; status: number; headers?: Record<string, string>; body?: Uint8Array } {
    const path = ctx.path
    if (method === 'PUT') {
      if (this.options.autoCreateParents) this.ensureParentsInMemory(path)
      if (!this.collections.has(parentOf(path))) return { committed: false, status: 409, body: utf8('Conflict') }
      if (this.collections.has(path)) return { committed: false, status: 405, body: utf8('Method Not Allowed') }
      const existed = this.objects.has(path)
      this.objects.set(path, new Uint8Array(ctx.body))
      this.monitorRevisionPut(ctx, path)
      const headers: Record<string, string> = {}
      if (this.options.etag) headers.ETag = `"${sha256Hex(ctx.body)}"`
      return { committed: true, status: existed ? 204 : 201, headers }
    }
    if (method === 'DELETE') {
      if (path === '') return { committed: false, status: 405, body: utf8('Method Not Allowed') }
      if (this.objects.has(path)) {
        this.captureDeleteListRace(path)
        this.objects.delete(path)
        return { committed: true, status: 204 }
      }
      if (this.collections.has(path)) {
        this.captureDeleteListRace(path)
        this.deleteCollectionRecursive(path)
        return { committed: true, status: 204 }
      }
      if (this.options.ancestorsNotFound && !this.collections.has(parentOf(path))) return { committed: false, status: 409, body: utf8('Conflict') }
      return { committed: false, status: 404, body: utf8('Not Found') }
    }
    // MKCOL
    if (this.collections.has(path) || this.objects.has(path)) return { committed: false, status: 405, body: utf8('Method Not Allowed') }
    if (!this.collections.has(parentOf(path))) return { committed: false, status: 409, body: utf8('Conflict') }
    this.collections.add(path)
    return { committed: true, status: 201 }
  }

  deleteCollectionRecursive(root: string): void {
    for (const k of [...this.objects.keys()]) {
      if (k === root || k.startsWith(`${root}/`)) this.objects.delete(k)
    }
    for (const c of [...this.collections]) {
      if (c === root || c.startsWith(`${root}/`)) this.collections.delete(c)
    }
  }
}
