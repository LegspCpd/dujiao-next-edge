-- Dujiao-Next edge schema (SQLite / Cloudflare D1)
CREATE TABLE IF NOT EXISTS _sequences (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS _tx_guard (ok INTEGER NOT NULL CHECK (ok = 1));
CREATE TABLE IF NOT EXISTS casbin_rule (id INTEGER PRIMARY KEY AUTOINCREMENT, ptype TEXT, v0 TEXT, v1 TEXT, v2 TEXT, v3 TEXT, v4 TEXT, v5 TEXT);
CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT, status TEXT NOT NULL DEFAULT pending, attempts INTEGER NOT NULL DEFAULT 0, run_at DATETIME, last_error TEXT, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL);
CREATE TABLE IF NOT EXISTS runtime_locks (key TEXT PRIMARY KEY, expires_at DATETIME NOT NULL);
CREATE TABLE IF NOT EXISTS runtime_counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at DATETIME NOT NULL);
CREATE TABLE IF NOT EXISTS admin_api_tokens (
id INTEGER PRIMARY KEY AUTOINCREMENT,
admin_id INTEGER NOT NULL,
name TEXT NOT NULL,
digest TEXT NOT NULL,
admin_token_version INTEGER NOT NULL,
ip_whitelist TEXT,
expires_at DATETIME NOT NULL,
last_used_at DATETIME,
revoked_at DATETIME,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS admin_login_logs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
admin_id INTEGER,
username TEXT NOT NULL DEFAULT '',
event_type TEXT NOT NULL DEFAULT '',
status TEXT NOT NULL,
fail_reason TEXT NOT NULL DEFAULT '',
client_ip TEXT,
user_agent TEXT,
request_id TEXT,
operator_id INTEGER,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS admins (
id INTEGER PRIMARY KEY AUTOINCREMENT,
username TEXT NOT NULL,
password_hash TEXT NOT NULL,
token_version INTEGER NOT NULL DEFAULT 0,
token_invalid_before DATETIME,
is_super INTEGER NOT NULL DEFAULT 0,
last_login_at DATETIME,
totp_secret TEXT DEFAULT '',
totp_enabled_at DATETIME,
totp_pending_secret TEXT DEFAULT '',
totp_pending_expires_at DATETIME,
recovery_codes TEXT DEFAULT '',
created_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS affiliate_clicks (
id INTEGER PRIMARY KEY AUTOINCREMENT,
affiliate_profile_id INTEGER NOT NULL,
visitor_key TEXT,
landing_path TEXT,
referrer TEXT,
client_ip TEXT,
user_agent TEXT,
created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS affiliate_commissions (
id INTEGER PRIMARY KEY AUTOINCREMENT,
affiliate_profile_id INTEGER NOT NULL,
order_id INTEGER NOT NULL,
order_item_id INTEGER,
commission_type TEXT NOT NULL DEFAULT 'order',
base_amount NUMERIC NOT NULL DEFAULT 0,
rate_percent NUMERIC NOT NULL DEFAULT 0,
commission_amount NUMERIC NOT NULL DEFAULT 0,
status TEXT NOT NULL,
confirm_at DATETIME,
available_at DATETIME,
withdraw_request_id INTEGER,
invalid_reason TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS affiliate_profiles (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
affiliate_code TEXT NOT NULL,
status TEXT NOT NULL,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS affiliate_withdraw_requests (
id INTEGER PRIMARY KEY AUTOINCREMENT,
affiliate_profile_id INTEGER NOT NULL,
amount NUMERIC NOT NULL DEFAULT 0,
channel TEXT NOT NULL,
account TEXT NOT NULL,
status TEXT NOT NULL,
reject_reason TEXT,
processed_by INTEGER,
processed_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS api_credentials (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
api_key TEXT,
api_secret TEXT,
status TEXT NOT NULL DEFAULT 'pending_review',
reject_reason TEXT,
approved_at DATETIME,
is_active INTEGER NOT NULL DEFAULT 0,
last_used_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS authz_audit_logs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
operator_admin_id INTEGER NOT NULL,
operator_username TEXT NOT NULL DEFAULT '',
target_admin_id INTEGER,
target_username TEXT NOT NULL DEFAULT '',
action TEXT NOT NULL,
role TEXT NOT NULL DEFAULT '',
object TEXT NOT NULL DEFAULT '',
method TEXT NOT NULL DEFAULT '',
request_id TEXT NOT NULL DEFAULT '',
detail_json TEXT,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS banners (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT NOT NULL,
position TEXT NOT NULL,
title_json TEXT,
subtitle_json TEXT,
image TEXT NOT NULL,
mobile_image TEXT,
link_type TEXT NOT NULL DEFAULT 'none',
link_value TEXT,
open_in_new_tab INTEGER DEFAULT 0,
is_active INTEGER DEFAULT 1,
start_at DATETIME,
end_at DATETIME,
sort_order INTEGER DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS card_secret_batches (
id INTEGER PRIMARY KEY AUTOINCREMENT,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
batch_no TEXT NOT NULL,
source TEXT NOT NULL,
total_count INTEGER NOT NULL,
note TEXT,
created_by INTEGER,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS card_secrets (
id INTEGER PRIMARY KEY AUTOINCREMENT,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
batch_id INTEGER,
secret TEXT NOT NULL,
status TEXT NOT NULL,
order_id INTEGER,
reserved_at DATETIME,
used_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS cart_items (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
quantity INTEGER NOT NULL,
fulfillment_type TEXT NOT NULL DEFAULT 'manual',
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS categories (
id INTEGER PRIMARY KEY AUTOINCREMENT,
parent_id INTEGER NOT NULL DEFAULT 0,
slug TEXT NOT NULL,
name_json TEXT NOT NULL,
icon TEXT,
sort_order INTEGER DEFAULT 0,
is_active INTEGER NOT NULL DEFAULT 1,
created_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS channel_clients (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT NOT NULL,
channel_type TEXT NOT NULL,
channel_key TEXT NOT NULL,
channel_secret TEXT NOT NULL,
bot_token TEXT,
callback_url TEXT,
status INTEGER NOT NULL DEFAULT 1,
description TEXT,
last_used_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS coupon_usages (
id INTEGER PRIMARY KEY AUTOINCREMENT,
coupon_id INTEGER NOT NULL,
user_id INTEGER NOT NULL,
order_id INTEGER NOT NULL,
discount_amount NUMERIC NOT NULL DEFAULT 0,
created_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS coupons (
id INTEGER PRIMARY KEY AUTOINCREMENT,
code TEXT NOT NULL,
type TEXT NOT NULL,
value NUMERIC NOT NULL,
min_amount NUMERIC NOT NULL DEFAULT 0,
max_discount NUMERIC NOT NULL DEFAULT 0,
usage_limit INTEGER NOT NULL DEFAULT 0,
used_count INTEGER NOT NULL DEFAULT 0,
per_user_limit INTEGER NOT NULL DEFAULT 0,
disabled_wholesale_price INTEGER NOT NULL DEFAULT 0,
per_item_discount INTEGER NOT NULL DEFAULT 0,
payment_roles TEXT,
member_levels TEXT,
scope_type TEXT NOT NULL,
scope_ref_ids TEXT,
scope_sku_ids TEXT,
starts_at DATETIME,
ends_at DATETIME,
is_active INTEGER NOT NULL DEFAULT 1,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS downstream_order_refs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
order_id INTEGER NOT NULL,
api_credential_id INTEGER NOT NULL,
downstream_order_no TEXT,
callback_url TEXT,
trace_id TEXT,
callback_status TEXT NOT NULL DEFAULT 'pending',
callback_retry_count INTEGER NOT NULL DEFAULT 0,
last_callback_at DATETIME,
created_at DATETIME,
updated_at DATETIME
);
CREATE TABLE IF NOT EXISTS email_verify_codes (
id INTEGER PRIMARY KEY AUTOINCREMENT,
email TEXT NOT NULL,
user_id INTEGER,
purpose TEXT NOT NULL,
code TEXT NOT NULL,
expires_at DATETIME,
verified_at DATETIME,
attempt_count INTEGER DEFAULT 0,
sent_at DATETIME,
created_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS fulfillments (
id INTEGER PRIMARY KEY AUTOINCREMENT,
order_id INTEGER NOT NULL,
type TEXT NOT NULL,
status TEXT NOT NULL,
payload TEXT,
logistics_json TEXT,
delivered_by INTEGER,
delivered_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS gift_card_batches (
id INTEGER PRIMARY KEY AUTOINCREMENT,
batch_no TEXT NOT NULL,
name TEXT NOT NULL,
amount NUMERIC NOT NULL,
currency TEXT NOT NULL DEFAULT 'CNY',
quantity INTEGER NOT NULL DEFAULT 0,
expires_at DATETIME,
created_by INTEGER,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS gift_cards (
id INTEGER PRIMARY KEY AUTOINCREMENT,
batch_id INTEGER,
name TEXT NOT NULL,
code TEXT NOT NULL,
amount NUMERIC NOT NULL,
currency TEXT NOT NULL DEFAULT 'CNY',
status TEXT NOT NULL DEFAULT 'active',
expires_at DATETIME,
redeemed_at DATETIME,
redeemed_user_id INTEGER,
wallet_txn_id INTEGER,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS invite_codes (
id INTEGER PRIMARY KEY AUTOINCREMENT,
code TEXT NOT NULL,
max_uses INTEGER NOT NULL DEFAULT 1,
used_count INTEGER NOT NULL DEFAULT 0,
expires_at DATETIME,
status TEXT NOT NULL DEFAULT 'active',
note TEXT DEFAULT '',
created_by INTEGER,
created_at DATETIME,
updated_at DATETIME
);
CREATE TABLE IF NOT EXISTS media (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT NOT NULL,
filename TEXT NOT NULL,
path TEXT NOT NULL,
mime_type TEXT NOT NULL,
size INTEGER NOT NULL,
scene TEXT NOT NULL,
width INTEGER NOT NULL DEFAULT 0,
height INTEGER NOT NULL DEFAULT 0,
created_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS member_level_prices (
id INTEGER PRIMARY KEY AUTOINCREMENT,
member_level_id INTEGER NOT NULL,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
price_amount NUMERIC NOT NULL DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS member_levels (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name_json TEXT NOT NULL,
slug TEXT NOT NULL,
icon TEXT DEFAULT '',
discount_rate NUMERIC NOT NULL DEFAULT 100,
recharge_threshold NUMERIC NOT NULL DEFAULT 0,
spend_threshold NUMERIC NOT NULL DEFAULT 0,
is_default INTEGER NOT NULL DEFAULT 0,
sort_order INTEGER NOT NULL DEFAULT 0,
is_active INTEGER NOT NULL DEFAULT 1,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS notification_logs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
event_type TEXT NOT NULL DEFAULT '',
biz_type TEXT NOT NULL DEFAULT '',
biz_id INTEGER NOT NULL DEFAULT 0,
channel TEXT NOT NULL DEFAULT '',
recipient TEXT NOT NULL DEFAULT '',
locale TEXT NOT NULL DEFAULT '',
title TEXT NOT NULL,
body TEXT NOT NULL,
status TEXT NOT NULL DEFAULT '',
error_message TEXT,
is_test INTEGER NOT NULL DEFAULT 0,
variables_json TEXT,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS order_items (
id INTEGER PRIMARY KEY AUTOINCREMENT,
order_id INTEGER NOT NULL,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
title_json TEXT NOT NULL,
sku_snapshot_json TEXT,
tags TEXT,
original_unit_price NUMERIC NOT NULL DEFAULT 0,
unit_price NUMERIC NOT NULL DEFAULT 0,
cost_price NUMERIC NOT NULL DEFAULT 0,
quantity INTEGER NOT NULL,
original_total_price NUMERIC NOT NULL DEFAULT 0,
total_price NUMERIC NOT NULL DEFAULT 0,
coupon_discount NUMERIC NOT NULL DEFAULT 0,
member_discount NUMERIC NOT NULL DEFAULT 0,
promotion_discount NUMERIC NOT NULL DEFAULT 0,
wholesale_discount NUMERIC NOT NULL DEFAULT 0,
promotion_id INTEGER,
fulfillment_type TEXT NOT NULL,
manual_form_schema_snapshot_json TEXT,
manual_form_submission_json TEXT,
instructions_json TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS order_refund_records (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL DEFAULT 0,
guest_email TEXT,
order_id INTEGER NOT NULL,
type TEXT NOT NULL,
amount NUMERIC NOT NULL DEFAULT 0,
payment_fee_refunded INTEGER NOT NULL DEFAULT 0,
payment_fee_refunded_amount NUMERIC NOT NULL DEFAULT 0,
currency TEXT NOT NULL DEFAULT '',
remark TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS order_risk_lock_keys (
key_hash TEXT PRIMARY KEY,
created_at DATETIME NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
id INTEGER PRIMARY KEY AUTOINCREMENT,
order_no TEXT NOT NULL,
parent_id INTEGER,
user_id INTEGER NOT NULL,
guest_email TEXT,
guest_password TEXT,
guest_locale TEXT,
status TEXT NOT NULL,
currency TEXT NOT NULL,
original_amount NUMERIC NOT NULL DEFAULT 0,
discount_amount NUMERIC NOT NULL DEFAULT 0,
member_discount_amount NUMERIC NOT NULL DEFAULT 0,
promotion_discount_amount NUMERIC NOT NULL DEFAULT 0,
wholesale_discount_amount NUMERIC NOT NULL DEFAULT 0,
total_amount NUMERIC NOT NULL DEFAULT 0,
wallet_paid_amount NUMERIC NOT NULL DEFAULT 0,
online_paid_amount NUMERIC NOT NULL DEFAULT 0,
refunded_amount NUMERIC NOT NULL DEFAULT 0,
member_level_id INTEGER,
coupon_id INTEGER,
promotion_id INTEGER,
affiliate_profile_id INTEGER,
affiliate_code TEXT,
reseller_id INTEGER,
reseller_domain TEXT,
reseller_profit_amount NUMERIC NOT NULL DEFAULT 0,
client_ip TEXT,
risk_ip TEXT,
expires_at DATETIME,
paid_at DATETIME,
canceled_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS payment_channels (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT NOT NULL,
icon TEXT DEFAULT '',
provider_type TEXT NOT NULL,
channel_type TEXT NOT NULL,
interaction_mode TEXT NOT NULL,
fee_rate NUMERIC NOT NULL DEFAULT 0,
fixed_fee NUMERIC NOT NULL DEFAULT 0,
min_amount NUMERIC NOT NULL DEFAULT 0,
max_amount NUMERIC NOT NULL DEFAULT 0,
hide_amount_out_range INTEGER NOT NULL DEFAULT 0,
payment_roles TEXT,
member_levels TEXT,
payment_types TEXT,
config_json TEXT,
is_active INTEGER NOT NULL DEFAULT 1,
sort_order INTEGER NOT NULL DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS payments (
id INTEGER PRIMARY KEY AUTOINCREMENT,
order_id INTEGER NOT NULL,
channel_id INTEGER NOT NULL,
provider_type TEXT NOT NULL,
channel_type TEXT NOT NULL,
interaction_mode TEXT NOT NULL,
amount NUMERIC NOT NULL,
fee_rate NUMERIC NOT NULL DEFAULT 0,
fixed_fee NUMERIC NOT NULL DEFAULT 0,
fee_amount NUMERIC NOT NULL DEFAULT 0,
fee_policy TEXT NOT NULL DEFAULT 'none',
currency TEXT NOT NULL,
status TEXT NOT NULL,
exception_code TEXT,
provider_ref TEXT,
gateway_order_no TEXT,
provider_payload TEXT,
pay_url TEXT,
qr_code TEXT,
created_at DATETIME,
updated_at DATETIME,
paid_at DATETIME,
expired_at DATETIME,
superseded_at DATETIME,
superseded_by_payment_id INTEGER,
callback_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS post_categories (
id INTEGER PRIMARY KEY AUTOINCREMENT,
parent_id INTEGER,
slug TEXT NOT NULL,
name_json TEXT NOT NULL,
icon TEXT,
is_active INTEGER NOT NULL DEFAULT 1,
sort_order INTEGER DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS post_products (
id INTEGER PRIMARY KEY AUTOINCREMENT,
post_id INTEGER NOT NULL,
product_id INTEGER NOT NULL,
sort INTEGER NOT NULL DEFAULT 0,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS posts (
id INTEGER PRIMARY KEY AUTOINCREMENT,
slug TEXT NOT NULL,
type TEXT NOT NULL,
title_json TEXT NOT NULL,
summary_json TEXT,
content_json TEXT,
thumbnail TEXT,
category_id INTEGER,
is_published INTEGER DEFAULT 0,
published_at DATETIME,
created_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS procurement_orders (
id INTEGER PRIMARY KEY AUTOINCREMENT,
connection_id INTEGER NOT NULL,
local_order_id INTEGER NOT NULL,
local_order_no TEXT,
upstream_order_id INTEGER,
upstream_order_no TEXT,
status TEXT NOT NULL DEFAULT 'pending',
upstream_amount NUMERIC NOT NULL DEFAULT 0,
upstream_currency TEXT NOT NULL DEFAULT '',
local_sell_amount NUMERIC NOT NULL DEFAULT 0,
currency TEXT NOT NULL,
error_message TEXT,
retry_count INTEGER NOT NULL DEFAULT 0,
next_retry_at DATETIME,
upstream_payload TEXT,
trace_id TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS product_mappings (
id INTEGER PRIMARY KEY AUTOINCREMENT,
connection_id INTEGER NOT NULL,
local_product_id INTEGER NOT NULL,
upstream_product_id INTEGER NOT NULL,
upstream_category_id INTEGER NOT NULL DEFAULT 0,
upstream_fulfillment_type TEXT NOT NULL DEFAULT 'manual',
upstream_status TEXT NOT NULL DEFAULT 'active',
is_active INTEGER NOT NULL DEFAULT 1,
last_synced_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS product_skus (
id INTEGER PRIMARY KEY AUTOINCREMENT,
product_id INTEGER NOT NULL,
sku_code TEXT NOT NULL,
spec_values_json TEXT,
price_amount NUMERIC NOT NULL DEFAULT 0,
cost_price_amount NUMERIC NOT NULL DEFAULT 0,
manual_stock_total INTEGER NOT NULL DEFAULT 0,
manual_stock_locked INTEGER NOT NULL DEFAULT 0,
manual_stock_sold INTEGER NOT NULL DEFAULT 0,
affiliate_rate_percent NUMERIC,
is_active INTEGER DEFAULT 1,
sort_order INTEGER DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS products (
id INTEGER PRIMARY KEY AUTOINCREMENT,
category_id INTEGER NOT NULL,
slug TEXT NOT NULL,
seo_meta_json TEXT,
title_json TEXT NOT NULL,
description_json TEXT,
content_json TEXT,
instructions_json TEXT,
price_amount NUMERIC NOT NULL DEFAULT 0,
cost_price_amount NUMERIC NOT NULL DEFAULT 0,
wholesale_prices TEXT,
images TEXT,
tags TEXT,
purchase_type TEXT NOT NULL DEFAULT 'member',
min_purchase_quantity INTEGER NOT NULL DEFAULT 0,
max_purchase_quantity INTEGER NOT NULL DEFAULT 0,
stock_display_mode TEXT NOT NULL DEFAULT 'exact',
fulfillment_type TEXT NOT NULL DEFAULT 'manual',
manual_form_schema_json TEXT,
manual_stock_total INTEGER NOT NULL DEFAULT 0,
manual_stock_locked INTEGER NOT NULL DEFAULT 0,
manual_stock_sold INTEGER NOT NULL DEFAULT 0,
payment_channel_ids TEXT,
affiliate_rate_percent NUMERIC,
is_mapped INTEGER NOT NULL DEFAULT 0,
is_active INTEGER DEFAULT 0,
sort_order INTEGER DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS promotions (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT NOT NULL,
scope_type TEXT NOT NULL,
scope_ref_id INTEGER NOT NULL,
type TEXT NOT NULL,
value NUMERIC NOT NULL,
min_amount NUMERIC NOT NULL DEFAULT 0,
starts_at DATETIME,
ends_at DATETIME,
is_active INTEGER NOT NULL DEFAULT 1,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reconciliation_items (
id INTEGER PRIMARY KEY AUTOINCREMENT,
job_id INTEGER NOT NULL,
procurement_order_id INTEGER,
local_order_no TEXT,
upstream_order_no TEXT,
local_status TEXT,
upstream_status TEXT,
local_amount NUMERIC NOT NULL DEFAULT 0,
upstream_amount NUMERIC NOT NULL DEFAULT 0,
mismatch_type TEXT,
resolved INTEGER NOT NULL DEFAULT 0,
resolved_by INTEGER,
resolved_at DATETIME,
remark TEXT,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS reconciliation_jobs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
connection_id INTEGER NOT NULL,
type TEXT NOT NULL,
status TEXT NOT NULL DEFAULT 'pending',
time_range_start DATETIME,
time_range_end DATETIME,
total_count INTEGER NOT NULL DEFAULT 0,
matched_count INTEGER NOT NULL DEFAULT 0,
mismatched_count INTEGER NOT NULL DEFAULT 0,
result_json TEXT,
started_at DATETIME,
finished_at DATETIME,
created_at DATETIME,
updated_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_balance_accounts (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
currency TEXT NOT NULL,
status TEXT NOT NULL DEFAULT 'normal',
available_amount_cache NUMERIC NOT NULL DEFAULT 0,
locked_amount_cache NUMERIC NOT NULL DEFAULT 0,
negative_amount_cache NUMERIC NOT NULL DEFAULT 0,
last_ledger_entry_id INTEGER NOT NULL DEFAULT 0,
risk_note TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_domains (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
domain TEXT NOT NULL,
type TEXT NOT NULL,
verification_token TEXT,
verification_status TEXT NOT NULL DEFAULT 'pending',
status TEXT NOT NULL DEFAULT 'pending_review',
is_primary INTEGER NOT NULL DEFAULT 0,
verified_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_ledger_entries (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
order_id INTEGER,
type TEXT NOT NULL,
amount NUMERIC NOT NULL DEFAULT 0,
currency TEXT NOT NULL,
idempotency_key TEXT NOT NULL,
metadata_json TEXT,
status TEXT NOT NULL,
available_at DATETIME,
withdraw_request_id INTEGER,
remark TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_order_snapshots (
id INTEGER PRIMARY KEY AUTOINCREMENT,
order_id INTEGER NOT NULL,
reseller_id INTEGER NOT NULL,
domain TEXT NOT NULL,
currency TEXT NOT NULL,
reseller_user_id INTEGER NOT NULL,
buyer_user_id INTEGER NOT NULL DEFAULT 0,
base_amount NUMERIC NOT NULL DEFAULT 0,
reseller_amount NUMERIC NOT NULL DEFAULT 0,
profit_amount NUMERIC NOT NULL DEFAULT 0,
profit_eligible INTEGER NOT NULL DEFAULT 1,
profit_block_reason TEXT,
pricing_snapshot_json TEXT,
risk_snapshot_json TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_product_settings (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
is_listed INTEGER NOT NULL DEFAULT 1,
pricing_mode TEXT NOT NULL DEFAULT 'inherit',
markup_percent NUMERIC NOT NULL DEFAULT 0,
fixed_markup_amount NUMERIC NOT NULL DEFAULT 0,
fixed_price_amount NUMERIC NOT NULL DEFAULT 0,
sort_order INTEGER NOT NULL DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_profiles (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
status TEXT NOT NULL DEFAULT 'pending_review',
apply_reason TEXT,
reject_reason TEXT,
default_markup_percent NUMERIC NOT NULL DEFAULT 0,
max_markup_percent NUMERIC NOT NULL DEFAULT 0,
settlement_status TEXT NOT NULL DEFAULT 'normal',
reviewed_by INTEGER,
reviewed_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_related_accounts (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
user_id INTEGER NOT NULL,
relation_type TEXT NOT NULL,
source TEXT NOT NULL,
status TEXT NOT NULL DEFAULT 'active',
remark TEXT,
created_by INTEGER,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_site_configs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
site_name TEXT,
logo TEXT,
favicon TEXT,
announcement_json TEXT,
support_json TEXT,
seo_json TEXT,
footer_links_json TEXT,
nav_config_json TEXT,
theme_json TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS reseller_withdraw_requests (
id INTEGER PRIMARY KEY AUTOINCREMENT,
reseller_id INTEGER NOT NULL,
amount NUMERIC NOT NULL DEFAULT 0,
fee_amount NUMERIC NOT NULL DEFAULT 0,
currency TEXT NOT NULL,
channel TEXT NOT NULL,
account TEXT NOT NULL,
status TEXT NOT NULL,
reject_reason TEXT,
processed_by INTEGER,
processed_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS settings (
key TEXT PRIMARY KEY,
value_json TEXT
);
CREATE TABLE IF NOT EXISTS site_connections (
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT NOT NULL,
base_url TEXT NOT NULL,
api_key TEXT NOT NULL,
api_secret TEXT NOT NULL,
protocol TEXT NOT NULL DEFAULT 'dujiao-next',
callback_url TEXT,
status TEXT NOT NULL DEFAULT 'pending',
last_ping_at DATETIME,
last_ping_ok INTEGER NOT NULL DEFAULT 0,
retry_max INTEGER NOT NULL DEFAULT 5,
retry_intervals TEXT NOT NULL DEFAULT '[30,60,300]',
exchange_rate NUMERIC NOT NULL DEFAULT 1,
price_markup_percent NUMERIC NOT NULL DEFAULT 0,
price_rounding_mode TEXT NOT NULL DEFAULT 'none',
category_markups TEXT,
auto_sync_price INTEGER NOT NULL DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS sku_mappings (
id INTEGER PRIMARY KEY AUTOINCREMENT,
product_mapping_id INTEGER NOT NULL,
local_sku_id INTEGER NOT NULL,
upstream_sku_id INTEGER NOT NULL,
upstream_price NUMERIC NOT NULL DEFAULT 0,
upstream_stock INTEGER NOT NULL DEFAULT 0,
upstream_is_active INTEGER NOT NULL DEFAULT 1,
stock_synced_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS telegram_broadcasts (
id INTEGER PRIMARY KEY AUTOINCREMENT,
title TEXT NOT NULL,
recipient_type TEXT NOT NULL,
filters_json TEXT,
recipient_chat_ids TEXT,
recipient_count INTEGER NOT NULL DEFAULT 0,
success_count INTEGER NOT NULL DEFAULT 0,
failed_count INTEGER NOT NULL DEFAULT 0,
status TEXT NOT NULL DEFAULT 'pending',
message_html TEXT NOT NULL,
attachment_url TEXT,
attachment_name TEXT,
started_at DATETIME,
completed_at DATETIME,
last_error TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS user_login_logs (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER,
email TEXT NOT NULL,
status TEXT NOT NULL,
fail_reason TEXT,
client_ip TEXT,
user_agent TEXT,
login_source TEXT,
request_id TEXT,
created_at DATETIME
);
CREATE TABLE IF NOT EXISTS user_oauth_identities (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
provider TEXT NOT NULL,
provider_user_id TEXT NOT NULL,
username TEXT,
avatar_url TEXT,
auth_at DATETIME,
created_at DATETIME,
updated_at DATETIME
);
CREATE TABLE IF NOT EXISTS user_product_prices (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
product_id INTEGER NOT NULL,
sku_id INTEGER NOT NULL DEFAULT 0,
price_amount NUMERIC NOT NULL DEFAULT 0,
discount_rate NUMERIC NOT NULL DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS users (
id INTEGER PRIMARY KEY AUTOINCREMENT,
email TEXT NOT NULL,
password_hash TEXT NOT NULL,
password_setup_required INTEGER NOT NULL DEFAULT 0,
display_name TEXT DEFAULT '',
locale TEXT DEFAULT 'zh-CN',
status TEXT DEFAULT 'active',
member_level_id INTEGER NOT NULL DEFAULT 0,
total_recharged NUMERIC NOT NULL DEFAULT 0,
total_spent NUMERIC NOT NULL DEFAULT 0,
admin_note TEXT DEFAULT '',
token_version INTEGER NOT NULL DEFAULT 0,
token_invalid_before DATETIME,
totp_secret TEXT DEFAULT '',
totp_enabled_at DATETIME,
totp_pending_secret TEXT DEFAULT '',
totp_pending_expires_at DATETIME,
recovery_codes TEXT DEFAULT '',
email_verified_at DATETIME,
last_login_at DATETIME,
invite_code_id INTEGER,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS wallet_accounts (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
balance NUMERIC NOT NULL DEFAULT 0,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS wallet_recharge_orders (
id INTEGER PRIMARY KEY AUTOINCREMENT,
recharge_no TEXT NOT NULL,
user_id INTEGER NOT NULL,
payment_id INTEGER NOT NULL,
channel_id INTEGER NOT NULL,
provider_type TEXT NOT NULL,
channel_type TEXT NOT NULL,
interaction_mode TEXT NOT NULL,
amount NUMERIC NOT NULL,
payable_amount NUMERIC NOT NULL,
fee_rate NUMERIC NOT NULL DEFAULT 0,
fee_amount NUMERIC NOT NULL DEFAULT 0,
refunded_amount NUMERIC NOT NULL DEFAULT 0,
currency TEXT NOT NULL DEFAULT 'CNY',
status TEXT NOT NULL,
remark TEXT,
client_ip TEXT,
paid_at DATETIME,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
);
CREATE TABLE IF NOT EXISTS wallet_transactions (
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER NOT NULL,
operator_admin_id INTEGER,
order_id INTEGER,
recharge_order_id INTEGER,
type TEXT NOT NULL,
direction TEXT NOT NULL,
amount NUMERIC NOT NULL,
balance_before NUMERIC NOT NULL DEFAULT 0,
balance_after NUMERIC NOT NULL DEFAULT 0,
payment_fee_refunded INTEGER NOT NULL DEFAULT 0,
payment_fee_refunded_amount NUMERIC NOT NULL DEFAULT 0,
currency TEXT NOT NULL DEFAULT 'CNY',
reference TEXT,
remark TEXT,
created_at DATETIME,
updated_at DATETIME,
deleted_at DATETIME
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
