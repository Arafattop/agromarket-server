import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { pool } from '../db/pool.js';
import { uniqueEmail } from './helpers.js';

const address = 'Астана, ул. Женис, 62';
let honey;   // товар с ценой 3500
let potato;  // товар с ценой 250

async function registerBuyer() {
  const res = await request(app).post('/api/auth/register')
    .send({ name: 'Покупатель', email: uniqueEmail('shop'), password: 'qwerty123' });
  return { token: res.body.token, id: res.body.user.id };
}

const checkout = (buyer, body) => request(app).post('/api/shop-orders')
  .set('Authorization', `Bearer ${buyer.token}`).send(body);

const stockOf = async (id) =>
  (await pool.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0].stock;
const ordersCount = async () =>
  Number((await pool.query('SELECT count(*) FROM shop_orders')).rows[0].count);

beforeAll(async () => {
  const list = (await request(app).get('/api/products')).body;
  honey = list.find((p) => p.name.includes('Мёд')) ?? list[0];
  potato = list.find((p) => p.name.includes('Картофель')) ?? list[1];
});

beforeEach(async () => {
  // остатки задаём явно: каждый тест начинается с одинакового склада
  await pool.query('UPDATE products SET stock = 10 WHERE id = $1', [honey.id]);
  await pool.query('UPDATE products SET stock = 1 WHERE id = $1', [potato.id]);
  await pool.query('DELETE FROM shop_orders');
});

describe('POST /api/shop-orders', () => {
  it('создаёт заказ, считает сумму и уменьшает остаток', async () => {
    const buyer = await registerBuyer();
    const res = await checkout(buyer, { items: [{ productId: honey.id, quantity: 2 }], address });
    expect(res.status).toBe(201);
    expect(res.body.total).toBe(2 * honey.price);
    expect(res.body.status).toBe('new');
    expect(await stockOf(honey.id)).toBe(8);
  });

  it('цену из запроса игнорирует: сумма считается по базе', async () => {
    const buyer = await registerBuyer();
    const res = await checkout(buyer, { items: [{ productId: honey.id, quantity: 1, price: 1 }], address, total: 1 });
    expect(res.status).toBe(201);
    expect(res.body.total).toBe(honey.price);
  });

  it('одинаковые позиции складывает', async () => {
    const buyer = await registerBuyer();
    const res = await checkout(buyer, { items: [
      { productId: honey.id, quantity: 2 }, { productId: honey.id, quantity: 3 }], address });
    expect(res.status).toBe(201);
    expect(res.body.items).toEqual([expect.objectContaining({ productId: honey.id, quantity: 5 })]);
  });

  it('не хватает одного товара — 409, и ничего не меняется (откат)', async () => {
    const buyer = await registerBuyer();
    const res = await checkout(buyer, { items: [
      { productId: honey.id, quantity: 2 }, { productId: potato.id, quantity: 5 }], address });
    expect(res.status).toBe(409);
    expect(res.body.details).toEqual([expect.objectContaining({ productId: potato.id, available: 1 })]);
    expect(await stockOf(honey.id)).toBe(10); // мёд не списан, хотя его хватало
    expect(await ordersCount()).toBe(0);
  });

  it('пустая корзина и количество 0 — 400', async () => {
    const buyer = await registerBuyer();
    const empty = await checkout(buyer, { items: [], address });
    expect(empty.status).toBe(400);
    const zero = await checkout(buyer, { items: [{ productId: honey.id, quantity: 0 }], address });
    expect(zero.status).toBe(400);
  });

  it('несуществующий товар — 404', async () => {
    const buyer = await registerBuyer();
    const res = await checkout(buyer, { items: [{ productId: 999999, quantity: 1 }], address });
    expect(res.status).toBe(404);
  });

  it('без токена — 401', async () => {
    const res = await request(app).post('/api/shop-orders')
      .send({ items: [{ productId: honey.id, quantity: 1 }], address });
    expect(res.status).toBe(401);
  });

  it('гонка: последний картофель покупают двое одновременно — продаётся один раз', async () => {
    const buyer1 = await registerBuyer();
    const buyer2 = await registerBuyer();
    // держим строку картофеля в отдельной транзакции: оба заказа гарантированно придут одновременно
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM products WHERE id = $1 FOR UPDATE', [potato.id]);
    const body = { items: [{ productId: potato.id, quantity: 1 }], address };
    const pending = Promise.all([checkout(buyer1, body), checkout(buyer2, body)]);
    await new Promise((r) => setTimeout(r, 300)); // оба запроса дошли до базы и ждут
    await blocker.query('COMMIT');
    blocker.release();
    const results = await pending;
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await stockOf(potato.id)).toBe(0);
  });
});

describe('отмена и списки', () => {
  it('отмена возвращает остаток; повторная — 409', async () => {
    const buyer = await registerBuyer();
    const created = await checkout(buyer, { items: [{ productId: honey.id, quantity: 3 }], address });
    const id = created.body.id;

    const cancel = await request(app).post(`/api/shop-orders/${id}/cancel`)
      .set('Authorization', `Bearer ${buyer.token}`);
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('cancelled');
    expect(await stockOf(honey.id)).toBe(10);

    const again = await request(app).post(`/api/shop-orders/${id}/cancel`)
      .set('Authorization', `Bearer ${buyer.token}`);
    expect(again.status).toBe(409);
  });

  it('чужой заказ отменить нельзя — 404 (не 403)', async () => {
    const owner = await registerBuyer();
    const stranger = await registerBuyer();
    const created = await checkout(owner, { items: [{ productId: honey.id, quantity: 1 }], address });
    const res = await request(app).post(`/api/shop-orders/${created.body.id}/cancel`)
      .set('Authorization', `Bearer ${stranger.token}`);
    expect(res.status).toBe(404);
  });

  it('покупатель видит только свои заказы', async () => {
    const a = await registerBuyer();
    const b = await registerBuyer();
    await checkout(a, { items: [{ productId: honey.id, quantity: 1 }], address });
    await checkout(b, { items: [{ productId: honey.id, quantity: 2 }], address });
    const res = await request(app).get('/api/shop-orders/my').set('Authorization', `Bearer ${a.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].items[0]).toMatchObject({ quantity: 1, price: honey.price });
  });
});
