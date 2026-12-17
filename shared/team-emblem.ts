import { PALETTE_COUNT, pick, rng } from "./pixel";

export const EMBLEM_SYMBOLS = ["sparkle", "cube", "leaves", "bolt", "flower"] as const;
export type EmblemSymbol = (typeof EMBLEM_SYMBOLS)[number];

const COLOURS = [
  ["#d2f3df", "#24734d"], ["#ffdabc", "#db4b15"], ["#e8d5fc", "#5523a3"],
  ["#cce7ff", "#0e5cc6"], ["#ffecab", "#d89800"], ["#fbe0ef", "#ad3c78"],
  ["#f1ddc6", "#885628"], ["#dde4ec", "#536176"], ["#ffd8d5", "#bd4e4b"],
  ["#c9f3e3", "#07615c"], ["#e8d5fc", "#7e3cac"], ["#d6e7ff", "#2b5fbe"],
] as const;

const SYMBOLS: Record<EmblemSymbol, string> = {
  sparkle: '<path d="M32 8C35.2 24 39 28 54 32C39 35 35 40 32 56C29 40 25 35 10 32C25 28 29 24 32 8Z"/>',
  cube: '<path d="M32 9 52 20.5 32 32 12 20.5Z M11.5 23.6 30.4 34.6V56L11.5 45Z M52.5 23.6 33.6 34.6V56L52.5 45Z"/>',
  leaves: '<path d="M33 54C31 35 31 17 53 14C55 33 48 40 36 45V54Z M29 43C14 39 10 31 11 18C25 18 31 27 29 43Z"/>',
  bolt: '<path d="M29 11H43L33 27H49L25 55L30 35H15Z"/>',
  flower: Array.from({ length: 6 }, (_, index) => '<ellipse cx="32" cy="20" rx="6.9" ry="11.1" transform="rotate(' + index * 60 + ' 32 32)"/>').join(""),
};

/** A local, self-contained geometric mark for every saved team seed. */
export function teamEmblem(seed: string, palette: number | null = null): { svg: string; symbol: EmblemSymbol } {
  const next = rng(seed);
  const symbol = pick(next, EMBLEM_SYMBOLS);
  const index = palette ?? Math.floor(next() * PALETTE_COUNT);
  const [background, foreground] = COLOURS[((index % COLOURS.length) + COLOURS.length) % COLOURS.length]!;
  const cutout = symbol === "flower" ? '<circle cx="32" cy="32" r="7.5" fill="' + background + '"/>' : "";
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="' + background + '"/><g fill="' + foreground + '">' + SYMBOLS[symbol] + cutout + '</g></svg>';
  return { svg, symbol };
}
