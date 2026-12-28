import { requireAdmin, requireAdminRbac, requireUser } from '../../core/auth';
import { giftCardRedeemRateLimit } from '../../core/ratelimit';
import { errorToResponse, type Ctx, type Middleware, type Router } from '../../core/http';
import {
  adminBatchDeleteProducts,
  adminBatchProductCategory,
  adminBatchProductPurchaseType,
  adminBatchProductStatus,
  adminBatchProductStockDisplay,
  adminCreateCategory,
  adminCreateProduct,
  adminDeleteCategory,
  adminDeleteProduct,
  adminGetProduct,
  adminListCategories,
  adminListProducts,
  adminPatchCategoryActive,
  adminQuickUpdateProduct,
  adminUpdateCategory,
  adminUpdateProduct,
  adminUpdateWholesalePrices,
} from './catalog';
import { dashboardInventoryAlerts, dashboardOverview, dashboardRankings, dashboardTrends } from './dashboard';
import {
  adminGetOrder,
  adminGetOrderRefund,
  adminListOrderRefunds,
  adminListOrders,
  adminManualRefundOrder,
  adminRefundOrderToWallet,
  adminUpdateOrderRefundPaymentFee,
  adminUpdateOrderStatus,
} from './orders';
import {
  adminCreatePaymentChannel,
  adminDeletePaymentChannel,
  adminExportPayments,
  adminGetCheckoutDefault,
  adminGetPayment,
  adminGetPaymentChannel,
  adminListPaymentChannels,
  adminListPayments,
  adminManualConfirmPayment,
  adminSetCheckoutDefault,
  adminTestWechatPayPublicKey,
  adminUpdatePaymentChannel,
} from './payments';
import {
  adminAdjustUserWallet,
  adminBatchUpdateUserStatus,
  adminConfirmRecharge,
  adminGetUser,
  adminGetUserCouponUsages,
  adminGetUserWallet,
  adminGetUserWalletTransactions,
  adminGetWalletRecharge,
  adminListUserLoginLogs,
  adminListUsers,
  adminListWalletRecharges,
  adminRefundRecharge,
  adminResetUser2FA,
  adminSetUserMemberLevel,
  adminUnbindUserOAuth,
  adminUpdateUser,
} from './users';
import {
  adminGetAffiliate,
  adminGetCaptcha,
  adminGetGoogleAuth,
  adminGetNotificationCenter,
  adminGetOrderEmailTemplate,
  adminGetSetting,
  adminGetSmtp,
  adminGetTelegramAuth,
  adminGetTelegramBot,
  adminGetTelegramBotRuntimeStatus,
  adminListNotificationLogs,
  adminResetOrderEmailTemplate,
  adminTestNotificationCenter,
  adminTestSmtp,
  adminUpdateAffiliate,
  adminUpdateCaptcha,
  adminUpdateGoogleAuth,
  adminUpdateNotificationCenter,
  adminUpdateOrderEmailTemplate,
  adminUpdateSetting,
  adminUpdateSmtp,
  adminUpdateTelegramAuth,
  adminUpdateTelegramBot,
} from './settings';
import {
  adminBackfillMemberLevels,
  adminBatchDeleteCardSecrets,
  adminBatchUpdateCardSecretStatus,
  adminBatchUpdateGiftCardStatus,
  adminBatchUpsertMemberLevelPrices,
  adminBatchUpsertUserPrices,
  adminCreateCardSecretBatch,
  adminCreateCoupon,
  adminCreateMemberLevel,
  adminCreatePromotion,
  adminDeleteCoupon,
  adminDeleteGiftCard,
  adminDeleteInviteCode,
  adminDeleteMemberLevel,
  adminDeleteMemberLevelPrice,
  adminDeletePromotion,
  adminDeleteUserPrice,
  adminExportAvailableCardSecrets,
  adminExportCardSecrets,
  adminExportGiftCards,
  adminGenerateGiftCards,
  adminGenerateInviteCodes,
  adminGetCardSecretBatches,
  adminGetCardSecretStats,
  adminGetCardSecretTemplate,
  adminGetMemberLevelPrices,
  adminGetUserPrices,
  adminImportCardSecretCSV,
  adminListCardSecrets,
  adminListCoupons,
  adminListGiftCards,
  adminListInviteCodeUsers,
  adminListInviteCodes,
  adminListMemberLevels,
  adminListPromotions,
  adminUpdateCardSecret,
  adminUpdateCoupon,
  adminUpdateGiftCard,
  adminUpdateInviteCode,
  adminUpdateMemberLevel,
  adminUpdatePromotion,
  publicListMemberLevels,
  userListMyProductPrices,
  userRedeemGiftCard,
} from './marketing';
import {
  acknowledgeCompliance,
  adminCreateFulfillment,
  adminDownloadFulfillment,
  adminResetTargetAdmin2FA,
  checkSystemVersion,
  createAdminApiToken,
  createAuthzAdmin,
  createAuthzRole,
  deleteAuthzAdmin,
  deleteAuthzRole,
  getAuthzAdminRoles,
  getAuthzPermissionCatalog,
  getAuthzRolePolicies,
  getComplianceStatus,
  getUpdateCapability,
  getUpdateStatus,
  grantAuthzPolicy,
  listAdminApiTokens,
  listAuthzAdmins,
  listAuthzAuditLogs,
  listAuthzRoles,
  restartService,
  revokeAdminApiToken,
  revokeAuthzPolicy,
  rollbackUpdate,
  rotateAdminApiToken,
  setAuthzAdminRoles,
  startUpdate,
  updateAuthzAdmin,
} from './authz';

function noStoreMiddleware(): Middleware {
  return async (c, next) => {
    let res: Response;
    try {
      res = await next();
    } catch (err) {
      res = errorToResponse(c, err);
    }
    const headers = new Headers(res.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

export function registerAdminRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const adminToken = [...admin, noStoreMiddleware()];
  const A = '/api/v1/admin';

  // Public / user marketing endpoints
  router.get('/api/v1/public/member-levels', publicListMemberLevels);
  router.get('/api/v1/me/product-prices', userListMyProductPrices, [requireUser()]);
  router.post('/api/v1/gift-cards/redeem', userRedeemGiftCard, [requireUser(), giftCardRedeemRateLimit()]);

  // Dashboard
  router.get(`${A}/dashboard/overview`, dashboardOverview, admin);
  router.get(`${A}/dashboard/trends`, dashboardTrends, admin);
  router.get(`${A}/dashboard/rankings`, dashboardRankings, admin);
  router.get(`${A}/dashboard/inventory-alerts`, dashboardInventoryAlerts, admin);

  // Catalog: categories
  router.get(`${A}/categories`, adminListCategories, admin);
  router.post(`${A}/categories`, adminCreateCategory, admin);
  router.put(`${A}/categories/:id`, adminUpdateCategory, admin);
  router.patch(`${A}/categories/:id/active`, adminPatchCategoryActive, admin);
  router.delete(`${A}/categories/:id`, adminDeleteCategory, admin);

  // Catalog: products
  router.get(`${A}/products`, adminListProducts, admin);
  router.post(`${A}/products`, adminCreateProduct, admin);
  router.post(`${A}/products/batch-status`, adminBatchProductStatus, admin);
  router.post(`${A}/products/batch-category`, adminBatchProductCategory, admin);
  router.post(`${A}/products/batch-stock-display`, adminBatchProductStockDisplay, admin);
  router.post(`${A}/products/batch-purchase-type`, adminBatchProductPurchaseType, admin);
  router.post(`${A}/products/batch-delete`, adminBatchDeleteProducts, admin);
  router.get(`${A}/products/:id`, adminGetProduct, admin);
  router.put(`${A}/products/:id`, adminUpdateProduct, admin);
  router.patch(`${A}/products/:id`, adminQuickUpdateProduct, admin);
  router.patch(`${A}/products/:id/wholesale-prices`, adminUpdateWholesalePrices, admin);
  router.delete(`${A}/products/:id`, adminDeleteProduct, admin);

  // Orders & refunds & fulfillment
  router.get(`${A}/orders`, adminListOrders, admin);
  router.get(`${A}/orders/:id`, adminGetOrder, admin);
  router.patch(`${A}/orders/:id`, adminUpdateOrderStatus, admin);
  router.get(`${A}/orders/:id/fulfillment/download`, adminDownloadFulfillment, admin);
  router.post(`${A}/fulfillments`, adminCreateFulfillment, admin);
  router.post(`${A}/orders/:id/refund-to-wallet`, adminRefundOrderToWallet, admin);
  router.post(`${A}/orders/:id/manual-refund`, adminManualRefundOrder, admin);
  router.post(`${A}/orders/:id/manual-confirm-payment`, adminManualConfirmPayment, admin);
  router.get(`${A}/order-refunds`, adminListOrderRefunds, admin);
  router.get(`${A}/order-refunds/:id`, adminGetOrderRefund, admin);
  router.patch(`${A}/order-refunds/:id/payment-fee`, adminUpdateOrderRefundPaymentFee, admin);

  // Payments & channels
  router.get(`${A}/payment-channels`, adminListPaymentChannels, admin);
  router.post(`${A}/payment-channels`, adminCreatePaymentChannel, admin);
  router.get(`${A}/payment-channels/checkout-default`, adminGetCheckoutDefault, admin);
  router.put(`${A}/payment-channels/checkout-default`, adminSetCheckoutDefault, admin);
  router.get(`${A}/payment-channels/:id`, adminGetPaymentChannel, admin);
  router.put(`${A}/payment-channels/:id`, adminUpdatePaymentChannel, admin);
  router.delete(`${A}/payment-channels/:id`, adminDeletePaymentChannel, admin);
  router.post(`${A}/payment-channels/:id/wechatpay-public-key-test`, adminTestWechatPayPublicKey, admin);
  router.get(`${A}/payments`, adminListPayments, admin);
  router.get(`${A}/payments/export`, adminExportPayments, admin);
  router.get(`${A}/payments/:id`, adminGetPayment, admin);

  // Users
  router.get(`${A}/users`, adminListUsers, admin);
  router.put(`${A}/users/batch-status`, adminBatchUpdateUserStatus, admin);
  router.get(`${A}/users/:id`, adminGetUser, admin);
  router.put(`${A}/users/:id`, adminUpdateUser, admin);
  router.put(`${A}/users/:id/member-level`, adminSetUserMemberLevel, admin);
  router.get(`${A}/users/:id/coupon-usages`, adminGetUserCouponUsages, admin);
  router.delete(`${A}/users/:id/oauth/telegram`, (c: Ctx) => {
    c.params.provider = 'telegram';
    return adminUnbindUserOAuth(c);
  }, admin);
  router.delete(`${A}/users/:id/oauth/google`, (c: Ctx) => {
    c.params.provider = 'google';
    return adminUnbindUserOAuth(c);
  }, admin);
  router.delete(`${A}/users/:id/2fa`, adminResetUser2FA, admin);
  router.get(`${A}/users/:id/wallet`, adminGetUserWallet, admin);
  router.get(`${A}/users/:id/wallet/transactions`, adminGetUserWalletTransactions, admin);
  router.post(`${A}/users/:id/wallet/adjust`, adminAdjustUserWallet, admin);
  router.get(`${A}/wallet/recharges`, adminListWalletRecharges, admin);
  router.get(`${A}/wallet/recharges/:id`, adminGetWalletRecharge, admin);
  router.post(`${A}/wallet/recharges/:id/manual-confirm-payment`, adminConfirmRecharge, admin);
  router.post(`${A}/wallet/recharges/:id/manual-refund`, adminRefundRecharge, admin);
  router.get(`${A}/user-login-logs`, adminListUserLoginLogs, admin);

  // Settings
  router.get(`${A}/settings`, adminGetSetting, admin);
  router.put(`${A}/settings`, adminUpdateSetting, admin);
  router.get(`${A}/settings/smtp`, adminGetSmtp, admin);
  router.put(`${A}/settings/smtp`, adminUpdateSmtp, admin);
  router.post(`${A}/settings/smtp/test`, adminTestSmtp, admin);
  router.get(`${A}/settings/captcha`, adminGetCaptcha, admin);
  router.put(`${A}/settings/captcha`, adminUpdateCaptcha, admin);
  router.get(`${A}/settings/telegram-auth`, adminGetTelegramAuth, admin);
  router.put(`${A}/settings/telegram-auth`, adminUpdateTelegramAuth, admin);
  router.get(`${A}/settings/google-auth`, adminGetGoogleAuth, admin);
  router.put(`${A}/settings/google-auth`, adminUpdateGoogleAuth, admin);
  router.get(`${A}/settings/affiliate`, adminGetAffiliate, admin);
  router.put(`${A}/settings/affiliate`, adminUpdateAffiliate, admin);
  router.get(`${A}/settings/order-email-template`, adminGetOrderEmailTemplate, admin);
  router.put(`${A}/settings/order-email-template`, adminUpdateOrderEmailTemplate, admin);
  router.post(`${A}/settings/order-email-template/reset`, adminResetOrderEmailTemplate, admin);
  router.get(`${A}/settings/telegram-bot`, adminGetTelegramBot, admin);
  router.put(`${A}/settings/telegram-bot`, adminUpdateTelegramBot, admin);
  router.get(`${A}/settings/telegram-bot/runtime-status`, adminGetTelegramBotRuntimeStatus, admin);
  router.get(`${A}/settings/notification-center`, adminGetNotificationCenter, admin);
  router.put(`${A}/settings/notification-center`, adminUpdateNotificationCenter, admin);
  router.get(`${A}/settings/notification-center/logs`, adminListNotificationLogs, admin);
  router.post(`${A}/settings/notification-center/test`, adminTestNotificationCenter, admin);
  router.get(`${A}/settings/notifications`, adminGetNotificationCenter, admin);
  router.put(`${A}/settings/notifications`, adminUpdateNotificationCenter, admin);
  router.get(`${A}/settings/notifications/logs`, adminListNotificationLogs, admin);
  router.post(`${A}/settings/notifications/test`, adminTestNotificationCenter, admin);

  // Coupons
  router.get(`${A}/coupons`, adminListCoupons, admin);
  router.post(`${A}/coupons`, adminCreateCoupon, admin);
  router.put(`${A}/coupons/:id`, adminUpdateCoupon, admin);
  router.delete(`${A}/coupons/:id`, adminDeleteCoupon, admin);

  // Promotions
  router.get(`${A}/promotions`, adminListPromotions, admin);
  router.post(`${A}/promotions`, adminCreatePromotion, admin);
  router.put(`${A}/promotions/:id`, adminUpdatePromotion, admin);
  router.delete(`${A}/promotions/:id`, adminDeletePromotion, admin);

  // Member levels
  router.get(`${A}/member-levels`, adminListMemberLevels, admin);
  router.post(`${A}/member-levels`, adminCreateMemberLevel, admin);
  router.post(`${A}/member-levels/backfill`, adminBackfillMemberLevels, admin);
  router.put(`${A}/member-levels/:id`, adminUpdateMemberLevel, admin);
  router.delete(`${A}/member-levels/:id`, adminDeleteMemberLevel, admin);
  router.get(`${A}/member-level-prices`, adminGetMemberLevelPrices, admin);
  router.post(`${A}/member-level-prices/batch`, adminBatchUpsertMemberLevelPrices, admin);
  router.delete(`${A}/member-level-prices/:id`, adminDeleteMemberLevelPrice, admin);
  router.get(`${A}/member-user-prices`, adminGetUserPrices, admin);
  router.post(`${A}/member-user-prices/batch`, adminBatchUpsertUserPrices, admin);
  router.delete(`${A}/member-user-prices/:id`, adminDeleteUserPrice, admin);

  // Card secrets
  router.post(`${A}/card-secrets/batch`, adminCreateCardSecretBatch, admin);
  router.post(`${A}/card-secrets/import`, adminImportCardSecretCSV, admin);
  router.get(`${A}/card-secrets`, adminListCardSecrets, admin);
  router.get(`${A}/card-secrets/stats`, adminGetCardSecretStats, admin);
  router.get(`${A}/card-secrets/batches`, adminGetCardSecretBatches, admin);
  router.get(`${A}/card-secrets/template`, adminGetCardSecretTemplate, admin);
  router.patch(`${A}/card-secrets/batch-status`, adminBatchUpdateCardSecretStatus, admin);
  router.post(`${A}/card-secrets/batch-delete`, adminBatchDeleteCardSecrets, admin);
  router.post(`${A}/card-secrets/export`, adminExportCardSecrets, admin);
  router.post(`${A}/card-secrets/export-available`, adminExportAvailableCardSecrets, admin);
  router.put(`${A}/card-secrets/:id`, adminUpdateCardSecret, admin);

  // Gift cards
  router.post(`${A}/gift-cards/generate`, adminGenerateGiftCards, admin);
  router.get(`${A}/gift-cards`, adminListGiftCards, admin);
  router.patch(`${A}/gift-cards/batch-status`, adminBatchUpdateGiftCardStatus, admin);
  router.post(`${A}/gift-cards/export`, adminExportGiftCards, admin);
  router.put(`${A}/gift-cards/:id`, adminUpdateGiftCard, admin);
  router.delete(`${A}/gift-cards/:id`, adminDeleteGiftCard, admin);

  // Invite codes
  router.get(`${A}/invite-codes`, adminListInviteCodes, admin);
  router.post(`${A}/invite-codes/generate`, adminGenerateInviteCodes, admin);
  router.get(`${A}/invite-codes/:id/users`, adminListInviteCodeUsers, admin);
  router.put(`${A}/invite-codes/:id`, adminUpdateInviteCode, admin);
  router.delete(`${A}/invite-codes/:id`, adminDeleteInviteCode, admin);

  // Authz: roles & policies
  router.get(`${A}/authz/roles`, listAuthzRoles, admin);
  router.post(`${A}/authz/roles`, createAuthzRole, admin);
  router.delete(`${A}/authz/roles/:role`, deleteAuthzRole, admin);
  router.get(`${A}/authz/roles/:role/policies`, getAuthzRolePolicies, admin);
  router.post(`${A}/authz/policies`, grantAuthzPolicy, admin);
  router.delete(`${A}/authz/policies`, revokeAuthzPolicy, admin);
  router.get(`${A}/authz/permissions/catalog`, getAuthzPermissionCatalog, admin);

  // Authz: admins
  router.get(`${A}/authz/admins`, listAuthzAdmins, admin);
  router.post(`${A}/authz/admins`, createAuthzAdmin, admin);
  router.put(`${A}/authz/admins/:id`, updateAuthzAdmin, admin);
  router.delete(`${A}/authz/admins/:id`, deleteAuthzAdmin, admin);
  router.get(`${A}/authz/admins/:id/roles`, getAuthzAdminRoles, admin);
  router.put(`${A}/authz/admins/:id/roles`, setAuthzAdminRoles, admin);
  router.get(`${A}/authz/admins/:id/api-tokens`, listAdminApiTokens, adminToken);
  router.post(`${A}/authz/admins/:id/api-tokens`, createAdminApiToken, adminToken);
  router.delete(`${A}/authz/admins/:id/api-tokens/:token_id`, revokeAdminApiToken, adminToken);
  router.post(`${A}/authz/admins/:id/api-tokens/:token_id/rotate`, rotateAdminApiToken, adminToken);
  router.post(`${A}/authz/admins/:id/2fa/reset`, adminResetTargetAdmin2FA, admin);
  router.get(`${A}/authz/audit-logs`, listAuthzAuditLogs, admin);

  // Compliance
  router.get(`${A}/compliance/status`, getComplianceStatus, admin);
  router.post(`${A}/compliance/acknowledge`, acknowledgeCompliance, admin);

  // System
  router.get(`${A}/system/version/check`, checkSystemVersion, admin);
  router.get(`${A}/system/update/capability`, getUpdateCapability, admin);
  router.get(`${A}/system/update/status`, getUpdateStatus, admin);
  router.post(`${A}/system/update/start`, startUpdate, admin);
  router.post(`${A}/system/update/rollback`, rollbackUpdate, admin);
  router.post(`${A}/system/restart`, restartService, admin);
}
