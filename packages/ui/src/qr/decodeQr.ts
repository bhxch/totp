import {
  BinaryBitmap,
  HybridBinarizer,
  InvertedLuminanceSource,
  QRCodeReader,
  RGBLuminanceSource,
  type LuminanceSource,
} from '@zxing/library'
import { parseOtpUri } from '@totp/core'

export interface ImagePixels {
  data: Uint8ClampedArray
  width: number
  height: number
}

/**
 * 透明底图片先合成到白底：canvas drawImage 取像素后透明处为 RGBA(0,0,0,0)，
 * 解码器只读 RGB、忽略 alpha，会把透明背景当成纯黑导致整图无法定位。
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

/** 整倍数盒式缩小（factor×factor 区域取均值） */
function shrinkPixels(p: ImagePixels, factor: number): ImagePixels {
  const width = Math.floor(p.width / factor)
  const height = Math.floor(p.height / factor)
  const data = new Uint8ClampedArray(width * height * 4)
  const n = factor * factor
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0
      let g = 0
      let b = 0
      for (let dy = 0; dy < factor; dy++) {
        for (let dx = 0; dx < factor; dx++) {
          const i = ((y * factor + dy) * p.width + x * factor + dx) * 4
          r += p.data[i]!
          g += p.data[i + 1]!
          b += p.data[i + 2]!
        }
      }
      const o = (y * width + x) * 4
      data[o] = r / n
      data[o + 1] = g / n
      data[o + 2] = b / n
      data[o + 3] = 255
    }
  }
  return { data, width, height }
}

/** 像素 → ZXing 灰度源（单通道灰度，与 ZXing RGBLuminanceSource 的绿偏加权 (r+2g+b)/4 同口径） */
function toLuminanceSource(p: ImagePixels): LuminanceSource {
  const n = p.width * p.height
  const lum = new Uint8ClampedArray(n)
  for (let i = 0, j = 0; j < n; i += 4, j++) {
    lum[j] = (p.data[i]! + 2 * p.data[i + 1]! + p.data[i + 2]!) / 4
  }
  return new RGBLuminanceSource(lum, p.width, p.height)
}

/** ZXing 解码一次（正反两色各试一次，覆盖反色码）；失败抛 ReaderException，这里吞为 null */
function zxingText(p: ImagePixels): string | null {
  const source = toLuminanceSource(p)
  const reader = new QRCodeReader()
  for (const s of [source, new InvertedLuminanceSource(source)]) {
    try {
      return reader.decode(new BinaryBitmap(new HybridBinarizer(s))).getText()
    } catch {
      // NotFoundException / FormatException / ChecksumException：换下一次尝试
    }
  }
  return null
}

/**
 * 纯像素解码：成功返回码文本，识别失败返回 null。
 * 1) 透明像素先合成到白底（ZXing 的灰度转换同样只读 RGB、忽略 alpha）
 * 2) 原尺度解不出时按 1/2、1/4 缩小重试（对齐 Aegis QrCodeHelper 的多尺度重试；
 *    高版本二维码缩到常见展示尺寸（如 200px 整图）时原尺度可能定位失败）
 */
export function decodeQrPixels(p: ImagePixels): string | null {
  const base = flattenOnWhite(p)
  for (const factor of [1, 2, 4]) {
    if (factor > 1 && Math.min(base.width, base.height) < factor * 32) break
    const text = zxingText(factor === 1 ? base : shrinkPixels(base, factor))
    if (text !== null) return text
  }
  return null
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
