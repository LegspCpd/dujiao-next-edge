import { rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { invalidatePublicConfigCache } from '../../core/settings';
import { applyAutoStockCounts, mapProduct, mapSku, type ProductRow } from '../catalog/public';

function adminCategory(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    parent_id: rowInt(row.parent_id),
    slug: rowString(row.slug),
    name: rowJson(row.name_json, {}),
    icon: rowString(row.icon),
    sort_order: rowInt(row.sort_order),
    is_active: rowBool(row.is_active),
    created_at: rowTime(row.created_at),
  };
}

export function adminSku(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    product_id: rowInt(row.product_id),
    sku_code: rowString(row.sku_code),
    spec_values: rowJson(row.spec_values_json, {}),
    price_amount: moneyStr(row.price_amount),
    cost_price_amount: moneyStr(row.cost_price_amount),
    manual_stock_total: rowInt(row.manual_stock_total),
    manual_stock_locked: rowInt(row.manual_stock_locked),
    manual_stock_sold: rowInt(row.manual_stock_sold),
    auto_stock_available: 0,
    auto_stock_total: 0,
    auto_stock_locked: 0,
    auto_stock_sold: 0,
    upstream_stock: 0,
    ...(row.affiliate_rate_percent !== null && row.affiliate_rate_percent !== undefined
      ? { affiliate_rate_percent: moneyStr(row.affiliate_rate_percent) }
      : {}),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function adminProduct(row: Record<string, unknown>, skus: Array<Record<string, unknown>>, category?: Record<string, unknown>): Record<string, unknown> {
  const wholesale = rowJson<unknown>(row.wholesale_prices, []);
  const images = rowJson<unknown>(row.images, []);
  const tags = rowJson<unknown>(row.tags, []);
  const out: Record<string, unknown> = {
    id: rowInt(row.id),
    category_id: rowInt(row.category_id),
    slug: rowString(row.slug),
    seo_meta: rowJson(row.seo_meta_json, {}),
    title: rowJson(row.title_json, {}),
    description: rowJson(row.description_json, {}),
    content: rowJson(row.content_json, {}),
    instructions: rowJson(row.instructions_json, {}),
    price_amount: moneyStr(row.price_amount),
    cost_price_amount: moneyStr(row.cost_price_amount),
    wholesale_prices: Array.isArray(wholesale) ? wholesale : [],
    images: Array.isArray(images) ? images : [],
    tags: Array.isArray(tags) ? tags : [],
    purchase_type: rowString(row.purchase_type) || 'member',
    min_purchase_quantity: rowInt(row.min_purchase_quantity),
    max_purchase_quantity: rowInt(row.max_purchase_quantity),
    stock_display_mode: rowString(row.stock_display_mode) || 'exact',
    fulfillment_type: rowString(row.fulfillment_type) || 'manual',
    manual_form_schema: rowJson(row.manual_form_schema_json, {}),
    manual_stock_total: rowInt(row.manual_stock_total),
    manual_stock_locked: rowInt(row.manual_stock_locked),
    manual_stock_sold: rowInt(row.manual_stock_sold),
    payment_channel_ids: rowString(row.payment_channel_ids),
    ...(row.affiliate_rate_percent !== null && row.affiliate_rate_percent !== undefined
      ? { affiliate_rate_percent: moneyStr(row.affiliate_rate_percent) }
      : {}),
    auto_stock_available: 0,
    auto_stock_total: 0,
    auto_stock_locked: 0,
    auto_stock_sold: 0,
    is_mapped: rowBool(row.is_mapped),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    skus,
  };
  if (category) out.category = category;
  return out;
}

async function loadAdminProduct(db: Db, id: number): Promise<Record<string, unknown> | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) return null;
  const skuRows = await db.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
    [id],
  );
  const catRow = await db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [rowInt(row.category_id)]);
  const skus = skuRows.map(adminSku);
  const product = adminProduct(row, skus, catRow ? adminCategory(catRow) : undefined);
  if (rowString(row.fulfillment_type) === 'auto') {
    const counts = await db.all<Record<string, unknown>>(
      `SELECT sku_id, status, COUNT(*) AS total FROM card_secrets WHERE product_id = ? AND deleted_at IS NULL GROUP BY sku_id, status`,
      [id],
    );
    const bySku = new Map<number, { available: number; reserved: number; used: number }>();
    for (const c of counts) {
      const sid = rowInt(c.sku_id);
      const entry = bySku.get(sid) ?? { available: 0, reserved: 0, used: 0 };
      const status = rowString(c.status);
      const total = rowInt(c.total);
      if (status === 'available') entry.available += total;
      else if (status === 'reserved') entry.reserved += total;
      else if (status === 'used') entry.used += total;
      bySku.set(sid, entry);
    }
    let totalAvailable = 0;
    let totalReserved = 0;
    let totalUsed = 0;
    for (const sku of skus) {
      const entry = bySku.get(rowInt(sku.id)) ?? { available: 0, reserved: 0, used: 0 };
      sku.auto_stock_available = entry.available;
      sku.auto_stock_total = entry.available + entry.reserved + entry.used;
      sku.auto_stock_locked = entry.reserved;
      sku.auto_stock_sold = entry.used;
      totalAvailable += entry.available;
      totalReserved += entry.reserved;
      totalUsed += entry.used;
    }
    product.auto_stock_available = totalAvailable;
    product.auto_stock_total = totalAvailable + totalReserved + totalUsed;
    product.auto_stock_locked = totalReserved;
    product.auto_stock_sold = totalUsed;
  }
  return product;
}

// ---------- Categories ----------

export async function adminListCategories(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM categories WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
  );
  return ok(c, rows.map(adminCategory));
}

export async function adminCreateCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const slug = String(body.slug ?? '').trim();
  const name = body.name && typeof body.name === 'object' ? body.name : null;
  if (!slug || !name) throw badRequest('error.bad_request');
  const dup = await c.db.get('SELECT id FROM categories WHERE slug = ? AND deleted_at IS NULL', [slug]);
  if (dup) throw new ApiError(400, 'error.slug_exists');
  const parentId = Number(body.parent_id ?? 0) || 0;
  if (parentId > 0) {
    const parent = await c.db.get('SELECT id FROM categories WHERE id = ? AND deleted_at IS NULL', [parentId]);
    if (!parent) throw new ApiError(400, 'error.category_parent_invalid');
  }
  const now = new Date().toISOString();
  const id = await c.db.nextId('categories');
  await c.db.run(
    `INSERT INTO categories (id, parent_id, slug, name_json, icon, sort_order, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
    [id, parentId, slug, JSON.stringify(name), String(body.icon ?? ''), Number(body.sort_order ?? 0) || 0, now],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id]);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, adminCategory(row!));
}

export async function adminUpdateCategory(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.category_not_found');
  const body = await readJson<any>(c);
  const slug = String(body.slug ?? rowString(existing.slug)).trim();
  const name = body.name && typeof body.name === 'object' ? body.name : rowJson(existing.name_json, {});
  const dup = await c.db.get('SELECT id FROM categories WHERE slug = ? AND id <> ? AND deleted_at IS NULL', [slug, id]);
  if (dup) throw new ApiError(400, 'error.slug_used');
  const parentId = body.parent_id === undefined ? rowInt(existing.parent_id) : Number(body.parent_id) || 0;
  if (parentId === id) throw new ApiError(400, 'error.category_parent_invalid');
  if (parentId > 0) {
    const parent = await c.db.get('SELECT id FROM categories WHERE id = ? AND deleted_at IS NULL', [parentId]);
    if (!parent) throw new ApiError(400, 'error.category_parent_invalid');
  }
  await c.db.run(
    `UPDATE categories SET parent_id = ?, slug = ?, name_json = ?, icon = ?, sort_order = ? WHERE id = ?`,
    [
      parentId,
      slug,
      JSON.stringify(name),
      body.icon === undefined ? rowString(existing.icon) : String(body.icon ?? ''),
      body.sort_order === undefined ? rowInt(existing.sort_order) : Number(body.sort_order) || 0,
      id,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id]);
  return ok(c, adminCategory(row!));
}

export async function adminPatchCategoryActive(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  await c.db.run('UPDATE categories SET is_active = ? WHERE id = ? AND deleted_at IS NULL', [Boolean(body.is_active), id]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id]);
  if (!row) throw new ApiError(404, 'error.category_not_found');
  return ok(c, adminCategory(row));
}

export async function adminDeleteCategory(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const used = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM products WHERE category_id = ? AND deleted_at IS NULL',
    [id],
  );
  if (rowInt(used?.total) > 0) throw new ApiError(400, 'error.category_in_use');
  await c.db.run('UPDATE categories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, null);
}

// ---------- Products ----------

export async function adminListProducts(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const categoryId = q(c, 'category_id').trim();
  if (categoryId && categoryId !== 'all') {
    const cid = Number(categoryId);
    if (Number.isFinite(cid) && cid > 0) {
      where.push('category_id = ?');
      params.push(cid);
    }
  }
  const search = q(c, 'search').trim();
  if (search) {
    where.push('(slug LIKE ? OR title_json LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  const fulfillmentType = q(c, 'fulfillment_type').trim();
  if (fulfillmentType) {
    where.push('fulfillment_type = ?');
    params.push(fulfillmentType);
  }
  const isActive = q(c, 'is_active').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(isActive)) where.push('is_active = TRUE');
  else if (['0', 'false', 'no', 'off'].includes(isActive)) where.push('is_active = FALSE');
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM products WHERE ${whereSql} ORDER BY sort_order DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const id = rowInt(row.id);
    const skuRows = await c.db.all<Record<string, unknown>>(
      'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
      [id],
    );
    const skus = skuRows.map(adminSku);
    const product = adminProduct(row, skus);
    if (rowString(row.fulfillment_type) === 'auto') {
      const counts = await c.db.all<Record<string, unknown>>(
        `SELECT sku_id, status, COUNT(*) AS total FROM card_secrets WHERE product_id = ? AND deleted_at IS NULL GROUP BY sku_id, status`,
        [id],
      );
      let available = 0;
      let reserved = 0;
      let used = 0;
      for (const cRow of counts) {
        const status = rowString(cRow.status);
        const t = rowInt(cRow.total);
        if (status === 'available') available += t;
        else if (status === 'reserved') reserved += t;
        else if (status === 'used') used += t;
      }
      product.auto_stock_available = available;
      product.auto_stock_total = available + reserved + used;
      product.auto_stock_locked = reserved;
      product.auto_stock_sold = used;
    }
    items.push(product);
  }
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const product = await loadAdminProduct(c.db, id);
  if (!product) throw new ApiError(404, 'error.product_not_found');
  return ok(c, product);
}

interface SkuInput {
  id: number;
  sku_code: string;
  spec_values: Record<string, unknown>;
  price_amount: string;
  cost_price_amount: string;
  manual_stock_total: number | null;
  affiliate_rate_percent: string | null | undefined;
  is_active: boolean;
  sort_order: number;
}

function parseProductBody(body: any): Record<string, any> {
  const categoryId = Number(body.category_id ?? 0) || 0;
  const slug = String(body.slug ?? '').trim();
  const title = body.title && typeof body.title === 'object' ? body.title : null;
  if (!categoryId || !slug || !title) throw badRequest('error.bad_request');
  const price = parseMoney(body.price_amount);
  if (price <= 0n) throw new ApiError(400, 'error.product_price_invalid');
  const skusRaw = Array.isArray(body.skus) ? body.skus : [];
  const skus: SkuInput[] = skusRaw.map((s: any) => ({
    id: Number(s.id ?? 0) || 0,
    sku_code: String(s.sku_code ?? '').trim(),
    spec_values: s.spec_values && typeof s.spec_values === 'object' ? s.spec_values : {},
    price_amount: formatMoney(parseMoney(s.price_amount)),
    cost_price_amount: formatMoney(parseMoney(s.cost_price_amount)),
    manual_stock_total: s.manual_stock_total === undefined || s.manual_stock_total === null ? null : Number(s.manual_stock_total),
    affiliate_rate_percent:
      s.affiliate_rate_percent === undefined ? undefined : s.affiliate_rate_percent === null ? null : formatMoney(parseMoney(s.affiliate_rate_percent)),
    is_active: s.is_active === undefined ? true : Boolean(s.is_active),
    sort_order: Number(s.sort_order ?? 0) || 0,
  }));
  for (const s of skus) {
    if (!s.sku_code) throw badRequest('error.bad_request');
    if (parseMoney(s.price_amount) <= 0n) throw new ApiError(400, 'error.product_price_invalid');
  }
  const wholesale = Array.isArray(body.wholesale_prices)
    ? body.wholesale_prices
        .map((w: any) => ({
          ...(Number(w.sku_id ?? 0) > 0 ? { sku_id: Number(w.sku_id) } : {}),
          ...(w.sku_code ? { sku_code: String(w.sku_code).trim() } : {}),
          min_quantity: Number(w.min_quantity ?? 0) || 0,
          unit_price: formatMoney(parseMoney(w.unit_price)),
        }))
        .filter((w: any) => w.min_quantity > 0 && parseMoney(w.unit_price) > 0n)
    : undefined;
  const paymentChannelIds = Array.isArray(body.payment_channel_ids)
    ? body.payment_channel_ids.map((x: any) => Number(x) || 0).filter((n: number) => n > 0)
    : undefined;
  return {
    category_id: categoryId,
    slug,
    seo_meta: body.seo_meta && typeof body.seo_meta === 'object' ? body.seo_meta : {},
    title,
    description: body.description && typeof body.description === 'object' ? body.description : {},
    content: body.content && typeof body.content === 'object' ? body.content : {},
    instructions: body.instructions && typeof body.instructions === 'object' ? body.instructions : {},
    manual_form_schema: body.manual_form_schema && typeof body.manual_form_schema === 'object' ? body.manual_form_schema : {},
    price_amount: formatMoney(price),
    cost_price_amount: formatMoney(parseMoney(body.cost_price_amount)),
    wholesale_prices: wholesale,
    images: Array.isArray(body.images) ? body.images.map(String) : [],
    tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
    purchase_type: String(body.purchase_type ?? 'member').trim() || 'member',
    min_purchase_quantity: Number(body.min_purchase_quantity ?? 0) || 0,
    max_purchase_quantity: Number(body.max_purchase_quantity ?? 0) || 0,
    stock_display_mode: String(body.stock_display_mode ?? 'exact').trim() || 'exact',
    fulfillment_type: String(body.fulfillment_type ?? 'manual').trim() || 'manual',
    manual_stock_total: body.manual_stock_total === undefined || body.manual_stock_total === null ? null : Number(body.manual_stock_total),
    skus,
    payment_channel_ids: paymentChannelIds,
    affiliate_rate_percent:
      body.affiliate_rate_percent === undefined ? undefined : body.affiliate_rate_percent === null ? null : formatMoney(parseMoney(body.affiliate_rate_percent)),
    is_active: body.is_active === undefined ? undefined : Boolean(body.is_active),
    sort_order: Number(body.sort_order ?? 0) || 0,
  };
}

async function syncSkus(db: Db, productId: number, skus: SkuInput[], defaultPrice: string, defaultStock: number | null, now: string): Promise<void> {
  const list: SkuInput[] = skus.length
    ? skus
    : [
        {
          id: 0,
          sku_code: 'DEFAULT',
          spec_values: {},
          price_amount: defaultPrice,
          cost_price_amount: '0.00',
          manual_stock_total: defaultStock,
          affiliate_rate_percent: undefined,
          is_active: true,
          sort_order: 0,
        },
      ];
  const keptIds: number[] = [];
  for (const s of list) {
    let existing: Record<string, unknown> | null = null;
    if (s.id > 0) {
      existing = await db.get<Record<string, unknown>>(
        'SELECT * FROM product_skus WHERE id = ? AND product_id = ?',
        [s.id, productId],
      );
    }
    if (!existing) {
      existing = await db.get<Record<string, unknown>>(
        'SELECT * FROM product_skus WHERE product_id = ? AND sku_code = ?',
        [productId, s.sku_code],
      );
    }
    if (existing) {
      const id = rowInt(existing.id);
      keptIds.push(id);
      const stock = s.manual_stock_total === null ? rowInt(existing.manual_stock_total) : s.manual_stock_total;
      const affiliate =
        s.affiliate_rate_percent === undefined
          ? existing.affiliate_rate_percent
          : s.affiliate_rate_percent;
      await db.run(
        `UPDATE product_skus SET sku_code = ?, spec_values_json = ?, price_amount = ?, cost_price_amount = ?,
          manual_stock_total = ?, affiliate_rate_percent = ?, is_active = ?, sort_order = ?, updated_at = ?, deleted_at = NULL
         WHERE id = ?`,
        [
          s.sku_code,
          JSON.stringify(s.spec_values),
          s.price_amount,
          s.cost_price_amount,
          stock,
          affiliate,
          s.is_active,
          s.sort_order,
          now,
          id,
        ],
      );
    } else {
      const id = await db.nextId('product_skus');
      keptIds.push(id);
      await db.run(
        `INSERT INTO product_skus (id, product_id, sku_code, spec_values_json, price_amount, cost_price_amount,
          manual_stock_total, manual_stock_locked, manual_stock_sold, affiliate_rate_percent, is_active, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
        [
          id,
          productId,
          s.sku_code,
          JSON.stringify(s.spec_values),
          s.price_amount,
          s.cost_price_amount,
          s.manual_stock_total ?? 0,
          s.affiliate_rate_percent === undefined ? null : s.affiliate_rate_percent,
          s.is_active,
          s.sort_order,
          now,
          now,
        ],
      );
    }
  }
  const existingRows = await db.all<Record<string, unknown>>(
    'SELECT id FROM product_skus WHERE product_id = ? AND deleted_at IS NULL',
    [productId],
  );
  for (const row of existingRows) {
    const id = rowInt(row.id);
    if (keptIds.includes(id)) continue;
    await db.run('UPDATE product_skus SET deleted_at = ?, is_active = FALSE WHERE id = ?', [now, id]);
  }
}

async function recomputeProductPrice(db: Db, productId: number, now: string): Promise<void> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT price_amount, cost_price_amount FROM product_skus WHERE product_id = ? AND deleted_at IS NULL AND is_active = TRUE',
    [productId],
  );
  if (!rows.length) return;
  let minPrice: bigint | null = null;
  let minCost: bigint | null = null;
  for (const r of rows) {
    const p = parseMoney(r.price_amount);
    const cst = parseMoney(r.cost_price_amount);
    if (minPrice === null || p < minPrice) minPrice = p;
    if (minCost === null || cst < minCost) minCost = cst;
  }
  if (minPrice !== null) {
    await db.run('UPDATE products SET price_amount = ?, cost_price_amount = ?, updated_at = ? WHERE id = ?', [
      formatMoney(minPrice),
      formatMoney(minCost ?? 0n),
      now,
      productId,
    ]);
  }
}

export async function adminCreateProduct(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parseProductBody(body);
  const category = await c.db.get('SELECT id FROM categories WHERE id = ? AND deleted_at IS NULL', [input.category_id]);
  if (!category) throw new ApiError(400, 'error.category_not_found');
  const dup = await c.db.get('SELECT id FROM products WHERE slug = ? AND deleted_at IS NULL', [input.slug]);
  if (dup) throw new ApiError(400, 'error.slug_exists');
  const now = new Date().toISOString();
  const id = await c.db.nextId('products');
  await c.db.run(
    `INSERT INTO products (id, category_id, slug, seo_meta_json, title_json, description_json, content_json, instructions_json,
      price_amount, cost_price_amount, wholesale_prices, images, tags, purchase_type, min_purchase_quantity, max_purchase_quantity,
      stock_display_mode, fulfillment_type, manual_form_schema_json, manual_stock_total, manual_stock_locked, manual_stock_sold,
      payment_channel_ids, affiliate_rate_percent, is_mapped, is_active, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?, ?)`,
    [
      id,
      input.category_id,
      input.slug,
      JSON.stringify(input.seo_meta),
      JSON.stringify(input.title),
      JSON.stringify(input.description),
      JSON.stringify(input.content),
      JSON.stringify(input.instructions),
      input.price_amount,
      input.cost_price_amount,
      JSON.stringify(input.wholesale_prices ?? []),
      JSON.stringify(input.images),
      JSON.stringify(input.tags),
      input.purchase_type,
      input.min_purchase_quantity,
      input.max_purchase_quantity,
      input.stock_display_mode,
      input.fulfillment_type,
      JSON.stringify(input.manual_form_schema),
      input.manual_stock_total ?? 0,
      input.payment_channel_ids ? JSON.stringify(input.payment_channel_ids) : '',
      input.affiliate_rate_percent === undefined ? null : input.affiliate_rate_percent,
      input.is_active === undefined ? false : input.is_active,
      input.sort_order,
      now,
      now,
    ],
  );
  await syncSkus(c.db, id, input.skus, input.price_amount, input.manual_stock_total, now);
  await recomputeProductPrice(c.db, id, now);
  const product = await loadAdminProduct(c.db, id);
  return ok(c, product);
}

export async function adminUpdateProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  const body = await readJson<any>(c);
  const input = parseProductBody(body);
  const category = await c.db.get('SELECT id FROM categories WHERE id = ? AND deleted_at IS NULL', [input.category_id]);
  if (!category) throw new ApiError(400, 'error.category_not_found');
  const dup = await c.db.get('SELECT id FROM products WHERE slug = ? AND id <> ? AND deleted_at IS NULL', [input.slug, id]);
  if (dup) throw new ApiError(400, 'error.slug_used');
  const now = new Date().toISOString();
  const wholesale = input.wholesale_prices === undefined ? rowString(existing.wholesale_prices) : JSON.stringify(input.wholesale_prices);
  const paymentChannels =
    input.payment_channel_ids === undefined ? rowString(existing.payment_channel_ids) : input.payment_channel_ids.length ? JSON.stringify(input.payment_channel_ids) : '';
  const affiliate =
    input.affiliate_rate_percent === undefined ? existing.affiliate_rate_percent : input.affiliate_rate_percent;
  const manualStock = input.manual_stock_total === null ? rowInt(existing.manual_stock_total) : input.manual_stock_total;
  await c.db.run(
    `UPDATE products SET category_id = ?, slug = ?, seo_meta_json = ?, title_json = ?, description_json = ?, content_json = ?,
      instructions_json = ?, price_amount = ?, cost_price_amount = ?, wholesale_prices = ?, images = ?, tags = ?, purchase_type = ?,
      min_purchase_quantity = ?, max_purchase_quantity = ?, stock_display_mode = ?, fulfillment_type = ?, manual_form_schema_json = ?,
      manual_stock_total = ?, payment_channel_ids = ?, affiliate_rate_percent = ?, is_active = ?, sort_order = ?, updated_at = ?
     WHERE id = ?`,
    [
      input.category_id,
      input.slug,
      JSON.stringify(input.seo_meta),
      JSON.stringify(input.title),
      JSON.stringify(input.description),
      JSON.stringify(input.content),
      JSON.stringify(input.instructions),
      input.price_amount,
      input.cost_price_amount,
      wholesale,
      JSON.stringify(input.images),
      JSON.stringify(input.tags),
      input.purchase_type,
      input.min_purchase_quantity,
      input.max_purchase_quantity,
      input.stock_display_mode,
      input.fulfillment_type,
      JSON.stringify(input.manual_form_schema),
      manualStock,
      paymentChannels,
      affiliate,
      input.is_active === undefined ? rowBool(existing.is_active) : input.is_active,
      input.sort_order,
      now,
      id,
    ],
  );
  await syncSkus(c.db, id, input.skus, input.price_amount, input.manual_stock_total, now);
  await recomputeProductPrice(c.db, id, now);
  const product = await loadAdminProduct(c.db, id);
  return ok(c, product);
}

export async function adminQuickUpdateProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  const body = await readJson<any>(c);
  const sets: string[] = [];
  const params: unknown[] = [];
  const allowed: Record<string, string> = {
    is_active: 'is_active',
    sort_order: 'sort_order',
    category_id: 'category_id',
    purchase_type: 'purchase_type',
    stock_display_mode: 'stock_display_mode',
    fulfillment_type: 'fulfillment_type',
    min_purchase_quantity: 'min_purchase_quantity',
    max_purchase_quantity: 'max_purchase_quantity',
    manual_stock_total: 'manual_stock_total',
  };
  for (const [key, col] of Object.entries(allowed)) {
    if (body[key] === undefined) continue;
    sets.push(`${col} = ?`);
    params.push(typeof body[key] === 'boolean' ? (body[key] ? 1 : 0) : body[key]);
  }
  if (body.payment_channel_ids !== undefined) {
    sets.push('payment_channel_ids = ?');
    params.push(Array.isArray(body.payment_channel_ids) && body.payment_channel_ids.length ? JSON.stringify(body.payment_channel_ids) : '');
  }
  if (!sets.length) return ok(c, await loadAdminProduct(c.db, id));
  sets.push('updated_at = ?');
  params.push(new Date().toISOString());
  params.push(id);
  await c.db.run(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`, params);
  return ok(c, await loadAdminProduct(c.db, id));
}

export async function adminUpdateWholesalePrices(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  const body = await readJson<any>(c);
  const raw = Array.isArray(body.wholesale_prices) ? body.wholesale_prices : Array.isArray(body) ? body : [];
  const tiers = raw
    .map((w: any) => ({
      ...(Number(w.sku_id ?? 0) > 0 ? { sku_id: Number(w.sku_id) } : {}),
      ...(w.sku_code ? { sku_code: String(w.sku_code).trim() } : {}),
      min_quantity: Number(w.min_quantity ?? 0) || 0,
      unit_price: formatMoney(parseMoney(w.unit_price)),
    }))
    .filter((w: any) => w.min_quantity > 0 && parseMoney(w.unit_price) > 0n);
  await c.db.run('UPDATE products SET wholesale_prices = ?, updated_at = ? WHERE id = ?', [
    JSON.stringify(tiers),
    new Date().toISOString(),
    id,
  ]);
  return ok(c, await loadAdminProduct(c.db, id));
}

export async function adminDeleteProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const now = new Date().toISOString();
  await c.db.run('UPDATE products SET deleted_at = ?, is_active = FALSE WHERE id = ? AND deleted_at IS NULL', [now, id]);
  await c.db.run('UPDATE product_skus SET deleted_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, id]);
  return ok(c, null);
}

function parseIds(body: any): number[] {
  const raw = Array.isArray(body.ids) ? body.ids : Array.isArray(body.product_ids) ? body.product_ids : [];
  const ids = raw.map((x: any) => Number(x) || 0).filter((n: number) => n > 0);
  if (!ids.length) throw badRequest('error.bad_request');
  return ids;
}

export async function adminBatchProductStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const active = Boolean(body.is_active);
  for (const id of ids) {
    await c.db.run('UPDATE products SET is_active = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      active,
      new Date().toISOString(),
      id,
    ]);
  }
  return ok(c, { updated: ids.length });
}

export async function adminBatchProductCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const categoryId = Number(body.category_id ?? 0) || 0;
  if (!categoryId) throw badRequest('error.bad_request');
  for (const id of ids) {
    await c.db.run('UPDATE products SET category_id = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      categoryId,
      new Date().toISOString(),
      id,
    ]);
  }
  return ok(c, { updated: ids.length });
}

export async function adminBatchProductStockDisplay(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const mode = String(body.stock_display_mode ?? 'exact').trim() || 'exact';
  for (const id of ids) {
    await c.db.run('UPDATE products SET stock_display_mode = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      mode,
      new Date().toISOString(),
      id,
    ]);
  }
  return ok(c, { updated: ids.length });
}

export async function adminBatchProductPurchaseType(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const purchaseType = String(body.purchase_type ?? 'member').trim() || 'member';
  for (const id of ids) {
    await c.db.run('UPDATE products SET purchase_type = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      purchaseType,
      new Date().toISOString(),
      id,
    ]);
  }
  return ok(c, { updated: ids.length });
}

export async function adminBatchDeleteProducts(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const now = new Date().toISOString();
  for (const id of ids) {
    await c.db.run('UPDATE products SET deleted_at = ?, is_active = FALSE WHERE id = ? AND deleted_at IS NULL', [now, id]);
    await c.db.run('UPDATE product_skus SET deleted_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, id]);
  }
  return ok(c, { deleted: ids.length });
}

export { applyAutoStockCounts, mapProduct, mapSku, type ProductRow };
