/** A small, valid PNG without compression, so a simulated image is a real file. */
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
const crc = bytes => (bytes.reduce((sum, byte) => TABLE[(sum ^ byte) & 255] ^ (sum >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0
const adler = bytes => {
  let [a, b] = [1, 0]
  for (const byte of bytes) { a = (a + byte) % 65521; b = (b + a) % 65521 }
  return ((b << 16) | a) >>> 0
}
const word = value => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]

function chunk(type, data) {
  const body = Uint8Array.from([...new TextEncoder().encode(type), ...data])
  return [...word(data.length), ...body, ...word(crc(body))]
}

/** `pixel(x, y)` gives [red, green, blue]. Sides of up to 100 pixels fit the one stored block. */
export function png(width, height, pixel) {
  const raw = []
  for (let y = 0; y < height; y++) {
    raw.push(0)
    for (let x = 0; x < width; x++) raw.push(...pixel(x, y))
  }
  if (raw.length > 0xffff) throw new RangeError('That image is too large for this encoder')
  const size = [raw.length & 255, raw.length >> 8]
  const data = [0x78, 0x01, 1, ...size, ...size.map(byte => byte ^ 255), ...raw, ...word(adler(raw))]
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...word(width), ...word(height), 8, 2, 0, 0, 0]), ...chunk('IDAT', data), ...chunk('IEND', []),
  ])
}
