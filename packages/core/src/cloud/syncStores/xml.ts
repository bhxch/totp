// packages/core/src/cloud/syncStores/xml.ts
// 共享 XML 文本解码（WebDAV href / S3 ListObjectsV2 Key 与 NextContinuationToken）：
// CDATA 段原样保留，其余部分解码命名与数字字符引用。
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/g, (_m, ref: string) => {
    if (ref[0] === '#') {
      const isHex = ref.charAt(1).toLowerCase() === 'x'
      const code = Number.parseInt(ref.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m
    }
    return XML_ENTITIES[ref]!
  })
}

export function decodeXmlText(raw: string): string {
  let out = ''
  let last = 0
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g
  for (const match of raw.matchAll(cdataRe)) {
    const index = match.index!
    out += decodeXmlEntities(raw.slice(last, index)) + match[1]!
    last = index + match[0].length
  }
  return out + decodeXmlEntities(raw.slice(last))
}
