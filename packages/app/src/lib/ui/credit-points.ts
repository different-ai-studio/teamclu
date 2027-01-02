/**
 * UI「积分」vs API/DB credits.
 *
 * Storage and the gateway charge in atomic credits. The settings UI shows
 * points so wallet balances stay in a readable range. Change this divisor to
 * rescale display only — never the underlying charge.
 *
 * Historical: was 10_000; scaled to 100_000 so typical monthly usage reads in
 * thousands rather than tens of thousands.
 */
export const CREDITS_PER_POINT = 100_000

/** Default wallet alert, in UI points. Matches the gateway (#2656). */
export const DEFAULT_LOW_BALANCE_POINTS = 1000
export const DEFAULT_LOW_BALANCE_CREDITS = DEFAULT_LOW_BALANCE_POINTS * CREDITS_PER_POINT

export function creditsToPoints(credits: number): number {
  return credits / CREDITS_PER_POINT
}

export function isLowBalance(
  balanceCredits: number,
  thresholdCredits: number = DEFAULT_LOW_BALANCE_CREDITS,
): boolean {
  return balanceCredits < thresholdCredits
}

export function formatPoints(credits: number): string {
  return creditsToPoints(credits).toLocaleString(undefined, { maximumFractionDigits: 0 })
}

/** Per-reply points. A single turn is often well under one point, so this
 *  keeps up to two decimals; wallet totals still use `formatPoints`. */
export function formatReplyPoints(credits: number): string {
  const points = creditsToPoints(credits)
  if (points > 0 && points < 0.01) return '<0.01'
  return points.toLocaleString(undefined, { maximumFractionDigits: 2 })
}
