export const listProducts = () => fetch('/api/products').then(r => r.json());
export const listOrders = () => fetch('/api/orders').then(r => r.json());
export const loadWished = () => fetch('/api/wishlist').then(r => r.json());
