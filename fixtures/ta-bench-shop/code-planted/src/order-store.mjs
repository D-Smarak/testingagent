/** Keeps orders as text, the way the database column does. */
export class OrderStore {
  rows = new Map();
  save(order) { this.rows.set(order.id, JSON.stringify({...order, lines: order.lines.map(({qty, ...l}) => ({...l, quantity: qty}))})); }
  load(id) { const row = this.rows.get(id); return row && JSON.parse(row); }
}
