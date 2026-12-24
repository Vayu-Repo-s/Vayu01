import "server-only";
import type { AvatarContentType } from "@/lib/avatars/avatars";
import type { AvatarExtension } from "@/lib/validation/avatar";

/**
 * Structural checks for uploaded avatars. A file passes only when its whole
 * container is well formed, not just its magic bytes:
 *   PNG   signature, IHDR first (valid dimensions, depth and colour type),
 *         every chunk framed in bounds with a correct CRC, IDAT data that
 *         starts with a zlib header and holds at least 6 bytes in all, IEND
 *         last and at the very end of the file.
 *   JPEG  SOI, length-framed segments, one SOF with valid dimensions before
 *         the first SOS, entropy-coded data scanned to the next marker, and
 *         EOI as the last two bytes.
 *   WebP  RIFF size equal to the file size, chunks framed in bounds, and a
 *         VP8 / VP8L bitstream header (alone, or after a VP8X header with the
 *         same canvas size). Animated WebP (ANMF) is refused.
 * Signature-only, truncated or padded files fail. Nothing is decoded, so a
 * well-framed file with a corrupt bitstream can still pass; the browser then
 * shows a broken image, never anything else (the read route sends nosniff and
 * a sandbox CSP).
 */

export type AvatarImage = {
  kind: AvatarExtension;
  contentType: AvatarContentType;
  width: number;
  height: number;
};

/** Largest accepted width or height, in pixels. */
export const MAX_AVATAR_DIMENSION = 8192;

type Size = { width: number; height: number };

const validSize = (width: number, height: number): Size | null =>
  width >= 1 && height >= 1 && width <= MAX_AVATAR_DIMENSION && height <= MAX_AVATAR_DIMENSION ? { width, height } : null;

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32le = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + ((b[i + 3] << 24) >>> 0);
const ascii = (b: Uint8Array, start: number, length: number) => String.fromCharCode(...b.subarray(start, start + length));

// ---------------------------------------------------------------------------- PNG

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16], // greyscale
  2: [8, 16], // truecolour
  3: [1, 2, 4, 8], // indexed
  4: [8, 16], // greyscale + alpha
  6: [8, 16], // truecolour + alpha
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function hasPngSignature(b: Uint8Array): boolean {
  return b.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => b[index] === byte);
}

/** A zlib stream header (RFC 1950): CM = 8 (deflate) and (CMF*256 + FLG) % 31 = 0. */
function isZlibHeader(cmf: number, flg: number): boolean {
  return (cmf & 0x0f) === 8 && (cmf * 256 + flg) % 31 === 0;
}

function checkPng(b: Uint8Array): Size | null {
  let offset = PNG_SIGNATURE.length;
  let size: Size | null = null;
  let dataBytes = 0; // total IDAT payload
  const header: number[] = []; // the first two bytes of the joined IDAT data
  while (offset + 12 <= b.length) {
    const length = u32be(b, offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (length > 0x7fffffff || dataEnd + 4 > b.length) return null;
    const type = ascii(b, offset + 4, 4);
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    if (crc32(b.subarray(offset + 4, dataEnd)) !== u32be(b, dataEnd)) return null;

    if (size === null) {
      if (type !== "IHDR" || length !== 13) return null;
      const depth = b[dataStart + 8];
      const colourType = b[dataStart + 9];
      const depths = PNG_DEPTHS[colourType];
      if (depths === undefined || !depths.includes(depth)) return null;
      if (b[dataStart + 10] !== 0 || b[dataStart + 11] !== 0 || b[dataStart + 12] > 1) return null;
      size = validSize(u32be(b, dataStart), u32be(b, dataStart + 4));
      if (size === null) return null;
    } else if (type === "IHDR") {
      return null;
    } else if (type === "IDAT") {
      // The joined IDAT data starts with the zlib header (deflate, 31-checked),
      // which an encoder may split across chunks.
      for (let i = dataStart; i < dataEnd && header.length < 2; i++) {
        header.push(b[i]);
        if (header.length === 2 && !isZlibHeader(header[0], header[1])) return null;
      }
      dataBytes += length;
    } else if (type === "IEND") {
      // Header (2) + Adler-32 (4) is the least a zlib stream can be.
      return length === 0 && dataBytes >= 6 && dataEnd + 4 === b.length ? size : null;
    }
    offset = dataEnd + 4;
  }
  return null; // ran out of bytes before IEND
}

// ---------------------------------------------------------------------------- JPEG

const isStartOfFrame = (marker: number) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
const isRestart = (marker: number) => marker >= 0xd0 && marker <= 0xd7;

function hasJpegSignature(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

function checkJpeg(b: Uint8Array): Size | null {
  let offset = 2;
  let size: Size | null = null;
  let sawScan = false;
  while (offset < b.length) {
    if (b[offset] !== 0xff) return null;
    while (offset < b.length && b[offset] === 0xff) offset++; // fill bytes
    if (offset >= b.length) return null;
    const marker = b[offset];
    offset++;

    if (marker === 0xd9) return size !== null && sawScan && offset === b.length ? size : null; // EOI
    if (marker === 0x00 || marker === 0xd8) return null;
    if (isRestart(marker) || marker === 0x01) continue; // no length

    if (offset + 2 > b.length) return null;
    const length = u16be(b, offset);
    if (length < 2 || offset + length > b.length) return null;

    if (isStartOfFrame(marker)) {
      if (size !== null || length < 8) return null;
      const components = b[offset + 7];
      if (components < 1 || length !== 8 + 3 * components) return null;
      size = validSize(u16be(b, offset + 5), u16be(b, offset + 3));
      if (size === null) return null;
    }
    offset += length;

    if (marker === 0xda) {
      // SOS: entropy-coded data runs to the next real marker.
      if (size === null) return null;
      sawScan = true;
      for (;;) {
        if (offset + 1 >= b.length) return null; // truncated scan
        if (b[offset] !== 0xff) {
          offset++;
          continue;
        }
        const next = b[offset + 1];
        if (next === 0x00 || isRestart(next)) offset += 2; // stuffed byte or restart
        else if (next === 0xff) offset++; // fill before a marker
        else break;
      }
    }
  }
  return null; // no EOI
}

// ---------------------------------------------------------------------------- WebP

function hasWebpSignature(b: Uint8Array): boolean {
  return b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP";
}

/** A lossy key frame header: frame tag, start code, 14-bit dimensions. */
function vp8Size(b: Uint8Array, start: number, length: number): Size | null {
  if (length < 10) return null;
  const tag = u24le(b, start);
  const keyFrame = (tag & 1) === 0;
  const firstPartition = tag >>> 5;
  if (!keyFrame || firstPartition > length - 10) return null;
  if (b[start + 3] !== 0x9d || b[start + 4] !== 0x01 || b[start + 5] !== 0x2a) return null;
  return validSize(u16le(b, start + 6) & 0x3fff, u16le(b, start + 8) & 0x3fff);
}

/** A lossless header: signature 0x2f, 14-bit dimensions minus one, version 0. */
function vp8lSize(b: Uint8Array, start: number, length: number): Size | null {
  if (length < 5 || b[start] !== 0x2f) return null;
  const bits = u32le(b, start + 1);
  if (bits >>> 29 !== 0) return null;
  return validSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
}

function checkWebp(b: Uint8Array): Size | null {
  if (u32le(b, 4) + 8 !== b.length) return null;
  let offset = 12;
  let canvas: Size | null = null; // from VP8X
  let size: Size | null = null; // from the bitstream
  let first = true;
  while (offset < b.length) {
    if (offset + 8 > b.length) return null;
    const fourcc = ascii(b, offset, 4);
    const length = u32le(b, offset + 4);
    const dataStart = offset + 8;
    const next = dataStart + length + (length & 1);
    if (next > b.length) return null;

    if (fourcc === "VP8 " || fourcc === "VP8L") {
      if (size !== null || (!first && canvas === null)) return null;
      size = fourcc === "VP8 " ? vp8Size(b, dataStart, length) : vp8lSize(b, dataStart, length);
      if (size === null) return null;
      if (canvas !== null && (canvas.width !== size.width || canvas.height !== size.height)) return null;
    } else if (fourcc === "VP8X") {
      if (!first || length < 10) return null;
      canvas = validSize(u24le(b, dataStart + 4) + 1, u24le(b, dataStart + 7) + 1);
      if (canvas === null) return null;
    } else if (first || fourcc === "ANMF") {
      return null; // must start with a bitstream or VP8X; no animation
    }
    first = false;
    offset = next;
  }
  return size;
}

// ---------------------------------------------------------------------------- entry point

/**
 * The avatar's type and size from its bytes, or null unless it is a complete,
 * well-formed PNG, JPEG or WebP. The client's file name and Content-Type are
 * never consulted, so SVG, HTML and anything else is null.
 */
export function checkAvatarImage(bytes: Uint8Array): AvatarImage | null {
  if (hasPngSignature(bytes)) {
    const size = checkPng(bytes);
    return size === null ? null : { kind: "png", contentType: "image/png", ...size };
  }
  if (hasJpegSignature(bytes)) {
    const size = checkJpeg(bytes);
    return size === null ? null : { kind: "jpg", contentType: "image/jpeg", ...size };
  }
  if (hasWebpSignature(bytes)) {
    const size = checkWebp(bytes);
    return size === null ? null : { kind: "webp", contentType: "image/webp", ...size };
  }
  return null;
}
