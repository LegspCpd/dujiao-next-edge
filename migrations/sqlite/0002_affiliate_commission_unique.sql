-- Enforce unique affiliate commission per profile/order/type (matches Go GORM unique index)
DROP INDEX IF EXISTS idx_affiliate_commission_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_commission_unique ON affiliate_commissions (affiliate_profile_id, order_id, commission_type);
