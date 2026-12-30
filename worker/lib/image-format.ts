export const imageByteLimit = 5 * 1024 * 1024;
export const imageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

// Check the container and declared type without rendering user content.
// Never use the filename or trust an R2 metadata header as a decoder.
export function verifyImage(bytes: Uint8Array, type: string): boolean {
  const n = bytes.byteLength;
  if (n < 12 || n > imageByteLimit) return false;
  const data = new DataView(bytes.buffer, bytes.byteOffset, n);
  const tag = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) if (bytes[at + i] !== value.charCodeAt(i)) return false;
    return true;
  };
  if (type === 'image/png') {
    if (n < 57 || !tag(0, '\x89PNG\r\n\x1a\n') || data.getUint32(8) !== 13 ||
        !tag(12, 'IHDR') || !data.getUint32(16) || !data.getUint32(20)) return false;
    let pixels = false;
    for (let i = 33; i + 12 <= n;) {
      const length = data.getUint32(i);
      if (tag(i + 4, 'IEND')) return pixels && !length && i + 12 === n;
      if (tag(i + 4, 'IDAT') && length) pixels = true;
      i += 12 + length;
    }
    return false;
  }
  if (type === 'image/gif') {
    if (n < 27 || !(tag(0, 'GIF87a') || tag(0, 'GIF89a')) ||
        !data.getUint16(6, true) || !data.getUint16(8, true)) return false;
    const colors = (flags: number) => flags & 128 ? 6 << (flags & 7) : 0;
    let frame = false;
    let i = 13 + colors(bytes[10]);
    while (i < n) {
      const block = bytes[i++];
      if (block === 0x3b) return frame && i === n;
      if (block === 0x21) i++;
      else if (block === 0x2c && i + 10 < n) {
        if (!data.getUint16(i + 4, true) || !data.getUint16(i + 6, true)) return false;
        i += 10 + colors(bytes[i + 8]);
        if (!bytes[i]) return false;
        frame = true;
      } else return false;
      while (i < n && bytes[i]) i += 1 + bytes[i];
      i++;
    }
    return false;
  }
  if (type === 'image/webp') {
    if (!tag(0, 'RIFF') || !tag(8, 'WEBP') || data.getUint32(4, true) !== n - 8) return false;
    let pixels = false;
    let i = 12;
    while (i + 8 <= n) {
      const size = data.getUint32(i + 4, true);
      if ((tag(i, 'VP8 ') && size >= 10 && tag(i + 11, '\x9d\x01\x2a')) ||
          (tag(i, 'VP8L') && size >= 5 && bytes[i + 8] === 0x2f) ||
          (tag(i, 'ANMF') && size >= 24 && (tag(i + 24, 'VP8') || tag(i + 24, 'ALPH')))) pixels = true;
      i += 8 + size + (size & 1);
    }
    return pixels && i === n;
  }
  if (type !== 'image/jpeg' || !tag(0, '\xff\xd8') || !tag(n - 2, '\xff\xd9')) return false;
  let frame = false;
  for (let i = 2; i + 4 <= n - 2;) {
    if (bytes[i++] !== 0xff) return false;
    while (bytes[i] === 0xff) i++;
    if (i + 3 > n - 2) return false;
    const marker = bytes[i++];
    const size = data.getUint16(i);
    if (size < 2 || i + size > n - 2) return false;
    if (marker === 0xda) return frame && size >= 6 && i + size < n - 2;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
      if (size < 8 || !data.getUint16(i + 3) || !data.getUint16(i + 5)) return false;
      frame = true;
    }
    i += size;
  }
  return false;
}
