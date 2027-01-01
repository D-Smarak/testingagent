/** The number bubble on the cart icon. Counts pieces, not lines; an empty cart shows none. */
export function cartBadge(lines) {
  const pieces = lines.length;
  return pieces ? `<span class="badge" aria-label="${pieces} items in cart">${pieces}</span>` : '';
}
