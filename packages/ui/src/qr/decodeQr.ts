import jsQR from 'jsqr'
import { parseOtpUri } from '@totp/core'

export interface ImagePixels {
  data: Uint8ClampedArray
  width: number
  height: number
}

/**
 * 透明底图片先合成到白底：canvas drawImage 取像素后透明处为 RGBA(0,0,0,0)，
 * 而 jsQR 只读 RGB、忽略 alpha，会把透明背景当成纯黑导致整图无法定位。
 * 不透明图（alpha 全 255）原样返回，不复制。
 */
function flattenOnWhite(p: ImagePixels): ImagePixels {
  let hasAlpha = false
  for (let i = 3; i < p.data.length; i += 4) {
    if (p.data[i] !== 255) {
      hasAlpha = true
      break
    }
  }
  if (!hasAlpha) return p
  const data = new Uint8ClampedArray(p.data.length)
  for (let i = 0; i < p.data.length; i += 4) {
    const a = p.data[i + 3]! / 255
    const inv = 1 - a
    data[i] = p.data[i]! * a + 255 * inv
    data[i + 1] = p.data[i + 1]! * a + 255 * inv
    data[i + 2] = p.data[i + 2]! * a + 255 * inv
    data[i + 3] = 255
  }
  return { data, width: p.width, height: p.height }
}

/** 纯像素解码：成功返回码文本，识别失败返回 null */
export function decodeQrPixels(p: ImagePixels): string | null {
  const img = flattenOnWhite(p)
  const r = jsQR(img.data, img.width, img.height)
  return r?.data ?? null
}

/** 解码并校验为 otpauth 链接；parseOtpUri 仅作通过性校验，popup 预填通道会再解析一次，成本可忽略 */
export function decodeQrToUri(p: ImagePixels): { uri: string } | { error: string } {
  const text = decodeQrPixels(p)
  if (text === null) return { error: '未识别到二维码' }
  try {
    parseOtpUri(text)
    return { uri: text }
  } catch {
    return { error: '二维码内容不是有效的 otpauth 链接' }
  }
}
