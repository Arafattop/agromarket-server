-- 013: заказы магазина. Скрипт безопасно повторяется; всё или ничего (BEGIN/COMMIT).
BEGIN;

ALTER TABLE products ADD COLUMN IF NOT EXISTS stock integer NOT NULL DEFAULT 0;
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_stock_check;
ALTER TABLE products ADD CONSTRAINT products_stock_check CHECK (stock >= 0);

CREATE TABLE IF NOT EXISTS shop_orders (
  id         serial PRIMARY KEY,
  user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     text NOT NULL DEFAULT 'new'
             CHECK (status IN ('new', 'confirmed', 'shipped', 'cancelled')),
  total      integer NOT NULL CHECK (total > 0),
  address    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- price — цена на момент заказа: завтрашняя смена цены не меняет вчерашний чек
CREATE TABLE IF NOT EXISTS shop_order_items (
  order_id   integer NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
  product_id integer NOT NULL REFERENCES products(id),
  quantity   integer NOT NULL CHECK (quantity > 0),
  price      integer NOT NULL CHECK (price > 0),
  PRIMARY KEY (order_id, product_id)
);

CREATE INDEX IF NOT EXISTS shop_orders_user_id_idx ON shop_orders (user_id);

COMMIT;
