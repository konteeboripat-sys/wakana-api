-- /export/orders ไล่ cursor ตาม (updated_at, id) — ระบบภายในดึงออเดอร์ใหม่/ที่เปลี่ยนสถานะไปซิงค์
CREATE INDEX IF NOT EXISTS orders_updated ON orders (updated_at, id);
