/** The number bubble on the cart icon. Counts pieces, not lines; an empty cart shows none. */
export function cartBadge(lines) {
  const pieces = lines.reduce((n, l) => n + l.qty, 0);
  return pieces ? `<span class="badge" aria-label="${pieces} items in cart">${pieces}</span>` : '';
}
