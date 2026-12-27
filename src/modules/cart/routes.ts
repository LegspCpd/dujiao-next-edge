import { requireUser } from '../../core/auth';
import { rowInt, rowString, type Db } from '../../core/db';
import { ApiError, badRequest, ok, readJson, type Ctx, type Router } from '../../core/http';
import { moneyStr } from '../../core/money';
import { getSiteConfig } from '../../core/settings';
import {
  applyPromotion,
  loadActivePromotions,
  type ProductRow,
  type SkuRow,
} from '../catalog/public';
import {
  loadProductById,
  manualSkuAvailable,
  productFulfillmentType,
  resolveProductSku,
  shouldEnforceManualSkuStock,
  validatePurchaseQuantity,
} from '../catalog/repo';

interface CartItemRow {
  id: number;
  product_id: number;
  sku_id: number;
  quantity: number;
  fulfillment_type: string;
}

async function listCartItems(db: Db, userId: number): Promise<CartItemRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM cart_items WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC',
    [userId],
  );
  return rows.map((row) => ({
    id: rowInt(row.id),
    product_id: rowInt(row.product_id),
    sku_id: rowInt(row.sku_id),
    quantity: rowInt(row.quantity),
    fulfillment_type: rowString(row.fulfillment_type),
  }));
}

async function softDeleteCartItem(db: Db, userId: number, productId: number, skuId: number): Promise<void> {
  const now = new Date().toISOString();
  if (skuId === 0) {
    await db.run('UPDATE cart_items SET deleted_at = ? WHERE user_id = ? AND product_id = ? AND deleted_at IS NULL', [
      now,
      userId,
      productId,
    ]);
    return;
  }
  await db.run(
    'UPDATE cart_items SET deleted_at = ? WHERE user_id = ? AND product_id = ? AND sku_id = ? AND deleted_at IS NULL',
    [now, userId, productId, skuId],
  );
}

function pickSku(product: ProductRow, rawSkuId: number): SkuRow | null {
  try {
    return resolveProductSku(product, rawSkuId);
  } catch {
    return null;
  }
}

export async function getCart(c: Ctx): Promise<Response> {
  const userId = c.user!.userId;
  const items = await listCartItems(c.db, userId);
  const site = await getSiteConfig(c.db);
  const currency = site.currency || 'CNY';
  const out: Array<Record<string, unknown>> = [];

  for (const item of items) {
    const product = await loadProductById(c.db, item.product_id);
    if (!product || !product.is_active) {
      await softDeleteCartItem(c.db, userId, item.product_id, item.sku_id);
      continue;
    }
    const sku = pickSku(product, item.sku_id);
    if (!sku || !sku.is_active) {
      await softDeleteCartItem(c.db, userId, item.product_id, item.sku_id);
      continue;
    }
    const fulfillmentType = productFulfillmentType(product);
    if (fulfillmentType === 'manual' && shouldEnforceManualSkuStock(product, sku) && manualSkuAvailable(sku) <= 0) {
      await softDeleteCartItem(c.db, userId, item.product_id, item.sku_id);
      continue;
    }
    const promotions = await loadActivePromotions(c.db, product.id);
    const applied = applyPromotion(sku.price_amount, item.quantity, promotions);
    const productFT = fulfillmentType === 'upstream' ? 'manual' : fulfillmentType;
    const cartFT = item.fulfillment_type === 'upstream' ? 'manual' : item.fulfillment_type || productFT;
    out.push({
      product_id: item.product_id,
      sku_id: sku.id,
      quantity: item.quantity,
      fulfillment_type: cartFT,
      unit_price: applied.price,
      original_price: moneyStr(sku.price_amount),
      currency,
      product: {
        slug: product.slug,
        title: product.title,
        price_amount: product.price_amount,
        images: product.images,
        tags: product.tags,
        purchase_type: product.purchase_type,
        min_purchase_quantity: product.min_purchase_quantity,
        max_purchase_quantity: product.max_purchase_quantity,
        fulfillment_type: productFT,
        is_active: product.is_active,
      },
    });
  }
  return ok(c, { items: out });
}

function parseCartBodyUint(raw: unknown, required: boolean): number {
  if (raw === undefined || raw === null) {
    if (required) throw badRequest('error.bad_request');
    return 0;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
    throw badRequest('error.bad_request');
  }
  if (required && raw === 0) throw badRequest('error.bad_request');
  return raw;
}

export async function upsertCartItem(c: Ctx): Promise<Response> {
  const userId = c.user!.userId;
  const body = await readJson<any>(c);
  const productId = parseCartBodyUint(body.product_id, true);
  const skuId = parseCartBodyUint(body.sku_id, false);
  if (typeof body.quantity !== 'number' || !Number.isInteger(body.quantity) || !Number.isSafeInteger(body.quantity)) {
    throw badRequest('error.bad_request');
  }
  if (body.quantity === 0) throw badRequest('error.bad_request');
  const quantity = body.quantity;

  if (quantity < 0) {
    await softDeleteCartItem(c.db, userId, productId, skuId);
    return ok(c, { updated: true });
  }

  const product = await loadProductById(c.db, productId);
  if (!product || !product.is_active) throw new ApiError(400, 'error.product_not_available');
  validatePurchaseQuantity(product, quantity);
  let sku: SkuRow;
  try {
    sku = resolveProductSku(product, skuId);
  } catch {
    throw new ApiError(400, 'error.order_item_invalid');
  }
  const fulfillmentType = productFulfillmentType(product);
  if (fulfillmentType !== 'manual' && fulfillmentType !== 'auto') {
    throw new ApiError(400, 'error.fulfillment_invalid');
  }
  if (fulfillmentType === 'manual' && shouldEnforceManualSkuStock(product, sku) && manualSkuAvailable(sku) < quantity) {
    throw new ApiError(400, 'error.manual_stock_insufficient');
  }

  const now = new Date().toISOString();
  const existing = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM cart_items WHERE user_id = ? AND product_id = ? AND sku_id = ?',
    [userId, productId, sku.id],
  );
  if (existing) {
    await c.db.run(
      'UPDATE cart_items SET quantity = ?, fulfillment_type = ?, updated_at = ?, deleted_at = NULL WHERE id = ?',
      [quantity, fulfillmentType, now, rowInt(existing.id)],
    );
  } else {
    const id = await c.db.nextId('cart_items');
    await c.db.run(
      `INSERT INTO cart_items (id, user_id, product_id, sku_id, quantity, fulfillment_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, productId, sku.id, quantity, fulfillmentType, now, now],
    );
  }
  return ok(c, { updated: true });
}

export async function deleteCartItem(c: Ctx): Promise<Response> {
  const userId = c.user!.userId;
  const rawProductId = String(c.params.product_id ?? '').trim();
  if (!/^\d+$/.test(rawProductId)) throw badRequest('error.order_item_invalid');
  const productId = Number(rawProductId);
  if (!Number.isSafeInteger(productId) || productId <= 0) throw badRequest('error.order_item_invalid');
  const rawSkuId = String(c.query.get('sku_id') ?? '').trim();
  let skuId = 0;
  if (rawSkuId) {
    if (!/^\d+$/.test(rawSkuId)) throw badRequest('error.order_item_invalid');
    skuId = Number(rawSkuId);
    if (!Number.isSafeInteger(skuId)) throw badRequest('error.order_item_invalid');
  }
  await softDeleteCartItem(c.db, userId, productId, skuId);
  return ok(c, { deleted: true });
}

export function registerCartRoutes(router: Router): void {
  router.get('/api/v1/cart', getCart, [requireUser()]);
  router.post('/api/v1/cart/items', upsertCartItem, [requireUser()]);
  router.delete('/api/v1/cart/items/:product_id', deleteCartItem, [requireUser()]);
}
