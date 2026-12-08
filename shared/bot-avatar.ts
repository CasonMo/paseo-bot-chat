import { darkBackground, luminance, PALETTES, pick, rng, toRuns, type Palette, type PixelRun } from "./pixel";

export const BOT_AVATAR_SIZE = 32;
export const AVATAR_PATTERNS = ["none", "stripes", "dots", "grid", "diagonal", "checker"] as const;
export type AvatarPattern = (typeof AVATAR_PATTERNS)[number];

export interface BotAvatarSprite {
  background: string;
  rows: PixelRun[][];
  pattern: AvatarPattern;
  /** The pupil colour, kept for contrast checks and future theming. */
  eye: string;
}

type Grid = (string | null)[][];

function grid(): Grid {
  return Array.from({ length: BOT_AVATAR_SIZE }, () => Array<string | null>(BOT_AVATAR_SIZE).fill(null));
}

function set(g: Grid, x: number, y: number, color: string): void {
  if (x >= 0 && x < BOT_AVATAR_SIZE && y >= 0 && y < BOT_AVATAR_SIZE) g[y]![x] = color;
}

function rect(g: Grid, x: number, y: number, width: number, height: number, color: string): void {
  for (let yy = y; yy < y + height; yy++) for (let xx = x; xx < x + width; xx++) set(g, xx, yy, color);
}

function roundedRect(g: Grid, x: number, y: number, width: number, height: number, radius: number, color: string, visit?: (x: number, y: number) => void): void {
  for (let yy = y; yy < y + height; yy++) {
    for (let xx = x; xx < x + width; xx++) {
      const cx = Math.min(Math.max(xx, x + radius), x + width - 1 - radius);
      const cy = Math.min(Math.max(yy, y + radius), y + height - 1 - radius);
      if ((xx - cx) ** 2 + (yy - cy) ** 2 > radius ** 2) continue;
      set(g, xx, yy, color);
      visit?.(xx, yy);
    }
  }
}

function applyPattern(g: Grid, body: ReadonlySet<string>, pattern: AvatarPattern, tone: Palette): void {
  for (const key of body) {
    const [x, y] = key.split(":").map(Number) as [number, number];
    const paint =
      pattern === "stripes" && y % 4 === 0 ? tone.shade
        : pattern === "dots" && x % 6 === 0 && y % 6 === 0 ? tone.highlight
          : pattern === "grid" && (x % 6 === 0 || y % 6 === 0) ? tone.shade
            : pattern === "diagonal" && (x + y) % 6 === 0 ? tone.shade
              : pattern === "checker" && (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0 ? tone.shade
                : null;
    if (paint) set(g, x, y, paint);
  }
}

function readablePupil(tone: Palette): string {
  return Math.abs(luminance(tone.belly) - luminance(tone.eye)) >= 0.3 ? tone.eye : tone.outline;
}

/**
 * One fixed robot silhouette for every bot. The seed only chooses a palette and
 * a surface pattern, so bots stay recognizable without becoming twelve random animals.
 */
export function botAvatar(seed: string, palette: number | null = null, options: { dark?: boolean } = {}): BotAvatarSprite {
  const next = rng(seed);
  const pattern = pick(next, AVATAR_PATTERNS);
  const paletteIndex = palette ?? Math.floor(next() * PALETTES.length);
  const tone = PALETTES[((paletteIndex % PALETTES.length) + PALETTES.length) % PALETTES.length]!;
  const g = grid();

  // Fixed ears and antenna, pushed to the tile edge so the head fills the frame.
  rect(g, 0, 14, 3, 7, tone.outline);
  rect(g, 29, 14, 3, 7, tone.outline);
  rect(g, 15, 0, 2, 4, tone.outline);
  rect(g, 14, 0, 4, 2, tone.highlight);

  // Fixed rounded head, body and pattern.
  roundedRect(g, 1, 2, 30, 30, 10, tone.outline);
  const body = new Set<string>();
  roundedRect(g, 3, 4, 26, 26, 8, tone.body, (x, y) => body.add(`${x}:${y}`));
  applyPattern(g, body, pattern, tone);

  // Fixed face: a dark socket, a light sclera and a contrasting pupil keep the
  // eyes readable even when the head pattern is busy.
  const pupil = readablePupil(tone);
  for (const x of [7, 18]) {
    roundedRect(g, x, 12, 7, 8, 2, tone.outline);
    roundedRect(g, x + 1, 13, 5, 6, 1, tone.belly);
    rect(g, x + 2, 14, 2, 3, pupil);
    set(g, x + 2, 14, tone.highlight);
  }
  rect(g, 14, 23, 5, 1, tone.outline);
  rect(g, 5, 21, 3, 1, tone.light);
  rect(g, 24, 21, 3, 1, tone.light);

  return { background: options.dark ? darkBackground(tone) : tone.background, rows: toRuns(g), pattern, eye: pupil };
}
