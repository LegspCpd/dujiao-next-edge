import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { localizedLikeCondition, rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  notFound,
  ok,
  okPage,
  pageParams,
  q,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { moneyStr } from '../../core/money';

const SUPPORTED_LOCALES = ['zh-CN', 'zh-TW', 'en-US'];
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseOptionalIntField(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) throw badRequest('error.bad_request');
    return raw;
  }
  throw badRequest('error.bad_request');
}

function parseOptionalUintField(raw: unknown): number | null {
  const value = parseOptionalIntField(raw);
  if (value === null) return null;
  if (value < 0) throw badRequest('error.bad_request');
  return value;
}

function parseOptionalBoolField(raw: unknown): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw;
  throw badRequest('error.bad_request');
}

function parseOptionalBoolQuery(raw: string): boolean | null {
  const value = (raw || '').trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (['1', 't', 'true'].includes(lower)) return true;
  if (['0', 'f', 'false'].includes(lower)) return false;
  throw badRequest('error.bad_request');
}

function parseNullableRfc3339(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw badRequest('error.bad_request');
  const value = raw.trim();
  if (!value) return null;
  if (!RFC3339_RE.test(value)) throw badRequest('error.bad_request');
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw badRequest('error.bad_request');
  return d.toISOString();
}

function parseParamUint(raw: unknown, errorKey: string): number {
  const value = String(raw ?? '').trim();
  if (!/^\d+$/.test(value)) throw new ApiError(400, errorKey);
  return Number(value);
}

function normalizeMultiLang(raw: unknown): Record<string, string> {
  const obj = isPlainObject(raw) ? raw : {};
  const out: Record<string, string> = {};
  for (const key of SUPPORTED_LOCALES) {
    const value = obj[key];
    out[key] = typeof value === 'string' ? value.trim() : '';
  }
  return out;
}

function mapPost(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    slug: rowString(row.slug),
    type: rowString(row.type),
    title: rowJson(row.title_json, {}),
    summary: rowJson(row.summary_json, {}),
    content: rowJson(row.content_json, {}),
    thumbnail: rowString(row.thumbnail),
    category_id: rowIntOrNull(row.category_id),
    is_published: rowBool(row.is_published),
    published_at: rowTime(row.published_at),
    created_at: rowTime(row.created_at),
  };
}

function mapPostCategory(row: Record<string, unknown>, children?: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    parent_id: rowIntOrNull(row.parent_id),
    slug: rowString(row.slug),
    name: rowJson(row.name_json, {}),
    icon: rowString(row.icon),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    ...(children && children.length ? { children } : {}),
  };
}

function mapBanner(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    name: rowString(row.name),
    position: rowString(row.position),
    title: rowJson(row.title_json, {}),
    subtitle: rowJson(row.subtitle_json, {}),
    image: rowString(row.image),
    mobile_image: rowString(row.mobile_image),
    link_type: rowString(row.link_type) || 'none',
    link_value: rowString(row.link_value),
    open_in_new_tab: rowBool(row.open_in_new_tab),
    is_active: rowBool(row.is_active),
    start_at: rowTime(row.start_at),
    end_at: rowTime(row.end_at),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function mapMedia(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    name: rowString(row.name),
    filename: rowString(row.filename),
    path: rowString(row.path),
    mime_type: rowString(row.mime_type),
    size: rowInt(row.size),
    scene: rowString(row.scene),
    width: rowInt(row.width),
    height: rowInt(row.height),
    created_at: rowTime(row.created_at),
  };
}

// ---------- Public ----------

export async function listPublicPosts(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const type = q(c, 'type').trim();
  const search = q(c, 'search').trim();
  const where = ['deleted_at IS NULL', 'is_published = ?'];
  const params: unknown[] = [true];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (search) {
    const cond = localizedLikeCondition(c.db.dialect, ['slug'], ['title_json'], `%${search}%`);
    where.push(`(${cond.sql})`);
    params.push(...cond.params);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM posts WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM posts WHERE ${whereSql} ORDER BY published_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((row) => {
    const p = mapPost(row);
    return {
      id: p.id,
      slug: p.slug,
      type: p.type,
      title: p.title,
      summary: p.summary,
      content: p.content,
      ...(p.thumbnail ? { thumbnail: p.thumbnail } : {}),
      published_at: p.published_at,
    };
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function getPublicPost(c: Ctx): Promise<Response> {
  const slug = (c.params.slug || '').trim();
  const row = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM posts WHERE slug = ? AND is_published = ? AND deleted_at IS NULL',
    [slug, true],
  );
  if (!row) throw new ApiError(404, 'error.post_not_found');
  const p = mapPost(row);
  const result: Record<string, unknown> = {
    id: p.id,
    slug: p.slug,
    type: p.type,
    title: p.title,
    summary: p.summary,
    content: p.content,
    ...(p.thumbnail ? { thumbnail: p.thumbnail } : {}),
    published_at: p.published_at,
  };
  if (p.type === 'blog') {
    const productRows = await c.db.all<Record<string, unknown>>(
      `SELECT p.id, p.slug, p.title_json, p.price_amount, p.images, p.is_active FROM post_products pp
       JOIN products p ON p.id = pp.product_id AND p.deleted_at IS NULL
       WHERE pp.post_id = ? ORDER BY pp.sort ASC, pp.id ASC`,
      [rowInt(row.id)],
    );
    const related = productRows
      .filter((r) => rowBool(r.is_active))
      .map((r) => {
        const images = rowJson<unknown>(r.images, []);
        const image = Array.isArray(images) && images.length ? String(images[0]) : '';
        return {
          id: rowInt(r.id),
          slug: rowString(r.slug),
          title: rowJson(r.title_json, {}),
          price_amount: moneyStr(r.price_amount),
          ...(image ? { image } : {}),
        };
      });
    if (related.length) result.related_products = related;
  }
  return ok(c, result);
}

export async function listPublicBanners(c: Ctx): Promise<Response> {
  const rawLimit = q(c, 'limit', '10');
  let limit = /^[+-]?\d+$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (!Number.isSafeInteger(limit) || limit <= 0) limit = 10;
  if (limit > 50) limit = 50;
  const now = new Date().toISOString();
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM banners WHERE deleted_at IS NULL AND is_active = TRUE AND position = 'home_hero'
     AND (start_at IS NULL OR start_at <= ?) AND (end_at IS NULL OR end_at >= ?)
     ORDER BY sort_order DESC, created_at DESC, id DESC LIMIT ?`,
    [now, now, limit],
  );
  const items = rows.map((row) => {
    const b = mapBanner(row);
    return {
      id: b.id,
      position: b.position,
      title: b.title,
      subtitle: b.subtitle,
      image: b.image,
      ...(b.mobile_image ? { mobile_image: b.mobile_image } : {}),
      link_type: b.link_type,
      ...(b.link_value ? { link_value: b.link_value } : {}),
      open_in_new_tab: b.open_in_new_tab,
    };
  });
  return ok(c, items);
}

export async function listPublicPostCategories(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM post_categories WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order ASC, id ASC',
  );
  return ok(
    c,
    rows.map((row) => ({
      id: rowInt(row.id),
      parent_id: rowInt(row.parent_id),
      slug: rowString(row.slug),
      name: rowJson(row.name_json, {}),
      icon: rowString(row.icon),
      sort_order: rowInt(row.sort_order),
    })),
  );
}

// ---------- Admin: posts ----------

export async function adminListPosts(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const type = q(c, 'type').trim();
  const search = q(c, 'search').trim();
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (search) {
    const cond = localizedLikeCondition(c.db.dialect, ['slug'], ['title_json'], `%${search}%`);
    where.push(`(${cond.sql})`);
    params.push(...cond.params);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM posts WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM posts WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapPost), buildPagination(page, pageSize, total));
}

interface PostInput {
  slug: string;
  type: string;
  title: Record<string, unknown>;
  summary: Record<string, unknown>;
  content: Record<string, unknown>;
  thumbnail: string;
  is_published: boolean | undefined;
  product_ids: number[] | undefined;
  category_id: number | null;
}

function parsePostBody(body: any): PostInput {
  if (!isPlainObject(body)) throw badRequest('error.bad_request');
  const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
  const type = typeof body.type === 'string' ? body.type.trim() : '';
  if (!slug || !type) throw badRequest('error.bad_request');
  if (type !== 'blog' && type !== 'notice') throw new ApiError(400, 'error.post_type_invalid');
  const title = isPlainObject(body.title) ? body.title : null;
  if (!title) throw badRequest('error.bad_request');
  let productIds: number[] | undefined;
  if (body.product_ids !== undefined && body.product_ids !== null) {
    if (!Array.isArray(body.product_ids)) throw badRequest('error.bad_request');
    productIds = body.product_ids.map((x: unknown) => {
      const parsed = parseOptionalUintField(x);
      if (parsed === null) throw badRequest('error.bad_request');
      return parsed;
    });
  }
  let categoryId: number | null = null;
  if (body.category_id !== undefined && body.category_id !== null) {
    const parsed = parseOptionalUintField(body.category_id);
    if (parsed === null) throw badRequest('error.bad_request');
    categoryId = parsed > 0 ? parsed : null;
  }
  if (body.summary !== undefined && body.summary !== null && !isPlainObject(body.summary)) throw badRequest('error.bad_request');
  if (body.content !== undefined && body.content !== null && !isPlainObject(body.content)) throw badRequest('error.bad_request');
  if (body.thumbnail !== undefined && body.thumbnail !== null && typeof body.thumbnail !== 'string') throw badRequest('error.bad_request');
  return {
    slug,
    type,
    title,
    summary: isPlainObject(body.summary) ? body.summary : {},
    content: isPlainObject(body.content) ? body.content : {},
    thumbnail: typeof body.thumbnail === 'string' ? body.thumbnail : '',
    is_published: parseOptionalBoolField(body.is_published) ?? undefined,
    product_ids: productIds,
    category_id: categoryId,
  };
}

async function validatePostCategoryAssignment(
  db: Db,
  postType: string,
  categoryId: number | null,
  currentCategoryId: number | null,
): Promise<void> {
  if (postType === 'notice') {
    if (categoryId && categoryId > 0) throw new ApiError(400, 'error.post_notice_category_unsupported');
    return;
  }
  if (!categoryId || categoryId <= 0) return;
  const category = await db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ? AND deleted_at IS NULL', [categoryId]);
  if (!category) throw new ApiError(400, 'error.post_category_invalid');
  const same = currentCategoryId !== null && currentCategoryId === categoryId;
  if (!rowBool(category.is_active) && !same) throw new ApiError(400, 'error.post_category_invalid');
  const children = await db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM post_categories WHERE parent_id = ? AND deleted_at IS NULL',
    [categoryId],
  );
  if (rowInt(children?.total) > 0 && !same) throw new ApiError(400, 'error.post_category_invalid');
}

function normalizeRelatedProductIds(ids: number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export async function adminCreatePost(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parsePostBody(body);
  await validatePostCategoryAssignment(c.db, input.type, input.category_id, null);
  const dup = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM posts WHERE slug = ? AND deleted_at IS NULL', [input.slug]);
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_exists');
  const now = new Date().toISOString();
  const id = await c.db.nextId('posts');
  const isPublished = input.is_published === undefined ? false : input.is_published;
  const relatedIds = input.product_ids !== undefined ? normalizeRelatedProductIds(input.product_ids) : null;
  const relationIds: number[] = [];
  if (relatedIds) {
    for (let i = 0; i < relatedIds.length; i++) relationIds.push(await c.db.nextId('post_products'));
  }
  await c.db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO posts (id, slug, type, title_json, summary_json, content_json, thumbnail, category_id, is_published, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.slug,
        input.type,
        JSON.stringify(input.title),
        JSON.stringify(input.summary),
        JSON.stringify(input.content),
        input.thumbnail,
        input.category_id,
        isPublished,
        isPublished ? now : null,
        now,
      ],
    );
    if (relatedIds) {
      for (let i = 0; i < relatedIds.length; i++) {
        await tx.run('INSERT INTO post_products (id, post_id, product_id, sort, created_at) VALUES (?, ?, ?, ?, ?)', [
          relationIds[i],
          id,
          relatedIds[i],
          i,
          now,
        ]);
      }
    }
  });
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM posts WHERE id = ?', [id]);
  return ok(c, mapPost(row!));
}

export async function adminUpdatePost(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.post_not_found');
  const body = await readJson<any>(c);
  const input = parsePostBody(body);
  await validatePostCategoryAssignment(c.db, input.type, input.category_id, rowIntOrNull(existing.category_id));
  const dup = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM posts WHERE slug = ? AND id <> ? AND deleted_at IS NULL', [
    input.slug,
    id,
  ]);
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_used');
  const now = new Date().toISOString();
  const wasPublished = rowBool(existing.is_published);
  let isPublished = wasPublished;
  let publishedAt = rowTime(existing.published_at);
  if (input.is_published !== undefined) {
    isPublished = input.is_published;
    if (isPublished && !wasPublished && publishedAt === null) publishedAt = now;
  }
  const relatedIds = input.product_ids !== undefined ? normalizeRelatedProductIds(input.product_ids) : null;
  const relationIds: number[] = [];
  if (relatedIds) {
    for (let i = 0; i < relatedIds.length; i++) relationIds.push(await c.db.nextId('post_products'));
  }
  await c.db.tx(async (tx) => {
    await tx.run(
      `UPDATE posts SET slug = ?, type = ?, title_json = ?, summary_json = ?, content_json = ?, thumbnail = ?, category_id = ?,
        is_published = ?, published_at = ? WHERE id = ?`,
      [
        input.slug,
        input.type,
        JSON.stringify(input.title),
        JSON.stringify(input.summary),
        JSON.stringify(input.content),
        input.thumbnail,
        input.category_id,
        isPublished,
        publishedAt,
        id,
      ],
    );
    if (relatedIds) {
      await tx.run('DELETE FROM post_products WHERE post_id = ?', [id]);
      for (let i = 0; i < relatedIds.length; i++) {
        await tx.run('INSERT INTO post_products (id, post_id, product_id, sort, created_at) VALUES (?, ?, ?, ?, ?)', [
          relationIds[i],
          id,
          relatedIds[i],
          i,
          now,
        ]);
      }
    }
  });
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM posts WHERE id = ?', [id]);
  return ok(c, mapPost(row!));
}

export async function adminDeletePost(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM posts WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.post_not_found');
  await c.db.run('UPDATE posts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, null);
}

export async function adminGetPostProducts(c: Ctx): Promise<Response> {
  const id = parseParamUint(c.params.id, 'error.invalid_id');
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT p.id, p.slug, p.title_json, p.images FROM post_products pp
     JOIN products p ON p.id = pp.product_id AND p.deleted_at IS NULL
     WHERE pp.post_id = ? ORDER BY pp.sort ASC, pp.id ASC`,
    [id],
  );
  return ok(
    c,
    rows.map((r) => {
      const images = rowJson<unknown>(r.images, []);
      const image = Array.isArray(images) && images.length ? String(images[0]) : '';
      return {
        id: rowInt(r.id),
        slug: rowString(r.slug),
        title: rowJson(r.title_json, {}),
        ...(image ? { image } : {}),
      };
    }),
  );
}

// ---------- Admin: post categories ----------

async function validatePostCategoryParent(db: Db, categoryId: number | null, parentId: number | null): Promise<void> {
  if (!parentId || parentId === 0) return;
  if (categoryId !== null && categoryId === parentId) throw new ApiError(400, 'error.category_parent_invalid');
  const parent = await db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ? AND deleted_at IS NULL', [parentId]);
  if (!parent || rowInt(parent.parent_id) !== 0) throw new ApiError(400, 'error.category_parent_invalid');
  if (categoryId !== null) {
    const existing = await db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ? AND deleted_at IS NULL', [categoryId]);
    if (existing && rowInt(existing.parent_id) === 0) {
      const children = await db.get<{ total: unknown }>(
        'SELECT COUNT(*) AS total FROM post_categories WHERE parent_id = ? AND deleted_at IS NULL',
        [categoryId],
      );
      if (rowInt(children?.total) > 0) throw new ApiError(400, 'error.category_parent_invalid');
    }
  }
}

export async function adminListPostCategories(c: Ctx): Promise<Response> {
  if (q(c, 'tree') === '1') {
    const rows = await c.db.all<Record<string, unknown>>(
      'SELECT * FROM post_categories WHERE deleted_at IS NULL ORDER BY sort_order ASC, id ASC',
    );
    const byId = new Map<number, Record<string, unknown>>();
    for (const row of rows) byId.set(rowInt(row.id), row);
    const childrenMap = new Map<number, Array<Record<string, unknown>>>();
    for (const row of rows) {
      const parentId = rowInt(row.parent_id);
      if (parentId > 0 && byId.has(parentId)) {
        const list = childrenMap.get(parentId) ?? [];
        list.push(row);
        childrenMap.set(parentId, list);
      }
    }
    const roots = rows.filter((row) => rowInt(row.parent_id) === 0);
    return ok(
      c,
      roots.map((root) => {
        const id = rowInt(root.id);
        const children = (childrenMap.get(id) ?? []).map((child) => mapPostCategory(child));
        return mapPostCategory(root, children);
      }),
    );
  }
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const rawParent = q(c, 'parent_id').trim();
  if (rawParent && /^\d+$/.test(rawParent)) {
    where.push('parent_id = ?');
    params.push(Number(rawParent));
  }
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM post_categories WHERE ${where.join(' AND ')} ORDER BY sort_order ASC, id ASC`,
    params,
  );
  return ok(c, rows.map((row) => mapPostCategory(row)));
}

export async function adminCreatePostCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
  const name = isPlainObject(body?.name) ? body.name : null;
  if (!slug || !name) throw badRequest('error.bad_request');
  const parentId = parseOptionalUintField(body.parent_id);
  const normalizedParent = parentId && parentId > 0 ? parentId : null;
  const icon = typeof body.icon === 'string' ? body.icon : '';
  const sortOrder = parseOptionalIntField(body.sort_order) ?? 0;
  await validatePostCategoryParent(c.db, null, normalizedParent);
  const dup = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM post_categories WHERE slug = ? AND deleted_at IS NULL',
    [slug],
  );
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_exists');
  const now = new Date().toISOString();
  const id = await c.db.nextId('post_categories');
  await c.db.run(
    `INSERT INTO post_categories (id, parent_id, slug, name_json, icon, is_active, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, TRUE, ?, ?, ?)`,
    [id, normalizedParent, slug, JSON.stringify(name), icon, sortOrder, now, now],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ?', [id]);
  return ok(c, mapPostCategory(row!));
}

export async function adminUpdatePostCategory(c: Ctx): Promise<Response> {
  const id = parseParamUint(c.params.id, 'error.bad_request');
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.post_category_not_found');
  const body = await readJson<any>(c);
  const parentId = parseOptionalUintField(body?.parent_id);
  const normalizedParent = parentId && parentId > 0 ? parentId : null;
  await validatePostCategoryParent(c.db, id, normalizedParent);
  const slug = typeof body?.slug === 'string' && body.slug.trim() ? body.slug.trim() : rowString(existing.slug);
  const name = isPlainObject(body?.name) ? body.name : rowJson(existing.name_json, {});
  const icon = typeof body?.icon === 'string' ? body.icon : '';
  const sortOrder = parseOptionalIntField(body?.sort_order) ?? 0;
  const dup = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM post_categories WHERE slug = ? AND id <> ? AND deleted_at IS NULL',
    [slug, id],
  );
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_used');
  await c.db.run(
    `UPDATE post_categories SET parent_id = ?, slug = ?, name_json = ?, icon = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
    [normalizedParent, slug, JSON.stringify(name), icon, sortOrder, new Date().toISOString(), id],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ?', [id]);
  return ok(c, mapPostCategory(row!));
}

export async function adminDeletePostCategory(c: Ctx): Promise<Response> {
  const id = parseParamUint(c.params.id, 'error.bad_request');
  const existing = await c.db.get('SELECT id FROM post_categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.post_category_not_found');
  const children = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM post_categories WHERE parent_id = ? AND deleted_at IS NULL',
    [id],
  );
  if (rowInt(children?.total) > 0) throw new ApiError(400, 'error.post_category_in_use');
  const posts = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM posts WHERE category_id = ? AND deleted_at IS NULL',
    [id],
  );
  if (rowInt(posts?.total) > 0) throw new ApiError(400, 'error.post_category_in_use');
  await c.db.run('UPDATE post_categories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, null);
}

export async function adminPatchPostCategoryStatus(c: Ctx): Promise<Response> {
  const id = parseParamUint(c.params.id, 'error.bad_request');
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.post_category_not_found');
  const body = await readJson<any>(c);
  const active = parseOptionalBoolField(body?.is_active);
  if (active === null) throw badRequest('error.bad_request');
  if (rowBool(existing.is_active) === active) return ok(c, mapPostCategory(existing));
  await c.db.run('UPDATE post_categories SET is_active = ?, updated_at = ? WHERE id = ?', [active, new Date().toISOString(), id]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ?', [id]);
  return ok(c, mapPostCategory(row!));
}

// ---------- Admin: banners ----------

function normalizeBannerPosition(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '' || value !== 'home_hero') return 'home_hero';
  return value;
}

function normalizeBannerLinkType(raw: unknown): string {
  const value = (typeof raw === 'string' ? raw : '').trim().toLowerCase();
  if (value === '' || value === 'none') return 'none';
  if (value === 'internal' || value === 'external') return value;
  return '';
}

export async function adminListBanners(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const position = q(c, 'position').trim();
  const search = q(c, 'search').trim();
  const isActive = parseOptionalBoolQuery(q(c, 'is_active'));
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (position) {
    where.push('position = ?');
    params.push(position);
  }
  if (isActive !== null) {
    where.push(isActive ? 'is_active = TRUE' : 'is_active = FALSE');
  }
  if (search) {
    const cond = localizedLikeCondition(c.db.dialect, ['name'], ['title_json'], `%${search}%`);
    where.push(`(${cond.sql})`);
    params.push(...cond.params);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM banners WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM banners WHERE ${whereSql} ORDER BY sort_order DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapBanner), buildPagination(page, pageSize, total));
}

export async function adminGetBanner(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM banners WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.banner_not_found');
  return ok(c, mapBanner(row));
}

interface BannerInput {
  name: string;
  position: string;
  title: Record<string, string>;
  subtitle: Record<string, string>;
  image: string;
  mobile_image: string;
  link_type: string;
  link_value: string;
  open_in_new_tab: boolean | null;
  is_active: boolean | null;
  start_at: string | null;
  end_at: string | null;
  sort_order: number;
}

function parseBannerBody(body: any): BannerInput {
  if (!isPlainObject(body)) throw badRequest('error.bad_request');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const image = typeof body.image === 'string' ? body.image.trim() : '';
  if (!name || !image) throw badRequest('error.bad_request');
  const linkType = normalizeBannerLinkType(body.link_type);
  if (!linkType) throw new ApiError(400, 'error.banner_invalid');
  if (body.title !== undefined && body.title !== null && !isPlainObject(body.title)) throw badRequest('error.bad_request');
  if (body.subtitle !== undefined && body.subtitle !== null && !isPlainObject(body.subtitle)) throw badRequest('error.bad_request');
  let linkValue = typeof body.link_value === 'string' ? body.link_value.trim() : '';
  if (linkType === 'none') linkValue = '';
  else if (!linkValue) throw new ApiError(400, 'error.banner_invalid');
  const startAt = parseNullableRfc3339(body.start_at);
  const endAt = parseNullableRfc3339(body.end_at);
  if (startAt && endAt && new Date(endAt).getTime() < new Date(startAt).getTime()) {
    throw new ApiError(400, 'error.banner_invalid');
  }
  return {
    name,
    position: normalizeBannerPosition(body.position),
    title: normalizeMultiLang(body.title),
    subtitle: normalizeMultiLang(body.subtitle),
    image,
    mobile_image: typeof body.mobile_image === 'string' ? body.mobile_image.trim() : '',
    link_type: linkType,
    link_value: linkValue,
    open_in_new_tab: parseOptionalBoolField(body.open_in_new_tab),
    is_active: parseOptionalBoolField(body.is_active),
    start_at: startAt,
    end_at: endAt,
    sort_order: parseOptionalIntField(body.sort_order) ?? 0,
  };
}

export async function adminCreateBanner(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parseBannerBody(body);
  const now = new Date().toISOString();
  const id = await c.db.nextId('banners');
  await c.db.run(
    `INSERT INTO banners (id, name, position, title_json, subtitle_json, image, mobile_image, link_type, link_value, open_in_new_tab,
      is_active, start_at, end_at, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.position,
      JSON.stringify(input.title),
      JSON.stringify(input.subtitle),
      input.image,
      input.mobile_image,
      input.link_type,
      input.link_value,
      input.open_in_new_tab ?? false,
      input.is_active ?? true,
      input.start_at,
      input.end_at,
      input.sort_order,
      now,
      now,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM banners WHERE id = ?', [id]);
  return ok(c, mapBanner(row!));
}

export async function adminUpdateBanner(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM banners WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.banner_not_found');
  const body = await readJson<any>(c);
  const input = parseBannerBody(body);
  await c.db.run(
    `UPDATE banners SET name = ?, position = ?, title_json = ?, subtitle_json = ?, image = ?, mobile_image = ?, link_type = ?,
      link_value = ?, open_in_new_tab = ?, is_active = ?, start_at = ?, end_at = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
    [
      input.name,
      input.position,
      JSON.stringify(input.title),
      JSON.stringify(input.subtitle),
      input.image,
      input.mobile_image,
      input.link_type,
      input.link_value,
      input.open_in_new_tab ?? rowBool(existing.open_in_new_tab),
      input.is_active ?? rowBool(existing.is_active),
      input.start_at,
      input.end_at,
      input.sort_order,
      new Date().toISOString(),
      id,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM banners WHERE id = ?', [id]);
  return ok(c, mapBanner(row!));
}

export async function adminDeleteBanner(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM banners WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.banner_not_found');
  await c.db.run('UPDATE banners SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

// ---------- Admin: media ----------

export async function adminListMedia(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const scene = q(c, 'scene').trim();
  const search = q(c, 'search').trim();
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (scene) {
    where.push('scene = ?');
    params.push(scene);
  }
  if (search) {
    const cond = localizedLikeCondition(c.db.dialect, ['name', 'filename'], [], `%${search}%`);
    where.push(`(${cond.sql})`);
    params.push(...cond.params);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM media WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM media WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return ok(c, { items: rows.map(mapMedia), total });
}

export async function adminUpdateMedia(c: Ctx): Promise<Response> {
  const id = parseParamUint(c.params.id, 'error.invalid_id');
  const body = await readJson<any>(c);
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) throw new ApiError(400, 'error.invalid_params');
  const media = await c.db.get<Record<string, unknown>>('SELECT * FROM media WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!media) throw new ApiError(500, 'error.internal');
  await c.db.run('UPDATE media SET name = ? WHERE id = ?', [name, id]);
  return ok(c, null);
}

async function deleteMediaById(c: Ctx, id: number): Promise<void> {
  const media = await c.db.get<Record<string, unknown>>('SELECT * FROM media WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!media) throw new ApiError(500, 'error.internal');
  await c.db.run('UPDATE media SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  const path = rowString(media.path);
  const key = path.replace(/^\/uploads\//, '').replace(/^\/+/, '');
  if (key) {
    try {
      await c.storage.delete(key);
    } catch (err) {
      console.warn('[media] delete file failed', id, key, err);
    }
  }
}

export async function adminDeleteMedia(c: Ctx): Promise<Response> {
  const id = parseParamUint(c.params.id, 'error.invalid_id');
  await deleteMediaById(c, id);
  return ok(c, null);
}

export async function adminBatchDeleteMedia(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!Array.isArray(body?.ids) || !body.ids.length) throw badRequest('error.bad_request');
  const ids: number[] = [];
  for (const item of body.ids) {
    const value = parseOptionalUintField(item);
    if (value === null) throw badRequest('error.bad_request');
    ids.push(value);
  }
  let successCount = 0;
  const failedIds: number[] = [];
  for (const id of ids) {
    try {
      await deleteMediaById(c, id);
      successCount++;
    } catch {
      failedIds.push(id);
    }
  }
  return ok(c, { total: ids.length, success_count: successCount, failed_ids: failedIds });
}

export function registerContentRoutes(router: Router): void {
  router.get('/api/v1/public/posts', listPublicPosts);
  router.get('/api/v1/public/posts/:slug', getPublicPost);
  router.get('/api/v1/public/banners', listPublicBanners);
  router.get('/api/v1/public/post-categories', listPublicPostCategories);

  const admin = [requireAdmin(), requireAdminRbac()];
  router.get('/api/v1/admin/posts', adminListPosts, admin);
  router.post('/api/v1/admin/posts', adminCreatePost, admin);
  router.put('/api/v1/admin/posts/:id', adminUpdatePost, admin);
  router.delete('/api/v1/admin/posts/:id', adminDeletePost, admin);
  router.get('/api/v1/admin/posts/:id/products', adminGetPostProducts, admin);

  router.get('/api/v1/admin/post-categories', adminListPostCategories, admin);
  router.post('/api/v1/admin/post-categories', adminCreatePostCategory, admin);
  router.put('/api/v1/admin/post-categories/:id', adminUpdatePostCategory, admin);
  router.delete('/api/v1/admin/post-categories/:id', adminDeletePostCategory, admin);
  router.patch('/api/v1/admin/post-categories/:id/status', adminPatchPostCategoryStatus, admin);

  router.get('/api/v1/admin/banners', adminListBanners, admin);
  router.get('/api/v1/admin/banners/:id', adminGetBanner, admin);
  router.post('/api/v1/admin/banners', adminCreateBanner, admin);
  router.put('/api/v1/admin/banners/:id', adminUpdateBanner, admin);
  router.delete('/api/v1/admin/banners/:id', adminDeleteBanner, admin);

  router.get('/api/v1/admin/media', adminListMedia, admin);
  router.post('/api/v1/admin/media/batch-delete', adminBatchDeleteMedia, admin);
  router.put('/api/v1/admin/media/:id', adminUpdateMedia, admin);
  router.delete('/api/v1/admin/media/:id', adminDeleteMedia, admin);
}

export { notFound, type Db };
