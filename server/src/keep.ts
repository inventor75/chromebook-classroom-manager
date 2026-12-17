// keep.ts: how long the search and AI chatbot histories are kept (records.ts). Its own file so filtering.ts and
// prompts.ts can use it without importing each other.
/** The choices offered on the pages. 0 = forever. */
export const KEEP_CHOICES = [0, 3650, 1825, 1095, 730, 365, 180, 90, 30];
/** A kept-days value as typed: 0 (forever) or 7 to 3650 days. */
export function cleanKeepDays(v: unknown, fallback = 0): number {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(7, Math.min(3650, n));
}
export const keepText = (d: number) => (d ? `${d} days` : "forever");
