/** 规范化 JSON 与内容 hash（spec §1.3 内容门）：对解密后 vault JSON 做稳定序列化再 sha256，
 *  消除键序抖动——「内容未变」判定与字节形态解耦。
 *  R15③：sha256Hex 单点实现归位本模块（超集签名，一处吸收 s3/syncOrchestrator/winauth 三处
 *  逐字副本与下方 contentHash×2 的内联摘要转换；oauthRefresh 改导入后不再反向依赖编排模块）。 */

export function canonicalJson(x: unknown): string {
  if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null'
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(',')}]`
  const keys = Object.keys(x as Record<string, unknown>)
    .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((x as Record<string, unknown>)[k])}`).join(',')}}`
}

/** SHA-256 摘要转小写 hex（crypto.subtle）。string 入参按 UTF-8 编码（s3 SigV4 口径），
 *  Uint8Array 原样摘要（同步链路/导入口令层口径）。
 *  说明：此处保留 Web Crypto 原生异步实现作为通用哈希入口（覆盖大块数据/S3/备份/导入，
 *  避免纯 JS 计算性能回退）；下方 sha256HexSync 为零依赖同步口径，仅服务必须同步返回冲突 id
 *  的纯函数 mergeState。两份实现输出由 mergeState.test 以 node:crypto 逐字比对，防止漂移。 */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

/** 同步 SHA-256（纯 TS，零依赖）：与 sha256Hex 结果逐字一致（mergeState.test 以 node:crypto 校验）。
 *  需要同步返回冲突 id 的纯函数（mergeState）不能等待 crypto.subtle，故提供此同步口径；
 *  通用异步路径仍走上方 Web Crypto 实现。 */
export function sha256HexSync(data: string | Uint8Array): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const len = bytes.length
  const paddedLen = ((len + 9 + 63) >> 6) << 6
  const buf = new Uint8Array(paddedLen)
  buf.set(bytes)
  buf[len] = 0x80
  const view = new DataView(buf.buffer)
  const bitLen = len * 8
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!
      const y = w[i - 2]!
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('')
}

/**
 * 含 rev 的全量内容 hash（旧口径）。**生产零消费，仅测试用**（R15②）：同步链路的 vault 内容
 * 比对与信封 baseContentHash 一律用 contentHashVault——rev 是 F8 水位（store 加密落盘恒推进），
 * 属本端存储状态而非 vault 内容，参与 hash 会使采纳落盘后恒判「本地已动」。
 *
 * @deprecated 仅测试口径（本包 canonicalVaultHash 守卫测试经相对导入消费）。
 * 已从 '@totp/core' 公共出口摘除（终审修复收尾：ui CloudCard/cloudRunner 测试已迁
 * contentHashVault 同步链路口径，两口径在无顶层 rev 的 vault 上值恒等）。
 */
export async function contentHash(vaultJson: string): Promise<string> {
  return sha256Hex(canonicalJson(JSON.parse(vaultJson)))
}

/**
 * vault 内容 hash（同步链路口径，T-FINAL Fix1/I-1）：剔除顶层 `rev` 后 canonicalJson+sha256。
 *
 * `rev` 是 F8 水位（store 加密落盘恒推进，进密文明文），属本端存储状态而非 vault 内容——
 * 若参与内容 hash，采纳（downloaded/merged）落盘后 stored JSON 恒多 rev 字段 ≠ 基线：
 * ①每采纳周期一次冗余云写；②下轮 localUnchanged=false；③零条目冲突合并轮沉淀冲突副本。
 * 同步链路的 vault 内容比对/信封 baseContentHash 声明与校验一律用此口径（两端必须同口径）；
 * 既有 contentHash 保留不动（含 rev 旧口径，未发布无存量基线兼容负担：stored
 * cloudContentHash 旧值与 states.baseSnapshot 旧口径值首轮多一次同步，保守路径自愈，不做迁移）。
 */
export async function contentHashVault(vaultJson: string): Promise<string> {
  const parsed = JSON.parse(vaultJson) as Record<string, unknown>
  const stripped = { ...parsed }
  delete stripped.rev
  return sha256Hex(canonicalJson(stripped))
}
