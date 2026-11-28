import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';

const router = Router();

const checkoutSchema = z.object({
  items: z.array(z.object({
    productId: z.coerce.number().int().positive(),
    quantity: z.coerce.number().int()
      .min(1, 'Количество — не меньше 1')
      .max(100, 'Не больше 100 штук одного товара'),
  })).min(1, 'Корзина пуста').max(50),
  address: z.string().trim().min(5, 'Укажите адрес доставки').max(200),
});

// POST /api/shop-orders — оформить заказ. Всё в одной транзакции: либо всё, либо ничего.
router.post('/', requireAuth, validate(checkoutSchema), async (req, res, next) => {
  // одинаковые товары складываем: [{id 1, 2 шт}, {id 1, 3 шт}] → {id 1: 5 шт}
  const wanted = new Map();
  for (const { productId, quantity } of req.body.items) {
    wanted.set(productId, (wanted.get(productId) || 0) + quantity);
  }
  const ids = [...wanted.keys()];

  const client = await pool.connect(); // транзакция живёт в ОДНОМ соединении
  try {
    await client.query('BEGIN');
    // FOR UPDATE блокирует строки товаров до COMMIT: второй заказ подождёт.
    // ORDER BY id — все транзакции берут блокировки в одном порядке, тупика не будет.
    const { rows: products } = await client.query(
      'SELECT id, name, price, stock FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [ids],
    );
    if (products.length !== ids.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Товар не найден' });
    }
    const shortage = products
      .filter((p) => p.stock < wanted.get(p.id))
      .map((p) => ({ productId: p.id, name: p.name, available: p.stock }));
    if (shortage.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Недостаточно товара', details: shortage });
    }

    // цену берём из базы, а не из запроса (защита от подмены, ЛР11)
    const total = products.reduce((sum, p) => sum + p.price * wanted.get(p.id), 0);
    const { rows: [order] } = await client.query(
      'INSERT INTO shop_orders (user_id, total, address) VALUES ($1, $2, $3) RETURNING id, status, total, created_at',
      [req.user.id, total, req.body.address],
    );
    for (const p of products) {
      const quantity = wanted.get(p.id);
      await client.query(
        'INSERT INTO shop_order_items (order_id, product_id, quantity, price) VALUES ($1, $2, $3, $4)',
        [order.id, p.id, quantity, p.price],
      );
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [quantity, p.id]);
    }
    await client.query('COMMIT');

    res.status(201).json({
      ...order,
      items: products.map((p) => ({ productId: p.id, name: p.name, quantity: wanted.get(p.id), price: p.price })),
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release(); // вернуть соединение в пул, иначе пул быстро закончится
  }
});

// GET /api/shop-orders/my — заказы текущего пользователя
router.get('/my', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.status, o.total, o.address, o.created_at,
              json_agg(json_build_object('productId', i.product_id, 'name', p.name,
                       'quantity', i.quantity, 'price', i.price) ORDER BY p.name) AS items
         FROM shop_orders o
         JOIN shop_order_items i ON i.order_id = o.id
         JOIN products p ON p.id = i.product_id
        WHERE o.user_id = $1
        GROUP BY o.id
        ORDER BY o.created_at DESC, o.id DESC`,
      [req.user.id],
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/shop-orders/all — все заказы (только администратор)
router.get('/all', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.status, o.total, o.created_at, u.name AS "buyerName"
         FROM shop_orders o JOIN users u ON u.id = o.user_id
        ORDER BY o.created_at DESC, o.id DESC`,
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/shop-orders/:id/cancel — отмена только своего нового заказа (остатки возвращаются)
router.post('/:id/cancel', requireAuth, async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) {
    return res.status(400).json({ error: 'id должен быть числом' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [order] } = await client.query(
      'SELECT id, status FROM shop_orders WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [req.params.id, req.user.id],
    );
    // чужой заказ — 404, а не 403: не подтверждаем, что такой заказ существует
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Заказ не найден' });
    }
    if (order.status !== 'new') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Заказ уже нельзя отменить' });
    }
    await client.query(
      'UPDATE products p SET stock = p.stock + i.quantity FROM shop_order_items i WHERE i.order_id = $1 AND p.id = i.product_id',
      [order.id],
    );
    await client.query("UPDATE shop_orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    await client.query('COMMIT');
    res.json({ id: order.id, status: 'cancelled' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

export default router;
