/**
 * Real, tiny image files for avatar tests (made with sips and cwebp), plus
 * builders for well-framed variants. Every fixture is a complete file that
 * lib/avatars/image-check accepts.
 */

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(value, "base64"));

export const concat = (...parts: readonly ArrayLike<number>[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const text = (value: string) => new TextEncoder().encode(value);
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u32le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const u24le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];

/** 1x1 RGBA PNG (70 bytes). */
export const PNG = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==");

/** 2x2 baseline JPEG with an Exif APP1 (719 bytes). */
export const JPEG = fromBase64(
  "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAqADAAQAAAABAAAAAgAAAAD/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD4vooor+Uz/fw//9k=",
);

/** 2x2 lossy WebP, simple format (VP8, 68 bytes). */
export const WEBP = fromBase64("UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=");

/** 2x2 lossless WebP, simple format (VP8L, 36 bytes). */
export const WEBP_LOSSLESS = fromBase64("UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ/Y/+ByKi/wEA");

/** A RIFF/WEBP file from its chunks (each already framed). */
export function riffWebp(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = concat(text("WEBP"), ...chunks);
  return concat(text("RIFF"), u32le(body.length), body);
}

/** A WebP chunk: fourcc, little-endian size, data and the pad byte for odd sizes. */
export function webpChunk(fourcc: string, data: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  return concat(text(fourcc), u32le(data.length), data, data.length % 2 === 1 ? [0] : []);
}

/** The VP8 chunk of WEBP (header + data). */
export const WEBP_VP8_CHUNK = WEBP.slice(12);

/** An extended-format (VP8X) WebP around the 2x2 VP8 bitstream. */
export function webpExtended({ width = 2, height = 2 }: { width?: number; height?: number } = {}): Uint8Array<ArrayBuffer> {
  const vp8x = webpChunk("VP8X", [0, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)]);
  return riffWebp(vp8x, WEBP_VP8_CHUNK);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** A PNG chunk with a correct CRC. */
export function pngChunk(type: string, data: ArrayLike<number> = []): Uint8Array<ArrayBuffer> {
  const typeAndData = concat(text(type), data);
  return concat(u32be(data.length), typeAndData, u32be(crc32(typeAndData)));
}

const PNG_SIGNATURE = PNG.slice(0, 8);
/** The 1x1 PNG's IDAT chunk (13 bytes of zlib data). */
export const PNG_IDAT = PNG.slice(33, 58);

/** A PNG with the given IHDR fields around the 1x1 image data. */
export function pngWith({
  width = 1,
  height = 1,
  depth = 8,
  colourType = 6,
  extra = [],
  idat = [PNG_IDAT],
}: {
  width?: number;
  height?: number;
  depth?: number;
  colourType?: number;
  extra?: readonly Uint8Array[];
  idat?: readonly Uint8Array[];
} = {}) {
  const ihdr = pngChunk("IHDR", [...u32be(width), ...u32be(height), depth, colourType, 0, 0, 0]);
  return concat(PNG_SIGNATURE, ihdr, ...extra, ...idat, pngChunk("IEND"));
}

/** The 2x2 JPEG grown to exactly `size` bytes with COM (comment) segments after SOI. */
export function jpegOfSize(size: number): Uint8Array<ArrayBuffer> {
  const segments: Uint8Array[] = [];
  let remaining = size - JPEG.length;
  while (remaining > 0) {
    // A COM segment is FF FE + 2-byte length + (length - 2) data bytes: 4..65537 bytes.
    let total = Math.min(remaining, 65537);
    if (remaining - total > 0 && remaining - total < 4) total -= 4;
    const length = total - 2;
    segments.push(concat([0xff, 0xfe, length >>> 8, length & 0xff], new Uint8Array(length - 2)));
    remaining -= total;
  }
  return concat(JPEG.slice(0, 2), ...segments, JPEG.slice(2));
}
