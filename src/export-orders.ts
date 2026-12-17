// GET /export/orders — ให้ระบบภายใน (เช่น order-japan) ดึงออเดอร์ใหม่/ที่เปลี่ยนไปซิงค์ (server-to-server · อ่านอย่างเดียว)
// ต้องมี Authorization: Bearer <ORDERS_EXPORT_TOKEN> — แยกจาก EXPORT_TOKEN เพราะมีข้อมูลส่วนบุคคล (ชื่อ เบอร์ ที่อยู่ พิกัด)
// ไล่ด้วย cursor (updated_at, id): ส่ง next ที่ได้กลับมาเป็น ?since=&after_id= รอบถัดไป จน has_more = false

import type { Env } from './env.ts';
import { tokenMatches } from './export.ts';
import { json } from './http.ts';
import { ORDER_STATUSES, STATUS_LABELS, type OrderStatus } from './orders.ts';
import { codeForId } from './products.ts';

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;
/** ไม่ส่ง since = ออเดอร์ที่สร้างใน N วันล่าสุด (ซิงค์ครั้งแรก) */
export const DEFAULT_LOOKBACK_DAYS = 7;

export interface ExportOrdersQuery {
  since: string | null;
  afterId: number;
  limit: number;
  statuses: OrderStatus[];
}

export type ParseResult = { ok: true; query: ExportOrdersQuery } | { ok: false; message: string };

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** อ่าน + ตรวจ query string · since ต้องเป็น ISO UTC แบบเดียวกับ updated_at (toISOString) */
export function parseExportOrdersQuery(p: URLSearchParams): ParseResult {
  const sinceRaw = (p.get('since') ?? '').trim();
  let since: string | null = null;
  if (sinceRaw) {
    if (!ISO_RE.test(sinceRaw) || Number.isNaN(Date.parse(sinceRaw))) {
      return { ok: false, message: 'since ต้องเป็นเวลา ISO UTC เช่น 2026-12-16T09:12:44.120Z' };
    }
    since = new Date(sinceRaw).toISOString(); // ทำให้เป็นรูปเดียวกับที่เก็บ (มีมิลลิวินาที 3 หลัก) เทียบสตริงได้ตรง
  }

  const afterRaw = (p.get('after_id') ?? '').trim();
  let afterId = 0;
  if (afterRaw) {
    if (!/^\d+$/.test(afterRaw)) return { ok: false, message: 'after_id ต้องเป็นจำนวนเต็มไม่ติดลบ' };
    afterId = Number(afterRaw);
  }

  const limitRaw = (p.get('limit') ?? '').trim();
  let limit = DEFAULT_LIMIT;
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) return { ok: false, message: 'limit ต้องเป็นตัวเลข 1–500' };
    limit = Math.min(Number(limitRaw), MAX_LIMIT);
  }

  const statuses: OrderStatus[] = [];
  for (const s of (p.get('status') ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!(ORDER_STATUSES as readonly string[]).includes(s)) return { ok: false, message: `ไม่รู้จักสถานะ ${s}` };
    if (!statuses.includes(s as OrderStatus)) statuses.push(s as OrderStatus);
  }

  return { ok: true, query: { since, afterId, limit, statuses } };
}

interface OrderRow {
  id: number;
  ref: string;
  status: OrderStatus;
  method: string;
  customer_name: string;
  phone: string;
  email: string;
  address: string;
  location: string;
  wanted_at: string;
  note: string;
  payment_type: string;
  item_count: number;
  total_satang: number;
  grand_total_satang: number | null;
  source: string;
  created_at: string;
  updated_at: string;
}

interface ItemRow {
  order_id: number;
  line_no: number;
  product_id: string;
  name: string;
  category: string;
  unit_price_satang: number;
  qty: number;
}

export interface ExportOrderItem {
  line_no: number;
  product_id: string;
  /** CODE NUMBER ของหลังบ้าน (DEPS017) · product_id ไม่ใช่ตัวเลข = '' */
  code_number: string;
  name: string;
  category: string;
  unit_price: number;
  qty: number;
}

export interface ExportOrder {
  id: number;
  ref: string;
  status: OrderStatus;
  status_label: string;
  method: string;
  customer_name: string;
  phone: string;
  email: string;
  address: string;
  location: string;
  /** เวลาไทย 'YYYY-MM-DDTHH:MM' (ไม่มี timezone) ตามที่เก็บ */
  wanted_at: string;
  note: string;
  payment_type: string;
  item_count: number;
  /** ค่าสินค้า (บาท) ยังไม่รวมค่าส่ง */
  total: number;
  /** ยอดสุทธิ (บาท) · null = ยังไม่รู้ */
  grand_total: number | null;
  source: string;
  created_at: string;
  updated_at: string;
  items: ExportOrderItem[];
}

const baht = (satang: number) => satang / 100;

function productCode(productId: string): string {
  return /^\d+$/.test(productId) ? codeForId(Number(productId)) : '';
}

export function toExportOrder(o: OrderRow, items: ItemRow[]): ExportOrder {
  return {
    id: o.id,
    ref: o.ref,
    status: o.status,
    status_label: STATUS_LABELS[o.status] ?? o.status,
    method: o.method,
    customer_name: o.customer_name,
    phone: o.phone,
    email: o.email ?? '',
    address: o.address,
    location: o.location,
    wanted_at: o.wanted_at,
    note: o.note,
    payment_type: o.payment_type ?? '',
    item_count: o.item_count,
    total: baht(o.total_satang),
    grand_total: o.grand_total_satang == null ? null : baht(o.grand_total_satang),
    source: o.source,
    created_at: o.created_at,
    updated_at: o.updated_at,
    items: items
      .slice()
      .sort((a, b) => a.line_no - b.line_no)
      .map((i) => ({
        line_no: i.line_no,
        product_id: i.product_id,
        code_number: productCode(i.product_id),
        name: i.name,
        category: i.category,
        unit_price: baht(i.unit_price_satang),
        qty: i.qty,
      })),
  };
}

/** ดึงออเดอร์หนึ่งหน้า (limit + 1 เพื่อรู้ has_more) + รายการสินค้าของหน้านั้นใน query เดียว */
export async function exportOrders(db: D1Database, q: ExportOrdersQuery, now = Date.now()) {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (q.since !== null) {
    where.push('(updated_at > ? OR (updated_at = ? AND id > ?))');
    binds.push(q.since, q.since, q.afterId);
  } else {
    where.push('created_at >= ?');
    binds.push(new Date(now - DEFAULT_LOOKBACK_DAYS * 86_400_000).toISOString());
    if (q.afterId > 0) {
      where.push('id > ?');
      binds.push(q.afterId);
    }
  }
  if (q.statuses.length) {
    where.push(`status IN (${q.statuses.map(() => '?').join(', ')})`);
    binds.push(...q.statuses);
  }

  const res = await db
    .prepare(
      `SELECT id, ref, status, method, customer_name, phone, email, address, location, wanted_at, note, payment_type,
              item_count, total_satang, grand_total_satang, source, created_at, updated_at
       FROM orders WHERE ${where.join(' AND ')} ORDER BY updated_at ASC, id ASC LIMIT ?`,
    )
    .bind(...binds, q.limit + 1)
    .all<OrderRow>();
  const rows = res.results ?? [];
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;

  const itemsByOrder = new Map<number, ItemRow[]>();
  if (page.length) {
    // ส่งรหัสเป็น JSON ค่าเดียว — D1 รับ bound parameter ได้ไม่เกิน 100 ตัวต่อ query แต่หน้าหนึ่งมีได้ถึง MAX_LIMIT ออเดอร์
    const items = await db
      .prepare(
        `SELECT order_id, line_no, product_id, name, category, unit_price_satang, qty
         FROM order_items WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, line_no`,
      )
      .bind(JSON.stringify(page.map((o) => o.id)))
      .all<ItemRow>();
    for (const it of items.results ?? []) {
      const list = itemsByOrder.get(it.order_id);
      if (list) list.push(it);
      else itemsByOrder.set(it.order_id, [it]);
    }
  }

  const orders = page.map((o) => toExportOrder(o, itemsByOrder.get(o.id) ?? []));
  const last = page[page.length - 1];
  // หน้าว่าง: คืน cursor เดิม (ยังไม่มี since = ยังไม่มี cursor)
  const next = last ? { since: last.updated_at, after_id: last.id } : q.since !== null ? { since: q.since, after_id: q.afterId } : null;

  return { generated_at: new Date(now).toISOString(), count: orders.length, has_more: hasMore, next, orders };
}

export async function handleExportOrders(request: Request, env: Env, url: URL): Promise<Response> {
  const expected = (env.ORDERS_EXPORT_TOKEN ?? '').trim();
  if (!expected) return json({ error: 'export_not_configured', message: 'ยังไม่ได้ตั้ง ORDERS_EXPORT_TOKEN' }, 503);

  const auth = request.headers.get('Authorization') ?? '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!given || !(await tokenMatches(given, expected))) {
    return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }

  const parsed = parseExportOrdersQuery(url.searchParams);
  if (!parsed.ok) return json({ error: 'bad_request', message: parsed.message }, 400);

  return json(await exportOrders(env.DB, parsed.query));
}
