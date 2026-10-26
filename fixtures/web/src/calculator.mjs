// Pilot source intentionally contains a defect. A live Pi job must repair it.
export function calculateTotal(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}
