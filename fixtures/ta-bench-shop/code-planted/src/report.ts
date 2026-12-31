export type Sale = {id: string; total: number};

export function totalOf(sales: Sale[]): number {
  return sales.reduce((sum, sale) => sum + sale.total, 0).toFixed(2);
}
