import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db } from '../../core/db';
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

function mapPostCategory(row: Record<string, unknown>): Record<string, unknown> {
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
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const type = q(c, 'type').trim();
  const search = q(c, 'search').trim();
  const where = ['deleted_at IS NULL', 'is_published = ?'];
  const params: unknown[] = [true];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (search) {
    where.push('(slug LIKE ? OR title_json LIKE ? OR summary_json LIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM posts WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM posts WHERE ${whereSql} ORDER BY published_at DESC, id DESC LIMIT ? OFFSET ?`,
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
  let limit = Number(q(c, 'limit', '10')) || 10;
  if (limit <= 0) limit = 10;
  if (limit > 50) limit = 50;
  const position = q(c, 'position', 'home_hero').trim() || 'home_hero';
  const now = new Date().toISOString();
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM banners WHERE deleted_at IS NULL AND is_active = ? AND position = ?
     AND (start_at IS NULL OR start_at <= ?) AND (end_at IS NULL OR end_at >= ?)
     ORDER BY sort_order DESC, id DESC LIMIT ?`,
    [true, position, now, now, limit],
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
    'SELECT * FROM post_categories WHERE deleted_at IS NULL AND is_active = ? ORDER BY sort_order DESC, id ASC',
    [true],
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
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const type = q(c, 'type').trim();
  const search = q(c, 'search').trim();
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (search) {
    where.push('(slug LIKE ? OR title_json LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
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

function parsePostBody(body: any): Record<string, unknown> {
  const slug = String(body.slug ?? '').trim();
  const type = String(body.type ?? '').trim();
  if (!slug || !type) throw badRequest('error.bad_request');
  if (type !== 'blog' && type !== 'notice') throw new ApiError(400, 'error.post_type_invalid');
  const title = body.title && typeof body.title === 'object' ? body.title : null;
  if (!title) throw badRequest('error.bad_request');
  return {
    slug,
    type,
    title,
    summary: body.summary && typeof body.summary === 'object' ? body.summary : {},
    content: body.content && typeof body.content === 'object' ? body.content : {},
    thumbnail: String(body.thumbnail ?? ''),
    is_published: body.is_published === undefined ? undefined : Boolean(body.is_published),
    product_ids: Array.isArray(body.product_ids) ? body.product_ids.map((x: any) => Number(x) || 0).filter((n: number) => n > 0) : undefined,
    category_id: body.category_id === undefined || body.category_id === null ? undefined : Number(body.category_id) || 0,
  };
}

export async function adminCreatePost(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parsePostBody(body);
  const existing = await c.db.get('SELECT id FROM posts WHERE slug = ? AND deleted_at IS NULL', [input.slug]);
  if (existing) throw new ApiError(400, 'error.slug_exists');
  const now = new Date().toISOString();
  const id = await c.db.nextId('posts');
  const isPublished = input.is_published === undefined ? false : Boolean(input.is_published);
  await c.db.run(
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
      input.category_id ?? null,
      isPublished,
      isPublished ? now : null,
      now,
    ],
  );
  const productIds = input.product_ids as number[] | undefined;
  if (productIds) {
    for (let i = 0; i < productIds.length; i++) {
      const ppId = await c.db.nextId('post_products');
      await c.db.run('INSERT INTO post_products (id, post_id, product_id, sort, created_at) VALUES (?, ?, ?, ?, ?)', [
        ppId,
        id,
        productIds[i],
        i,
        now,
      ]);
    }
  }
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM posts WHERE id = ?', [id]);
  return ok(c, mapPost(row!));
}

export async function adminUpdatePost(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.post_not_found');
  const body = await readJson<any>(c);
  const input = parsePostBody(body);
  const dup = await c.db.get('SELECT id FROM posts WHERE slug = ? AND id <> ? AND deleted_at IS NULL', [input.slug, id]);
  if (dup) throw new ApiError(400, 'error.slug_used');
  const now = new Date().toISOString();
  const isPublished = input.is_published === undefined ? rowBool(existing.is_published) : Boolean(input.is_published);
  const publishedAt = isPublished ? rowTime(existing.published_at) || now : null;
  await c.db.run(
    `UPDATE posts SET slug = ?, type = ?, title_json = ?, summary_json = ?, content_json = ?, thumbnail = ?, category_id = ?,
      is_published = ?, published_at = ? WHERE id = ?`,
    [
      input.slug,
      input.type,
      JSON.stringify(input.title),
      JSON.stringify(input.summary),
      JSON.stringify(input.content),
      input.thumbnail,
      input.category_id ?? null,
      isPublished,
      publishedAt,
      id,
    ],
  );
  const productIds = input.product_ids as number[] | undefined;
  if (productIds) {
    await c.db.run('DELETE FROM post_products WHERE post_id = ?', [id]);
    for (let i = 0; i < productIds.length; i++) {
      const ppId = await c.db.nextId('post_products');
      await c.db.run('INSERT INTO post_products (id, post_id, product_id, sort, created_at) VALUES (?, ?, ?, ?, ?)', [
        ppId,
        id,
        productIds[i],
        i,
        now,
      ]);
    }
  }
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM posts WHERE id = ?', [id]);
  return ok(c, mapPost(row!));
}

export async function adminDeletePost(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const now = new Date().toISOString();
  await c.db.run('UPDATE posts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [now, id]);
  return ok(c, null);
}

export async function adminGetPostProducts(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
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

export async function adminListPostCategories(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM post_categories WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
  );
  return ok(c, rows.map(mapPostCategory));
}

export async function adminCreatePostCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const slug = String(body.slug ?? '').trim();
  const name = body.name && typeof body.name === 'object' ? body.name : null;
  if (!slug || !name) throw badRequest('error.bad_request');
  const dup = await c.db.get('SELECT id FROM post_categories WHERE slug = ? AND deleted_at IS NULL', [slug]);
  if (dup) throw new ApiError(400, 'error.slug_exists');
  const now = new Date().toISOString();
  const id = await c.db.nextId('post_categories');
  await c.db.run(
    `INSERT INTO post_categories (id, parent_id, slug, name_json, icon, is_active, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [id, body.parent_id ? Number(body.parent_id) : null, slug, JSON.stringify(name), String(body.icon ?? ''), Number(body.sort_order ?? 0) || 0, now, now],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ?', [id]);
  return ok(c, mapPostCategory(row!));
}

export async function adminUpdatePostCategory(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.not_found');
  const body = await readJson<any>(c);
  const slug = String(body.slug ?? rowString(existing.slug)).trim();
  const name = body.name && typeof body.name === 'object' ? body.name : rowJson(existing.name_json, {});
  const dup = await c.db.get('SELECT id FROM post_categories WHERE slug = ? AND id <> ? AND deleted_at IS NULL', [slug, id]);
  if (dup) throw new ApiError(400, 'error.slug_exists');
  await c.db.run(
    `UPDATE post_categories SET parent_id = ?, slug = ?, name_json = ?, icon = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
    [
      body.parent_id === undefined ? rowIntOrNull(existing.parent_id) : body.parent_id ? Number(body.parent_id) : null,
      slug,
      JSON.stringify(name),
      body.icon === undefined ? rowString(existing.icon) : String(body.icon ?? ''),
      body.sort_order === undefined ? rowInt(existing.sort_order) : Number(body.sort_order) || 0,
      new Date().toISOString(),
      id,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ?', [id]);
  return ok(c, mapPostCategory(row!));
}

export async function adminDeletePostCategory(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await c.db.run('UPDATE post_categories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, null);
}

export async function adminPatchPostCategoryStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  if (body.is_active === undefined) throw badRequest('error.bad_request');
  await c.db.run('UPDATE post_categories SET is_active = ?, updated_at = ? WHERE id = ?', [
    Boolean(body.is_active),
    new Date().toISOString(),
    id,
  ]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM post_categories WHERE id = ?', [id]);
  if (!row) throw new ApiError(404, 'error.not_found');
  return ok(c, mapPostCategory(row));
}

// ---------- Admin: banners ----------

export async function adminListBanners(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const position = q(c, 'position').trim();
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (position) {
    where.push('position = ?');
    params.push(position);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM banners WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM banners WHERE ${whereSql} ORDER BY sort_order DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapBanner), buildPagination(page, pageSize, total));
}

export async function adminGetBanner(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM banners WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.not_found');
  return ok(c, mapBanner(row));
}

function parseBannerBody(body: any): Record<string, unknown> {
  const name = String(body.name ?? '').trim();
  const image = String(body.image ?? '').trim();
  if (!name || !image) throw badRequest('error.bad_request');
  return {
    name,
    position: String(body.position ?? 'home_hero').trim() || 'home_hero',
    title: body.title && typeof body.title === 'object' ? body.title : {},
    subtitle: body.subtitle && typeof body.subtitle === 'object' ? body.subtitle : {},
    image,
    mobile_image: String(body.mobile_image ?? ''),
    link_type: String(body.link_type ?? 'none').trim() || 'none',
    link_value: String(body.link_value ?? ''),
    open_in_new_tab: Boolean(body.open_in_new_tab),
    is_active: body.is_active === undefined ? true : Boolean(body.is_active),
    start_at: body.start_at ? String(body.start_at) : null,
    end_at: body.end_at ? String(body.end_at) : null,
    sort_order: Number(body.sort_order ?? 0) || 0,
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
      input.open_in_new_tab,
      input.is_active,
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
  if (!existing) throw new ApiError(404, 'error.not_found');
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
      input.open_in_new_tab,
      input.is_active,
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
  await c.db.run('UPDATE banners SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, null);
}

// ---------- Admin: media ----------

export async function adminListMedia(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const scene = q(c, 'scene').trim();
  const search = q(c, 'search').trim();
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (scene) {
    where.push('scene = ?');
    params.push(scene);
  }
  if (search) {
    where.push('(name LIKE ? OR filename LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM media WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM media WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapMedia), buildPagination(page, pageSize, total));
}

export async function adminUpdateMedia(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const name = String(body.name ?? '').trim();
  if (!name) throw badRequest('error.bad_request');
  await c.db.run('UPDATE media SET name = ? WHERE id = ? AND deleted_at IS NULL', [name, id]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM media WHERE id = ?', [id]);
  if (!row) throw new ApiError(404, 'error.not_found');
  return ok(c, mapMedia(row));
}

export async function adminDeleteMedia(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await c.db.run('UPDATE media SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  return ok(c, null);
}

export async function adminBatchDeleteMedia(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids: number[] = Array.isArray(body.ids) ? body.ids.map((x: any) => Number(x) || 0).filter((n: number) => n > 0) : [];
  if (!ids.length) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  for (const id of ids) {
    await c.db.run('UPDATE media SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [now, id]);
  }
  return ok(c, { deleted: ids.length });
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
