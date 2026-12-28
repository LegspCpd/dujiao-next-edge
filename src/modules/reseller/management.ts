import { isTxGuardError, nowIso, rowInt, rowString, type Db, type Tx } from '../../core/db';
import type { Ctx } from '../../core/http';
import { parseMoney } from '../../core/money';
import {
  DOMAIN_STATUS,
  DOMAIN_TYPE,
  DOMAIN_VERIFICATION,
  PROFILE_STATUS,
  ResellerError,
  SETTLEMENT_STATUS,
  centsStr,
  normalizeHost,
  parseDecimalString,
  resellerCfg,
  toDomain,
  toProfile,
  toSiteConfig,
  type ResellerDomainRow,
  type ResellerProfileRow,
  type ResellerSiteConfigRow,
  type ResellerUserRef,
} from './common';
import { invalidateResellerTenantCache } from './tenant';

// ---------- profile / domain queries ----------

async function loadUserRef(db: Db | Tx, userId: number): Promise<ResellerUserRef | null> {
  if (!userId) return null;
  const row = await db.get('SELECT id, email, display_name FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1', [userId]);
  if (!row) return null;
  return { id: rowInt(row.id), email: rowString(row.email), display_name: rowString(row.display_name) };
}

export async function getProfileByUserID(db: Db, userId: number): Promise<ResellerProfileRow | null> {
  if (!userId) return null;
  const row = await db.get('SELECT * FROM reseller_profiles WHERE user_id = ? AND deleted_at IS NULL LIMIT 1', [userId]);
  if (!row) return null;
  const profile = toProfile(row);
  profile.user = await loadUserRef(db, profile.user_id);
  return profile;
}

export async function getProfileByID(db: Db, id: number): Promise<ResellerProfileRow | null> {
  if (!id) return null;
  const row = await db.get('SELECT * FROM reseller_profiles WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id]);
  if (!row) return null;
  const profile = toProfile(row);
  profile.user = await loadUserRef(db, profile.user_id);
  return profile;
}

export async function listDomainsByResellerID(db: Db, resellerId: number): Promise<ResellerDomainRow[]> {
  if (!resellerId) return [];
  const rows = await db.all(
    'SELECT * FROM reseller_domains WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY is_primary DESC, id ASC',
    [resellerId],
  );
  return rows.map(toDomain);
}

async function getDomainByID(db: Db, id: number): Promise<ResellerDomainRow | null> {
  if (!id) return null;
  const row = await db.get('SELECT * FROM reseller_domains WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id]);
  return row ? toDomain(row) : null;
}

async function findDomainByHost(db: Db, host: string): Promise<ResellerDomainRow | null> {
  const domain = normalizeHost(host);
  if (!domain) return null;
  const row = await db.get('SELECT * FROM reseller_domains WHERE domain = ? AND deleted_at IS NULL LIMIT 1', [domain]);
  return row ? toDomain(row) : null;
}

// ---------- validation helpers ----------

function trimLimit(raw: unknown, max: number): string {
  const value = String(raw ?? '').trim();
  if (max <= 0) return value;
  const runes = Array.from(value);
  return runes.length > max ? runes.slice(0, max).join('') : value;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function localizedText(raw: unknown, max: number): Record<string, string> {
  const src = isObj(raw) ? raw : {};
  const out: Record<string, string> = {};
  for (const lang of ['zh-CN', 'zh-TW', 'en-US']) {
    out[lang] = trimLimit(src[lang], max);
  }
  return out;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.host !== '' && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  } catch {
    return false;
  }
}

function validateHttpOrUploadPath(raw: unknown): string {
  const value = trimLimit(raw, 500);
  if (!value) return '';
  if (value.startsWith('/uploads/')) return value;
  if (!isValidHttpUrl(value)) throw new ResellerError('site_config_field_invalid', 'image');
  return value;
}

function validateSupportURL(raw: unknown): string {
  const value = trimLimit(raw, 500);
  if (!value) return '';
  if (value.startsWith('tg://')) return value;
  if (value.startsWith('mailto:')) {
    const addr = value.slice('mailto:'.length);
    if (!isValidEmail(addr)) throw new ResellerError('site_config_invalid');
    return value;
  }
  try {
    const parsed = new URL(value);
    if (parsed.host === '' || parsed.protocol !== 'https:') throw new Error('invalid');
  } catch {
    throw new ResellerError('site_config_invalid');
  }
  return value;
}

function isValidEmail(value: string): boolean {
  const s = value.trim();
  if (!s) return false;
  const m = /^(?:[^<>]*<\s*)?([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)\s*>?$/.exec(s);
  return !!m;
}

function isTelegramLink(value: string): boolean {
  return value.startsWith('https://telegram.me/') || value.startsWith('https://t.me/') || value.startsWith('tg://');
}

function isWhatsAppLink(value: string): boolean {
  return value.startsWith('https://wa.me/') || value.startsWith('https://api.whatsapp.com/');
}

export interface ResellerSiteConfigInput {
  site_name?: unknown;
  logo?: unknown;
  favicon?: unknown;
  announcement?: unknown;
  support?: unknown;
  seo?: unknown;
  footer_links?: unknown;
  nav_config?: unknown;
}

interface NormalizedSiteConfig {
  site_name: string;
  logo: string;
  favicon: string;
  announcement_json: Record<string, unknown>;
  support_json: Record<string, unknown>;
  seo_json: Record<string, unknown>;
  footer_links_json: Record<string, unknown>;
  nav_config_json: Record<string, unknown>;
  theme_json: Record<string, unknown>;
}

function normalizeSupport(input: unknown): Record<string, unknown> {
  const src = isObj(input) ? input : {};
  const telegram = trimLimit(src.telegram, 500);
  if (telegram && !isTelegramLink(telegram)) throw new ResellerError('site_config_field_invalid', 'support_telegram');
  const whatsapp = trimLimit(src.whatsapp, 500);
  if (whatsapp && !isWhatsAppLink(whatsapp)) throw new ResellerError('site_config_field_invalid', 'support_whatsapp');
  let email = trimLimit(src.email, 320);
  if (email.startsWith('mailto:')) email = email.slice('mailto:'.length);
  if (email && !isValidEmail(email)) throw new ResellerError('site_config_field_invalid', 'support_email');
  let supportUrl = '';
  try {
    supportUrl = validateSupportURL(src.support_url);
  } catch {
    throw new ResellerError('site_config_field_invalid', 'support_url');
  }
  return { telegram, whatsapp, email, support_url: supportUrl };
}

function normalizeAnnouncement(input: unknown): Record<string, unknown> {
  const src = isObj(input) ? input : {};
  let type = trimLimit(src.type, 32);
  if (type !== 'info' && type !== 'success' && type !== 'warning') type = 'info';
  return {
    enabled: src.enabled === true,
    type,
    title: localizedText(src.title, 120),
    content: localizedText(src.content, 4000),
  };
}

function normalizeSEO(input: unknown): Record<string, unknown> {
  const src = isObj(input) ? input : {};
  let image = '';
  try {
    image = validateHttpOrUploadPath(src.default_og_image);
  } catch {
    throw new ResellerError('site_config_field_invalid', 'image');
  }
  return {
    title: localizedText(src.title, 120),
    keywords: localizedText(src.keywords, 200),
    description: localizedText(src.description, 300),
    default_og_image: image,
  };
}

function normalizeFooterLinks(input: unknown): Record<string, unknown> {
  const items: Array<Record<string, unknown>> = [];
  const list = Array.isArray(input) ? input : [];
  for (let i = 0; i < list.length && i < 10; i++) {
    const item = isObj(list[i]) ? (list[i] as Record<string, unknown>) : {};
    let urlValue = '';
    try {
      urlValue = validateSupportURL(item.url);
    } catch {
      throw new ResellerError('site_config_field_invalid', 'link');
    }
    if (!urlValue) continue;
    items.push({ name: localizedText(item.name, 80), url: urlValue });
  }
  return { items };
}

function normalizeNavConfig(input: unknown): Record<string, unknown> {
  const src = isObj(input) ? input : {};
  const builtinSrc = isObj(src.builtin) ? src.builtin : {};
  const builtin: Record<string, boolean> = { blog: true, notice: true, about: true };
  for (const key of ['blog', 'notice', 'about']) {
    if (key in builtinSrc) builtin[key] = builtinSrc[key] === true;
  }
  let custom: Record<string, unknown>;
  try {
    custom = normalizeFooterLinks(src.custom_items);
  } catch {
    throw new ResellerError('site_config_field_invalid', 'link');
  }
  return { builtin, custom_items: custom.items };
}

function buildSiteConfigModel(input: ResellerSiteConfigInput): NormalizedSiteConfig {
  let logo = '';
  let favicon = '';
  try {
    logo = validateHttpOrUploadPath(input.logo);
    favicon = validateHttpOrUploadPath(input.favicon);
  } catch {
    throw new ResellerError('site_config_field_invalid', 'image');
  }
  const support = normalizeSupport(input.support);
  const seo = normalizeSEO(input.seo);
  const footerLinks = normalizeFooterLinks(input.footer_links);
  const navConfig = normalizeNavConfig(input.nav_config);
  return {
    site_name: trimLimit(input.site_name, 120),
    logo,
    favicon,
    announcement_json: normalizeAnnouncement(input.announcement),
    support_json: support,
    seo_json: seo,
    footer_links_json: footerLinks,
    nav_config_json: navConfig,
    theme_json: {},
  };
}

// ---------- site config queries ----------

export async function getSiteConfigByResellerID(db: Db, resellerId: number): Promise<ResellerSiteConfigRow | null> {
  if (!resellerId) return null;
  const row = await db.get('SELECT * FROM reseller_site_configs WHERE reseller_id = ? AND deleted_at IS NULL LIMIT 1', [resellerId]);
  if (!row) return null;
  const cfg = toSiteConfig(row);
  const profile = await getProfileByID(db, cfg.reseller_id);
  cfg.profile = profile;
  return cfg;
}

async function upsertSiteConfig(db: Db, resellerId: number, model: NormalizedSiteConfig): Promise<ResellerSiteConfigRow> {
  const now = nowIso();
  const existing = await db.get('SELECT * FROM reseller_site_configs WHERE reseller_id = ? ORDER BY id ASC LIMIT 1', [resellerId]);
  if (!existing) {
    const id = await db.nextId('reseller_site_configs');
    await db.run(
      `INSERT INTO reseller_site_configs
         (id, reseller_id, site_name, logo, favicon, announcement_json, support_json, seo_json, footer_links_json,
          nav_config_json, theme_json, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        resellerId,
        model.site_name,
        model.logo,
        model.favicon,
        JSON.stringify(model.announcement_json),
        JSON.stringify(model.support_json),
        JSON.stringify(model.seo_json),
        JSON.stringify(model.footer_links_json),
        JSON.stringify(model.nav_config_json),
        JSON.stringify(model.theme_json),
        now,
        now,
      ],
    );
    const row = await db.get('SELECT * FROM reseller_site_configs WHERE id = ? LIMIT 1', [id]);
    return toSiteConfig(row!);
  }
  await db.run(
    `UPDATE reseller_site_configs
        SET site_name = ?, logo = ?, favicon = ?, announcement_json = ?, support_json = ?, seo_json = ?,
            footer_links_json = ?, nav_config_json = ?, theme_json = ?, deleted_at = NULL, updated_at = ?
      WHERE id = ?`,
    [
      model.site_name,
      model.logo,
      model.favicon,
      JSON.stringify(model.announcement_json),
      JSON.stringify(model.support_json),
      JSON.stringify(model.seo_json),
      JSON.stringify(model.footer_links_json),
      JSON.stringify(model.nav_config_json),
      JSON.stringify(model.theme_json),
      now,
      rowInt(existing.id),
    ],
  );
  const row = await db.get('SELECT * FROM reseller_site_configs WHERE id = ? LIMIT 1', [rowInt(existing.id)]);
  return toSiteConfig(row!);
}

// ---------- user console ----------

export async function getUserManagementSnapshot(
  c: Ctx,
  userId: number,
): Promise<{ profile: ResellerProfileRow | null; domains: ResellerDomainRow[]; canApply: boolean }> {
  const cfg = resellerCfg(c.env);
  if (!userId) return { profile: null, domains: [], canApply: false };
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) return { profile: null, domains: [], canApply: cfg.enabled && cfg.selfApplyEnabled };
  const domains = await listDomainsByResellerID(c.db, profile.id);
  const canApply = profile.status === PROFILE_STATUS.rejected && cfg.enabled && cfg.selfApplyEnabled;
  return { profile, domains, canApply };
}

const DEFAULT_MARKUP_FORMAT = /^[0-9]{1,8}(\.[0-9]{1,2})?$/;

export async function updateUserDefaultMarkup(c: Ctx, userId: number, rawValue: unknown): Promise<ResellerProfileRow> {
  const cfg = resellerCfg(c.env);
  if (!cfg.enabled || !userId) throw new ResellerError('not_opened');
  const value = String(rawValue ?? '').trim();
  if (!DEFAULT_MARKUP_FORMAT.test(value)) throw new ResellerError('default_markup_invalid');
  const percentCents = parseDecimalString(value);
  if (percentCents === null) throw new ResellerError('default_markup_invalid');
  const existing = await getProfileByUserID(c.db, userId);
  if (!existing) throw new ResellerError('not_opened');
  if (existing.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
  const maxMarkup = parseMoney(existing.max_markup_percent);
  if (maxMarkup > 0n && percentCents > maxMarkup) throw new ResellerError('markup_exceeded');
  const now = nowIso();
  try {
    await c.db.tx(async (tx) => {
      await tx.run(
        `UPDATE reseller_profiles SET default_markup_percent = ?, updated_at = ?
          WHERE user_id = ? AND status = ? AND deleted_at IS NULL
            AND (max_markup_percent = 0 OR max_markup_percent >= ?)`,
        [centsStr(percentCents), now, userId, PROFILE_STATUS.active, centsStr(percentCents)],
      );
      await tx.guard(
        `(SELECT COUNT(*) FROM reseller_profiles WHERE user_id = ${userId} AND status = '${PROFILE_STATUS.active}' AND deleted_at IS NULL AND (max_markup_percent = 0 OR max_markup_percent >= ${centsStr(percentCents)})) = 1`,
      );
      const row = await tx.get('SELECT * FROM reseller_profiles WHERE user_id = ? AND deleted_at IS NULL LIMIT 1', [userId]);
      if (!row) throw new ResellerError('not_opened');
      const profile = toProfile(row);
      if (profile.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
      if (parseMoney(profile.default_markup_percent) !== percentCents) throw new ResellerError('markup_exceeded');
    });
  } catch (err) {
    if (isTxGuardError(err)) throw new ResellerError('markup_exceeded');
    throw err;
  }
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  return profile;
}

export async function applyUserReseller(c: Ctx, userId: number, reasonRaw: unknown): Promise<ResellerProfileRow> {
  const cfg = resellerCfg(c.env);
  if (!userId) throw new ResellerError('not_found');
  if (!cfg.enabled || !cfg.selfApplyEnabled) throw new ResellerError('apply_disabled');
  const reason = String(reasonRaw ?? '').trim();
  const existing = await getProfileByUserID(c.db, userId);
  const now = nowIso();
  if (!existing) {
    const id = await c.db.nextId('reseller_profiles');
    await c.db.run(
      `INSERT INTO reseller_profiles
         (id, user_id, status, apply_reason, reject_reason, default_markup_percent, max_markup_percent, settlement_status,
          reviewed_by, reviewed_at, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, '', 0, 0, ?, NULL, NULL, ?, ?, NULL)`,
      [id, userId, PROFILE_STATUS.pendingReview, reason, SETTLEMENT_STATUS.normal, now, now],
    );
    const created = await getProfileByID(c.db, id);
    if (!created) throw new ResellerError('not_found');
    return created;
  }
  switch (existing.status) {
    case PROFILE_STATUS.rejected: {
      await c.db.run(
        `UPDATE reseller_profiles
            SET status = ?, apply_reason = ?, reject_reason = '', reviewed_by = NULL, reviewed_at = NULL, updated_at = ?
          WHERE id = ? AND deleted_at IS NULL`,
        [PROFILE_STATUS.pendingReview, reason, now, existing.id],
      );
      const updated = await getProfileByID(c.db, existing.id);
      if (!updated) throw new ResellerError('not_found');
      return updated;
    }
    case PROFILE_STATUS.pendingReview:
    case PROFILE_STATUS.active:
      return existing;
    case PROFILE_STATUS.disabled:
      throw new ResellerError('profile_inactive');
    default:
      throw new ResellerError('profile_status_invalid');
  }
}

export async function submitUserCustomDomain(c: Ctx, userId: number, rawDomain: unknown): Promise<ResellerDomainRow> {
  const cfg = resellerCfg(c.env);
  if (!userId) throw new ResellerError('not_found');
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  if (profile.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
  const domain = normalizeAndValidateCustomDomain(String(rawDomain ?? ''), cfg);
  const row = await upsertDomain(c.db, {
    reseller_id: profile.id,
    domain,
    type: DOMAIN_TYPE.custom,
    verification_token: '',
    verification_status: DOMAIN_VERIFICATION.pending,
    status: DOMAIN_STATUS.pendingReview,
    is_primary: false,
    verified_at: null,
  });
  await invalidateResellerTenantCache(c, profile.id, [domain]);
  return row;
}

export async function getUserSiteConfig(
  c: Ctx,
  userId: number,
): Promise<{ profile: ResellerProfileRow; row: ResellerSiteConfigRow | null; canEdit: boolean }> {
  if (!userId) throw new ResellerError('not_found');
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  const canEdit = profile.status === PROFILE_STATUS.active;
  const row = await getSiteConfigByResellerID(c.db, profile.id);
  return { profile, row, canEdit };
}

export async function updateUserSiteConfig(c: Ctx, userId: number, input: ResellerSiteConfigInput): Promise<ResellerSiteConfigRow> {
  const { profile, canEdit } = await getUserSiteConfig(c, userId);
  if (!canEdit) throw new ResellerError('profile_inactive');
  const model = buildSiteConfigModel(input);
  return upsertSiteConfig(c.db, profile.id, model);
}

// ---------- admin management ----------

export interface ProfileListFilter {
  page: number;
  pageSize: number;
  userId?: number;
  status?: string;
  settlementStatus?: string;
  keyword?: string;
  createdFrom?: string | null;
  createdTo?: string | null;
}

export async function listProfiles(c: Ctx, filter: ProfileListFilter): Promise<{ rows: ResellerProfileRow[]; total: number }> {
  const where = ['reseller_profiles.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.userId && filter.userId > 0) {
    where.push('reseller_profiles.user_id = ?');
    params.push(filter.userId);
  }
  const status = (filter.status || '').trim();
  if (status) {
    where.push('reseller_profiles.status = ?');
    params.push(status);
  }
  const settlement = (filter.settlementStatus || '').trim();
  if (settlement) {
    where.push('reseller_profiles.settlement_status = ?');
    params.push(settlement);
  }
  const keyword = (filter.keyword || '').trim();
  if (keyword) {
    const like = `%${keyword.toLowerCase()}%`;
    where.push(
      "(LOWER(users.email) LIKE ? OR LOWER(users.display_name) LIKE ? OR CAST(reseller_profiles.id AS TEXT) = ?)",
    );
    params.push(like, like, keyword);
  }
  if (filter.createdFrom) {
    where.push('reseller_profiles.created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('reseller_profiles.created_at <= ?');
    params.push(filter.createdTo);
  }
  const whereSql = where.join(' AND ');
  const joinSql = keyword ? 'LEFT JOIN users ON users.id = reseller_profiles.user_id' : '';
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_profiles ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_profiles.* FROM reseller_profiles ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_profiles.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const out: ResellerProfileRow[] = [];
  for (const row of rows) {
    const profile = toProfile(row);
    profile.user = await loadUserRef(c.db, profile.user_id);
    out.push(profile);
  }
  return { rows: out, total };
}

export interface DomainListFilter {
  page: number;
  pageSize: number;
  resellerId?: number;
  userId?: number;
  domain?: string;
  type?: string;
  status?: string;
  verificationStatus?: string;
  keyword?: string;
  createdFrom?: string | null;
  createdTo?: string | null;
}

export async function listDomains(c: Ctx, filter: DomainListFilter): Promise<{ rows: ResellerDomainRow[]; total: number }> {
  const where = ['reseller_domains.deleted_at IS NULL'];
  const params: unknown[] = [];
  const joins: string[] = [];
  if (filter.resellerId && filter.resellerId > 0) {
    where.push('reseller_domains.reseller_id = ?');
    params.push(filter.resellerId);
  }
  if (filter.userId && filter.userId > 0) {
    joins.push('JOIN reseller_profiles rp_user_filter ON rp_user_filter.id = reseller_domains.reseller_id');
    where.push('rp_user_filter.user_id = ?');
    params.push(filter.userId);
  }
  const domain = (filter.domain || '').trim();
  if (domain) {
    where.push('reseller_domains.domain = ?');
    params.push(domain.toLowerCase().replace(/\.+$/, ''));
  }
  const type = (filter.type || '').trim();
  if (type) {
    where.push('reseller_domains.type = ?');
    params.push(type);
  }
  const status = (filter.status || '').trim();
  if (status) {
    where.push('reseller_domains.status = ?');
    params.push(status);
  }
  const verification = (filter.verificationStatus || '').trim();
  if (verification) {
    where.push('reseller_domains.verification_status = ?');
    params.push(verification);
  }
  const keyword = (filter.keyword || '').trim();
  if (keyword) {
    const like = `%${keyword.toLowerCase()}%`;
    joins.push('LEFT JOIN reseller_profiles rp_keyword ON rp_keyword.id = reseller_domains.reseller_id');
    joins.push('LEFT JOIN users ON users.id = rp_keyword.user_id');
    where.push(
      '(LOWER(reseller_domains.domain) LIKE ? OR LOWER(users.email) LIKE ? OR LOWER(users.display_name) LIKE ? OR CAST(reseller_domains.reseller_id AS TEXT) = ?)',
    );
    params.push(like, like, like, keyword);
  }
  if (filter.createdFrom) {
    where.push('reseller_domains.created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('reseller_domains.created_at <= ?');
    params.push(filter.createdTo);
  }
  const whereSql = where.join(' AND ');
  const joinSql = joins.join(' ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_domains ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_domains.* FROM reseller_domains ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_domains.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map(toDomain), total };
}

export interface ApproveProfileInput {
  defaultMarkupPercent: bigint;
  maxMarkupPercent: bigint;
}

function validateProfileMarkup(defaultMarkup: bigint, maxMarkup: bigint): void {
  if (defaultMarkup < 0n || maxMarkup < 0n) throw new ResellerError('profile_status_invalid');
  if (maxMarkup > 0n && defaultMarkup > maxMarkup) throw new ResellerError('profile_status_invalid');
}

export async function approveProfile(
  c: Ctx,
  adminId: number,
  profileId: number,
  input: ApproveProfileInput,
): Promise<ResellerProfileRow> {
  if (!adminId || !profileId) throw new ResellerError('not_found');
  validateProfileMarkup(input.defaultMarkupPercent, input.maxMarkupPercent);
  const now = nowIso();
  await c.db.tx(async (tx) => {
    const row = await tx.get('SELECT * FROM reseller_profiles WHERE id = ? AND deleted_at IS NULL LIMIT 1', [profileId]);
    if (!row) throw new ResellerError('not_found');
    const profile = toProfile(row);
    if (profile.status !== PROFILE_STATUS.pendingReview && profile.status !== PROFILE_STATUS.rejected) {
      throw new ResellerError('profile_status_invalid');
    }
    await tx.run(
      `UPDATE reseller_profiles
          SET status = ?, reject_reason = '', default_markup_percent = ?, max_markup_percent = ?,
              settlement_status = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
      [
        PROFILE_STATUS.active,
        centsStr(input.defaultMarkupPercent),
        centsStr(input.maxMarkupPercent),
        SETTLEMENT_STATUS.normal,
        adminId,
        now,
        now,
        profileId,
      ],
    );
  });
  await invalidateResellerTenantCache(c, profileId);
  const profile = await getProfileByID(c.db, profileId);
  if (!profile) throw new ResellerError('not_found');
  return profile;
}

export interface ProfileUpdateInput {
  defaultMarkupPercent: bigint;
  maxMarkupPercent: bigint;
  settlementStatus?: string;
  reason?: string;
}

export async function updateProfileOperationalConfig(
  c: Ctx,
  adminId: number,
  profileId: number,
  input: ProfileUpdateInput,
): Promise<ResellerProfileRow> {
  if (!adminId || !profileId) throw new ResellerError('not_found');
  validateProfileMarkup(input.defaultMarkupPercent, input.maxMarkupPercent);
  const settlementStatus = (input.settlementStatus || '').trim();
  if (settlementStatus && settlementStatus !== SETTLEMENT_STATUS.normal && settlementStatus !== SETTLEMENT_STATUS.frozen) {
    throw new ResellerError('profile_status_invalid');
  }
  const now = nowIso();
  await c.db.tx(async (tx) => {
    const row = await tx.get('SELECT * FROM reseller_profiles WHERE id = ? AND deleted_at IS NULL LIMIT 1', [profileId]);
    if (!row) throw new ResellerError('not_found');
    const profile = toProfile(row);
    const nextSettlement = settlementStatus || profile.settlement_status;
    await tx.run(
      `UPDATE reseller_profiles
          SET default_markup_percent = ?, max_markup_percent = ?, settlement_status = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
      [
        centsStr(input.defaultMarkupPercent),
        centsStr(input.maxMarkupPercent),
        nextSettlement,
        adminId,
        now,
        now,
        profileId,
      ],
    );
  });
  const profile = await getProfileByID(c.db, profileId);
  if (!profile) throw new ResellerError('not_found');
  return profile;
}

async function updateProfileReviewStatus(
  c: Ctx,
  adminId: number,
  profileId: number,
  targetStatus: string,
  reason: string,
): Promise<ResellerProfileRow> {
  if (!adminId || !profileId) throw new ResellerError('not_found');
  const now = nowIso();
  await c.db.tx(async (tx) => {
    const row = await tx.get('SELECT * FROM reseller_profiles WHERE id = ? AND deleted_at IS NULL LIMIT 1', [profileId]);
    if (!row) throw new ResellerError('not_found');
    const profile = toProfile(row);
    if (targetStatus === PROFILE_STATUS.rejected) {
      if (profile.status !== PROFILE_STATUS.pendingReview) throw new ResellerError('profile_status_invalid');
    } else if (targetStatus === PROFILE_STATUS.disabled) {
      if (
        profile.status !== PROFILE_STATUS.pendingReview &&
        profile.status !== PROFILE_STATUS.active &&
        profile.status !== PROFILE_STATUS.rejected
      ) {
        throw new ResellerError('profile_status_invalid');
      }
    } else if (targetStatus === PROFILE_STATUS.active) {
      if (profile.status !== PROFILE_STATUS.disabled) throw new ResellerError('profile_status_invalid');
    } else {
      throw new ResellerError('profile_status_invalid');
    }
    const nextReason =
      targetStatus === PROFILE_STATUS.rejected || targetStatus === PROFILE_STATUS.disabled ? reason.trim() : '';
    await tx.run(
      `UPDATE reseller_profiles SET status = ?, reject_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
      [targetStatus, nextReason, adminId, now, now, profileId],
    );
  });
  await invalidateResellerTenantCache(c, profileId);
  const profile = await getProfileByID(c.db, profileId);
  if (!profile) throw new ResellerError('not_found');
  return profile;
}

export function rejectProfile(c: Ctx, adminId: number, profileId: number, reason: string): Promise<ResellerProfileRow> {
  return updateProfileReviewStatus(c, adminId, profileId, PROFILE_STATUS.rejected, reason);
}

export function disableProfile(c: Ctx, adminId: number, profileId: number, reason: string): Promise<ResellerProfileRow> {
  return updateProfileReviewStatus(c, adminId, profileId, PROFILE_STATUS.disabled, reason);
}

export function restoreProfile(c: Ctx, adminId: number, profileId: number): Promise<ResellerProfileRow> {
  return updateProfileReviewStatus(c, adminId, profileId, PROFILE_STATUS.active, '');
}

// ---------- domain management ----------

interface UpsertDomainInput {
  reseller_id: number;
  domain: string;
  type: string;
  verification_token: string;
  verification_status: string;
  status: string;
  is_primary: boolean;
  verified_at: string | null;
}

async function upsertDomain(db: Db, input: UpsertDomainInput): Promise<ResellerDomainRow> {
  const domain = normalizeHost(input.domain);
  if (!input.reseller_id || !domain) throw new ResellerError('domain_invalid');
  const now = nowIso();
  const existing = await db.get('SELECT * FROM reseller_domains WHERE domain = ? ORDER BY id ASC LIMIT 1', [domain]);
  if (!existing) {
    const id = await db.nextId('reseller_domains');
    await db.run(
      `INSERT INTO reseller_domains
         (id, reseller_id, domain, type, verification_token, verification_status, status, is_primary, verified_at,
          created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        input.reseller_id,
        domain,
        input.type,
        input.verification_token,
        input.verification_status,
        input.status,
        input.is_primary,
        input.verified_at,
        now,
        now,
      ],
    );
    const row = await db.get('SELECT * FROM reseller_domains WHERE id = ? LIMIT 1', [id]);
    return toDomain(row!);
  }
  if (existing.deleted_at === null || existing.deleted_at === undefined) {
    throw new ResellerError('domain_conflict');
  }
  await db.run(
    `UPDATE reseller_domains
        SET reseller_id = ?, type = ?, verification_token = ?, verification_status = ?, status = ?, is_primary = ?,
            verified_at = ?, deleted_at = NULL, updated_at = ?
      WHERE id = ?`,
    [
      input.reseller_id,
      input.type,
      input.verification_token,
      input.verification_status,
      input.status,
      input.is_primary,
      input.verified_at,
      now,
      rowInt(existing.id),
    ],
  );
  const row = await db.get('SELECT * FROM reseller_domains WHERE id = ? LIMIT 1', [rowInt(existing.id)]);
  return toDomain(row!);
}

function isValidSubdomainLabel(label: string): boolean {
  if (!label || label.length > 63) return false;
  if (label.startsWith('-') || label.endsWith('-')) return false;
  return /^[a-z0-9-]+$/.test(label);
}

function normalizeAndValidateCustomDomain(raw: string, cfg: ReturnType<typeof resellerCfg>): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new ResellerError('domain_invalid');
  if (trimmed.includes('://') || /[/?#]/.test(trimmed)) throw new ResellerError('domain_invalid');
  const domain = normalizeHost(trimmed);
  if (!domain) throw new ResellerError('domain_invalid');
  for (const mainHost of cfg.mainHosts) {
    if (domain === normalizeHost(mainHost)) throw new ResellerError('domain_main_host_not_allowed');
  }
  const base = normalizeHost(cfg.subdomainBase);
  if (base && (domain === base || domain.endsWith(`.${base}`))) throw new ResellerError('domain_main_host_not_allowed');
  return domain;
}

function normalizeAndValidateSystemSubdomain(raw: string, baseRaw: string, cfg: ReturnType<typeof resellerCfg>): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new ResellerError('domain_invalid');
  if (trimmed.includes('://') || trimmed.includes(':') || /[/?#]/.test(trimmed) || /[ \t\r\n]/.test(trimmed)) {
    throw new ResellerError('domain_invalid');
  }
  const base = normalizeHost(baseRaw);
  if (!base) throw new ResellerError('subdomain_base_missing');
  const normalized = normalizeHost(trimmed);
  if (!normalized) throw new ResellerError('domain_invalid');
  let domain = normalized;
  if (!normalized.includes('.')) {
    if (!isValidSubdomainLabel(normalized)) throw new ResellerError('domain_invalid');
    domain = `${normalized}.${base}`;
  }
  if (domain === base || !domain.endsWith(`.${base}`)) throw new ResellerError('domain_invalid');
  const label = domain.slice(0, domain.length - base.length - 1);
  if (label.includes('.') || !isValidSubdomainLabel(label)) throw new ResellerError('domain_invalid');
  for (const mainHost of cfg.mainHosts) {
    if (domain === normalizeHost(mainHost)) throw new ResellerError('domain_main_host_not_allowed');
  }
  return domain;
}

export async function assignSystemSubdomain(
  c: Ctx,
  adminId: number,
  profileId: number,
  rawSubdomain: string,
): Promise<ResellerDomainRow> {
  if (!adminId || !profileId) throw new ResellerError('not_found');
  const cfg = resellerCfg(c.env);
  const base = normalizeHost(cfg.subdomainBase);
  if (!base) throw new ResellerError('subdomain_base_missing');
  const nextDomain = normalizeAndValidateSystemSubdomain(rawSubdomain, base, cfg);
  const now = nowIso();
  let updatedId = 0;
  let previousDomain = '';
  await c.db.tx(async (tx) => {
    const profileRow = await tx.get('SELECT * FROM reseller_profiles WHERE id = ? AND deleted_at IS NULL LIMIT 1', [profileId]);
    if (!profileRow) throw new ResellerError('not_found');
    const profile = toProfile(profileRow);
    const existingHostRow = await tx.get('SELECT * FROM reseller_domains WHERE domain = ? AND deleted_at IS NULL LIMIT 1', [nextDomain]);
    const existingHost = existingHostRow ? toDomain(existingHostRow) : null;
    const domainRows = await tx.all('SELECT * FROM reseller_domains WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY is_primary DESC, id ASC', [profile.id]);
    const domains = domainRows.map(toDomain);
    let systemDomain: ResellerDomainRow | null = null;
    let hasPrimary = false;
    for (const d of domains) {
      if (d.is_primary) hasPrimary = true;
      if (d.type === DOMAIN_TYPE.subdomain && !systemDomain) systemDomain = d;
    }
    if (existingHost && existingHost.reseller_id !== profile.id) throw new ResellerError('domain_conflict');
    if (existingHost && systemDomain && existingHost.id !== systemDomain.id) throw new ResellerError('domain_conflict');
    const shouldBePrimary = !hasPrimary || (systemDomain !== null && systemDomain.is_primary);
    if (!systemDomain) {
      const id = await c.db.nextId('reseller_domains');
      await tx.run(
        `INSERT INTO reseller_domains
           (id, reseller_id, domain, type, verification_token, verification_status, status, is_primary, verified_at,
            created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, NULL)`,
        [
          id,
          profile.id,
          nextDomain,
          DOMAIN_TYPE.subdomain,
          DOMAIN_VERIFICATION.verified,
          DOMAIN_STATUS.active,
          shouldBePrimary,
          now,
          now,
          now,
        ],
      );
      updatedId = id;
      return;
    }
    previousDomain = systemDomain.domain;
    await tx.run(
      `UPDATE reseller_domains
          SET domain = ?, type = ?, verification_token = '', verification_status = ?, status = ?, is_primary = ?,
              verified_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
      [
        nextDomain,
        DOMAIN_TYPE.subdomain,
        DOMAIN_VERIFICATION.verified,
        DOMAIN_STATUS.active,
        shouldBePrimary,
        now,
        now,
        systemDomain.id,
      ],
    );
    updatedId = systemDomain.id;
  });
  await invalidateResellerTenantCache(c, profileId, [nextDomain, previousDomain]);
  const row = await getDomainByID(c.db, updatedId);
  if (!row) throw new ResellerError('not_found');
  return row;
}

function hasActiveVerifiedPrimary(domains: ResellerDomainRow[], excludeId: number): boolean {
  for (const d of domains) {
    if (d.id === excludeId) continue;
    if (d.is_primary && d.status === DOMAIN_STATUS.active && d.verification_status === DOMAIN_VERIFICATION.verified) {
      return true;
    }
  }
  return false;
}

async function updateDomainStatus(c: Ctx, adminId: number, domainId: number, targetStatus: string): Promise<ResellerDomainRow> {
  if (!adminId || !domainId) throw new ResellerError('not_found');
  const now = nowIso();
  await c.db.tx(async (tx) => {
    const row = await tx.get('SELECT * FROM reseller_domains WHERE id = ? AND deleted_at IS NULL LIMIT 1', [domainId]);
    if (!row) throw new ResellerError('not_found');
    const domain = toDomain(row);
    const domainRows = await tx.all('SELECT * FROM reseller_domains WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY is_primary DESC, id ASC', [domain.reseller_id]);
    const domains = domainRows.map(toDomain);
    if (targetStatus === DOMAIN_STATUS.active) {
      if (domain.status !== DOMAIN_STATUS.pendingReview && domain.status !== DOMAIN_STATUS.disabled) {
        throw new ResellerError('domain_status_invalid');
      }
      const nextPrimary = !hasActiveVerifiedPrimary(domains, domain.id) ? true : domain.is_primary;
      await tx.run(
        `UPDATE reseller_domains SET status = ?, verification_status = ?, verified_at = ?, is_primary = ?, updated_at = ?
          WHERE id = ? AND deleted_at IS NULL`,
        [DOMAIN_STATUS.active, DOMAIN_VERIFICATION.verified, now, nextPrimary, now, domain.id],
      );
      return;
    }
    if (targetStatus === DOMAIN_STATUS.disabled) {
      if (domain.status !== DOMAIN_STATUS.pendingReview && domain.status !== DOMAIN_STATUS.active) {
        throw new ResellerError('domain_status_invalid');
      }
      const wasPrimary = domain.is_primary;
      await tx.run(
        `UPDATE reseller_domains SET status = ?, is_primary = FALSE, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
        [DOMAIN_STATUS.disabled, now, domain.id],
      );
      if (wasPrimary) {
        for (const candidate of domains) {
          if (
            candidate.id === domain.id ||
            candidate.status !== DOMAIN_STATUS.active ||
            candidate.verification_status !== DOMAIN_VERIFICATION.verified
          ) {
            continue;
          }
          if (!candidate.is_primary) {
            await tx.run('UPDATE reseller_domains SET is_primary = TRUE, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, candidate.id]);
          }
          break;
        }
      }
      return;
    }
    throw new ResellerError('domain_status_invalid');
  });
  const row = await getDomainByID(c.db, domainId);
  if (!row) throw new ResellerError('not_found');
  await invalidateResellerTenantCache(c, row.reseller_id, [row.domain]);
  return row;
}

export function approveDomain(c: Ctx, adminId: number, domainId: number): Promise<ResellerDomainRow> {
  return updateDomainStatus(c, adminId, domainId, DOMAIN_STATUS.active);
}

export function disableDomain(c: Ctx, adminId: number, domainId: number): Promise<ResellerDomainRow> {
  return updateDomainStatus(c, adminId, domainId, DOMAIN_STATUS.disabled);
}

export async function setPrimaryDomain(c: Ctx, adminId: number, domainId: number): Promise<ResellerDomainRow> {
  if (!adminId || !domainId) throw new ResellerError('not_found');
  const now = nowIso();
  await c.db.tx(async (tx) => {
    const row = await tx.get('SELECT * FROM reseller_domains WHERE id = ? AND deleted_at IS NULL LIMIT 1', [domainId]);
    if (!row) throw new ResellerError('not_found');
    const target = toDomain(row);
    if (target.status !== DOMAIN_STATUS.active || target.verification_status !== DOMAIN_VERIFICATION.verified) {
      throw new ResellerError('domain_status_invalid');
    }
    const domainRows = await tx.all('SELECT * FROM reseller_domains WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY is_primary DESC, id ASC', [target.reseller_id]);
    for (const d of domainRows.map(toDomain)) {
      const nextPrimary = d.id === target.id;
      if (d.is_primary === nextPrimary) continue;
      await tx.run('UPDATE reseller_domains SET is_primary = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
        nextPrimary,
        now,
        d.id,
      ]);
    }
  });
  const row = await getDomainByID(c.db, domainId);
  if (!row) throw new ResellerError('not_found');
  await invalidateResellerTenantCache(c, row.reseller_id);
  return row;
}

// ---------- admin site config ----------

export interface SiteConfigListFilter {
  page: number;
  pageSize: number;
  resellerId?: number;
  keyword?: string;
  createdFrom?: string | null;
  createdTo?: string | null;
}

export async function listSiteConfigs(c: Ctx, filter: SiteConfigListFilter): Promise<{ rows: ResellerSiteConfigRow[]; total: number }> {
  const where = ['reseller_site_configs.deleted_at IS NULL'];
  const params: unknown[] = [];
  const joins: string[] = [];
  if (filter.resellerId && filter.resellerId > 0) {
    where.push('reseller_site_configs.reseller_id = ?');
    params.push(filter.resellerId);
  }
  const keyword = (filter.keyword || '').trim();
  if (keyword) {
    const like = `%${keyword.toLowerCase()}%`;
    joins.push('LEFT JOIN reseller_profiles ON reseller_profiles.id = reseller_site_configs.reseller_id');
    joins.push('LEFT JOIN users ON users.id = reseller_profiles.user_id');
    where.push(
      '(LOWER(reseller_site_configs.site_name) LIKE ? OR LOWER(users.email) LIKE ? OR LOWER(users.display_name) LIKE ? OR CAST(reseller_site_configs.reseller_id AS TEXT) = ?)',
    );
    params.push(like, like, like, keyword);
  }
  if (filter.createdFrom) {
    where.push('reseller_site_configs.created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('reseller_site_configs.created_at <= ?');
    params.push(filter.createdTo);
  }
  const whereSql = where.join(' AND ');
  const joinSql = joins.join(' ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_site_configs ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_site_configs.* FROM reseller_site_configs ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_site_configs.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const out: ResellerSiteConfigRow[] = [];
  for (const row of rows) {
    const cfg = toSiteConfig(row);
    cfg.profile = await getProfileByID(c.db, cfg.reseller_id);
    out.push(cfg);
  }
  return { rows: out, total };
}

export async function updateAdminSiteConfig(
  c: Ctx,
  resellerId: number,
  input: ResellerSiteConfigInput,
): Promise<ResellerSiteConfigRow> {
  if (!resellerId) throw new ResellerError('not_found');
  const profile = await getProfileByID(c.db, resellerId);
  if (!profile) throw new ResellerError('not_found');
  const model = buildSiteConfigModel(input);
  return upsertSiteConfig(c.db, resellerId, model);
}

export async function resetAdminSiteConfig(c: Ctx, resellerId: number): Promise<void> {
  if (!resellerId) throw new ResellerError('not_found');
  const profile = await getProfileByID(c.db, resellerId);
  if (!profile) throw new ResellerError('not_found');
  const now = nowIso();
  await c.db.run('UPDATE reseller_site_configs SET deleted_at = ?, updated_at = ? WHERE reseller_id = ? AND deleted_at IS NULL', [
    now,
    now,
    resellerId,
  ]);
}

// ---------- helpers used by other reseller files ----------

export { findDomainByHost };
