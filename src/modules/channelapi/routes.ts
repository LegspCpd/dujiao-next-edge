import type { Router } from '../../core/http';
import { channelApiRateLimit } from '../../core/ratelimit';
import { requireChannel } from './auth';
import { channelGetProduct, channelListCategories, channelListProducts } from './catalog';
import {
  channelApplyAffiliateWithdraw,
  channelCreateWalletRecharge,
  channelGetAffiliateDashboard,
  channelGetWallet,
  channelGetWalletTransactions,
  channelListAffiliateCommissions,
  channelListAffiliateWithdraws,
  channelListMemberLevels,
  channelOpenAffiliate,
  channelRedeemGiftCard,
  channelTrackAffiliateClick,
} from './extensions';
import {
  channelBindTelegramIdentity,
  channelGetCurrentIdentity,
  channelProvisionTelegramIdentity,
  channelResolveTelegramIdentity,
} from './identities';
import {
  channelCancelOrder,
  channelCreateOrder,
  channelGetOrderByOrderNo,
  channelGetOrderStatus,
  channelListOrders,
  channelPreviewOrder,
} from './orders';
import {
  channelCreatePayment,
  channelGetLatestPayment,
  channelGetPaymentChannels,
  channelGetPaymentDetail,
} from './payments';

export function registerChannelRoutes(router: Router): void {
  const mw = [channelApiRateLimit(), requireChannel()];

  router.post('/api/v1/channel/identities/telegram/resolve', channelResolveTelegramIdentity, mw);
  router.post('/api/v1/channel/identities/telegram/provision', channelProvisionTelegramIdentity, mw);
  router.post('/api/v1/channel/identities/telegram/bind', channelBindTelegramIdentity, mw);
  router.get('/api/v1/channel/me', channelGetCurrentIdentity, mw);

  router.get('/api/v1/channel/catalog/categories', channelListCategories, mw);
  router.get('/api/v1/channel/catalog/products', channelListProducts, mw);
  router.get('/api/v1/channel/catalog/products/:id', channelGetProduct, mw);

  router.post('/api/v1/channel/orders/preview', channelPreviewOrder, mw);
  router.post('/api/v1/channel/orders', channelCreateOrder, mw);
  router.get('/api/v1/channel/orders', channelListOrders, mw);
  router.get('/api/v1/channel/orders/by-order-no/:order_no', channelGetOrderByOrderNo, mw);
  router.get('/api/v1/channel/orders/:id', channelGetOrderStatus, mw);
  router.post('/api/v1/channel/orders/:id/cancel', channelCancelOrder, mw);

  router.get('/api/v1/channel/payment-channels', channelGetPaymentChannels, mw);
  router.get('/api/v1/channel/payment-methods', channelGetPaymentChannels, mw);
  router.get('/api/v1/channel/payments/latest', channelGetLatestPayment, mw);
  router.get('/api/v1/channel/payments/:id', channelGetPaymentDetail, mw);
  router.post('/api/v1/channel/payments', channelCreatePayment, mw);

  router.post('/api/v1/channel/affiliate/click', channelTrackAffiliateClick, mw);
  router.post('/api/v1/channel/affiliate/open', channelOpenAffiliate, mw);
  router.get('/api/v1/channel/affiliate/dashboard', channelGetAffiliateDashboard, mw);
  router.get('/api/v1/channel/affiliate/commissions', channelListAffiliateCommissions, mw);
  router.get('/api/v1/channel/affiliate/withdraws', channelListAffiliateWithdraws, mw);
  router.post('/api/v1/channel/affiliate/withdraws', channelApplyAffiliateWithdraw, mw);

  router.get('/api/v1/channel/wallet', channelGetWallet, mw);
  router.get('/api/v1/channel/wallet/transactions', channelGetWalletTransactions, mw);
  router.post('/api/v1/channel/wallet/recharge', channelCreateWalletRecharge, mw);
  router.post('/api/v1/channel/wallet/gift-card/redeem', channelRedeemGiftCard, mw);

  router.get('/api/v1/channel/member-levels', channelListMemberLevels, mw);
}
