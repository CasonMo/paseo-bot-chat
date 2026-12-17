import { PALETTE_COUNT, rng } from "./pixel";

export const ROBOT_FACES = ["antenna", "ears", "sprout", "headphones", "twin-antenna"] as const;

/** Stable artwork coordinates. Changing a palette keeps the same robot. */
export function robotPortrait(seed: string, palette: number | null = null): { face: number; palette: number } {
  const next = rng(seed);
  const face = Math.floor(next() * ROBOT_FACES.length);
  const selected = palette ?? Math.floor(next() * PALETTE_COUNT);
  return { face, palette: ((selected % PALETTE_COUNT) + PALETTE_COUNT) % PALETTE_COUNT };
}
