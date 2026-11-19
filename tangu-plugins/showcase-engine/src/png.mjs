import { crc32, inflateSync } from 'node:zlib';

// Validate the complete non-interlaced, 8-bit RGB(A) format produced by the
// desktop canvas. Every scanline is inflated and checked; no dimensions or
// compression ratio supplied by the file decide the allocation ceiling.
export function verifyCanvasPng(bytes, width, height) {
  const valid = (condition) => { if (!condition) throw new Error('Invalid canvas PNG'); };
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : 0;
  valid(bytes[24] === 8 && channels && bytes[26] === 0 && bytes[27] === 0 && bytes[28] === 0);
  const parts = [];
  let ended = false, dataEnded = false, offset = 8;
  while (offset + 12 <= bytes.length) {
    const n = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const next = offset + 12 + n;
    valid(next <= bytes.length && /^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(type));
    valid(crc32(bytes.subarray(offset + 4, next - 4)) === bytes.readUInt32BE(next - 4));
    if (offset === 8) valid(type === 'IHDR' && n === 13);
    else if (type === 'IDAT') {
      valid(!dataEnded);
      parts.push(bytes.subarray(offset + 8, next - 4));
      valid(parts.length <= 8192);
    } else if (type === 'IEND') {
      valid(parts.length && n === 0 && next === bytes.length);
      ended = true;
      break;
    } else {
      // Canvas has no palette or other critical chunks after IHDR.
      valid(/^[a-z]/u.test(type));
      if (parts.length) dataEnded = true;
    }
    offset = next;
  }
  valid(ended);
  const packed = Buffer.concat(parts);
  const stride = width * channels + 1;
  const expected = stride * height;
  const decoded = inflateSync(packed, { maxOutputLength: expected, info: true });
  valid(decoded.buffer.length === expected && decoded.engine.bytesWritten === packed.length);
  for (let y = 0; y < height; y++) valid(decoded.buffer[y * stride] <= 4);
}