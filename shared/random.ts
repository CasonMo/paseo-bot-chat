/** A short random seed for a face or team mark. */
export function randomSeed(): string {
  return Math.random().toString(36).slice(2, 10);
}
