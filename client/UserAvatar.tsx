import { PixelSprite } from "./Avatar";
import { toRuns } from "../shared/pixel";

const GRID = 16;
const COLORS: Record<string, string> = {
  H: "#2b2528",
  S: "#e6b98f",
  E: "#20242b",
  M: "#b56b5a",
  C: "#5b8def",
};

const ROWS = [
  "................",
  ".....HHHHHH.....",
  "....HHHHHHHH....",
  "....HSSSSSSH....",
  "....HSSSSSSH....",
  "....HSESSESH....",
  "....HSSSSSSH....",
  ".....SSMMSS.....",
  "....CCCCCCCC....",
  "...CCCCCCCCCC...",
  "..CCCCCCCCCCCC..",
  "..CCCCCCCCCCCC..",
  "..CCCCCCCCCCCC..",
  "...CCCCCCCCCC...",
  "................",
  "................",
];

const sprite = {
  background: "#333a46",
  rows: toRuns(ROWS.map((row) => [...row].map((pixel) => COLORS[pixel] ?? null))),
};

/** The fixed pixel person used for the user's own messages. */
export function UserAvatar({ size }: { size: number }) {
  return <PixelSprite sprite={sprite} size={size} radius={size / 2} grid={GRID} inset={false} />;
}
