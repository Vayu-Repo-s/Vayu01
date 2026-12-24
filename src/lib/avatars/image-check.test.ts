import { describe, expect, it } from "vitest";
import {
  JPEG,
  PNG,
  PNG_IDAT,
  WEBP,
  WEBP_LOSSLESS,
  WEBP_VP8_CHUNK,
  concat,
  jpegOfSize,
  pngChunk,
  pngWith,
  riffWebp,
  webpChunk,
  webpExtended,
} from "@/test/avatar-images";
import { MAX_AVATAR_DIMENSION, checkAvatarImage } from "./image-check";

const flip = (bytes: Uint8Array, index: number) => {
  const copy = bytes.slice();
  copy[index] ^= 0xff;
  return copy;
};

describe("checkAvatarImage accepts complete images", () => {
  it.each([
    ["PNG", PNG, { kind: "png", contentType: "image/png", width: 1, height: 1 }],
    ["JPEG", JPEG, { kind: "jpg", contentType: "image/jpeg", width: 2, height: 2 }],
    ["lossy WebP", WEBP, { kind: "webp", contentType: "image/webp", width: 2, height: 2 }],
    ["lossless WebP", WEBP_LOSSLESS, { kind: "webp", contentType: "image/webp", width: 2, height: 2 }],
    ["extended (VP8X) WebP", webpExtended(), { kind: "webp", contentType: "image/webp", width: 2, height: 2 }],
    ["a 2 MB JPEG padded with comments", jpegOfSize(2 * 1024 * 1024), { kind: "jpg", width: 2, height: 2 }],
    ["a PNG whose zlib header is split over IDATs", pngWith({ idat: [pngChunk("IDAT", PNG_IDAT.slice(8, 9)), pngChunk("IDAT", PNG_IDAT.slice(9, 21))] }), { kind: "png" }],
    ["a PNG whose image data is split over IDATs", pngWith({ idat: [pngChunk("IDAT"), pngChunk("IDAT", PNG_IDAT.slice(8, 14)), pngChunk("IDAT", PNG_IDAT.slice(14, 21))] }), { kind: "png" }],
    ["a PNG with an ancillary chunk", pngWith({ extra: [pngChunk("tEXt", [0x61, 0, 0x62])] }), { kind: "png" }],
    [
      "a PNG at the size limit",
      pngWith({ width: MAX_AVATAR_DIMENSION, height: MAX_AVATAR_DIMENSION }),
      { width: MAX_AVATAR_DIMENSION, height: MAX_AVATAR_DIMENSION },
    ],
  ])("%s", (_label, bytes, expected) => {
    expect(checkAvatarImage(bytes)).toMatchObject(expected);
  });
});

describe("checkAvatarImage refuses PNGs that are not whole", () => {
  it.each([
    ["the signature only", PNG.slice(0, 8)],
    ["a truncated signature", PNG.slice(0, 7)],
    ["signature + IHDR only", PNG.slice(0, 33)],
    ["no IEND (cut before it)", PNG.slice(0, 58)],
    ["one byte short", PNG.slice(0, -1)],
    ["trailing bytes after IEND", concat(PNG, [0])],
    ["a bad IHDR CRC", flip(PNG, 30)],
    ["a bad IDAT CRC", flip(PNG, 55)],
    ["a chunk length past the end", flip(PNG, 33)],
    ["no IDAT", concat(PNG.slice(0, 33), pngChunk("IEND"))],
    ["a second IHDR", pngWith({ extra: [PNG.slice(8, 33)] })],
    ["IEND with data", concat(PNG.slice(0, 58), pngChunk("IEND", [0]))],
    ["zero width", pngWith({ width: 0 })],
    ["zero height", pngWith({ height: 0 })],
    ["too wide", pngWith({ width: MAX_AVATAR_DIMENSION + 1 })],
    ["a bad bit depth", pngWith({ depth: 3 })],
    ["a bad colour type", pngWith({ colourType: 5 })],
    ["a 1x1 PNG with an empty IDAT", pngWith({ idat: [pngChunk("IDAT")] })],
    ["only empty IDATs", pngWith({ idat: [pngChunk("IDAT"), pngChunk("IDAT")] })],
    ["IDAT data without a zlib header", pngWith({ idat: [pngChunk("IDAT", [0, 0, 0, 0, 0, 0, 0, 0])] })],
    ["a zlib header with a bad check", pngWith({ idat: [pngChunk("IDAT", [0x78, 0x00, 0, 0, 0, 0])] })],
    ["a zlib header that is not deflate", pngWith({ idat: [pngChunk("IDAT", [0x79, 0x18, 0, 0, 0, 0])] })],
    ["a bad zlib header split across IDATs", pngWith({ idat: [pngChunk("IDAT", [0x78]), pngChunk("IDAT", [0x00, 0, 0, 0, 0])] })],
    ["a zlib header with no room for Adler-32", pngWith({ idat: [pngChunk("IDAT", [0x78, 0x9c, 0, 0, 0])] })],
    ["a non-letter chunk type", pngWith({ extra: [pngChunk("t3Xt", [1])] })],
  ])("%s", (_label, bytes) => {
    expect(checkAvatarImage(bytes)).toBeNull();
  });
});

describe("checkAvatarImage refuses JPEGs that are not whole", () => {
  it.each([
    ["the signature only", JPEG.slice(0, 3)],
    ["SOI + EOI", new Uint8Array([0xff, 0xd8, 0xff, 0xd9])],
    ["headers without a scan", concat(JPEG.slice(0, 2), [0xff, 0xd9])],
    ["cut inside the headers", JPEG.slice(0, 200)],
    ["cut inside the scan (no EOI)", JPEG.slice(0, -2)],
    ["one byte short", JPEG.slice(0, -1)],
    ["trailing bytes after EOI", concat(JPEG, [0])],
    ["a segment length past the end", concat(JPEG.slice(0, 2), [0xff, 0xe0, 0xff, 0xff, 0])],
    ["a segment length below 2", concat(JPEG.slice(0, 2), [0xff, 0xe0, 0, 1], JPEG.slice(2))],
    ["junk between segments", concat(JPEG.slice(0, 2), [0x00], JPEG.slice(2))],
    // The SOF0 segment of the fixture starts at 0x62 (FF C0 00 11 08 <h> <h> <w> <w>).
    ["zero height in SOF", (() => { const b = JPEG.slice(); b[0x62 + 5] = 0; b[0x62 + 6] = 0; return b; })()],
    ["zero width in SOF", (() => { const b = JPEG.slice(); b[0x62 + 7] = 0; b[0x62 + 8] = 0; return b; })()],
  ])("%s", (_label, bytes) => {
    expect(checkAvatarImage(bytes)).toBeNull();
  });

  it("finds the SOF where the fixture says", () => {
    expect([...JPEG.slice(0x62, 0x64)]).toEqual([0xff, 0xc0]);
  });
});

describe("checkAvatarImage refuses WebPs that are not whole", () => {
  it.each([
    ["the signature only", WEBP.slice(0, 12)],
    ["RIFF/WEBP + VP8 fourcc only", WEBP.slice(0, 16)],
    ["one byte short", WEBP.slice(0, -1)],
    ["trailing bytes past the RIFF size", concat(WEBP, [0, 0])],
    ["a RIFF size larger than the file", (() => { const b = WEBP.slice(); b[4] += 2; return b; })()],
    ["a chunk size past the end", (() => { const b = WEBP.slice(); b[16] += 2; return b; })()],
    ["a VP8 header without its start code", riffWebp(webpChunk("VP8 ", new Uint8Array(10)))],
    ["a short VP8L header", riffWebp(webpChunk("VP8L", [0x2f, 0, 0]))],
    ["a VP8L with a bad signature", riffWebp(webpChunk("VP8L", [0x2e, 0, 0, 0, 0]))],
    ["a VP8L with a non-zero version", riffWebp(webpChunk("VP8L", [0x2f, 0, 0, 0, 0x20]))],
    ["VP8X with no bitstream", riffWebp(webpChunk("VP8X", new Uint8Array(10)))],
    ["VP8X with a different canvas size", webpExtended({ width: 3 })],
    ["an unknown first chunk", riffWebp(webpChunk("JUNK", [1, 2]), WEBP_VP8_CHUNK)],
    ["two bitstreams", riffWebp(WEBP_VP8_CHUNK, WEBP_VP8_CHUNK)],
    ["an animation frame", riffWebp(webpChunk("VP8X", [2, 0, 0, 0, 1, 0, 0, 1, 0, 0]), webpChunk("ANMF", new Uint8Array(16)))],
    ["a RIFF that is not WebP", concat(new TextEncoder().encode("RIFF"), [4, 0, 0, 0], new TextEncoder().encode("WAVE"))],
  ])("%s", (_label, bytes) => {
    expect(checkAvatarImage(bytes)).toBeNull();
  });
});

describe("checkAvatarImage refuses other files", () => {
  it.each([
    ["SVG", new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["HTML", new TextEncoder().encode("<!doctype html><script>alert(1)</script>")],
    ["GIF", new TextEncoder().encode("GIF89a\u0001\u0000\u0001\u0000")],
    ["empty", new Uint8Array()],
  ])("%s", (_label, bytes) => {
    expect(checkAvatarImage(bytes)).toBeNull();
  });
});
