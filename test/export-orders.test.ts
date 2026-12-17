import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Env } from '../src/env.ts';
import { DEFAULT_LIMIT, MAX_LIMIT, handleExportOrders, parseExportOrdersQuery } from '../src/export-orders.ts';

// timingSafeEqual ของ crypto.subtle มีเฉพาะบน Workers — จำลองให้ Node (เหมือน auth.test.ts)
const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

// D1 จำลองด้วย node:sqlite — พอสำหรับ prepare().bind().all() ที่ export-orders ใช้
// D1 จริงรับ bound parameter ได้ไม่เกิน 100 ตัวต่อ query (SQLite ในเครื่องรับได้มากกว่า) ⇒ บังคับให้เหมือนกัน
const D1_MAX_PARAMS = 100;
function fakeD1(sqlite: DatabaseSync): D1Database {
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => {
      if (a.length > D1_MAX_PARAMS) throw new Error(`D1_ERROR: too many SQL variables (${a.length})`);
      return stmt(sql, a);
    },
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])), success: true, meta: {} }),
  });
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}

const TOKEN = 'orders-secret';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of ['0001_init.sql', '0013_order_legacy_fields.sql', '0016_orders_updated_index.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
  }
  const ins = sqlite.prepare(
    `INSERT INTO orders (id, ref, status, method, customer_name, phone, item_count, total_satang, grand_total_satang, created_at, updated_at)
     VALUES (?, ?, ?, 'delivery', 'สมชาย', '081-234-5678', 1, ?, ?, ?, ?)`,
  );
  const addOrder = (id: number, status: string, created: string, updated = created, total = 20000, grand: number | null = null) =>
    ins.run(id, `WK-TEST-${String(id).padStart(4, '0')}`, status, total, grand, created, updated);
  const addItem = (orderId: number, line: number, productId: string, price: number, qty: number) =>
    sqlite
      .prepare(`INSERT INTO order_items (order_id, line_no, product_id, name, category, unit_price_satang, qty) VALUES (?, ?, ?, ?, 'sushi-set', ?, ?)`)
      .run(orderId, line, productId, `เมนู ${productId}`, price, qty);
  const env = (over: Partial<Env> = {}) => ({ DB: fakeD1(sqlite), ORDERS_EXPORT_TOKEN: TOKEN, EXPORT_TOKEN: 'products-secret', ...over }) as unknown as Env;
  return { sqlite, addOrder, addItem, env };
}

async function call(env: Env, qs = '', token: string | null = TOKEN) {
  const url = new URL(`https://api.test/export/orders${qs}`);
  const headers: Record<string, string> = token === null ? {} : { Authorization: `Bearer ${token}` };
  // เวลาจริงของเครื่องใช้กับ default lookback เท่านั้น ⇒ เทสอื่นส่ง since เสมอ
  const res = await handleExportOrders(new Request(url, { headers }), env, url);
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

test('ไม่ได้ตั้ง ORDERS_EXPORT_TOKEN → 503', async () => {
  const { env } = setup();
  const r = await call(env({ ORDERS_EXPORT_TOKEN: '' }));
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'export_not_configured');
});

test('ไม่มี token / token ผิด / ใช้ EXPORT_TOKEN ของสินค้า → 401', async () => {
  const { env } = setup();
  for (const t of [null, 'wrong', 'products-secret']) {
    const r = await call(env(), '', t);
    assert.equal(r.status, 401, String(t));
    assert.equal(r.headers.get('WWW-Authenticate'), 'Bearer');
  }
});

test('query ผิดรูปแบบ → 400', async () => {
  const { env } = setup();
  for (const qs of ['?since=yesterday', '?since=2026-12-16', '?limit=abc', '?limit=0', '?after_id=-1', '?status=new,shipped']) {
    assert.equal((await call(env(), qs)).status, 400, qs);
  }
});

test('parse: limit เกิน 500 ใช้ 500 · ค่าเริ่มต้น 100 · status ซ้ำตัดออก', () => {
  const p = (s: string) => parseExportOrdersQuery(new URLSearchParams(s));
  const big = p('limit=9999');
  assert.ok(big.ok && big.query.limit === MAX_LIMIT);
  const def = p('');
  assert.ok(def.ok && def.query.limit === DEFAULT_LIMIT && def.query.since === null);
  const st = p('status=new,done,new');
  assert.ok(st.ok);
  assert.deepEqual(st.query.statuses, ['new', 'done']);
  const s = p('since=2026-12-16T09:12:44Z');
  assert.ok(s.ok && s.query.since === '2026-12-16T09:12:44.000Z');
});

test('ไม่ส่ง since = เฉพาะออเดอร์ที่สร้างใน 7 วันล่าสุด', async () => {
  const { addOrder, env } = setup();
  const day = 86_400_000;
  addOrder(1, 'new', new Date(Date.now() - 8 * day).toISOString());
  addOrder(2, 'new', new Date(Date.now() - 2 * day).toISOString());
  const r = await call(env());
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.orders.map((o: any) => o.id), [2]);
});

test('รูปข้อมูล: เงินเป็นบาท · grand_total null · items เรียงตาม line_no + code_number', async () => {
  const { addOrder, addItem, env } = setup();
  addOrder(10, 'new', '2026-12-16T09:00:00.000Z', '2026-12-16T09:00:00.000Z', 60050, null);
  addOrder(11, 'confirmed', '2026-12-16T09:01:00.000Z', '2026-12-16T09:01:00.000Z', 10000, 15000);
  addItem(10, 2, '5', 15050, 1);
  addItem(10, 1, '17', 20000, 2);
  const r = await call(env(), '?since=2026-12-16T08:00:00.000Z');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  const [a, b] = r.body.orders;
  assert.equal(a.total, 600.5);
  assert.equal(a.grand_total, null);
  assert.equal(a.status_label, 'ใหม่');
  assert.deepEqual(a.items.map((i: any) => [i.line_no, i.product_id, i.code_number, i.unit_price, i.qty]), [
    [1, '17', 'DEPS017', 200, 2],
    [2, '5', 'DEPS005', 150.5, 1],
  ]);
  assert.equal(b.grand_total, 150);
  assert.deepEqual(b.items, []);
});

test('cursor: updated_at เท่ากันข้ามขอบหน้า → ไม่ซ้ำไม่ตก · หน้าสุดท้าย has_more=false + คืน cursor เดิมเมื่อว่าง', async () => {
  const { addOrder, env } = setup();
  const T = '2026-12-16T09:30:00.000Z';
  for (let id = 1; id <= 5; id++) addOrder(id, 'new', T, T);
  addOrder(6, 'new', T, '2026-12-16T09:31:00.000Z');

  const seen: number[] = [];
  let qs = '?since=2026-12-16T09:00:00.000Z&limit=2';
  for (let guard = 0; guard < 10; guard++) {
    const r = await call(env(), qs);
    assert.equal(r.status, 200);
    seen.push(...r.body.orders.map((o: any) => o.id));
    qs = `?since=${encodeURIComponent(r.body.next.since)}&after_id=${r.body.next.after_id}&limit=2`;
    if (!r.body.has_more) break;
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);

  const empty = await call(env(), qs);
  assert.equal(empty.body.count, 0);
  assert.deepEqual(empty.body.next, { since: '2026-12-16T09:31:00.000Z', after_id: 6 });
});

test('เกิน 100 ออเดอร์ต่อหน้า (limit=500) → ได้ครบพร้อมรายการสินค้า ไม่ชนเพดาน parameter ของ D1', async () => {
  const { addOrder, addItem, env } = setup();
  for (let id = 1; id <= MAX_LIMIT + 1; id++) {
    addOrder(id, 'new', '2026-12-16T09:00:00.000Z');
    addItem(id, 1, String(id), 20000, 1);
  }
  const r = await call(env(), `?since=2026-12-16T08:00:00.000Z&limit=${MAX_LIMIT}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.count, MAX_LIMIT);
  assert.equal(r.body.has_more, true);
  assert.ok(r.body.orders.every((o: any) => o.items.length === 1 && o.items[0].product_id === String(o.id)));
});

test('เปลี่ยนสถานะ (updated_at ขยับ) → ออเดอร์กลับมาในรอบถัดไป · กรอง status ได้', async () => {
  const { sqlite, addOrder, env } = setup();
  addOrder(1, 'new', '2026-12-16T09:00:00.000Z');
  addOrder(2, 'new', '2026-12-16T09:05:00.000Z');
  const first = await call(env(), '?since=2026-12-16T08:00:00.000Z');
  const { since, after_id } = first.body.next;

  sqlite.prepare(`UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = 1`).run('2026-12-16T09:10:00.000Z');
  const again = await call(env(), `?since=${encodeURIComponent(since)}&after_id=${after_id}`);
  assert.deepEqual(again.body.orders.map((o: any) => [o.id, o.status]), [[1, 'cancelled']]);

  const onlyNew = await call(env(), '?since=2026-12-16T08:00:00.000Z&status=new');
  assert.deepEqual(onlyNew.body.orders.map((o: any) => o.id), [2]);
});

