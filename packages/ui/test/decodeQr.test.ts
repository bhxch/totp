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
  // 注：'hello world' 生成版本 1 最小矩阵，jsQR 识别不出（实测 null），故用可解码的较长非 otpauth 文本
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
