/** Client-side mirror of the allowance rules, for pre-checks and UI. The program is authoritative. */

export interface AllowanceLike {
  periodLimit: bigint;
  periodSeconds: bigint;
  periodStart: bigint;
  spentInPeriod: bigint;
}

/** What the assistant can still spend on its own right now (mirrors `Allowance::roll_period`). */
export function remainingAllowance(a: AllowanceLike, nowSec: bigint): bigint {
  let spent = a.spentInPeriod;
  if (a.periodSeconds > 0n && nowSec >= a.periodStart && nowSec - a.periodStart >= a.periodSeconds) {
    spent = 0n;
  }
  const left = a.periodLimit - spent;
  return left > 0n ? left : 0n;
}

/** "this week's", "today's", ... for user-facing messages. */
export function periodLabel(periodSeconds: bigint): string {
  switch (periodSeconds) {
    case 86_400n:
      return "today's";
    case 604_800n:
      return "this week's";
    case 2_592_000n:
    case 2_678_400n:
      return "this month's";
    default:
      return "this period's";
  }
}
