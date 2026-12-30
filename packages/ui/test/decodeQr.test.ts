import { decodeQrPixels, decodeQrToUri, type ImagePixels } from '../src/qr/decodeQr'
import { qrMatrix } from '../src/qr/qrDraw'
import { describe, expect, it } from 'vitest'
import { encode } from 'uqr'

const CF_URI =
  'otpauth://totp/Cloudflare:alice@example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Cloudflare'

/**
 * 透明底二维码像素：透明处 RGBA=(0,0,0,0)（浏览器 canvas drawImage 后透明像素的实际值，
 * 透明底 PNG/SVG 转出的图片即此形态），仅黑模块不透明；可选中心 logo（白底 + 橙色圆，约 20% 宽）。
 */
function transparentPixels(text: string, px = 8, logoFrac = 0): ImagePixels {
  const { size, data } = encode(text, { ecc: 'H', border: 4 })
  const total = size * px
  const out = new Uint8ClampedArray(total * total * 4)
  const put = (x: number, y: number, r: number, g: number, b: number, a = 255): void => {
    const i = (y * total + x) * 4
    out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = a
  }
  for (let my = 0; my < size; my++) {
    for (let mx = 0; mx < size; mx++) {
      if (!data[my]![mx]) continue
      for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) put(mx * px + x, my * px + y, 0, 0, 0)
    }
  }
  if (logoFrac > 0) {
    const lw = Math.round(total * logoFrac)
    const c0 = Math.floor((total - lw) / 2)
    const r = lw / 2
    for (let y = 0; y < lw; y++) {
      for (let x = 0; x < lw; x++) {
        const inLogo = Math.hypot(x - r + 0.5, y - r + 0.5) <= r * 0.75
        if (inLogo) put(c0 + x, c0 + y, 243, 128, 32)
        else put(c0 + x, c0 + y, 255, 255, 255)
      }
    }
  }
  return { data: out, width: total, height: total }
}

/**
 * 模拟浏览器按展示尺寸缩放（双线性点采样）后的像素：target 为整图边长，含 4 模块白边；
 * 可选叠加确定性噪点（像素质心 ±noise，模拟低质量截图/压缩）
 */
function scaledPixels(
  text: string,
  target: number,
  opts: { ecc?: 'M' | 'Q' | 'H'; noise?: number } = {},
): ImagePixels {
  const { size, data } = encode(text, { ecc: opts.ecc ?? 'H', border: 4 })
  const total = size + 8
  const out = new Uint8ClampedArray(target * target * 4)
  const modPx = target / total
  const val = (mx: number, my: number): number =>
    mx >= 4 && my >= 4 && mx < 4 + size && my < 4 + size ? (data[my - 4]![mx - 4] ? 0 : 1) : 1
  for (let y = 0; y < target; y++) {
    for (let x = 0; x < target; x++) {
      const fx = x / modPx - 0.5
      const fy = y / modPx - 0.5
      const x0 = Math.floor(fx)
      const y0 = Math.floor(fy)
      const tx = fx - x0
      const ty = fy - y0
      const v =
        val(x0, y0) * (1 - tx) * (1 - ty) +
        val(x0 + 1, y0) * tx * (1 - ty) +
        val(x0, y0 + 1) * (1 - tx) * ty +
        val(x0 + 1, y0 + 1) * tx * ty
      const g = Math.round(v * 255)
      const i = (y * target + x) * 4
      out[i] = g; out[i + 1] = g; out[i + 2] = g; out[i + 3] = 255
    }
  }
  if (opts.noise) {
    const noise = opts.noise
    let seed = 12345
    const rnd = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    for (let i = 0; i < out.length; i += 4) {
      const v = Math.min(255, Math.max(0, Math.round(out[i]! + (rnd() * 2 - 1) * noise)))
      out[i] = v; out[i + 1] = v; out[i + 2] = v; out[i + 3] = 255
    }
  }
  return { data: out, width: target, height: target }
}

function gridToPixels(text: string, margin = 4): ImagePixels {
  const g = qrMatrix(text)
  const w = g.size + margin * 2
  const data = new Uint8ClampedArray(w * w * 4).fill(255)
  for (let y = 0; y < g.size; y++) {
    for (let x = 0; x < g.size; x++) {
      if (!g.get(x, y)) continue
      const i = ((y + margin) * w + (x + margin)) * 4
      data[i] = 0; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 255
    }
  }
  return { data, width: w, height: w }
}

describe('decodeQrPixels', () => {
  it('round-trip：otpauth URI 生成→解码恒等', () => {
    const uri = 'otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub'
    expect(decodeQrPixels(gridToPixels(uri))).toBe(uri)
  })
  it('非二维码像素返回 null', () => {
    const blank = new Uint8ClampedArray(100 * 100 * 4).fill(255)
    expect(decodeQrPixels({ data: blank, width: 100, height: 100 })).toBeNull()
  })
  it('decodeQrToUri：非法码文本给中文错误', () => {
    const r = decodeQrToUri({ data: new Uint8ClampedArray(100 * 100 * 4).fill(255), width: 100, height: 100 })
    expect(r).toEqual({ error: '未识别到二维码' })
  })
  // 注：内容可被解码器识出、但 parseOtpUri 校验失败（非 otpauth 链接）
  it('解码成功但非 otpauth 内容：精确中文错误', () => {
    expect(decodeQrToUri(gridToPixels('otpauth-x: //not-valid'))).toEqual({ error: '二维码内容不是有效的 otpauth 链接' })
  })
})

describe('decodeQrPixels 透明底图片（canvas 取像素后透明处 RGB 为 0）', () => {
  it('透明底二维码：白底合成后可解码', () => {
    expect(decodeQrPixels(transparentPixels(CF_URI))).toBe(CF_URI)
  })
  it('带中心 logo 的透明底二维码（Cloudflare 风格）：白底合成后可解码', () => {
    expect(decodeQrPixels(transparentPixels(CF_URI, 8, 0.2))).toBe(CF_URI)
  })
})

describe('decodeQrPixels 常见展示尺寸（缩放过的高版本二维码）', () => {
  it('200px 整图原尺度解不出：缩小重试可解码', () => {
    expect(decodeQrPixels(scaledPixels(CF_URI, 200))).toBe(CF_URI)
  })
})

describe('decodeQrPixels 带噪点的降质图片（ZXing 解码器）', () => {
  it('200px + ±40 噪点：jsQR 全尺度失败，ZXing 原尺度可解', () => {
    expect(decodeQrPixels(scaledPixels(CF_URI, 200, { ecc: 'M', noise: 40 }))).toBe(CF_URI)
  })
})

describe('decodeQrPixels 反色二维码', () => {
  it('黑底白码（反色）可解码', () => {
    const uri = 'otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub'
    const p = gridToPixels(uri)
    const inv = p.data.slice()
    for (let i = 0; i < inv.length; i += 4) {
      inv[i] = 255 - inv[i]!
      inv[i + 1] = 255 - inv[i + 1]!
      inv[i + 2] = 255 - inv[i + 2]!
    }
    expect(decodeQrPixels({ data: inv, width: p.width, height: p.height })).toBe(uri)
  })
})
