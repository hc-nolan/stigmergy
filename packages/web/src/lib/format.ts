// How the transcript and the details rail write a token count and a cost, so both say the same.

/**
 * A token count a footer can hold: exact under a thousand, one decimal up to 99.9k, then whole
 * thousands.
 */
export function tokens(count: number): string {
  if (count < 1000) return String(count);
  const thousands = count / 1000;
  return `${thousands < 100 ? thousands.toFixed(1).replace(/\.0$/, "") : String(Math.round(thousands))}k`;
}

/**
 * A cost, at the resolution the harness reports it in. A figure too small for four decimals says
 * so rather than reading as free.
 */
export function dollars(usd: number): string {
  return usd > 0 && usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(4)}`;
}
