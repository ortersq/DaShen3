/**
 * Runtime logs are stored chronologically (oldest -> newest) for export.
 * The console displays the newest line first; never mutate the API array.
 */
export function newestFirst<T>(items: readonly T[]): T[] {
  return [...items].reverse();
}
