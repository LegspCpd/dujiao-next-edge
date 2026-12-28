-- Dujiao-Next edge schema (PostgreSQL / Neon)
CREATE TABLE IF NOT EXISTS _sequences (name TEXT PRIMARY KEY, value BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS _tx_guard (ok INTEGER NOT NULL CHECK (ok = 1));
CREATE TABLE IF NOT EXISTS casbin_rule (id BIGSERIAL PRIMARY KEY, ptype TEXT, v0 TEXT, v1 TEXT, v2 TEXT, v3 TEXT, v4 TEXT, v5 TEXT);
CREATE TABLE IF NOT EXISTS jobs (id BIGSERIAL PRIMARY KEY, type TEXT NOT NULL, payload JSONB, status TEXT NOT NULL DEFAULT pending, attempts INTEGER NOT NULL DEFAULT 0, run_at TIMESTAMPTZ, last_error TEXT, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS runtime_locks (key TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS runtime_counters (key TEXT PRIMARY KEY, count BIGINT NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS admin_api_tokens (
id BIGSERIAL PRIMARY KEY,
admin_id BIGINT NOT NULL,
name VARCHAR(80) NOT NULL,
digest VARCHAR(64) NOT NULL,
admin_token_version BIGINT NOT NULL,
ip_whitelist TEXT,
expires_at TIMESTAMPTZ NOT NULL,
last_used_at TIMESTAMPTZ,
revoked_at TIMESTAMPTZ,
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS admin_login_logs (
id BIGSERIAL PRIMARY KEY,
admin_id BIGINT,
username TEXT NOT NULL DEFAULT '',
event_type VARCHAR(40) NOT NULL DEFAULT '',
status TEXT NOT NULL,
fail_reason TEXT NOT NULL DEFAULT '',
client_ip VARCHAR(64),
user_agent TEXT,
request_id VARCHAR(64),
operator_id BIGINT,
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS admins (
id BIGSERIAL PRIMARY KEY,
username TEXT NOT NULL,
password_hash TEXT NOT NULL,
token_version BIGINT NOT NULL DEFAULT 0,
token_invalid_before TIMESTAMPTZ,
is_super BOOLEAN NOT NULL DEFAULT FALSE,
last_login_at TIMESTAMPTZ,
totp_secret VARCHAR(512) DEFAULT '',
totp_enabled_at TIMESTAMPTZ,
totp_pending_secret VARCHAR(512) DEFAULT '',
totp_pending_expires_at TIMESTAMPTZ,
recovery_codes TEXT DEFAULT '',
created_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS affiliate_clicks (
id BIGSERIAL PRIMARY KEY,
affiliate_profile_id BIGINT NOT NULL,
visitor_key VARCHAR(128),
landing_path VARCHAR(512),
referrer VARCHAR(1024),
client_ip VARCHAR(64),
user_agent VARCHAR(1024),
created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS affiliate_commissions (
id BIGSERIAL PRIMARY KEY,
affiliate_profile_id BIGINT NOT NULL,
order_id BIGINT NOT NULL,
order_item_id BIGINT,
commission_type VARCHAR(20) NOT NULL DEFAULT 'order',
base_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
rate_percent NUMERIC(20,2) NOT NULL DEFAULT 0,
commission_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
status VARCHAR(32) NOT NULL,
confirm_at TIMESTAMPTZ,
available_at TIMESTAMPTZ,
withdraw_request_id BIGINT,
invalid_reason VARCHAR(255),
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS affiliate_profiles (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
affiliate_code VARCHAR(32) NOT NULL,
status VARCHAR(20) NOT NULL,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS affiliate_withdraw_requests (
id BIGSERIAL PRIMARY KEY,
affiliate_profile_id BIGINT NOT NULL,
amount NUMERIC(20,2) NOT NULL DEFAULT 0,
channel VARCHAR(50) NOT NULL,
account VARCHAR(255) NOT NULL,
status VARCHAR(32) NOT NULL,
reject_reason VARCHAR(255),
processed_by BIGINT,
processed_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS api_credentials (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
api_key VARCHAR(64),
api_secret VARCHAR(256),
status VARCHAR(20) NOT NULL DEFAULT 'pending_review',
reject_reason VARCHAR(500),
approved_at TIMESTAMPTZ,
is_active BOOLEAN NOT NULL DEFAULT FALSE,
last_used_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS authz_audit_logs (
id BIGSERIAL PRIMARY KEY,
operator_admin_id BIGINT NOT NULL,
operator_username VARCHAR(100) NOT NULL DEFAULT '',
target_admin_id BIGINT,
target_username VARCHAR(100) NOT NULL DEFAULT '',
action VARCHAR(100) NOT NULL,
role VARCHAR(120) NOT NULL DEFAULT '',
object VARCHAR(255) NOT NULL DEFAULT '',
method VARCHAR(20) NOT NULL DEFAULT '',
request_id VARCHAR(64) NOT NULL DEFAULT '',
detail_json JSONB,
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS banners (
id BIGSERIAL PRIMARY KEY,
name VARCHAR(120) NOT NULL,
position VARCHAR(60) NOT NULL,
title_json JSONB,
subtitle_json JSONB,
image VARCHAR(500) NOT NULL,
mobile_image VARCHAR(500),
link_type VARCHAR(20) NOT NULL DEFAULT 'none',
link_value VARCHAR(1000),
open_in_new_tab BOOLEAN DEFAULT FALSE,
is_active BOOLEAN DEFAULT TRUE,
start_at TIMESTAMPTZ,
end_at TIMESTAMPTZ,
sort_order BIGINT DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS card_secret_batches (
id BIGSERIAL PRIMARY KEY,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
batch_no TEXT NOT NULL,
source TEXT NOT NULL,
total_count BIGINT NOT NULL,
note TEXT,
created_by BIGINT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS card_secrets (
id BIGSERIAL PRIMARY KEY,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
batch_id BIGINT,
secret TEXT NOT NULL,
status TEXT NOT NULL,
order_id BIGINT,
reserved_at TIMESTAMPTZ,
used_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS cart_items (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
quantity BIGINT NOT NULL,
fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'manual',
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS categories (
id BIGSERIAL PRIMARY KEY,
parent_id BIGINT NOT NULL DEFAULT 0,
slug TEXT NOT NULL,
name_json JSONB NOT NULL,
icon VARCHAR(500),
sort_order BIGINT DEFAULT 0,
is_active BOOLEAN NOT NULL DEFAULT TRUE,
created_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS channel_clients (
id BIGSERIAL PRIMARY KEY,
name VARCHAR(100) NOT NULL,
channel_type VARCHAR(50) NOT NULL,
channel_key VARCHAR(64) NOT NULL,
channel_secret VARCHAR(512) NOT NULL,
bot_token VARCHAR(512),
callback_url VARCHAR(500),
status BIGINT NOT NULL DEFAULT 1,
description VARCHAR(500),
last_used_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS coupon_usages (
id BIGSERIAL PRIMARY KEY,
coupon_id BIGINT NOT NULL,
user_id BIGINT NOT NULL,
order_id BIGINT NOT NULL,
discount_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS coupons (
id BIGSERIAL PRIMARY KEY,
code TEXT NOT NULL,
type TEXT NOT NULL,
value NUMERIC(20,2) NOT NULL,
min_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
max_discount NUMERIC(20,2) NOT NULL DEFAULT 0,
usage_limit BIGINT NOT NULL DEFAULT 0,
used_count BIGINT NOT NULL DEFAULT 0,
per_user_limit BIGINT NOT NULL DEFAULT 0,
disabled_wholesale_price BOOLEAN NOT NULL DEFAULT FALSE,
per_item_discount BOOLEAN NOT NULL DEFAULT FALSE,
payment_roles JSONB,
member_levels JSONB,
scope_type TEXT NOT NULL,
scope_ref_ids TEXT,
scope_sku_ids TEXT,
starts_at TIMESTAMPTZ,
ends_at TIMESTAMPTZ,
is_active BOOLEAN NOT NULL DEFAULT TRUE,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS downstream_order_refs (
id BIGSERIAL PRIMARY KEY,
order_id BIGINT NOT NULL,
api_credential_id BIGINT NOT NULL,
downstream_order_no VARCHAR(64),
callback_url VARCHAR(500),
trace_id VARCHAR(64),
callback_status VARCHAR(20) NOT NULL DEFAULT 'pending',
callback_retry_count BIGINT NOT NULL DEFAULT 0,
last_callback_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS email_verify_codes (
id BIGSERIAL PRIMARY KEY,
email TEXT NOT NULL,
user_id BIGINT,
purpose TEXT NOT NULL,
code TEXT NOT NULL,
expires_at TIMESTAMPTZ,
verified_at TIMESTAMPTZ,
attempt_count BIGINT DEFAULT 0,
sent_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS fulfillments (
id BIGSERIAL PRIMARY KEY,
order_id BIGINT NOT NULL,
type TEXT NOT NULL,
status TEXT NOT NULL,
payload TEXT,
logistics_json JSONB,
delivered_by BIGINT,
delivered_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS gift_card_batches (
id BIGSERIAL PRIMARY KEY,
batch_no VARCHAR(48) NOT NULL,
name VARCHAR(120) NOT NULL,
amount NUMERIC(20,2) NOT NULL,
currency VARCHAR(16) NOT NULL DEFAULT 'CNY',
quantity BIGINT NOT NULL DEFAULT 0,
expires_at TIMESTAMPTZ,
created_by BIGINT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS gift_cards (
id BIGSERIAL PRIMARY KEY,
batch_id BIGINT,
name VARCHAR(120) NOT NULL,
code VARCHAR(80) NOT NULL,
amount NUMERIC(20,2) NOT NULL,
currency VARCHAR(16) NOT NULL DEFAULT 'CNY',
status VARCHAR(24) NOT NULL DEFAULT 'active',
expires_at TIMESTAMPTZ,
redeemed_at TIMESTAMPTZ,
redeemed_user_id BIGINT,
wallet_txn_id BIGINT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS invite_codes (
id BIGSERIAL PRIMARY KEY,
code VARCHAR(32) NOT NULL,
max_uses BIGINT NOT NULL DEFAULT 1,
used_count BIGINT NOT NULL DEFAULT 0,
expires_at TIMESTAMPTZ,
status VARCHAR(16) NOT NULL DEFAULT 'active',
note VARCHAR(255) DEFAULT '',
created_by BIGINT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS media (
id BIGSERIAL PRIMARY KEY,
name VARCHAR(255) NOT NULL,
filename VARCHAR(255) NOT NULL,
path VARCHAR(500) NOT NULL,
mime_type VARCHAR(100) NOT NULL,
size BIGINT NOT NULL,
scene VARCHAR(60) NOT NULL,
width BIGINT NOT NULL DEFAULT 0,
height BIGINT NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS member_level_prices (
id BIGSERIAL PRIMARY KEY,
member_level_id BIGINT NOT NULL,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS member_levels (
id BIGSERIAL PRIMARY KEY,
name_json JSONB NOT NULL,
slug TEXT NOT NULL,
icon TEXT DEFAULT '',
discount_rate NUMERIC(20,2) NOT NULL DEFAULT 100,
recharge_threshold NUMERIC(20,2) NOT NULL DEFAULT 0,
spend_threshold NUMERIC(20,2) NOT NULL DEFAULT 0,
is_default BOOLEAN NOT NULL DEFAULT FALSE,
sort_order BIGINT NOT NULL DEFAULT 0,
is_active BOOLEAN NOT NULL DEFAULT TRUE,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS notification_logs (
id BIGSERIAL PRIMARY KEY,
event_type VARCHAR(100) NOT NULL DEFAULT '',
biz_type VARCHAR(100) NOT NULL DEFAULT '',
biz_id BIGINT NOT NULL DEFAULT 0,
channel VARCHAR(32) NOT NULL DEFAULT '',
recipient VARCHAR(255) NOT NULL DEFAULT '',
locale VARCHAR(20) NOT NULL DEFAULT '',
title TEXT NOT NULL,
body TEXT NOT NULL,
status VARCHAR(32) NOT NULL DEFAULT '',
error_message TEXT,
is_test BOOLEAN NOT NULL DEFAULT FALSE,
variables_json JSONB,
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS order_items (
id BIGSERIAL PRIMARY KEY,
order_id BIGINT NOT NULL,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
title_json JSONB NOT NULL,
sku_snapshot_json JSONB,
tags JSONB,
original_unit_price NUMERIC(20,2) NOT NULL DEFAULT 0,
unit_price NUMERIC(20,2) NOT NULL DEFAULT 0,
cost_price NUMERIC(20,2) NOT NULL DEFAULT 0,
quantity BIGINT NOT NULL,
original_total_price NUMERIC(20,2) NOT NULL DEFAULT 0,
total_price NUMERIC(20,2) NOT NULL DEFAULT 0,
coupon_discount NUMERIC(20,2) NOT NULL DEFAULT 0,
member_discount NUMERIC(20,2) NOT NULL DEFAULT 0,
promotion_discount NUMERIC(20,2) NOT NULL DEFAULT 0,
wholesale_discount NUMERIC(20,2) NOT NULL DEFAULT 0,
promotion_id BIGINT,
fulfillment_type TEXT NOT NULL,
manual_form_schema_snapshot_json JSONB,
manual_form_submission_json JSONB,
instructions_json JSONB,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS order_refund_records (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL DEFAULT 0,
guest_email VARCHAR(255),
order_id BIGINT NOT NULL,
type VARCHAR(32) NOT NULL,
amount NUMERIC(20,2) NOT NULL DEFAULT 0,
payment_fee_refunded BOOLEAN NOT NULL DEFAULT FALSE,
payment_fee_refunded_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
currency VARCHAR(16) NOT NULL DEFAULT '',
remark TEXT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS order_risk_lock_keys (
key_hash TEXT PRIMARY KEY,
created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
id BIGSERIAL PRIMARY KEY,
order_no TEXT NOT NULL,
parent_id BIGINT,
user_id BIGINT NOT NULL,
guest_email TEXT,
guest_password VARCHAR(200),
guest_locale VARCHAR(20),
status TEXT NOT NULL,
currency TEXT NOT NULL,
original_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
discount_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
member_discount_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
promotion_discount_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
wholesale_discount_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
total_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
wallet_paid_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
online_paid_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
refunded_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
member_level_id BIGINT,
coupon_id BIGINT,
promotion_id BIGINT,
affiliate_profile_id BIGINT,
affiliate_code VARCHAR(32),
reseller_id BIGINT,
reseller_domain VARCHAR(255),
reseller_profit_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
client_ip VARCHAR(64),
risk_ip VARCHAR(80),
expires_at TIMESTAMPTZ,
paid_at TIMESTAMPTZ,
canceled_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS payment_channels (
id BIGSERIAL PRIMARY KEY,
name TEXT NOT NULL,
icon VARCHAR(512) DEFAULT '',
provider_type TEXT NOT NULL,
channel_type TEXT NOT NULL,
interaction_mode TEXT NOT NULL,
fee_rate NUMERIC(20,2) NOT NULL DEFAULT 0,
fixed_fee NUMERIC(20,2) NOT NULL DEFAULT 0,
min_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
max_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
hide_amount_out_range BOOLEAN NOT NULL DEFAULT FALSE,
payment_roles JSONB,
member_levels JSONB,
payment_types JSONB,
config_json JSONB,
is_active BOOLEAN NOT NULL DEFAULT TRUE,
sort_order BIGINT NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS payments (
id BIGSERIAL PRIMARY KEY,
order_id BIGINT NOT NULL,
channel_id BIGINT NOT NULL,
provider_type TEXT NOT NULL,
channel_type TEXT NOT NULL,
interaction_mode TEXT NOT NULL,
amount NUMERIC(20,2) NOT NULL,
fee_rate NUMERIC(20,2) NOT NULL DEFAULT 0,
fixed_fee NUMERIC(20,2) NOT NULL DEFAULT 0,
fee_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
fee_policy VARCHAR(32) NOT NULL DEFAULT 'none',
currency TEXT NOT NULL,
status TEXT NOT NULL,
exception_code VARCHAR(64),
provider_ref TEXT,
gateway_order_no VARCHAR(64),
provider_payload JSONB,
pay_url TEXT,
qr_code TEXT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
paid_at TIMESTAMPTZ,
expired_at TIMESTAMPTZ,
superseded_at TIMESTAMPTZ,
superseded_by_payment_id BIGINT,
callback_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS post_categories (
id BIGSERIAL PRIMARY KEY,
parent_id BIGINT,
slug TEXT NOT NULL,
name_json JSONB NOT NULL,
icon VARCHAR(500),
is_active BOOLEAN NOT NULL DEFAULT TRUE,
sort_order BIGINT DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS post_products (
id BIGSERIAL PRIMARY KEY,
post_id BIGINT NOT NULL,
product_id BIGINT NOT NULL,
sort BIGINT NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS posts (
id BIGSERIAL PRIMARY KEY,
slug TEXT NOT NULL,
type TEXT NOT NULL,
title_json JSONB NOT NULL,
summary_json JSONB,
content_json JSONB,
thumbnail TEXT,
category_id BIGINT,
is_published BOOLEAN DEFAULT FALSE,
published_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS procurement_orders (
id BIGSERIAL PRIMARY KEY,
connection_id BIGINT NOT NULL,
local_order_id BIGINT NOT NULL,
local_order_no VARCHAR(64),
upstream_order_id BIGINT,
upstream_order_no VARCHAR(64),
status VARCHAR(20) NOT NULL DEFAULT 'pending',
upstream_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
upstream_currency VARCHAR(10) NOT NULL DEFAULT '',
local_sell_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
currency VARCHAR(10) NOT NULL,
error_message TEXT,
retry_count BIGINT NOT NULL DEFAULT 0,
next_retry_at TIMESTAMPTZ,
upstream_payload TEXT,
trace_id VARCHAR(64),
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS product_mappings (
id BIGSERIAL PRIMARY KEY,
connection_id BIGINT NOT NULL,
local_product_id BIGINT NOT NULL,
upstream_product_id BIGINT NOT NULL,
upstream_category_id BIGINT NOT NULL DEFAULT 0,
upstream_fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'manual',
upstream_status VARCHAR(16) NOT NULL DEFAULT 'active',
is_active BOOLEAN NOT NULL DEFAULT TRUE,
last_synced_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS product_skus (
id BIGSERIAL PRIMARY KEY,
product_id BIGINT NOT NULL,
sku_code VARCHAR(64) NOT NULL,
spec_values_json JSONB,
price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
cost_price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
manual_stock_total BIGINT NOT NULL DEFAULT 0,
manual_stock_locked BIGINT NOT NULL DEFAULT 0,
manual_stock_sold BIGINT NOT NULL DEFAULT 0,
affiliate_rate_percent NUMERIC(20,2),
is_active BOOLEAN DEFAULT TRUE,
sort_order BIGINT DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS products (
id BIGSERIAL PRIMARY KEY,
category_id BIGINT NOT NULL,
slug TEXT NOT NULL,
seo_meta_json JSONB,
title_json JSONB NOT NULL,
description_json JSONB,
content_json JSONB,
instructions_json JSONB,
price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
cost_price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
wholesale_prices JSONB,
images JSONB,
tags JSONB,
purchase_type VARCHAR(20) NOT NULL DEFAULT 'member',
min_purchase_quantity BIGINT NOT NULL DEFAULT 0,
max_purchase_quantity BIGINT NOT NULL DEFAULT 0,
stock_display_mode VARCHAR(20) NOT NULL DEFAULT 'exact',
fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'manual',
manual_form_schema_json JSONB,
manual_stock_total BIGINT NOT NULL DEFAULT 0,
manual_stock_locked BIGINT NOT NULL DEFAULT 0,
manual_stock_sold BIGINT NOT NULL DEFAULT 0,
payment_channel_ids TEXT,
affiliate_rate_percent NUMERIC(20,2),
is_mapped BOOLEAN NOT NULL DEFAULT FALSE,
is_active BOOLEAN DEFAULT FALSE,
sort_order BIGINT DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS promotions (
id BIGSERIAL PRIMARY KEY,
name TEXT NOT NULL,
scope_type TEXT NOT NULL,
scope_ref_id BIGINT NOT NULL,
type TEXT NOT NULL,
value NUMERIC(20,2) NOT NULL,
min_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
starts_at TIMESTAMPTZ,
ends_at TIMESTAMPTZ,
is_active BOOLEAN NOT NULL DEFAULT TRUE,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reconciliation_items (
id BIGSERIAL PRIMARY KEY,
job_id BIGINT NOT NULL,
procurement_order_id BIGINT,
local_order_no VARCHAR(64),
upstream_order_no VARCHAR(64),
local_status VARCHAR(20),
upstream_status VARCHAR(20),
local_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
upstream_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
mismatch_type VARCHAR(40),
resolved BOOLEAN NOT NULL DEFAULT FALSE,
resolved_by BIGINT,
resolved_at TIMESTAMPTZ,
remark TEXT,
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reconciliation_jobs (
id BIGSERIAL PRIMARY KEY,
connection_id BIGINT NOT NULL,
type VARCHAR(20) NOT NULL,
status VARCHAR(20) NOT NULL DEFAULT 'pending',
time_range_start TIMESTAMPTZ,
time_range_end TIMESTAMPTZ,
total_count BIGINT NOT NULL DEFAULT 0,
matched_count BIGINT NOT NULL DEFAULT 0,
mismatched_count BIGINT NOT NULL DEFAULT 0,
result_json TEXT,
started_at TIMESTAMPTZ,
finished_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_balance_accounts (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
currency VARCHAR(16) NOT NULL,
status VARCHAR(32) NOT NULL DEFAULT 'normal',
available_amount_cache NUMERIC(20,2) NOT NULL DEFAULT 0,
locked_amount_cache NUMERIC(20,2) NOT NULL DEFAULT 0,
negative_amount_cache NUMERIC(20,2) NOT NULL DEFAULT 0,
last_ledger_entry_id BIGINT NOT NULL DEFAULT 0,
risk_note TEXT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_domains (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
domain VARCHAR(255) NOT NULL,
type VARCHAR(24) NOT NULL,
verification_token VARCHAR(128),
verification_status VARCHAR(24) NOT NULL DEFAULT 'pending',
status VARCHAR(24) NOT NULL DEFAULT 'pending_review',
is_primary BOOLEAN NOT NULL DEFAULT FALSE,
verified_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_ledger_entries (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
order_id BIGINT,
type VARCHAR(32) NOT NULL,
amount NUMERIC(20,2) NOT NULL DEFAULT 0,
currency VARCHAR(16) NOT NULL,
idempotency_key VARCHAR(160) NOT NULL,
metadata_json JSONB,
status VARCHAR(32) NOT NULL,
available_at TIMESTAMPTZ,
withdraw_request_id BIGINT,
remark TEXT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_order_snapshots (
id BIGSERIAL PRIMARY KEY,
order_id BIGINT NOT NULL,
reseller_id BIGINT NOT NULL,
domain VARCHAR(255) NOT NULL,
currency VARCHAR(16) NOT NULL,
reseller_user_id BIGINT NOT NULL,
buyer_user_id BIGINT NOT NULL DEFAULT 0,
base_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
reseller_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
profit_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
profit_eligible BOOLEAN NOT NULL DEFAULT TRUE,
profit_block_reason VARCHAR(64),
pricing_snapshot_json JSONB,
risk_snapshot_json JSONB,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_product_settings (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
is_listed BOOLEAN NOT NULL DEFAULT TRUE,
pricing_mode VARCHAR(32) NOT NULL DEFAULT 'inherit',
markup_percent NUMERIC(20,2) NOT NULL DEFAULT 0,
fixed_markup_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
fixed_price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
sort_order BIGINT NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_profiles (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
status VARCHAR(32) NOT NULL DEFAULT 'pending_review',
apply_reason TEXT,
reject_reason TEXT,
default_markup_percent NUMERIC(20,2) NOT NULL DEFAULT 0,
max_markup_percent NUMERIC(20,2) NOT NULL DEFAULT 0,
settlement_status VARCHAR(32) NOT NULL DEFAULT 'normal',
reviewed_by BIGINT,
reviewed_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_related_accounts (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
user_id BIGINT NOT NULL,
relation_type VARCHAR(32) NOT NULL,
source VARCHAR(64) NOT NULL,
status VARCHAR(32) NOT NULL DEFAULT 'active',
remark TEXT,
created_by BIGINT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_site_configs (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
site_name VARCHAR(120),
logo VARCHAR(500),
favicon VARCHAR(500),
announcement_json JSONB,
support_json JSONB,
seo_json JSONB,
footer_links_json JSONB,
nav_config_json JSONB,
theme_json JSONB,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS reseller_withdraw_requests (
id BIGSERIAL PRIMARY KEY,
reseller_id BIGINT NOT NULL,
amount NUMERIC(20,2) NOT NULL DEFAULT 0,
fee_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
currency VARCHAR(16) NOT NULL,
channel VARCHAR(64) NOT NULL,
account VARCHAR(255) NOT NULL,
status VARCHAR(32) NOT NULL,
reject_reason TEXT,
processed_by BIGINT,
processed_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS settings (
key TEXT PRIMARY KEY,
value_json JSONB
);
CREATE TABLE IF NOT EXISTS site_connections (
id BIGSERIAL PRIMARY KEY,
name VARCHAR(100) NOT NULL,
base_url VARCHAR(500) NOT NULL,
api_key VARCHAR(64) NOT NULL,
api_secret VARCHAR(512) NOT NULL,
protocol VARCHAR(20) NOT NULL DEFAULT 'dujiao-next',
callback_url VARCHAR(500),
status VARCHAR(20) NOT NULL DEFAULT 'pending',
last_ping_at TIMESTAMPTZ,
last_ping_ok BOOLEAN NOT NULL DEFAULT FALSE,
retry_max BIGINT NOT NULL DEFAULT 5,
retry_intervals VARCHAR(200) NOT NULL DEFAULT '[30,60,300]',
exchange_rate DECIMAL(16,6) NOT NULL DEFAULT 1,
price_markup_percent DECIMAL(10,4) NOT NULL DEFAULT 0,
price_rounding_mode VARCHAR(20) NOT NULL DEFAULT 'none',
category_markups JSONB,
auto_sync_price BOOLEAN NOT NULL DEFAULT FALSE,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS sku_mappings (
id BIGSERIAL PRIMARY KEY,
product_mapping_id BIGINT NOT NULL,
local_sku_id BIGINT NOT NULL,
upstream_sku_id BIGINT NOT NULL,
upstream_price NUMERIC(20,2) NOT NULL DEFAULT 0,
upstream_stock BIGINT NOT NULL DEFAULT 0,
upstream_is_active BOOLEAN NOT NULL DEFAULT TRUE,
stock_synced_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS telegram_broadcasts (
id BIGSERIAL PRIMARY KEY,
title VARCHAR(200) NOT NULL,
recipient_type VARCHAR(32) NOT NULL,
filters_json JSONB,
recipient_chat_ids JSONB,
recipient_count BIGINT NOT NULL DEFAULT 0,
success_count BIGINT NOT NULL DEFAULT 0,
failed_count BIGINT NOT NULL DEFAULT 0,
status VARCHAR(32) NOT NULL DEFAULT 'pending',
message_html TEXT NOT NULL,
attachment_url VARCHAR(500),
attachment_name VARCHAR(255),
started_at TIMESTAMPTZ,
completed_at TIMESTAMPTZ,
last_error TEXT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS user_login_logs (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT,
email TEXT NOT NULL,
status TEXT NOT NULL,
fail_reason TEXT,
client_ip VARCHAR(64),
user_agent TEXT,
login_source VARCHAR(32),
request_id VARCHAR(64),
created_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS user_oauth_identities (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
provider VARCHAR(32) NOT NULL,
provider_user_id VARCHAR(255) NOT NULL,
username VARCHAR(128),
avatar_url TEXT,
auth_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS user_product_prices (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
product_id BIGINT NOT NULL,
sku_id BIGINT NOT NULL DEFAULT 0,
price_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
discount_rate NUMERIC(20,2) NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS users (
id BIGSERIAL PRIMARY KEY,
email TEXT NOT NULL,
password_hash TEXT NOT NULL,
password_setup_required BOOLEAN NOT NULL DEFAULT FALSE,
display_name TEXT DEFAULT '',
locale TEXT DEFAULT 'zh-CN',
status TEXT DEFAULT 'active',
member_level_id BIGINT NOT NULL DEFAULT 0,
total_recharged NUMERIC(20,2) NOT NULL DEFAULT 0,
total_spent NUMERIC(20,2) NOT NULL DEFAULT 0,
admin_note TEXT DEFAULT '',
token_version BIGINT NOT NULL DEFAULT 0,
token_invalid_before TIMESTAMPTZ,
totp_secret VARCHAR(512) DEFAULT '',
totp_enabled_at TIMESTAMPTZ,
totp_pending_secret VARCHAR(512) DEFAULT '',
totp_pending_expires_at TIMESTAMPTZ,
recovery_codes TEXT DEFAULT '',
email_verified_at TIMESTAMPTZ,
last_login_at TIMESTAMPTZ,
invite_code_id BIGINT,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS wallet_accounts (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
balance NUMERIC(20,2) NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS wallet_recharge_orders (
id BIGSERIAL PRIMARY KEY,
recharge_no VARCHAR(40) NOT NULL,
user_id BIGINT NOT NULL,
payment_id BIGINT NOT NULL,
channel_id BIGINT NOT NULL,
provider_type VARCHAR(32) NOT NULL,
channel_type VARCHAR(32) NOT NULL,
interaction_mode VARCHAR(32) NOT NULL,
amount NUMERIC(20,2) NOT NULL,
payable_amount NUMERIC(20,2) NOT NULL,
fee_rate NUMERIC(20,2) NOT NULL DEFAULT 0,
fee_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
refunded_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
currency VARCHAR(16) NOT NULL DEFAULT 'CNY',
status VARCHAR(20) NOT NULL,
remark VARCHAR(255),
client_ip VARCHAR(64),
paid_at TIMESTAMPTZ,
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS wallet_transactions (
id BIGSERIAL PRIMARY KEY,
user_id BIGINT NOT NULL,
operator_admin_id BIGINT,
order_id BIGINT,
recharge_order_id BIGINT,
type VARCHAR(40) NOT NULL,
direction VARCHAR(16) NOT NULL,
amount NUMERIC(20,2) NOT NULL,
balance_before NUMERIC(20,2) NOT NULL DEFAULT 0,
balance_after NUMERIC(20,2) NOT NULL DEFAULT 0,
payment_fee_refunded BOOLEAN NOT NULL DEFAULT FALSE,
payment_fee_refunded_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
currency VARCHAR(16) NOT NULL DEFAULT 'CNY',
reference VARCHAR(120),
remark VARCHAR(255),
created_at TIMESTAMPTZ,
updated_at TIMESTAMPTZ,
deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_admin_api_tokens_admin_id ON admin_api_tokens (admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_api_tokens_expires_at ON admin_api_tokens (expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_api_tokens_digest ON admin_api_tokens (digest);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_admin_id ON admin_login_logs (admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_username ON admin_login_logs (username);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_event_type ON admin_login_logs (event_type);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_status ON admin_login_logs (status);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_fail_reason ON admin_login_logs (fail_reason);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_client_ip ON admin_login_logs (client_ip);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_request_id ON admin_login_logs (request_id);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_operator_id ON admin_login_logs (operator_id);
CREATE INDEX IF NOT EXISTS idx_admin_login_logs_created_at ON admin_login_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_admins_token_invalid_before ON admins (token_invalid_before);
CREATE INDEX IF NOT EXISTS idx_admins_is_super ON admins (is_super);
CREATE INDEX IF NOT EXISTS idx_admins_totp_enabled_at ON admins (totp_enabled_at);
CREATE INDEX IF NOT EXISTS idx_admins_created_at ON admins (created_at);
CREATE INDEX IF NOT EXISTS idx_admins_deleted_at ON admins (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_admins_username ON admins (username);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_affiliate_profile_id ON affiliate_clicks (affiliate_profile_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_visitor_key ON affiliate_clicks (visitor_key);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_created_at ON affiliate_clicks (created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_affiliate_profile_id ON affiliate_commissions (affiliate_profile_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_order_id ON affiliate_commissions (order_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_order_item_id ON affiliate_commissions (order_item_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_status ON affiliate_commissions (status);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_confirm_at ON affiliate_commissions (confirm_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_available_at ON affiliate_commissions (available_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_withdraw_request_id ON affiliate_commissions (withdraw_request_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_created_at ON affiliate_commissions (created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_updated_at ON affiliate_commissions (updated_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_deleted_at ON affiliate_commissions (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_commission_unique ON affiliate_commissions (affiliate_profile_id, order_id, commission_type);
CREATE INDEX IF NOT EXISTS idx_affiliate_profiles_status ON affiliate_profiles (status);
CREATE INDEX IF NOT EXISTS idx_affiliate_profiles_created_at ON affiliate_profiles (created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_profiles_updated_at ON affiliate_profiles (updated_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_profiles_deleted_at ON affiliate_profiles (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_affiliate_profiles_user_id ON affiliate_profiles (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_affiliate_profiles_affiliate_code ON affiliate_profiles (affiliate_code);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_affiliate_profile_id ON affiliate_withdraw_requests (affiliate_profile_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_status ON affiliate_withdraw_requests (status);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_processed_by ON affiliate_withdraw_requests (processed_by);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_processed_at ON affiliate_withdraw_requests (processed_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_created_at ON affiliate_withdraw_requests (created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_updated_at ON affiliate_withdraw_requests (updated_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdraw_requests_deleted_at ON affiliate_withdraw_requests (deleted_at);
CREATE INDEX IF NOT EXISTS idx_api_credentials_created_at ON api_credentials (created_at);
CREATE INDEX IF NOT EXISTS idx_api_credentials_updated_at ON api_credentials (updated_at);
CREATE INDEX IF NOT EXISTS idx_api_credentials_deleted_at ON api_credentials (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_api_credentials_user_id ON api_credentials (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_api_credentials_api_key ON api_credentials (api_key);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_operator_admin_id ON authz_audit_logs (operator_admin_id);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_operator_username ON authz_audit_logs (operator_username);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_target_admin_id ON authz_audit_logs (target_admin_id);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_target_username ON authz_audit_logs (target_username);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_action ON authz_audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_role ON authz_audit_logs (role);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_object ON authz_audit_logs (object);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_method ON authz_audit_logs (method);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_request_id ON authz_audit_logs (request_id);
CREATE INDEX IF NOT EXISTS idx_authz_audit_logs_created_at ON authz_audit_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_banners_name ON banners (name);
CREATE INDEX IF NOT EXISTS idx_banners_position ON banners (position);
CREATE INDEX IF NOT EXISTS idx_banners_is_active ON banners (is_active);
CREATE INDEX IF NOT EXISTS idx_banners_start_at ON banners (start_at);
CREATE INDEX IF NOT EXISTS idx_banners_end_at ON banners (end_at);
CREATE INDEX IF NOT EXISTS idx_banners_sort_order ON banners (sort_order);
CREATE INDEX IF NOT EXISTS idx_banners_created_at ON banners (created_at);
CREATE INDEX IF NOT EXISTS idx_banners_deleted_at ON banners (deleted_at);
CREATE INDEX IF NOT EXISTS idx_card_secret_batches_product_id ON card_secret_batches (product_id);
CREATE INDEX IF NOT EXISTS idx_card_secret_batches_sku_id ON card_secret_batches (sku_id);
CREATE INDEX IF NOT EXISTS idx_card_secret_batches_created_by ON card_secret_batches (created_by);
CREATE INDEX IF NOT EXISTS idx_card_secret_batches_created_at ON card_secret_batches (created_at);
CREATE INDEX IF NOT EXISTS idx_card_secret_batches_updated_at ON card_secret_batches (updated_at);
CREATE INDEX IF NOT EXISTS idx_card_secret_batches_deleted_at ON card_secret_batches (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_card_secret_batches_batch_no ON card_secret_batches (batch_no);
CREATE INDEX IF NOT EXISTS idx_card_secrets_batch_id ON card_secrets (batch_id);
CREATE INDEX IF NOT EXISTS idx_card_secrets_order_id ON card_secrets (order_id);
CREATE INDEX IF NOT EXISTS idx_card_secrets_reserved_at ON card_secrets (reserved_at);
CREATE INDEX IF NOT EXISTS idx_card_secrets_used_at ON card_secrets (used_at);
CREATE INDEX IF NOT EXISTS idx_card_secrets_created_at ON card_secrets (created_at);
CREATE INDEX IF NOT EXISTS idx_card_secrets_updated_at ON card_secrets (updated_at);
CREATE INDEX IF NOT EXISTS idx_card_secrets_deleted_at ON card_secrets (deleted_at);
CREATE INDEX IF NOT EXISTS idx_card_secret_reserve ON card_secrets (product_id, sku_id, status);
CREATE INDEX IF NOT EXISTS idx_cart_items_created_at ON cart_items (created_at);
CREATE INDEX IF NOT EXISTS idx_cart_items_updated_at ON cart_items (updated_at);
CREATE INDEX IF NOT EXISTS idx_cart_items_deleted_at ON cart_items (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cart_user_product_sku ON cart_items (user_id, product_id, sku_id);
CREATE INDEX IF NOT EXISTS idx_categories_parent_id ON categories (parent_id);
CREATE INDEX IF NOT EXISTS idx_categories_sort_order ON categories (sort_order);
CREATE INDEX IF NOT EXISTS idx_categories_is_active ON categories (is_active);
CREATE INDEX IF NOT EXISTS idx_categories_created_at ON categories (created_at);
CREATE INDEX IF NOT EXISTS idx_categories_deleted_at ON categories (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_categories_slug ON categories (slug);
CREATE INDEX IF NOT EXISTS idx_channel_clients_channel_type ON channel_clients (channel_type);
CREATE INDEX IF NOT EXISTS idx_channel_clients_status ON channel_clients (status);
CREATE INDEX IF NOT EXISTS idx_channel_clients_deleted_at ON channel_clients (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_channel_clients_channel_key ON channel_clients (channel_key);
CREATE INDEX IF NOT EXISTS idx_coupon_usages_coupon_id ON coupon_usages (coupon_id);
CREATE INDEX IF NOT EXISTS idx_coupon_usages_user_id ON coupon_usages (user_id);
CREATE INDEX IF NOT EXISTS idx_coupon_usages_order_id ON coupon_usages (order_id);
CREATE INDEX IF NOT EXISTS idx_coupon_usages_created_at ON coupon_usages (created_at);
CREATE INDEX IF NOT EXISTS idx_coupon_usages_deleted_at ON coupon_usages (deleted_at);
CREATE INDEX IF NOT EXISTS idx_coupons_starts_at ON coupons (starts_at);
CREATE INDEX IF NOT EXISTS idx_coupons_ends_at ON coupons (ends_at);
CREATE INDEX IF NOT EXISTS idx_coupons_created_at ON coupons (created_at);
CREATE INDEX IF NOT EXISTS idx_coupons_updated_at ON coupons (updated_at);
CREATE INDEX IF NOT EXISTS idx_coupons_deleted_at ON coupons (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_coupons_code ON coupons (code);
CREATE INDEX IF NOT EXISTS idx_downstream_order_refs_api_credential_id ON downstream_order_refs (api_credential_id);
CREATE INDEX IF NOT EXISTS idx_downstream_order_refs_downstream_order_no ON downstream_order_refs (downstream_order_no);
CREATE INDEX IF NOT EXISTS idx_downstream_order_refs_trace_id ON downstream_order_refs (trace_id);
CREATE INDEX IF NOT EXISTS idx_downstream_order_refs_created_at ON downstream_order_refs (created_at);
CREATE INDEX IF NOT EXISTS idx_downstream_order_refs_updated_at ON downstream_order_refs (updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_downstream_order_refs_order_id ON downstream_order_refs (order_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_downstream_order_refs_credential_downstream_no ON downstream_order_refs (api_credential_id, downstream_order_no);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_email ON email_verify_codes (email);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_user_id ON email_verify_codes (user_id);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_purpose ON email_verify_codes (purpose);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_expires_at ON email_verify_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_verified_at ON email_verify_codes (verified_at);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_sent_at ON email_verify_codes (sent_at);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_created_at ON email_verify_codes (created_at);
CREATE INDEX IF NOT EXISTS idx_email_verify_codes_deleted_at ON email_verify_codes (deleted_at);
CREATE INDEX IF NOT EXISTS idx_fulfillments_delivered_by ON fulfillments (delivered_by);
CREATE INDEX IF NOT EXISTS idx_fulfillments_delivered_at ON fulfillments (delivered_at);
CREATE INDEX IF NOT EXISTS idx_fulfillments_created_at ON fulfillments (created_at);
CREATE INDEX IF NOT EXISTS idx_fulfillments_updated_at ON fulfillments (updated_at);
CREATE INDEX IF NOT EXISTS idx_fulfillments_deleted_at ON fulfillments (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fulfillments_order_id ON fulfillments (order_id);
CREATE INDEX IF NOT EXISTS idx_gift_card_batches_expires_at ON gift_card_batches (expires_at);
CREATE INDEX IF NOT EXISTS idx_gift_card_batches_created_by ON gift_card_batches (created_by);
CREATE INDEX IF NOT EXISTS idx_gift_card_batches_created_at ON gift_card_batches (created_at);
CREATE INDEX IF NOT EXISTS idx_gift_card_batches_updated_at ON gift_card_batches (updated_at);
CREATE INDEX IF NOT EXISTS idx_gift_card_batches_deleted_at ON gift_card_batches (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gift_card_batches_batch_no ON gift_card_batches (batch_no);
CREATE INDEX IF NOT EXISTS idx_gift_cards_batch_id ON gift_cards (batch_id);
CREATE INDEX IF NOT EXISTS idx_gift_cards_status ON gift_cards (status);
CREATE INDEX IF NOT EXISTS idx_gift_cards_expires_at ON gift_cards (expires_at);
CREATE INDEX IF NOT EXISTS idx_gift_cards_redeemed_at ON gift_cards (redeemed_at);
CREATE INDEX IF NOT EXISTS idx_gift_cards_redeemed_user_id ON gift_cards (redeemed_user_id);
CREATE INDEX IF NOT EXISTS idx_gift_cards_wallet_txn_id ON gift_cards (wallet_txn_id);
CREATE INDEX IF NOT EXISTS idx_gift_cards_created_at ON gift_cards (created_at);
CREATE INDEX IF NOT EXISTS idx_gift_cards_updated_at ON gift_cards (updated_at);
CREATE INDEX IF NOT EXISTS idx_gift_cards_deleted_at ON gift_cards (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gift_cards_code ON gift_cards (code);
CREATE INDEX IF NOT EXISTS idx_invite_codes_expires_at ON invite_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_invite_codes_status ON invite_codes (status);
CREATE INDEX IF NOT EXISTS idx_invite_codes_created_by ON invite_codes (created_by);
CREATE INDEX IF NOT EXISTS idx_invite_codes_created_at ON invite_codes (created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invite_codes_code ON invite_codes (code);
CREATE INDEX IF NOT EXISTS idx_media_name ON media (name);
CREATE INDEX IF NOT EXISTS idx_media_scene ON media (scene);
CREATE INDEX IF NOT EXISTS idx_media_created_at ON media (created_at);
CREATE INDEX IF NOT EXISTS idx_media_deleted_at ON media (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_path ON media (path);
CREATE INDEX IF NOT EXISTS idx_member_level_prices_created_at ON member_level_prices (created_at);
CREATE INDEX IF NOT EXISTS idx_member_level_prices_updated_at ON member_level_prices (updated_at);
CREATE INDEX IF NOT EXISTS idx_member_level_prices_deleted_at ON member_level_prices (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_member_level_price ON member_level_prices (member_level_id, product_id, sku_id);
CREATE INDEX IF NOT EXISTS idx_member_levels_created_at ON member_levels (created_at);
CREATE INDEX IF NOT EXISTS idx_member_levels_updated_at ON member_levels (updated_at);
CREATE INDEX IF NOT EXISTS idx_member_levels_deleted_at ON member_levels (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_member_levels_slug ON member_levels (slug);
CREATE INDEX IF NOT EXISTS idx_notification_logs_event_type ON notification_logs (event_type);
CREATE INDEX IF NOT EXISTS idx_notification_logs_biz_type ON notification_logs (biz_type);
CREATE INDEX IF NOT EXISTS idx_notification_logs_biz_id ON notification_logs (biz_id);
CREATE INDEX IF NOT EXISTS idx_notification_logs_channel ON notification_logs (channel);
CREATE INDEX IF NOT EXISTS idx_notification_logs_recipient ON notification_logs (recipient);
CREATE INDEX IF NOT EXISTS idx_notification_logs_locale ON notification_logs (locale);
CREATE INDEX IF NOT EXISTS idx_notification_logs_status ON notification_logs (status);
CREATE INDEX IF NOT EXISTS idx_notification_logs_is_test ON notification_logs (is_test);
CREATE INDEX IF NOT EXISTS idx_notification_logs_created_at ON notification_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product_id ON order_items (product_id);
CREATE INDEX IF NOT EXISTS idx_order_items_sku_id ON order_items (sku_id);
CREATE INDEX IF NOT EXISTS idx_order_items_promotion_id ON order_items (promotion_id);
CREATE INDEX IF NOT EXISTS idx_order_items_created_at ON order_items (created_at);
CREATE INDEX IF NOT EXISTS idx_order_items_updated_at ON order_items (updated_at);
CREATE INDEX IF NOT EXISTS idx_order_items_deleted_at ON order_items (deleted_at);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_user_id ON order_refund_records (user_id);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_guest_email ON order_refund_records (guest_email);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_order_id ON order_refund_records (order_id);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_type ON order_refund_records (type);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_created_at ON order_refund_records (created_at);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_updated_at ON order_refund_records (updated_at);
CREATE INDEX IF NOT EXISTS idx_order_refund_records_deleted_at ON order_refund_records (deleted_at);
CREATE INDEX IF NOT EXISTS idx_orders_parent_id ON orders (parent_id);
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_guest_email ON orders (guest_email);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_member_level_id ON orders (member_level_id);
CREATE INDEX IF NOT EXISTS idx_orders_coupon_id ON orders (coupon_id);
CREATE INDEX IF NOT EXISTS idx_orders_promotion_id ON orders (promotion_id);
CREATE INDEX IF NOT EXISTS idx_orders_affiliate_profile_id ON orders (affiliate_profile_id);
CREATE INDEX IF NOT EXISTS idx_orders_affiliate_code ON orders (affiliate_code);
CREATE INDEX IF NOT EXISTS idx_orders_reseller_id ON orders (reseller_id);
CREATE INDEX IF NOT EXISTS idx_orders_reseller_domain ON orders (reseller_domain);
CREATE INDEX IF NOT EXISTS idx_orders_risk_ip ON orders (risk_ip);
CREATE INDEX IF NOT EXISTS idx_orders_expires_at ON orders (expires_at);
CREATE INDEX IF NOT EXISTS idx_orders_paid_at ON orders (paid_at);
CREATE INDEX IF NOT EXISTS idx_orders_canceled_at ON orders (canceled_at);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders (created_at);
CREATE INDEX IF NOT EXISTS idx_orders_updated_at ON orders (updated_at);
CREATE INDEX IF NOT EXISTS idx_orders_deleted_at ON orders (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_order_no ON orders (order_no);
CREATE INDEX IF NOT EXISTS idx_orders_risk_pending ON orders (parent_id, user_id, status, risk_ip, deleted_at);
CREATE INDEX IF NOT EXISTS idx_payment_channels_is_active ON payment_channels (is_active);
CREATE INDEX IF NOT EXISTS idx_payment_channels_created_at ON payment_channels (created_at);
CREATE INDEX IF NOT EXISTS idx_payment_channels_updated_at ON payment_channels (updated_at);
CREATE INDEX IF NOT EXISTS idx_payment_channels_deleted_at ON payment_channels (deleted_at);
CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments (order_id);
CREATE INDEX IF NOT EXISTS idx_payments_channel_id ON payments (channel_id);
CREATE INDEX IF NOT EXISTS idx_payments_fee_policy ON payments (fee_policy);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status);
CREATE INDEX IF NOT EXISTS idx_payments_exception_code ON payments (exception_code);
CREATE INDEX IF NOT EXISTS idx_payments_provider_ref ON payments (provider_ref);
CREATE INDEX IF NOT EXISTS idx_payments_gateway_order_no ON payments (gateway_order_no);
CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments (created_at);
CREATE INDEX IF NOT EXISTS idx_payments_updated_at ON payments (updated_at);
CREATE INDEX IF NOT EXISTS idx_payments_paid_at ON payments (paid_at);
CREATE INDEX IF NOT EXISTS idx_payments_expired_at ON payments (expired_at);
CREATE INDEX IF NOT EXISTS idx_payments_superseded_at ON payments (superseded_at);
CREATE INDEX IF NOT EXISTS idx_payments_superseded_by_payment_id ON payments (superseded_by_payment_id);
CREATE INDEX IF NOT EXISTS idx_payments_callback_at ON payments (callback_at);
CREATE INDEX IF NOT EXISTS idx_payments_deleted_at ON payments (deleted_at);
CREATE INDEX IF NOT EXISTS idx_post_categories_parent_id ON post_categories (parent_id);
CREATE INDEX IF NOT EXISTS idx_post_categories_is_active ON post_categories (is_active);
CREATE INDEX IF NOT EXISTS idx_post_categories_sort_order ON post_categories (sort_order);
CREATE INDEX IF NOT EXISTS idx_post_categories_deleted_at ON post_categories (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_post_categories_slug ON post_categories (slug);
CREATE INDEX IF NOT EXISTS idx_post_products_product_id ON post_products (product_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_post_product ON post_products (post_id, product_id);
CREATE INDEX IF NOT EXISTS idx_posts_type ON posts (type);
CREATE INDEX IF NOT EXISTS idx_posts_category_id ON posts (category_id);
CREATE INDEX IF NOT EXISTS idx_posts_is_published ON posts (is_published);
CREATE INDEX IF NOT EXISTS idx_posts_published_at ON posts (published_at);
CREATE INDEX IF NOT EXISTS idx_posts_created_at ON posts (created_at);
CREATE INDEX IF NOT EXISTS idx_posts_deleted_at ON posts (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_posts_slug ON posts (slug);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_connection_id ON procurement_orders (connection_id);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_local_order_id ON procurement_orders (local_order_id);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_local_order_no ON procurement_orders (local_order_no);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_upstream_order_no ON procurement_orders (upstream_order_no);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_status ON procurement_orders (status);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_next_retry_at ON procurement_orders (next_retry_at);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_trace_id ON procurement_orders (trace_id);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_created_at ON procurement_orders (created_at);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_updated_at ON procurement_orders (updated_at);
CREATE INDEX IF NOT EXISTS idx_procurement_orders_deleted_at ON procurement_orders (deleted_at);
CREATE INDEX IF NOT EXISTS idx_product_mappings_connection_id ON product_mappings (connection_id);
CREATE INDEX IF NOT EXISTS idx_product_mappings_upstream_status ON product_mappings (upstream_status);
CREATE INDEX IF NOT EXISTS idx_product_mappings_created_at ON product_mappings (created_at);
CREATE INDEX IF NOT EXISTS idx_product_mappings_updated_at ON product_mappings (updated_at);
CREATE INDEX IF NOT EXISTS idx_product_mappings_deleted_at ON product_mappings (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_mappings_local_product_id ON product_mappings (local_product_id);
CREATE INDEX IF NOT EXISTS idx_product_skus_product_id ON product_skus (product_id);
CREATE INDEX IF NOT EXISTS idx_product_skus_is_active ON product_skus (is_active);
CREATE INDEX IF NOT EXISTS idx_product_skus_sort_order ON product_skus (sort_order);
CREATE INDEX IF NOT EXISTS idx_product_skus_created_at ON product_skus (created_at);
CREATE INDEX IF NOT EXISTS idx_product_skus_updated_at ON product_skus (updated_at);
CREATE INDEX IF NOT EXISTS idx_product_skus_deleted_at ON product_skus (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_product_sku_code ON product_skus (product_id, sku_code);
CREATE INDEX IF NOT EXISTS idx_products_category_id ON products (category_id);
CREATE INDEX IF NOT EXISTS idx_products_is_mapped ON products (is_mapped);
CREATE INDEX IF NOT EXISTS idx_products_is_active ON products (is_active);
CREATE INDEX IF NOT EXISTS idx_products_sort_order ON products (sort_order);
CREATE INDEX IF NOT EXISTS idx_products_created_at ON products (created_at);
CREATE INDEX IF NOT EXISTS idx_products_deleted_at ON products (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_slug ON products (slug);
CREATE INDEX IF NOT EXISTS idx_promotions_scope_ref_id ON promotions (scope_ref_id);
CREATE INDEX IF NOT EXISTS idx_promotions_starts_at ON promotions (starts_at);
CREATE INDEX IF NOT EXISTS idx_promotions_ends_at ON promotions (ends_at);
CREATE INDEX IF NOT EXISTS idx_promotions_created_at ON promotions (created_at);
CREATE INDEX IF NOT EXISTS idx_promotions_updated_at ON promotions (updated_at);
CREATE INDEX IF NOT EXISTS idx_promotions_deleted_at ON promotions (deleted_at);
CREATE INDEX IF NOT EXISTS idx_reconciliation_items_job_id ON reconciliation_items (job_id);
CREATE INDEX IF NOT EXISTS idx_reconciliation_items_procurement_order_id ON reconciliation_items (procurement_order_id);
CREATE INDEX IF NOT EXISTS idx_reconciliation_items_created_at ON reconciliation_items (created_at);
CREATE INDEX IF NOT EXISTS idx_reconciliation_jobs_connection_id ON reconciliation_jobs (connection_id);
CREATE INDEX IF NOT EXISTS idx_reconciliation_jobs_created_at ON reconciliation_jobs (created_at);
CREATE INDEX IF NOT EXISTS idx_reconciliation_jobs_updated_at ON reconciliation_jobs (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_balance_accounts_reseller_id ON reseller_balance_accounts (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_balance_accounts_currency ON reseller_balance_accounts (currency);
CREATE INDEX IF NOT EXISTS idx_reseller_balance_accounts_status ON reseller_balance_accounts (status);
CREATE INDEX IF NOT EXISTS idx_reseller_balance_accounts_created_at ON reseller_balance_accounts (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_balance_accounts_updated_at ON reseller_balance_accounts (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_balance_accounts_deleted_at ON reseller_balance_accounts (deleted_at);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_reseller_id ON reseller_domains (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_domain ON reseller_domains (domain);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_verification_status ON reseller_domains (verification_status);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_status ON reseller_domains (status);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_verified_at ON reseller_domains (verified_at);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_created_at ON reseller_domains (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_updated_at ON reseller_domains (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_domains_deleted_at ON reseller_domains (deleted_at);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_reseller_id ON reseller_ledger_entries (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_order_id ON reseller_ledger_entries (order_id);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_type ON reseller_ledger_entries (type);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_currency ON reseller_ledger_entries (currency);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_status ON reseller_ledger_entries (status);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_available_at ON reseller_ledger_entries (available_at);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_withdraw_request_id ON reseller_ledger_entries (withdraw_request_id);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_created_at ON reseller_ledger_entries (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_updated_at ON reseller_ledger_entries (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_ledger_entries_deleted_at ON reseller_ledger_entries (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_ledger_entries_idempotency_key ON reseller_ledger_entries (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_reseller_id ON reseller_order_snapshots (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_domain ON reseller_order_snapshots (domain);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_reseller_user_id ON reseller_order_snapshots (reseller_user_id);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_buyer_user_id ON reseller_order_snapshots (buyer_user_id);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_profit_eligible ON reseller_order_snapshots (profit_eligible);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_profit_block_reason ON reseller_order_snapshots (profit_block_reason);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_created_at ON reseller_order_snapshots (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_updated_at ON reseller_order_snapshots (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_order_snapshots_deleted_at ON reseller_order_snapshots (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_order_snapshots_order_id ON reseller_order_snapshots (order_id);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_reseller_id ON reseller_product_settings (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_product_id ON reseller_product_settings (product_id);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_sku_id ON reseller_product_settings (sku_id);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_sort_order ON reseller_product_settings (sort_order);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_created_at ON reseller_product_settings (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_updated_at ON reseller_product_settings (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_product_settings_deleted_at ON reseller_product_settings (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reseller_product_setting_scope ON reseller_product_settings (reseller_id, product_id, sku_id);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_status ON reseller_profiles (status);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_settlement_status ON reseller_profiles (settlement_status);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_reviewed_by ON reseller_profiles (reviewed_by);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_reviewed_at ON reseller_profiles (reviewed_at);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_created_at ON reseller_profiles (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_updated_at ON reseller_profiles (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_profiles_deleted_at ON reseller_profiles (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_profiles_user_id ON reseller_profiles (user_id);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_reseller_id ON reseller_related_accounts (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_user_id ON reseller_related_accounts (user_id);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_relation_type ON reseller_related_accounts (relation_type);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_status ON reseller_related_accounts (status);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_created_by ON reseller_related_accounts (created_by);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_created_at ON reseller_related_accounts (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_updated_at ON reseller_related_accounts (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_related_accounts_deleted_at ON reseller_related_accounts (deleted_at);
CREATE INDEX IF NOT EXISTS idx_reseller_site_configs_reseller_id ON reseller_site_configs (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_site_configs_created_at ON reseller_site_configs (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_site_configs_updated_at ON reseller_site_configs (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_site_configs_deleted_at ON reseller_site_configs (deleted_at);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_reseller_id ON reseller_withdraw_requests (reseller_id);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_currency ON reseller_withdraw_requests (currency);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_status ON reseller_withdraw_requests (status);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_processed_by ON reseller_withdraw_requests (processed_by);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_processed_at ON reseller_withdraw_requests (processed_at);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_created_at ON reseller_withdraw_requests (created_at);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_updated_at ON reseller_withdraw_requests (updated_at);
CREATE INDEX IF NOT EXISTS idx_reseller_withdraw_requests_deleted_at ON reseller_withdraw_requests (deleted_at);
CREATE INDEX IF NOT EXISTS idx_site_connections_created_at ON site_connections (created_at);
CREATE INDEX IF NOT EXISTS idx_site_connections_updated_at ON site_connections (updated_at);
CREATE INDEX IF NOT EXISTS idx_site_connections_deleted_at ON site_connections (deleted_at);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_product_mapping_id ON sku_mappings (product_mapping_id);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_local_sku_id ON sku_mappings (local_sku_id);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_created_at ON sku_mappings (created_at);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_updated_at ON sku_mappings (updated_at);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_deleted_at ON sku_mappings (deleted_at);
CREATE INDEX IF NOT EXISTS idx_telegram_broadcasts_recipient_type ON telegram_broadcasts (recipient_type);
CREATE INDEX IF NOT EXISTS idx_telegram_broadcasts_status ON telegram_broadcasts (status);
CREATE INDEX IF NOT EXISTS idx_telegram_broadcasts_created_at ON telegram_broadcasts (created_at);
CREATE INDEX IF NOT EXISTS idx_telegram_broadcasts_updated_at ON telegram_broadcasts (updated_at);
CREATE INDEX IF NOT EXISTS idx_telegram_broadcasts_deleted_at ON telegram_broadcasts (deleted_at);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_user_id ON user_login_logs (user_id);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_email ON user_login_logs (email);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_status ON user_login_logs (status);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_fail_reason ON user_login_logs (fail_reason);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_client_ip ON user_login_logs (client_ip);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_login_source ON user_login_logs (login_source);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_request_id ON user_login_logs (request_id);
CREATE INDEX IF NOT EXISTS idx_user_login_logs_created_at ON user_login_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_user_oauth_identities_user_id ON user_oauth_identities (user_id);
CREATE INDEX IF NOT EXISTS idx_user_oauth_identities_created_at ON user_oauth_identities (created_at);
CREATE INDEX IF NOT EXISTS idx_user_oauth_identities_updated_at ON user_oauth_identities (updated_at);
CREATE INDEX IF NOT EXISTS idx_provider_user ON user_oauth_identities (provider, provider_user_id);
CREATE INDEX IF NOT EXISTS idx_user_product_prices_created_at ON user_product_prices (created_at);
CREATE INDEX IF NOT EXISTS idx_user_product_prices_updated_at ON user_product_prices (updated_at);
CREATE INDEX IF NOT EXISTS idx_user_product_prices_deleted_at ON user_product_prices (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_product_price ON user_product_prices (user_id, product_id, sku_id);
CREATE INDEX IF NOT EXISTS idx_users_token_invalid_before ON users (token_invalid_before);
CREATE INDEX IF NOT EXISTS idx_users_totp_enabled_at ON users (totp_enabled_at);
CREATE INDEX IF NOT EXISTS idx_users_invite_code_id ON users (invite_code_id);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at);
CREATE INDEX IF NOT EXISTS idx_users_updated_at ON users (updated_at);
CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_wallet_accounts_created_at ON wallet_accounts (created_at);
CREATE INDEX IF NOT EXISTS idx_wallet_accounts_updated_at ON wallet_accounts (updated_at);
CREATE INDEX IF NOT EXISTS idx_wallet_accounts_deleted_at ON wallet_accounts (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_accounts_user_id ON wallet_accounts (user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_user_id ON wallet_recharge_orders (user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_channel_id ON wallet_recharge_orders (channel_id);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_status ON wallet_recharge_orders (status);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_paid_at ON wallet_recharge_orders (paid_at);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_created_at ON wallet_recharge_orders (created_at);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_updated_at ON wallet_recharge_orders (updated_at);
CREATE INDEX IF NOT EXISTS idx_wallet_recharge_orders_deleted_at ON wallet_recharge_orders (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_recharge_orders_recharge_no ON wallet_recharge_orders (recharge_no);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_recharge_orders_payment_id ON wallet_recharge_orders (payment_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_id ON wallet_transactions (user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_operator_admin_id ON wallet_transactions (operator_admin_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_order_id ON wallet_transactions (order_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_recharge_order_id ON wallet_transactions (recharge_order_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_type ON wallet_transactions (type);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_direction ON wallet_transactions (direction);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_created_at ON wallet_transactions (created_at);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_updated_at ON wallet_transactions (updated_at);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_deleted_at ON wallet_transactions (deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_transactions_reference ON wallet_transactions (reference);
