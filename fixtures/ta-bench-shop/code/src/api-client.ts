export const listProducts = () => fetch('/api/products').then(r => r.json());
export const listOrders = () => fetch('/api/orders').then(r => r.json());
export const loadReviews = () => fetch('/api/reviews').then(r => r.json());
