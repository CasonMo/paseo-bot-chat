import { inflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { ROBOT_ART } from "../client/robot-art";

// Our 8-bit indexed PNGs use unfiltered rows. Read their palette transparency
// directly so this test does not require an image library or a browser.
function portraitAlpha(png: Buffer, size: number): Uint8Array {
  expect([...png.subarray(24, 26)]).toEqual([8, 3]);
  const compressed: Buffer[] = [];
  let transparency: Buffer | undefined;
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const chunk = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") compressed.push(chunk);
    if (type === "tRNS") transparency = chunk;
    offset += length + 12;
  }
  if (!transparency) throw new Error("Missing PNG transparency");
  const rows = inflateSync(Buffer.concat(compressed));
  const alpha = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    const start = y * (size + 1);
    if (rows[start] !== 0) throw new Error("Expected unfiltered PNG rows");
    for (let x = 0; x < size; x++) {
      alpha[y * size + x] = transparency[rows[start + 1 + x]!] ?? 255;
    }
  }
  return alpha;
}

it("leaves clear space around each robot while filling the avatar slot", () => {
  const size: number = ROBOT_ART.tileSize;
  for (const [index, uri] of ROBOT_ART.images.entries()) {
    const alpha = portraitAlpha(Buffer.from(uri.split(",")[1]!, "base64"), size);
    const label = "portrait " + index;
    const center = size / 2;
    expect(alpha[center * size + center], label).toBe(255);
    let clear = 0;
    let left = size, right = 0, top = size, bottom = 0;
    for (let i = 0; i < alpha.length; i++) {
      if (alpha[i] === 0) clear++;
      if (alpha[i]! <= 128) continue;
      const x = i % size;
      const y = Math.floor(i / size);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    // A solid disk would leave only about 21% of the square transparent.
    expect(clear / alpha.length, label).toBeGreaterThan(0.30);
    expect(Math.min(left, top, size - 1 - right, size - 1 - bottom), label).toBeGreaterThan(0);
    expect(Math.max(right - left + 1, bottom - top + 1) / size, label).toBeGreaterThan(0.92);
    for (const corner of [0, size - 1, size * (size - 1), alpha.length - 1]) {
      expect(alpha[corner], label).toBe(0);
    }
  }
});
