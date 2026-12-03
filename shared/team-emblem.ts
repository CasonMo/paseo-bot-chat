// Offline pixel emblems for teams. Unlike bot avatars (animals), a team mark is
// a crest: a geometric badge with one abstract symbol, so the two never read as
// the same kind of thing.

import { darkBackground, PALETTES, pick, rng, toRuns, type Palette, type PixelRun } from "./pixel";

export const EMBLEM_SIZE = 32;
export const EMBLEM_SHAPES = ["shield", "hex", "circle", "diamond"] as const;
export const EMBLEM_SYMBOLS = ["crown", "bolt", "leaf", "star", "wave", "mountain", "gem", "flame"] as const;
export type EmblemShape = (typeof EMBLEM_SHAPES)[number];
export type EmblemSymbol = (typeof EMBLEM_SYMBOLS)[number];

export interface TeamEmblem {
  background: string;
  rows: PixelRun[][];
  shape: EmblemShape;
  symbol: EmblemSymbol;
}

type Ink = "border" | "fill" | "shade" | "line" | "symbol" | "symbolLight";
type Grid = (Ink | null)[][];
type Point = [number, number];

function grid(): Grid {
  return Array.from({ length: EMBLEM_SIZE }, () => Array<Ink | null>(EMBLEM_SIZE).fill(null));
}

function set(g: Grid, x: number, y: number, ink: Ink): void {
  if (x >= 0 && x < EMBLEM_SIZE && y >= 0 && y < EMBLEM_SIZE) g[y]![x] = ink;
}

function rect(g: Grid, x: number, y: number, w: number, h: number, ink: Ink): void {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) set(g, xx, yy, ink);
}

function ellipse(g: Grid, cx: number, cy: number, rx: number, ry: number, fill: Ink, stroke?: Ink): void {
  for (let y = 0; y < EMBLEM_SIZE; y++) {
    for (let x = 0; x < EMBLEM_SIZE; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (d > 1) continue;
      const inner = ((x - cx) / Math.max(rx - 1, 0.5)) ** 2 + ((y - cy) / Math.max(ry - 1, 0.5)) ** 2 <= 1;
      set(g, x, y, stroke && !inner ? stroke : fill);
    }
  }
}

function polygon(g: Grid, points: readonly Point[], ink: Ink): void {
  const minX = Math.max(0, Math.floor(Math.min(...points.map(([x]) => x))));
  const maxX = Math.min(EMBLEM_SIZE - 1, Math.ceil(Math.max(...points.map(([x]) => x))));
  const minY = Math.max(0, Math.floor(Math.min(...points.map(([, y]) => y))));
  const maxY = Math.min(EMBLEM_SIZE - 1, Math.ceil(Math.max(...points.map(([, y]) => y))));
  const side = (p: Point, a: Point, b: Point) => (p[0] - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (p[1] - b[1]);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const p: Point = [x, y];
      let negative = false;
      let positive = false;
      for (let i = 0; i < points.length; i++) {
        const value = side(p, points[i]!, points[(i + 1) % points.length]!);
        if (value < 0) negative = true;
        if (value > 0) positive = true;
        if (negative && positive) break;
      }
      if (!(negative && positive)) set(g, x, y, ink);
    }
  }
}

function shrink(points: readonly Point[], factor: number): Point[] {
  return points.map(([x, y]) => [16 + (x - 16) * factor, 16 + (y - 16) * factor]);
}

function badge(g: Grid, shape: EmblemShape): void {
  if (shape === "circle") {
    ellipse(g, 16, 16, 12, 12, "fill", "border");
    ellipse(g, 16, 16, 10, 10, "line");
    return;
  }
  const points: Point[] =
    shape === "shield"
      ? [[7, 4], [25, 4], [25, 17], [22, 22], [16, 28], [10, 22], [7, 17]]
      : shape === "hex"
        ? [[9, 4], [23, 4], [28, 11], [28, 21], [23, 28], [9, 28], [4, 21], [4, 11]]
        : [[16, 2], [29, 16], [16, 30], [3, 16]];
  polygon(g, points, "border");
  polygon(g, shrink(points, 0.86), "fill");
  polygon(g, shrink(points, 0.68), "line");
}

function symbol(g: Grid, name: EmblemSymbol): void {
  const ink: Ink = "symbol";
  const light: Ink = "symbolLight";
  switch (name) {
    case "crown":
      rect(g, 11, 19, 10, 3, ink);
      rect(g, 11, 16, 2, 3, ink);
      rect(g, 15, 14, 2, 5, ink);
      rect(g, 19, 16, 2, 3, ink);
      set(g, 11, 15, light);
      set(g, 20, 15, light);
      break;
    case "bolt":
      polygon(g, [[18, 9], [11, 18], [15, 18], [13, 24], [21, 14], [17, 14]], ink);
      set(g, 17, 13, light);
      break;
    case "leaf":
      ellipse(g, 16, 16, 5, 7, ink);
      rect(g, 15, 22, 2, 4, ink);
      rect(g, 14, 13, 1, 5, light);
      break;
    case "star":
      polygon(g, [[16, 8], [19, 14], [26, 15], [21, 19], [22, 26], [16, 22], [10, 26], [11, 19], [6, 15], [13, 14]], ink);
      set(g, 15, 13, light);
      break;
    case "wave":
      for (let row = 0; row < 3; row++) {
        const y = 13 + row * 4;
        for (let x = 9; x <= 22; x++) set(g, x, y + (Math.floor(x / 3) % 2), x % 6 < 3 ? ink : light);
      }
      break;
    case "mountain":
      polygon(g, [[8, 23], [16, 9], [24, 23]], ink);
      polygon(g, [[13, 23], [18, 15], [22, 23]], light);
      break;
    case "gem":
      polygon(g, [[16, 8], [25, 16], [16, 24], [7, 16]], ink);
      polygon(g, [[16, 12], [20, 16], [16, 20], [12, 16]], light);
      break;
    case "flame":
      polygon(g, [[16, 7], [22, 16], [20, 23], [16, 25], [12, 23], [10, 16]], ink);
      polygon(g, [[16, 14], [19, 19], [16, 22], [13, 19]], light);
      break;
  }
}

/** A deterministic 32×32 team crest from a seed and an optional palette override. */
export function teamEmblem(seed: string, palette: number | null = null, options: { dark?: boolean } = {}): TeamEmblem {
  const next = rng(seed);
  const shape = pick(next, EMBLEM_SHAPES);
  const symbolName = pick(next, EMBLEM_SYMBOLS);
  const paletteIndex = palette ?? Math.floor(next() * PALETTES.length);
  const tone = PALETTES[((paletteIndex % PALETTES.length) + PALETTES.length) % PALETTES.length]! as Palette;
  const colors: Record<Ink, string> = {
    border: tone.outline,
    fill: tone.body,
    shade: tone.shade,
    line: tone.light,
    symbol: tone.outline,
    symbolLight: tone.highlight,
  };
  const g = grid();
  badge(g, shape);
  symbol(g, symbolName);
  return { background: options.dark ? darkBackground(tone) : tone.background, rows: toRuns(g.map((row) => row.map((ink) => (ink ? colors[ink] : null)))), shape, symbol: symbolName };
}
