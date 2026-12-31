/** What a customer gets back: everything before shipping, half within a week after it, then nothing. */
export function refund(total, shippedDaysAgo) {
  if (shippedDaysAgo === undefined) return total;
  if (shippedDaysAgo <= 7) return Math.floor(total / 2);
  return 0;
}
