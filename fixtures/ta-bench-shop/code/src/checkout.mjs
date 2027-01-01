/** Places an order in the given store and answers its total. */
export function placeOrder(store, id, lines) {
  store.save({id, lines: lines.map(l => ({productId: l.productId, qty: l.qty, price: l.price}))});
  return store.load(id).lines.reduce((t, l) => t + l.qty * l.price, 0);
}
