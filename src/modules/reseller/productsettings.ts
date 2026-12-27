import { localizedLikeCondition, nowIso, rowBool, rowInt, rowJson, rowString, rowTime, type Db, type Tx } from '../../core/db';
import { ApiError, badRequest, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import {
  PRICING_MODE,
  PROFILE_STATUS,
  ResellerError,
  RULE_SOURCE,
  applyMarkupPercent,
  centsStr,
  parseDecimalString,
  productSettingResp,
  roundDiv,
  toProductSetting,
  type ResellerProductSettingRow,
  type ResellerProfileRow,
} from './common';
import { getProfileByID, getProfileByUserID } from './management';

export interface ResellerProductRow {
  id: number;
  category_id: number;
  slug: string;
  title_json: Record<string, unknown>;
  description_json: Record<string, unknown>;
  price_amount: string;
  cost_price_amount: string;
  is_active: boolean;
  sort_order: number;
  created_at: string | null;
  skus: ResellerSKURow[];
}

export interface ResellerSKURow {
  id: number;
  product_id: number;
  sku_code: string;
  spec_values_json: Record<string, unknown>;
  price_amount: string;
  cost_price_amount: string;
  is_active: boolean;
  sort_order: number;
}

function toSKU(row: Record<string, unknown>): ResellerSKURow {
  return {
    id: rowInt(row.id),
    product_id: rowInt(row.product_id),
    sku_code: rowString(row.sku_code),
    spec_values_json: rowJson<Record<string, unknown>>(row.spec_values_json, {}),
    price_amount: formatMoney(parseMoney(row.price_amount)),
    cost_price_amount: formatMoney(parseMoney(row.cost_price_amount)),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
  };
}

function toProduct(row: Record<string, unknown>, skus: ResellerSKURow[]): ResellerProductRow {
  return {
    id: rowInt(row.id),
    category_id: rowInt(row.category_id),
    slug: rowString(row.slug),
    title_json: rowJson<Record<string, unknown>>(row.title_json, {}),
    description_json: rowJson<Record<string, unknown>>(row.description_json, {}),
    price_amount: formatMoney(parseMoney(row.price_amount)),
    cost_price_amount: formatMoney(parseMoney(row.cost_price_amount)),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    skus,
  };
}

// ---------- pricing rules ----------

export interface PricingRule {
  mode: string;
  source: string;
  settingId: number | null;
  markupPercent: bigint;
  fixedMarkupAmount: bigint;
  fixedPriceAmount: bigint;
}

function applyPricingRule(setting: ResellerProductSettingRow, source: string, baseCents: bigint): { price: bigint; rule: PricingRule } {
  const rule: PricingRule = {
    mode: setting.pricing_mode.trim(),
    source,
    settingId: setting.id,
    markupPercent: parseMoney(setting.markup_percent),
    fixedMarkupAmount: parseMoney(setting.fixed_markup_amount),
    fixedPriceAmount: parseMoney(setting.fixed_price_amount),
  };
  switch (rule.mode) {
    case PRICING_MODE.markupPercent:
      return { price: applyMarkupPercent(baseCents, rule.markupPercent), rule };
    case PRICING_MODE.fixedMarkup:
      return { price: baseCents + rule.fixedMarkupAmount, rule };
    case PRICING_MODE.fixedPrice:
      return { price: rule.fixedPriceAmount, rule };
    case PRICING_MODE.inherit:
      return { price: baseCents, rule };
    default:
      throw new ResellerError('pricing_mode_invalid');
  }
}

export function resolveUnitAmount(
  profile: ResellerProfileRow | null,
  productSetting: ResellerProductSettingRow | null,
  skuSetting: ResellerProductSettingRow | null,
  baseCents: bigint,
): { price: bigint; rule: PricingRule } {
  if (skuSetting && skuSetting.pricing_mode.trim() !== PRICING_MODE.inherit) {
    return applyPricingRule(skuSetting, RULE_SOURCE.sku, baseCents);
  }
  if (productSetting && productSetting.pricing_mode.trim() !== PRICING_MODE.inherit) {
    return applyPricingRule(productSetting, RULE_SOURCE.product, baseCents);
  }
  if (profile) {
    const def = parseMoney(profile.default_markup_percent);
    if (def > 0n) {
      const rule: PricingRule = {
        mode: PRICING_MODE.markupPercent,
        source: RULE_SOURCE.profile,
        settingId: null,
        markupPercent: def,
        fixedMarkupAmount: 0n,
        fixedPriceAmount: 0n,
      };
      return { price: applyMarkupPercent(baseCents, def), rule };
    }
  }
  return {
    price: baseCents,
    rule: { mode: PRICING_MODE.inherit, source: RULE_SOURCE.inherit, settingId: null, markupPercent: 0n, fixedMarkupAmount: 0n, fixedPriceAmount: 0n },
  };
}

export function validateUnitAmount(
  profile: ResellerProfileRow | null,
  sku: { cost_price_amount: string } | null,
  baseCents: bigint,
  resellerCents: bigint,
): void {
  if (resellerCents <= 0n || resellerCents < baseCents) throw new ResellerError('price_below_base');
  if (sku) {
    const cost = parseMoney(sku.cost_price_amount);
    if (cost > 0n && resellerCents < cost) throw new ResellerError('price_below_base');
  }
  if (profile) {
    const maxMarkup = parseMoney(profile.max_markup_percent);
    if (maxMarkup > 0n && baseCents > 0n) {
      const implicit4 = roundDiv((resellerCents - baseCents) * 1000000n, baseCents);
      const max4 = maxMarkup * 100n;
      if (implicit4 > max4) throw new ResellerError('markup_exceeded');
    }
  }
}

// ---------- product setting input ----------

export interface ProductSettingInput {
  skuId: number;
  isListed: boolean;
  pricingMode: string;
  markupPercent: bigint;
  fixedMarkupAmount: bigint;
  fixedPriceAmount: bigint;
  sortOrder: number;
}

function parseOptionalDecimalField(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return 0n;
  const s = String(raw).trim();
  if (!s) return 0n;
  return parseDecimalString(s);
}

export function parseProductSettingsBody(body: unknown): ProductSettingInput[] {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const list = Array.isArray(src.settings) ? src.settings : [];
  const out: ProductSettingInput[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const markup = parseOptionalDecimalField(item.markup_percent);
    const fixedMarkup = parseOptionalDecimalField(item.fixed_markup_amount);
    const fixedPrice = parseOptionalDecimalField(item.fixed_price_amount);
    if (markup === null || fixedMarkup === null || fixedPrice === null) throw badRequest('error.bad_request');
    const skuIdNum = Number(item.sku_id ?? 0);
    const sortNum = Number(item.sort_order ?? 0);
    out.push({
      skuId: Number.isFinite(skuIdNum) && skuNumPositive(skuIdNum) ? Math.trunc(skuIdNum) : 0,
      isListed: item.is_listed === true,
      pricingMode: typeof item.pricing_mode === 'string' ? item.pricing_mode.trim() : '',
      markupPercent: markup,
      fixedMarkupAmount: fixedMarkup,
      fixedPriceAmount: fixedPrice,
      sortOrder: Number.isFinite(sortNum) ? Math.trunc(sortNum) : 0,
    });
  }
  return out;
}

function skuNumPositive(n: number): boolean {
  return n > 0;
}

function normalizePricingMode(raw: string): string {
  const mode = raw.trim() || PRICING_MODE.inherit;
  if (
    mode !== PRICING_MODE.inherit &&
    mode !== PRICING_MODE.markupPercent &&
    mode !== PRICING_MODE.fixedMarkup &&
    mode !== PRICING_MODE.fixedPrice
  ) {
    throw new ResellerError('pricing_mode_invalid');
  }
  return mode;
}

function buildSettingRow(
  profile: ResellerProfileRow,
  product: ResellerProductRow,
  input: ProductSettingInput,
): ResellerProductSettingRow {
  const mode = normalizePricingMode(input.pricingMode);
  return {
    id: 0,
    reseller_id: profile.id,
    product_id: product.id,
    sku_id: input.skuId,
    is_listed: input.isListed,
    pricing_mode: mode,
    markup_percent: centsStr(input.markupPercent),
    fixed_markup_amount: centsStr(input.fixedMarkupAmount),
    fixed_price_amount: centsStr(input.fixedPriceAmount),
    sort_order: input.sortOrder,
    created_at: null,
    updated_at: null,
  };
}

function normalizeProductSettingInput(
  profile: ResellerProfileRow,
  product: ResellerProductRow,
  input: ProductSettingInput,
): ResellerProductSettingRow {
  const setting = buildSettingRow(profile, product, input);
  if (!setting.is_listed) return setting;
  if (input.skuId > 0) {
    const sku = product.skus.find((s) => s.id === input.skuId);
    if (!sku || !sku.is_active) throw new ResellerError('product_sku_invalid');
    const base = parseMoney(sku.price_amount);
    const { price } = resolveUnitAmount(profile, null, setting, base);
    validateUnitAmount(profile, sku, base, price);
    return setting;
  }
  if (product.skus.length === 0) {
    const base = parseMoney(product.price_amount);
    const { price } = resolveUnitAmount(profile, setting, null, base);
    validateUnitAmount(profile, null, base, price);
    const cost = parseMoney(product.cost_price_amount);
    if (cost > 0n && price < cost) throw new ResellerError('price_below_base');
    return setting;
  }
  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const base = parseMoney(sku.price_amount);
    const { price } = resolveUnitAmount(profile, setting, null, base);
    validateUnitAmount(profile, sku, base, price);
  }
  return setting;
}

// ---------- product / setting queries ----------

async function loadProductWithSKUs(db: Db | Tx, productId: number, onlyActiveSKUs: boolean): Promise<ResellerProductRow | null> {
  const row = await db.get('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL LIMIT 1', [productId]);
  if (!row) return null;
  const skuSql = onlyActiveSKUs
    ? 'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order DESC, id ASC'
    : 'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC';
  const skuRows = await db.all(skuSql, [productId]);
  return toProduct(row, skuRows.map(toSKU));
}

async function loadSettingsForProducts(db: Db | Tx, resellerId: number, productIds: number[]): Promise<Map<number, ResellerProductSettingRow[]>> {
  const map = new Map<number, ResellerProductSettingRow[]>();
  if (!productIds.length) return map;
  const placeholders = productIds.map(() => '?').join(', ');
  const rows = await db.all(
    `SELECT * FROM reseller_product_settings
      WHERE reseller_id = ? AND product_id IN (${placeholders}) AND deleted_at IS NULL
      ORDER BY product_id ASC, sku_id ASC`,
    [resellerId, ...productIds],
  );
  for (const row of rows) {
    const setting = toProductSetting(row);
    const list = map.get(setting.product_id) || [];
    list.push(setting);
    map.set(setting.product_id, list);
  }
  return map;
}

interface EffectivePrices {
  effective: Map<number, bigint>;
  rules: Map<number, string>;
}

function computeProductEffectivePrices(
  profile: ResellerProfileRow,
  product: ResellerProductRow,
  settings: ResellerProductSettingRow[],
): EffectivePrices {
  const effective = new Map<number, bigint>();
  const rules = new Map<number, string>();
  const productSetting = settings.find((s) => s.sku_id === 0) || null;
  const skuSettings = new Map<number, ResellerProductSettingRow>();
  for (const s of settings) {
    if (s.sku_id > 0) skuSettings.set(s.sku_id, s);
  }
  if (productSetting && productSetting.is_listed) {
    const { price, rule } = resolveUnitAmount(profile, productSetting, null, parseMoney(product.price_amount));
    effective.set(0, price);
    rules.set(0, rule.source);
  }
  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const skuSetting = skuSettings.get(sku.id) || null;
    if (productSetting && !productSetting.is_listed) continue;
    if (skuSetting && !skuSetting.is_listed) continue;
    const { price, rule } = resolveUnitAmount(profile, productSetting, skuSetting, parseMoney(sku.price_amount));
    effective.set(sku.id, price);
    rules.set(sku.id, rule.source);
  }
  return { effective, rules };
}

export interface ProductSettingDetail {
  profile: ResellerProfileRow;
  product: ResellerProductRow;
  settings: ResellerProductSettingRow[];
  effective: Map<number, bigint>;
  rules: Map<number, string>;
}

function detailPresenter(detail: ProductSettingDetail): Record<string, unknown> {
  const productSetting = detail.settings.find((s) => s.sku_id === 0) || null;
  const out: Record<string, unknown> = {
    product: {
      id: detail.product.id,
      slug: detail.product.slug,
      title: detail.product.title_json,
      price_amount: detail.product.price_amount,
      is_active: detail.product.is_active,
    },
    skus: [],
  };
  if (productSetting) {
    const eff = detail.effective.get(0);
    out.product_setting = productSettingResp(productSetting, eff !== undefined ? formatMoney(eff) : undefined, detail.rules.get(0));
  }
  const skus: Array<Record<string, unknown>> = [];
  for (const sku of detail.product.skus) {
    const setting = detail.settings.find((s) => s.sku_id === sku.id) || null;
    const eff = detail.effective.get(sku.id);
    const entry: Record<string, unknown> = {
      id: sku.id,
      sku_code: sku.sku_code,
      spec_values: sku.spec_values_json,
      base_price_amount: sku.price_amount,
      is_active: sku.is_active,
    };
    if (setting) {
      entry.setting = productSettingResp(setting, eff !== undefined ? formatMoney(eff) : undefined, detail.rules.get(sku.id));
    }
    if (eff !== undefined) entry.effective_price_amount = formatMoney(eff);
    skus.push(entry);
  }
  out.skus = skus;
  return out;
}

async function requireActiveProfileByUser(c: Ctx, userId: number): Promise<ResellerProfileRow> {
  if (!userId) throw new ResellerError('not_found');
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  if (profile.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
  return profile;
}

async function requireActiveProfileByID(c: Ctx, resellerId: number): Promise<ResellerProfileRow> {
  if (!resellerId) throw new ResellerError('not_found');
  const profile = await getProfileByID(c.db, resellerId);
  if (!profile) throw new ResellerError('not_found');
  if (profile.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
  return profile;
}

async function getDetail(c: Ctx, profile: ResellerProfileRow, productId: number): Promise<ProductSettingDetail> {
  if (!productId) throw new ResellerError('not_found');
  const product = await loadProductWithSKUs(c.db, productId, true);
  if (!product) throw new ResellerError('not_found');
  const settingsMap = await loadSettingsForProducts(c.db, profile.id, [product.id]);
  const settings = settingsMap.get(product.id) || [];
  const { effective, rules } = computeProductEffectivePrices(profile, product, settings);
  return { profile, product, settings, effective, rules };
}

export interface ProductSettingUserListInput {
  page: number;
  pageSize: number;
  keyword?: string;
  categoryId?: number;
  configured?: string;
  listed?: string;
}

export async function listUserProductSettings(
  c: Ctx,
  userId: number,
  input: ProductSettingUserListInput,
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const profile = await requireActiveProfileByUser(c, userId);
  const where = ['products.deleted_at IS NULL', 'products.is_active = TRUE', 'EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = TRUE AND c.deleted_at IS NULL)'];
  const params: unknown[] = [];
  if (input.categoryId && input.categoryId > 0) {
    where.push('products.category_id = ?');
    params.push(input.categoryId);
  }
  const keyword = (input.keyword || '').trim();
  if (keyword) {
    const like = `%${keyword}%`;
    const numericId = /^\d+$/.test(keyword) ? Number(keyword) : 0;
    const cond = localizedLikeCondition(
      c.db.dialect,
      ['products.slug'],
      ['products.title_json', 'products.description_json'],
      like,
    );
    if (numericId > 0) {
      where.push(`(${cond.sql} OR products.id = ?)`);
      params.push(...cond.params, numericId);
    } else {
      where.push(`(${cond.sql})`);
      params.push(...cond.params);
    }
  }
  const configured = (input.configured || '').trim().toLowerCase();
  if (configured === 'configured') {
    where.push('EXISTS (SELECT 1 FROM reseller_product_settings rps WHERE rps.reseller_id = ? AND rps.product_id = products.id AND rps.deleted_at IS NULL)');
    params.push(profile.id);
  } else if (configured === 'unconfigured') {
    where.push('NOT EXISTS (SELECT 1 FROM reseller_product_settings rps WHERE rps.reseller_id = ? AND rps.product_id = products.id AND rps.deleted_at IS NULL)');
    params.push(profile.id);
  }
  const listed = (input.listed || '').trim().toLowerCase();
  if (listed === 'hidden') {
    where.push('EXISTS (SELECT 1 FROM reseller_product_settings rps WHERE rps.reseller_id = ? AND rps.product_id = products.id AND rps.is_listed = FALSE AND rps.deleted_at IS NULL)');
    params.push(profile.id);
  } else if (listed === 'listed') {
    where.push('NOT EXISTS (SELECT 1 FROM reseller_product_settings rps WHERE rps.reseller_id = ? AND rps.product_id = products.id AND rps.is_listed = FALSE AND rps.deleted_at IS NULL)');
    params.push(profile.id);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const page = input.page < 1 ? 1 : input.page;
  const pageSize = input.pageSize < 1 ? 20 : input.pageSize;
  const productRows = await c.db.all(
    `SELECT * FROM products WHERE ${whereSql} ORDER BY products.sort_order DESC, products.created_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const productIds = productRows.map((r) => rowInt(r.id));
  const settingsMap = await loadSettingsForProducts(c.db, profile.id, productIds);
  const out: Array<Record<string, unknown>> = [];
  for (const row of productRows) {
    const productId = rowInt(row.id);
    const skuRows = await c.db.all(
      'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order DESC, id ASC',
      [productId],
    );
    const product = toProduct(row, skuRows.map(toSKU));
    const settings = settingsMap.get(productId) || [];
    const { effective, rules } = computeProductEffectivePrices(profile, product, settings);
    out.push(detailPresenter({ profile, product, settings, effective, rules }));
  }
  return { rows: out, total };
}

export async function getUserProductSetting(c: Ctx, userId: number, productId: number): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByUser(c, userId);
  return detailPresenter(await getDetail(c, profile, productId));
}

export async function previewUserProductSettings(
  c: Ctx,
  userId: number,
  productId: number,
  input: ProductSettingInput[],
): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByUser(c, userId);
  return previewSettings(c, profile, productId, input);
}

export async function saveUserProductSettings(
  c: Ctx,
  userId: number,
  productId: number,
  input: ProductSettingInput[],
): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByUser(c, userId);
  await saveSettings(c, profile, productId, input);
  return detailPresenter(await getDetail(c, profile, productId));
}

export async function resetUserProductSetting(c: Ctx, userId: number, productId: number, skuId: number): Promise<void> {
  const profile = await requireActiveProfileByUser(c, userId);
  await deleteSetting(c, profile.id, productId, skuId);
}

export async function listAdminProductSettings(
  c: Ctx,
  input: {
    page: number;
    pageSize: number;
    resellerId?: number;
    userId?: number;
    productId?: number;
    keyword?: string;
    pricingMode?: string;
    configured?: string;
    listed?: string;
  },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['reseller_product_settings.deleted_at IS NULL'];
  const params: unknown[] = [];
  const joins: string[] = [];
  if (input.resellerId && input.resellerId > 0) {
    where.push('reseller_product_settings.reseller_id = ?');
    params.push(input.resellerId);
  }
  if (input.productId && input.productId > 0) {
    where.push('reseller_product_settings.product_id = ?');
    params.push(input.productId);
  }
  if (input.userId && input.userId > 0) {
    joins.push('JOIN reseller_profiles rp_filter ON rp_filter.id = reseller_product_settings.reseller_id AND rp_filter.deleted_at IS NULL');
    where.push('rp_filter.user_id = ?');
    params.push(input.userId);
  }
  const mode = (input.pricingMode || '').trim();
  if (mode) {
    where.push('reseller_product_settings.pricing_mode = ?');
    params.push(mode);
  }
  const listed = (input.listed || '').trim().toLowerCase();
  if (listed === 'hidden') {
    where.push('reseller_product_settings.is_listed = FALSE');
  } else if (listed === 'listed') {
    where.push('reseller_product_settings.is_listed = TRUE');
  }
  const keyword = (input.keyword || '').trim();
  if (keyword) {
    const like = `%${keyword.toLowerCase()}%`;
    joins.push('LEFT JOIN products p_keyword ON p_keyword.id = reseller_product_settings.product_id');
    joins.push('LEFT JOIN reseller_profiles rp_keyword ON rp_keyword.id = reseller_product_settings.reseller_id');
    joins.push('LEFT JOIN users u_keyword ON u_keyword.id = rp_keyword.user_id');
    where.push(
      '(LOWER(p_keyword.slug) LIKE ? OR LOWER(u_keyword.email) LIKE ? OR LOWER(u_keyword.display_name) LIKE ? OR CAST(reseller_product_settings.reseller_id AS TEXT) = ?)',
    );
    params.push(like, like, like, keyword);
  }
  const whereSql = where.join(' AND ');
  const joinSql = joins.join(' ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_product_settings ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = input.page < 1 ? 1 : input.page;
  const pageSize = input.pageSize < 1 ? 20 : input.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_product_settings.* FROM reseller_product_settings ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_product_settings.updated_at DESC, reseller_product_settings.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const setting = toProductSetting(row);
    const entry: Record<string, unknown> = {
      id: setting.id,
      reseller_id: setting.reseller_id,
      product_id: setting.product_id,
      sku_id: setting.sku_id,
      is_listed: setting.is_listed,
      pricing_mode: setting.pricing_mode,
      markup_percent: setting.markup_percent,
      fixed_markup_amount: setting.fixed_markup_amount,
      fixed_price_amount: setting.fixed_price_amount,
      sort_order: setting.sort_order,
      created_at: setting.created_at,
      updated_at: setting.updated_at,
    };
    const profile = await getProfileByID(c.db, setting.reseller_id);
    if (profile) {
      const profileRef: Record<string, unknown> = {
        id: profile.id,
        user_id: profile.user_id,
        status: profile.status,
        settlement_status: profile.settlement_status,
      };
      if (profile.user) profileRef.user = { id: profile.user.id, email: profile.user.email, display_name: profile.user.display_name };
      entry.profile = profileRef;
    }
    const productRow = await c.db.get('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL LIMIT 1', [setting.product_id]);
    if (productRow) {
      entry.product = {
        id: rowInt(productRow.id),
        slug: rowString(productRow.slug),
        title: rowJson<Record<string, unknown>>(productRow.title_json, {}),
        price_amount: formatMoney(parseMoney(productRow.price_amount)),
        is_active: rowBool(productRow.is_active),
      };
    }
    out.push(entry);
  }
  return { rows: out, total };
}

export async function summarizeAdminSettings(c: Ctx, resellerId: number): Promise<Record<string, number>> {
  if (!resellerId) return { configured_products: 0, hidden_products: 0, sku_overrides: 0, pricing_overrides: 0 };
  const base = 'FROM reseller_product_settings WHERE reseller_id = ? AND deleted_at IS NULL';
  const configured = await c.db.get<{ c: unknown }>(`SELECT COUNT(DISTINCT product_id) AS c ${base}`, [resellerId]);
  const hidden = await c.db.get<{ c: unknown }>(`SELECT COUNT(DISTINCT product_id) AS c ${base} AND is_listed = FALSE`, [resellerId]);
  const skuOverrides = await c.db.get<{ c: unknown }>(`SELECT COUNT(*) AS c ${base} AND sku_id > 0`, [resellerId]);
  const pricingOverrides = await c.db.get<{ c: unknown }>(`SELECT COUNT(*) AS c ${base} AND pricing_mode <> ?`, [resellerId, PRICING_MODE.inherit]);
  return {
    configured_products: rowInt(configured?.c),
    hidden_products: rowInt(hidden?.c),
    sku_overrides: rowInt(skuOverrides?.c),
    pricing_overrides: rowInt(pricingOverrides?.c),
  };
}

export async function getAdminProductSetting(c: Ctx, resellerId: number, productId: number): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByID(c, resellerId);
  return detailPresenter(await getDetail(c, profile, productId));
}

export async function previewAdminProductSettings(
  c: Ctx,
  resellerId: number,
  productId: number,
  input: ProductSettingInput[],
): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByID(c, resellerId);
  return previewSettings(c, profile, productId, input);
}

export async function saveAdminProductSettings(
  c: Ctx,
  resellerId: number,
  productId: number,
  input: ProductSettingInput[],
): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByID(c, resellerId);
  await saveSettings(c, profile, productId, input);
  return detailPresenter(await getDetail(c, profile, productId));
}

export async function resetAdminProductSetting(c: Ctx, resellerId: number, productId: number, skuId: number): Promise<void> {
  const profile = await requireActiveProfileByID(c, resellerId);
  await deleteSetting(c, profile.id, productId, skuId);
}

// ---------- save / preview / delete ----------

async function saveSettings(c: Ctx, profile: ResellerProfileRow, productId: number, input: ProductSettingInput[]): Promise<void> {
  if (!productId) throw new ResellerError('not_found');
  const product = await loadProductWithSKUs(c.db, productId, false);
  if (!product) throw new ResellerError('not_found');
  const normalized: ResellerProductSettingRow[] = [];
  for (const item of input) {
    normalized.push(normalizeProductSettingInput(profile, product, item));
  }
  const now = nowIso();
  const newIds: number[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const existing = await c.db.get(
      'SELECT id FROM reseller_product_settings WHERE reseller_id = ? AND product_id = ? AND sku_id = ? ORDER BY id ASC LIMIT 1',
      [profile.id, product.id, normalized[i].sku_id],
    );
    if (!existing) newIds.push(await c.db.nextId('reseller_product_settings'));
    else newIds.push(0);
  }
  await c.db.tx(async (tx) => {
    for (let i = 0; i < normalized.length; i++) {
      const setting = normalized[i];
      const existing = await tx.get(
        'SELECT id FROM reseller_product_settings WHERE reseller_id = ? AND product_id = ? AND sku_id = ? ORDER BY id ASC LIMIT 1',
        [profile.id, product.id, setting.sku_id],
      );
      if (!existing) {
        await tx.run(
          `INSERT INTO reseller_product_settings
             (id, reseller_id, product_id, sku_id, is_listed, pricing_mode, markup_percent, fixed_markup_amount,
              fixed_price_amount, sort_order, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          [
            newIds[i],
            profile.id,
            product.id,
            setting.sku_id,
            setting.is_listed,
            setting.pricing_mode,
            setting.markup_percent,
            setting.fixed_markup_amount,
            setting.fixed_price_amount,
            setting.sort_order,
            now,
            now,
          ],
        );
        continue;
      }
      await tx.run(
        `UPDATE reseller_product_settings
            SET is_listed = ?, pricing_mode = ?, markup_percent = ?, fixed_markup_amount = ?, fixed_price_amount = ?,
                sort_order = ?, deleted_at = NULL, updated_at = ?
          WHERE id = ?`,
        [
          setting.is_listed,
          setting.pricing_mode,
          setting.markup_percent,
          setting.fixed_markup_amount,
          setting.fixed_price_amount,
          setting.sort_order,
          now,
          rowInt(existing.id),
        ],
      );
    }
  });
}

async function deleteSetting(c: Ctx, resellerId: number, productId: number, skuId: number): Promise<void> {
  if (!resellerId || !productId) return;
  const now = nowIso();
  await c.db.run(
    'UPDATE reseller_product_settings SET deleted_at = ?, updated_at = ? WHERE reseller_id = ? AND product_id = ? AND sku_id = ? AND deleted_at IS NULL',
    [now, now, resellerId, productId, skuId],
  );
}

function previewErrorCode(err: unknown): string {
  if (!err) return '';
  if (err instanceof ResellerError) {
    if (err.code === 'markup_exceeded') return 'markup_exceeded';
    return 'price_invalid';
  }
  return 'price_invalid';
}

function previewValidateProductRuleAcrossSKUs(
  profile: ResellerProfileRow,
  product: ResellerProductRow,
  productSetting: ResellerProductSettingRow,
): { valid: boolean; errorCode: string } {
  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const base = parseMoney(sku.price_amount);
    try {
      const { price } = resolveUnitAmount(profile, productSetting, null, base);
      validateUnitAmount(profile, sku, base, price);
    } catch (err) {
      return { valid: false, errorCode: previewErrorCode(err) };
    }
  }
  return { valid: true, errorCode: '' };
}

async function previewSettings(
  c: Ctx,
  profile: ResellerProfileRow,
  productId: number,
  input: ProductSettingInput[],
): Promise<Record<string, unknown>> {
  if (!productId) throw new ResellerError('not_found');
  const product = await loadProductWithSKUs(c.db, productId, true);
  if (!product) throw new ResellerError('not_found');

  let productSetting: ResellerProductSettingRow | null = null;
  const skuSettings = new Map<number, ResellerProductSettingRow>();
  for (const item of input) {
    const setting = buildSettingRow(profile, product, item);
    if (item.skuId === 0) productSetting = setting;
    else skuSettings.set(item.skuId, setting);
  }

  const items: Array<Record<string, unknown>> = [];
  const productBase = parseMoney(product.price_amount);
  const productItem: Record<string, unknown> = {
    sku_id: 0,
    is_listed: productSetting === null || productSetting.is_listed,
    base_price_amount: formatMoney(productBase),
    effective_price_amount: '0.00',
    valid: true,
  };
  if (productSetting && productSetting.is_listed) {
    const { price } = resolveUnitAmount(profile, productSetting, null, productBase);
    productItem.effective_price_amount = formatMoney(price);
    if (product.skus.length === 0) {
      let valid = true;
      let errorCode = '';
      try {
        validateUnitAmount(profile, null, productBase, price);
        const cost = parseMoney(product.cost_price_amount);
        if (cost > 0n && price < cost) throw new ResellerError('price_below_base');
      } catch (err) {
        valid = false;
        errorCode = previewErrorCode(err);
      }
      productItem.valid = valid;
      if (errorCode) productItem.error_code = errorCode;
    } else {
      const res = previewValidateProductRuleAcrossSKUs(profile, product, productSetting);
      productItem.valid = res.valid;
      if (res.errorCode) productItem.error_code = res.errorCode;
    }
  }
  items.push(productItem);

  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const skuSetting = skuSettings.get(sku.id) || null;
    const base = parseMoney(sku.price_amount);
    const item: Record<string, unknown> = {
      sku_id: sku.id,
      is_listed: true,
      base_price_amount: formatMoney(base),
      effective_price_amount: '0.00',
      valid: true,
    };
    if ((productSetting && !productSetting.is_listed) || (skuSetting && !skuSetting.is_listed)) {
      item.is_listed = false;
      items.push(item);
      continue;
    }
    let price = base;
    let valid = true;
    let errorCode = '';
    try {
      const resolved = resolveUnitAmount(profile, productSetting, skuSetting, base);
      price = resolved.price;
      validateUnitAmount(profile, sku, base, price);
    } catch (err) {
      valid = false;
      errorCode = previewErrorCode(err);
    }
    item.effective_price_amount = formatMoney(price);
    item.valid = valid;
    if (errorCode) item.error_code = errorCode;
    items.push(item);
  }
  return { items };
}

export { ApiError };
