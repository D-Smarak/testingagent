CREATE TABLE orders_new (id TEXT PRIMARY KEY, total INTEGER NOT NULL, coupon TEXT, status TEXT NOT NULL);
INSERT INTO orders_new SELECT id, total, coupon, 'placed' FROM orders;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
