/** Dollars in, base units out (and back), with no floating point. */

export function toBaseUnits(amount: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) throw new Error(`Invalid amount "${amount}" (use a plain decimal like "0.02")`);
  const [, whole, frac = ""] = m;
  if (frac.length > decimals) throw new Error(`"${amount}" has more than ${decimals} decimal places`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** 20000n with 6 decimals -> "$0.02"; keeps at least two decimals, drops trailing zeros beyond. */
export function formatAmount(base: bigint, decimals: number, symbol = "$"): string {
  const neg = base < 0n;
  const abs = neg ? -base : base;
  const unit = 10n ** BigInt(decimals);
  const whole = (abs / unit).toString();
  let frac = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `${neg ? "-" : ""}${symbol}${whole}.${frac}`;
}
