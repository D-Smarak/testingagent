/** Orders from Rs. 2000 ship free. */
export const shippingFee = total => (total >= 2000 ? 0 : 100);
