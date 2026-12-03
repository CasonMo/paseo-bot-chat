/** Columns fill left-to-right first, then wrap down. */
export function groupAvatarColumns(count: number): number {
  return count <= 1 ? 1 : count <= 4 ? 2 : 3;
}
