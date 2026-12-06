/**
 * One way to write an amount of money for the user: two digits from one cent
 * up, four below (`$0.0073`), so a small cap or alert never reads as `$0.00` or
 * `$0.01`. A stray NaN or negative collapses to zero (never `$NaN`).
 */
export function formatUsd(total: number): string {
  if (!Number.isFinite(total) || total <= 0) return "$0.00";
  return total < 0.01 ? `$${total.toFixed(4)}` : `$${total.toFixed(2)}`;
}
