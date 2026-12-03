// Offline pixel-animal avatars. A seed is the only stored value; the species,
// face, accessory and colours are derived here so every client draws the same
// bot and team mark.

import { darkBackground, PALETTES, pick, rng, toRuns, type PixelRun } from "./pixel";

export const ANIMAL_SPRITE_SIZE = 32;
/** Drawings are authored on a 24-unit grid and scaled up for the detailed sprite. */
const BASE_SIZE = 24;
const SCALE = ANIMAL_SPRITE_SIZE / BASE_SIZE;
/** Zoom the 24-unit drawing up inside the 32-pixel tile so the animal fills its frame. */
const ZOOM = 1;
const CENTER = ANIMAL_SPRITE_SIZE / 2;

function zoom(value: number): number {
  return (value - CENTER) * ZOOM + CENTER;
}

export const ANIMAL_SPECIES = ["cat", "dog", "fox", "rabbit", "panda", "bear", "frog", "owl", "penguin", "hamster", "deer", "raccoon"] as const;
export type AnimalSpecies = (typeof ANIMAL_SPECIES)[number];

export interface AnimalAvatar {
  background: string;
  rows: PixelRun[][];
  species: AnimalSpecies;
}

type Ink = "outline" | "fur" | "shade" | "light" | "belly" | "inner" | "eye" | "white" | "accent" | "blush";
type Grid = (Ink | null)[][];

interface Fur {
  outline: string;
  fur: string;
  shade: string;
  light: string;
  belly: string;
  inner: string;
}

interface SpeciesDef {
  id: AnimalSpecies;
  fur: Fur;
  head: { cx: number; cy: number; rx: number; ry: number };
  ears: "cat" | "dog" | "fox" | "rabbit" | "round" | "frog" | "owl" | "none" | "hamster" | "deer" | "raccoon";
  marking: "none" | "panda" | "raccoon" | "owl" | "penguin" | "frog" | "deer" | "dog" | "cat" | "fox" | "rabbit" | "hamster" | "bear";
}

const SPECIES: readonly SpeciesDef[] = [
  { id: "cat", fur: { outline: "#3b2a24", fur: "#f0a35e", shade: "#d97f3f", light: "#ffd1a1", belly: "#fff0df", inner: "#f7b7c8" }, head: { cx: 12, cy: 13, rx: 8, ry: 7 }, ears: "cat", marking: "cat" },
  { id: "dog", fur: { outline: "#3a2b24", fur: "#c98d5a", shade: "#a96c3c", light: "#e8bd91", belly: "#f6e3cd", inner: "#e7a5a5" }, head: { cx: 12, cy: 13, rx: 8, ry: 7.5 }, ears: "dog", marking: "dog" },
  { id: "fox", fur: { outline: "#3a241c", fur: "#e97a3a", shade: "#c85a24", light: "#ffb27a", belly: "#fff4e8", inner: "#f6c7b0" }, head: { cx: 12, cy: 13, rx: 8, ry: 7 }, ears: "fox", marking: "fox" },
  { id: "rabbit", fur: { outline: "#3c3238", fur: "#f4ece6", shade: "#d8cbc3", light: "#fffdfb", belly: "#ffffff", inner: "#f6bccb" }, head: { cx: 12, cy: 14, rx: 8, ry: 7 }, ears: "rabbit", marking: "rabbit" },
  { id: "panda", fur: { outline: "#23252a", fur: "#f5f3ef", shade: "#dedad3", light: "#ffffff", belly: "#ffffff", inner: "#2b2d33" }, head: { cx: 12, cy: 13, rx: 8.5, ry: 7.5 }, ears: "round", marking: "panda" },
  { id: "bear", fur: { outline: "#33251d", fur: "#b98255", shade: "#96623c", light: "#d9a878", belly: "#f0d8bd", inner: "#c99a74" }, head: { cx: 12, cy: 13, rx: 8.5, ry: 7.5 }, ears: "round", marking: "bear" },
  { id: "frog", fur: { outline: "#1f3a25", fur: "#7cc96a", shade: "#55a84a", light: "#b6ef9d", belly: "#e3ffd2", inner: "#e88f9f" }, head: { cx: 12, cy: 14, rx: 9, ry: 6 }, ears: "frog", marking: "frog" },
  { id: "owl", fur: { outline: "#2e251f", fur: "#b58a5a", shade: "#8f6840", light: "#dbb98a", belly: "#f2e2c6", inner: "#d9a86a" }, head: { cx: 12, cy: 13, rx: 8, ry: 8 }, ears: "owl", marking: "owl" },
  { id: "penguin", fur: { outline: "#1c2430", fur: "#2f3d52", shade: "#202b3b", light: "#4b5d77", belly: "#f5f1e8", inner: "#f2a24a" }, head: { cx: 12, cy: 13, rx: 7, ry: 8 }, ears: "none", marking: "penguin" },
  { id: "hamster", fur: { outline: "#3b2c1e", fur: "#e3b36a", shade: "#c48f4a", light: "#f7d59b", belly: "#fff1d8", inner: "#e7a6a6" }, head: { cx: 12, cy: 14, rx: 8.5, ry: 6.5 }, ears: "hamster", marking: "hamster" },
  { id: "deer", fur: { outline: "#3a2b20", fur: "#c99a6b", shade: "#a2764c", light: "#e6c39a", belly: "#f9e8d2", inner: "#d9b08a" }, head: { cx: 12, cy: 14, rx: 7.5, ry: 7 }, ears: "deer", marking: "deer" },
  { id: "raccoon", fur: { outline: "#26292e", fur: "#9aa3ad", shade: "#747e88", light: "#c6cdd5", belly: "#eef1f4", inner: "#343941" }, head: { cx: 12, cy: 13, rx: 8, ry: 7 }, ears: "raccoon", marking: "raccoon" },
];

const EYES = ["round", "wide", "sleepy", "sparkle", "dot"] as const;
const MOUTHS = ["smile", "tiny", "open", "cat"] as const;
const ACCESSORIES = ["scarf", "bow", "leaf", "crown", "flower"] as const;

function grid(): Grid {
  return Array.from({ length: ANIMAL_SPRITE_SIZE }, () => Array<Ink | null>(ANIMAL_SPRITE_SIZE).fill(null));
}

/** Scales the drawn pixels to fill the tile, preserving the aspect ratio with a 1px margin. */
function fitGrid(source: Grid): Grid {
  let minX = ANIMAL_SPRITE_SIZE;
  let minY = ANIMAL_SPRITE_SIZE;
  let maxX = -1;
  let maxY = -1;
  source.forEach((row, y) => row.forEach((ink, x) => {
    if (!ink) return;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }));
  if (maxX < minX || maxY < minY) return source;
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  const scale = Math.min((ANIMAL_SPRITE_SIZE - 2) / width, (ANIMAL_SPRITE_SIZE - 2) / height);
  const offsetX = (ANIMAL_SPRITE_SIZE - width * scale) / 2;
  const offsetY = (ANIMAL_SPRITE_SIZE - height * scale) / 2;
  const fitted = grid();
  for (let y = 0; y < ANIMAL_SPRITE_SIZE; y++) {
    for (let x = 0; x < ANIMAL_SPRITE_SIZE; x++) {
      const sx = Math.floor((x - offsetX) / scale) + minX;
      const sy = Math.floor((y - offsetY) / scale) + minY;
      if (sx >= minX && sx <= maxX && sy >= minY && sy <= maxY) fitted[y]![x] = source[sy]![sx] ?? null;
    }
  }
  return fitted;
}

function set(g: Grid, x: number, y: number, ink: Ink): void {
  const px = Math.round(zoom(x * SCALE));
  const py = Math.round(zoom(y * SCALE));
  setRaw(g, px, py, ink);
}

function setRaw(g: Grid, x: number, y: number, ink: Ink): void {
  if (x >= 0 && x < ANIMAL_SPRITE_SIZE && y >= 0 && y < ANIMAL_SPRITE_SIZE) g[y]![x] = ink;
}

function rect(g: Grid, x: number, y: number, w: number, h: number, ink: Ink): void {
  const px = Math.round(zoom(x * SCALE));
  const py = Math.round(zoom(y * SCALE));
  const pw = Math.max(1, Math.round(w * SCALE * ZOOM));
  const ph = Math.max(1, Math.round(h * SCALE * ZOOM));
  for (let yy = py; yy < py + ph; yy++) for (let xx = px; xx < px + pw; xx++) {
    if (xx >= 0 && xx < ANIMAL_SPRITE_SIZE && yy >= 0 && yy < ANIMAL_SPRITE_SIZE) g[yy]![xx] = ink;
  }
}

function ellipse(g: Grid, cx: number, cy: number, rx: number, ry: number, fill: Ink, stroke?: Ink): void {
  const scaledX = zoom(cx * SCALE);
  const scaledY = zoom(cy * SCALE);
  const scaledRx = Math.max(rx * SCALE * ZOOM, 0.5);
  const scaledRy = Math.max(ry * SCALE * ZOOM, 0.5);
  for (let y = 0; y < ANIMAL_SPRITE_SIZE; y++) {
    for (let x = 0; x < ANIMAL_SPRITE_SIZE; x++) {
      const d = ((x - scaledX) / scaledRx) ** 2 + ((y - scaledY) / scaledRy) ** 2;
      if (d > 1) continue;
      if (!stroke) {
        setRaw(g, x, y, fill);
        continue;
      }
      const inner = ((x - scaledX) / Math.max(scaledRx - 1, 0.5)) ** 2 + ((y - scaledY) / Math.max(scaledRy - 1, 0.5)) ** 2 <= 1;
      setRaw(g, x, y, inner ? fill : stroke);
    }
  }
}

function triangle(g: Grid, points: [number, number][], ink: Ink): void {
  const [a, b, c] = points.map(([x, y]) => [zoom(x * SCALE), zoom(y * SCALE)] as [number, number]);
  if (!a || !b || !c) return;
  const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
  const maxX = Math.min(ANIMAL_SPRITE_SIZE - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
  const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
  const maxY = Math.min(ANIMAL_SPRITE_SIZE - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
  const sign = (p: [number, number], q: [number, number], r: [number, number]) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const p: [number, number] = [x, y];
      const d1 = sign(p, a, b);
      const d2 = sign(p, b, c);
      const d3 = sign(p, c, a);
      const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
      const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
      if (!(hasNeg && hasPos)) setRaw(g, x, y, ink);
    }
  }
}

function mirrored(g: Grid, points: [number, number][]): [number, number][] {
  return points.map(([x, y]) => [BASE_SIZE - 1 - x, y]);
}

function ears(g: Grid, def: SpeciesDef): void {
  switch (def.ears) {
    case "cat":
    case "fox":
    case "raccoon": {
      const big = def.ears === "fox";
      const left: [number, number][] = big ? [[2, 3], [9, 1], [9, 9]] : [[3, 5], [8, 2], [9, 9]];
      triangle(g, left, "outline");
      triangle(g, mirrored(g, left), "outline");
      const inner: [number, number][] = big ? [[3, 4], [8, 3], [8, 8]] : [[4, 6], [8, 4], [8, 8]];
      triangle(g, inner, def.ears === "raccoon" ? "inner" : "fur");
      triangle(g, mirrored(g, inner), def.ears === "raccoon" ? "inner" : "fur");
      triangle(g, inner.map(([x, y]) => [x + 1, y + 1] as [number, number]), "inner");
      triangle(g, mirrored(g, inner).map(([x, y]) => [x - 1, y + 1] as [number, number]), "inner");
      break;
    }
    case "dog":
      ellipse(g, 4, 10, 2.5, 4.5, "fur", "outline");
      ellipse(g, 19, 10, 2.5, 4.5, "fur", "outline");
      ellipse(g, 4, 10, 1.2, 3, "inner");
      ellipse(g, 19, 10, 1.2, 3, "inner");
      break;
    case "rabbit":
      rect(g, 6, 1, 3, 9, "outline");
      rect(g, 15, 1, 3, 9, "outline");
      rect(g, 7, 2, 1, 7, "inner");
      rect(g, 16, 2, 1, 7, "inner");
      break;
    case "round":
      ellipse(g, 6, 7, 3, 3, def.id === "panda" ? "outline" : "fur", "outline");
      ellipse(g, 18, 7, 3, 3, def.id === "panda" ? "outline" : "fur", "outline");
      break;
    case "hamster":
      ellipse(g, 6, 8, 2, 2, "fur", "outline");
      ellipse(g, 18, 8, 2, 2, "fur", "outline");
      break;
    case "deer":
      ellipse(g, 6, 8, 2.5, 3, "fur", "outline");
      ellipse(g, 18, 8, 2.5, 3, "fur", "outline");
      for (const [x, y, dx, dy] of [[8, 5, -2, -3], [16, 5, 2, -3], [8, 4, -3, -2], [16, 4, 3, -2]] as const) {
        rect(g, x + dx, y + dy, 2, 2, "outline");
        rect(g, x, y, 1, 2, "outline");
      }
      break;
    case "owl":
      triangle(g, [[3, 7], [7, 3], [9, 7]], "fur");
      triangle(g, mirrored(g, [[3, 7], [7, 3], [9, 7]]), "fur");
      break;
    case "frog":
    case "none":
      break;
  }
}

function eyes(g: Grid, style: (typeof EYES)[number], whiteBase = false): void {
  const eye = (x: number, y: number, w: number, h: number) => {
    if (whiteBase) {
      rect(g, x - 1, y - 1, w + 2, h + 2, "white");
      rect(g, x, y, w, h, "eye");
      set(g, x + 1, y, "white");
    } else {
      rect(g, x, y, w, h, "eye");
      set(g, x, y, "white");
    }
  };
  if (style === "sleepy") {
    rect(g, 8, 13, 2, 1, "eye");
    rect(g, 14, 13, 2, 1, "eye");
    return;
  }
  const wide = style === "wide";
  const w = wide ? 3 : 2;
  const h = style === "dot" ? 2 : 3;
  eye(wide ? 7 : 8, 11, w, h);
  eye(wide ? 14 : 14, 11, w, h);
  if (style === "sparkle") {
    set(g, 9, 10, "white");
    set(g, 15, 10, "white");
  }
}

function mouth(g: Grid, def: SpeciesDef, style: (typeof MOUTHS)[number]): void {
  if (def.marking === "frog") {
    rect(g, 6, 17, 12, 1, "outline");
    set(g, 7, 18, "outline");
    set(g, 17, 18, "outline");
    return;
  }
  if (def.marking === "owl" || def.marking === "penguin") {
    triangle(g, [[11, 15], [13, 15], [12, 18]], "accent");
    return;
  }
  const nose = def.marking === "panda" || def.marking === "raccoon" ? "outline" : "outline";
  rect(g, 11, 15, 2, 1, nose);
  if (style === "open") {
    rect(g, 10, 17, 4, 2, "outline");
    rect(g, 11, 17, 1, 1, "accent");
  } else if (style === "tiny") {
    rect(g, 11, 17, 2, 1, "outline");
  } else if (style === "cat" || def.marking === "cat") {
    set(g, 10, 17, "outline");
    set(g, 11, 18, "outline");
    set(g, 12, 17, "outline");
    set(g, 13, 18, "outline");
    set(g, 14, 17, "outline");
  } else {
    set(g, 10, 17, "outline");
    set(g, 11, 18, "outline");
    set(g, 12, 18, "outline");
    set(g, 13, 17, "outline");
  }
  if (def.marking === "rabbit") {
    rect(g, 10, 18, 1, 2, "white");
    rect(g, 12, 18, 1, 2, "white");
  }
}

function markings(g: Grid, def: SpeciesDef): void {
  switch (def.marking) {
    case "panda":
      ellipse(g, 8, 12, 2.5, 2.5, "outline");
      ellipse(g, 16, 12, 2.5, 2.5, "outline");
      break;
    case "raccoon":
      ellipse(g, 12, 12, 7, 3, "outline");
      break;
    case "owl":
      ellipse(g, 8, 12, 3, 3, "belly");
      ellipse(g, 16, 12, 3, 3, "belly");
      break;
    case "penguin":
      ellipse(g, 12, 14, 5, 5, "belly");
      break;
    case "frog":
      for (const cx of [7, 17]) {
        ellipse(g, cx, 7, 3, 3, "white", "outline");
        rect(g, cx - 1, 6, 1, 2, "eye");
      }
      break;
    case "deer":
      ellipse(g, 12, 17, 4, 2, "belly");
      break;
    case "dog":
      ellipse(g, 12, 17, 4, 2.5, "belly");
      break;
    case "fox":
      ellipse(g, 12, 17, 5, 3, "belly");
      break;
    case "cat":
      rect(g, 2, 14, 3, 1, "shade");
      rect(g, 19, 14, 3, 1, "shade");
      break;
    case "bear":
      ellipse(g, 12, 17, 4, 2.5, "belly");
      break;
    case "hamster":
      ellipse(g, 5, 15, 2, 2, "blush");
      ellipse(g, 19, 15, 2, 2, "blush");
      break;
    case "rabbit":
      break;
  }
}

function accessory(g: Grid, name: (typeof ACCESSORIES)[number]): void {
  switch (name) {
    case "scarf":
      rect(g, 5, 20, 14, 2, "accent");
      rect(g, 17, 22, 3, 2, "accent");
      set(g, 5, 20, "light");
      break;
    case "bow":
      triangle(g, [[18, 4], [21, 2], [21, 6]], "accent");
      triangle(g, [[18, 4], [15, 2], [15, 6]], "accent");
      rect(g, 17, 3, 2, 2, "light");
      break;
    case "leaf":
      rect(g, 12, 1, 2, 3, "accent");
      rect(g, 10, 2, 2, 2, "accent");
      break;
    case "crown":
      rect(g, 8, 2, 8, 2, "accent");
      set(g, 8, 1, "accent");
      set(g, 11, 0, "accent");
      set(g, 15, 1, "accent");
      break;
    case "flower":
      rect(g, 18, 3, 3, 3, "accent");
      set(g, 19, 4, "white");
      break;
  }
}

/** A deterministic 24×24 pixel animal from a seed and an optional palette override. */
export function animalAvatar(seed: string, palette: number | null = null, options: { dark?: boolean } = {}): AnimalAvatar {
  const next = rng(seed);
  const def = pick(next, SPECIES);
  const eyeStyle = pick(next, EYES);
  const mouthStyle = pick(next, MOUTHS);
  const accessoryName = next() < 0.3 ? pick(next, ACCESSORIES) : null;
  const paletteIndex = palette ?? Math.floor(next() * PALETTES.length);
  const tone = PALETTES[((paletteIndex % PALETTES.length) + PALETTES.length) % PALETTES.length]!;
  const colors: Record<Ink, string> = {
    outline: def.fur.outline,
    fur: def.fur.fur,
    shade: def.fur.shade,
    light: def.fur.light,
    belly: def.fur.belly,
    inner: def.fur.inner,
    eye: "#20242b",
    white: "#fffdf7",
    accent: tone.body,
    blush: tone.light,
  };
  const g = grid();

  ears(g, def);
  ellipse(g, def.head.cx, def.head.cy, def.head.rx, def.head.ry, "fur", "outline");
  ellipse(g, def.head.cx - 2, def.head.cy - 3, 3, 2, "light");
  ellipse(g, def.head.cx + 1, def.head.cy + 4, def.head.rx - 2, 2, "shade");
  markings(g, def);
  eyes(g, eyeStyle, def.marking === "panda" || def.marking === "raccoon" || def.marking === "owl" || def.marking === "penguin");
  mouth(g, def, mouthStyle);
  if (def.marking !== "hamster" && def.marking !== "frog") {
    rect(g, 5, 15, 2, 1, "blush");
    rect(g, 17, 15, 2, 1, "blush");
  }
  if (accessoryName) accessory(g, accessoryName);

  const rows = toRuns(fitGrid(g).map((line) => line.map((ink) => (ink ? colors[ink] : null))));
  return { background: options.dark ? darkBackground(tone) : tone.background, rows, species: def.id };
}
