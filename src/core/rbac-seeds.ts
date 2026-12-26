// Auto-generated from dujiao-next internal/authz/bootstrap.go (GPL-3.0).
export interface RoleSeed { role: string; inherits: string[]; policies: Array<{ object: string; action: string }>; immutable: boolean }
export const BUILTIN_ROLE_SEEDS: RoleSeed[] = [
  {
    "role": "readonly_auditor",
    "inherits": [],
    "policies": [
      {
        "object": "/admin/dashboard/overview",
        "action": "GET"
      },
      {
        "object": "/admin/dashboard/trends",
        "action": "GET"
      },
      {
        "object": "/admin/dashboard/rankings",
        "action": "GET"
      },
      {
        "object": "/admin/dashboard/inventory-alerts",
        "action": "GET"
      },
      {
        "object": "/admin/compliance/status",
        "action": "GET"
      },
      {
        "object": "/admin/authz/me",
        "action": "GET"
      },
      {
        "object": "/admin/2fa/status",
        "action": "GET"
      },
      {
        "object": "/admin/ads/render/:slotCode",
        "action": "GET"
      },
      {
        "object": "/admin/password",
        "action": "PUT"
      },
      {
        "object": "/admin/auth/refresh",
        "action": "POST"
      },
      {
        "object": "/admin/ads/impression",
        "action": "POST"
      },
      {
        "object": "/admin/2fa/setup",
        "action": "POST"
      },
      {
        "object": "/admin/2fa/enable",
        "action": "POST"
      },
      {
        "object": "/admin/2fa/disable",
        "action": "POST"
      },
      {
        "object": "/admin/2fa/recovery-codes/regenerate",
        "action": "POST"
      }
    ],
    "immutable": true
  },
  {
    "role": "operations",
    "inherits": [
      "readonly_auditor"
    ],
    "policies": [
      {
        "object": "/admin/products",
        "action": "*"
      },
      {
        "object": "/admin/products/:id",
        "action": "*"
      },
      {
        "object": "/admin/products/:id/wholesale-prices",
        "action": "PATCH"
      },
      {
        "object": "/admin/categories",
        "action": "*"
      },
      {
        "object": "/admin/categories/:id",
        "action": "*"
      },
      {
        "object": "/admin/categories/:id/active",
        "action": "PATCH"
      },
      {
        "object": "/admin/posts",
        "action": "*"
      },
      {
        "object": "/admin/posts/:id",
        "action": "*"
      },
      {
        "object": "/admin/posts/:id/products",
        "action": "GET"
      },
      {
        "object": "/admin/banners",
        "action": "*"
      },
      {
        "object": "/admin/banners/:id",
        "action": "*"
      },
      {
        "object": "/admin/coupons",
        "action": "*"
      },
      {
        "object": "/admin/coupons/:id",
        "action": "*"
      },
      {
        "object": "/admin/promotions",
        "action": "*"
      },
      {
        "object": "/admin/promotions/:id",
        "action": "*"
      },
      {
        "object": "/admin/card-secrets",
        "action": "*"
      },
      {
        "object": "/admin/card-secrets/:id",
        "action": "*"
      },
      {
        "object": "/admin/card-secrets/batch",
        "action": "POST"
      },
      {
        "object": "/admin/card-secrets/import",
        "action": "POST"
      },
      {
        "object": "/admin/card-secrets/batch-status",
        "action": "PATCH"
      },
      {
        "object": "/admin/card-secrets/batch-delete",
        "action": "POST"
      },
      {
        "object": "/admin/card-secrets/export",
        "action": "POST"
      },
      {
        "object": "/admin/card-secrets/export-available",
        "action": "POST"
      },
      {
        "object": "/admin/card-secrets/stats",
        "action": "GET"
      },
      {
        "object": "/admin/card-secrets/batches",
        "action": "GET"
      },
      {
        "object": "/admin/card-secrets/template",
        "action": "GET"
      },
      {
        "object": "/admin/gift-cards",
        "action": "*"
      },
      {
        "object": "/admin/gift-cards/:id",
        "action": "*"
      },
      {
        "object": "/admin/gift-cards/generate",
        "action": "POST"
      },
      {
        "object": "/admin/gift-cards/batch-status",
        "action": "PATCH"
      },
      {
        "object": "/admin/gift-cards/export",
        "action": "POST"
      },
      {
        "object": "/admin/invite-codes",
        "action": "GET"
      },
      {
        "object": "/admin/invite-codes/generate",
        "action": "POST"
      },
      {
        "object": "/admin/invite-codes/:id",
        "action": "*"
      },
      {
        "object": "/admin/invite-codes/:id/users",
        "action": "GET"
      },
      {
        "object": "/admin/upload",
        "action": "POST"
      },
      {
        "object": "/admin/media/batch-delete",
        "action": "POST"
      },
      {
        "object": "/admin/media/:id",
        "action": "PUT"
      },
      {
        "object": "/admin/media/:id",
        "action": "DELETE"
      },
      {
        "object": "/admin/media",
        "action": "GET"
      },
      {
        "object": "/admin/affiliates/users",
        "action": "GET"
      },
      {
        "object": "/admin/affiliates/users/:id/status",
        "action": "PATCH"
      },
      {
        "object": "/admin/affiliates/users/batch-status",
        "action": "PATCH"
      },
      {
        "object": "/admin/member-levels",
        "action": "*"
      },
      {
        "object": "/admin/member-levels/:id",
        "action": "*"
      },
      {
        "object": "/admin/member-levels/backfill",
        "action": "POST"
      },
      {
        "object": "/admin/member-level-prices",
        "action": "*"
      },
      {
        "object": "/admin/member-level-prices/batch",
        "action": "POST"
      },
      {
        "object": "/admin/member-level-prices/:id",
        "action": "DELETE"
      },
      {
        "object": "/admin/member-user-prices",
        "action": "GET"
      },
      {
        "object": "/admin/member-user-prices/batch",
        "action": "POST"
      },
      {
        "object": "/admin/member-user-prices/:id",
        "action": "DELETE"
      },
      {
        "object": "/admin/users",
        "action": "GET"
      },
      {
        "object": "/admin/post-categories",
        "action": "GET"
      },
      {
        "object": "/admin/post-categories",
        "action": "POST"
      },
      {
        "object": "/admin/post-categories/:id",
        "action": "PUT"
      },
      {
        "object": "/admin/post-categories/:id",
        "action": "DELETE"
      },
      {
        "object": "/admin/post-categories/:id/status",
        "action": "PATCH"
      }
    ],
    "immutable": true
  },
  {
    "role": "support",
    "inherits": [
      "readonly_auditor"
    ],
    "policies": [
      {
        "object": "/admin/orders",
        "action": "GET"
      },
      {
        "object": "/admin/orders/:id",
        "action": "GET"
      },
      {
        "object": "/admin/orders/:id/fulfillment/download",
        "action": "GET"
      },
      {
        "object": "/admin/order-refunds",
        "action": "GET"
      },
      {
        "object": "/admin/order-refunds/:id",
        "action": "GET"
      },
      {
        "object": "/admin/fulfillments",
        "action": "POST"
      },
      {
        "object": "/admin/users",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id",
        "action": "PUT"
      },
      {
        "object": "/admin/users/batch-status",
        "action": "PUT"
      },
      {
        "object": "/admin/users/:id/coupon-usages",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id/wallet",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id/wallet/transactions",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id/member-level",
        "action": "PUT"
      },
      {
        "object": "/admin/users/:id/oauth/telegram",
        "action": "DELETE"
      },
      {
        "object": "/admin/users/:id/oauth/google",
        "action": "DELETE"
      },
      {
        "object": "/admin/users/:id/2fa",
        "action": "DELETE"
      },
      {
        "object": "/admin/user-login-logs",
        "action": "GET"
      },
      {
        "object": "/admin/wallet/recharges",
        "action": "GET"
      },
      {
        "object": "/admin/wallet/recharges/:id",
        "action": "GET"
      },
      {
        "object": "/admin/wallet/recharges/:id/manual-confirm-payment",
        "action": "POST"
      },
      {
        "object": "/admin/payments",
        "action": "GET"
      },
      {
        "object": "/admin/payments/:id",
        "action": "GET"
      },
      {
        "object": "/admin/gift-cards",
        "action": "GET"
      }
    ],
    "immutable": true
  },
  {
    "role": "integration",
    "inherits": [
      "readonly_auditor"
    ],
    "policies": [
      {
        "object": "/admin/site-connections",
        "action": "*"
      },
      {
        "object": "/admin/site-connections/:id",
        "action": "*"
      },
      {
        "object": "/admin/site-connections/:id/ping",
        "action": "POST"
      },
      {
        "object": "/admin/site-connections/:id/status",
        "action": "PUT"
      },
      {
        "object": "/admin/site-connections/:id/reapply-markup",
        "action": "POST"
      },
      {
        "object": "/admin/product-mappings",
        "action": "*"
      },
      {
        "object": "/admin/product-mappings/:id",
        "action": "*"
      },
      {
        "object": "/admin/product-mappings/:id/sync",
        "action": "POST"
      },
      {
        "object": "/admin/product-mappings/:id/status",
        "action": "PUT"
      },
      {
        "object": "/admin/product-mappings/import",
        "action": "POST"
      },
      {
        "object": "/admin/product-mappings/batch-import",
        "action": "POST"
      },
      {
        "object": "/admin/product-mappings/batch-sync",
        "action": "POST"
      },
      {
        "object": "/admin/product-mappings/batch-status",
        "action": "POST"
      },
      {
        "object": "/admin/product-mappings/batch-delete",
        "action": "POST"
      },
      {
        "object": "/admin/procurement-orders",
        "action": "GET"
      },
      {
        "object": "/admin/procurement-orders/stats",
        "action": "GET"
      },
      {
        "object": "/admin/procurement-orders/:id",
        "action": "GET"
      },
      {
        "object": "/admin/procurement-orders/:id/upstream-payload/download",
        "action": "GET"
      },
      {
        "object": "/admin/procurement-orders/:id/retry",
        "action": "POST"
      },
      {
        "object": "/admin/procurement-orders/:id/cancel",
        "action": "POST"
      },
      {
        "object": "/admin/reconciliation/run",
        "action": "POST"
      },
      {
        "object": "/admin/reconciliation/jobs",
        "action": "GET"
      },
      {
        "object": "/admin/reconciliation/jobs/:id",
        "action": "GET"
      },
      {
        "object": "/admin/reconciliation/items/:id/resolve",
        "action": "PUT"
      },
      {
        "object": "/admin/api-credentials",
        "action": "*"
      },
      {
        "object": "/admin/api-credentials/:id",
        "action": "*"
      },
      {
        "object": "/admin/api-credentials/:id/approve",
        "action": "POST"
      },
      {
        "object": "/admin/api-credentials/:id/reject",
        "action": "POST"
      },
      {
        "object": "/admin/api-credentials/:id/status",
        "action": "PUT"
      },
      {
        "object": "/admin/upstream-products",
        "action": "GET"
      },
      {
        "object": "/admin/upstream-categories",
        "action": "GET"
      },
      {
        "object": "/admin/upstream-category-counts",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/operations/overview",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/profiles",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/profiles/:id",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/profiles/:id",
        "action": "PUT"
      },
      {
        "object": "/admin/resellers/profiles/:id/system-domain",
        "action": "PUT"
      },
      {
        "object": "/admin/resellers/profiles/:id/approve",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/profiles/:id/reject",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/domains",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/domains/:id/approve",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/domains/:id/set-primary",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/site-configs",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/site-configs/:reseller_id",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/site-configs/:reseller_id",
        "action": "PUT"
      },
      {
        "object": "/admin/resellers/site-configs/:reseller_id/reset",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/product-settings",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/product-settings/:reseller_id/:product_id",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/product-settings/:reseller_id/:product_id/preview",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/product-settings/:reseller_id/:product_id",
        "action": "PUT"
      },
      {
        "object": "/admin/resellers/product-settings/:reseller_id/:product_id",
        "action": "DELETE"
      }
    ],
    "immutable": true
  },
  {
    "role": "finance",
    "inherits": [
      "readonly_auditor"
    ],
    "policies": [
      {
        "object": "/admin/payments",
        "action": "GET"
      },
      {
        "object": "/admin/payments/:id",
        "action": "GET"
      },
      {
        "object": "/admin/payments/export",
        "action": "GET"
      },
      {
        "object": "/admin/payment-channels",
        "action": "*"
      },
      {
        "object": "/admin/payment-channels/checkout-default",
        "action": "GET"
      },
      {
        "object": "/admin/payment-channels/checkout-default",
        "action": "PUT"
      },
      {
        "object": "/admin/payment-channels/:id",
        "action": "*"
      },
      {
        "object": "/admin/payment-channels/:id/wechatpay-public-key-test",
        "action": "POST"
      },
      {
        "object": "/admin/orders",
        "action": "GET"
      },
      {
        "object": "/admin/orders/:id",
        "action": "GET"
      },
      {
        "object": "/admin/orders/:id",
        "action": "PATCH"
      },
      {
        "object": "/admin/orders/:id/refund-to-wallet",
        "action": "POST"
      },
      {
        "object": "/admin/orders/:id/manual-refund",
        "action": "POST"
      },
      {
        "object": "/admin/orders/:id/manual-confirm-payment",
        "action": "POST"
      },
      {
        "object": "/admin/order-refunds",
        "action": "GET"
      },
      {
        "object": "/admin/order-refunds/:id",
        "action": "GET"
      },
      {
        "object": "/admin/order-refunds/:id/payment-fee",
        "action": "PATCH"
      },
      {
        "object": "/admin/affiliates/commissions",
        "action": "GET"
      },
      {
        "object": "/admin/affiliates/withdraws",
        "action": "GET"
      },
      {
        "object": "/admin/affiliates/withdraws/:id/reject",
        "action": "POST"
      },
      {
        "object": "/admin/affiliates/withdraws/:id/pay",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/operations/finance",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/ledger-entries",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/balance-accounts",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/withdraws",
        "action": "GET"
      },
      {
        "object": "/admin/resellers/withdraws/:id/reject",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/withdraws/:id/pay",
        "action": "POST"
      },
      {
        "object": "/admin/gift-cards",
        "action": "GET"
      },
      {
        "object": "/admin/gift-cards/export",
        "action": "POST"
      },
      {
        "object": "/admin/wallet/recharges",
        "action": "GET"
      },
      {
        "object": "/admin/wallet/recharges/:id",
        "action": "GET"
      },
      {
        "object": "/admin/wallet/recharges/:id/manual-confirm-payment",
        "action": "POST"
      },
      {
        "object": "/admin/wallet/recharges/:id/manual-refund",
        "action": "POST"
      },
      {
        "object": "/admin/users/:id/wallet",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id/wallet/transactions",
        "action": "GET"
      },
      {
        "object": "/admin/users/:id/wallet/adjust",
        "action": "POST"
      }
    ],
    "immutable": true
  },
  {
    "role": "system_admin",
    "inherits": [
      "readonly_auditor"
    ],
    "policies": [
      {
        "object": "/admin/settings",
        "action": "*"
      },
      {
        "object": "/admin/settings/smtp",
        "action": "*"
      },
      {
        "object": "/admin/settings/smtp/test",
        "action": "POST"
      },
      {
        "object": "/admin/settings/captcha",
        "action": "*"
      },
      {
        "object": "/admin/settings/telegram-auth",
        "action": "*"
      },
      {
        "object": "/admin/settings/google-auth",
        "action": "*"
      },
      {
        "object": "/admin/users/:id/oauth/google",
        "action": "DELETE"
      },
      {
        "object": "/admin/settings/notification-center",
        "action": "*"
      },
      {
        "object": "/admin/settings/notification-center/logs",
        "action": "GET"
      },
      {
        "object": "/admin/settings/notification-center/test",
        "action": "POST"
      },
      {
        "object": "/admin/settings/notifications",
        "action": "*"
      },
      {
        "object": "/admin/settings/notifications/logs",
        "action": "GET"
      },
      {
        "object": "/admin/settings/notifications/test",
        "action": "POST"
      },
      {
        "object": "/admin/settings/order-email-template",
        "action": "*"
      },
      {
        "object": "/admin/settings/order-email-template/reset",
        "action": "POST"
      },
      {
        "object": "/admin/settings/affiliate",
        "action": "*"
      },
      {
        "object": "/admin/settings/telegram-bot",
        "action": "*"
      },
      {
        "object": "/admin/settings/telegram-bot/runtime-status",
        "action": "GET"
      },
      {
        "object": "/admin/authz/me",
        "action": "GET"
      },
      {
        "object": "/admin/authz/roles",
        "action": "*"
      },
      {
        "object": "/admin/authz/roles/:role",
        "action": "*"
      },
      {
        "object": "/admin/authz/roles/:role/policies",
        "action": "GET"
      },
      {
        "object": "/admin/authz/admins",
        "action": "*"
      },
      {
        "object": "/admin/authz/admins/:id",
        "action": "*"
      },
      {
        "object": "/admin/authz/admins/:id/roles",
        "action": "*"
      },
      {
        "object": "/admin/authz/admins/:id/api-tokens",
        "action": "GET"
      },
      {
        "object": "/admin/authz/admins/:id/api-tokens",
        "action": "POST"
      },
      {
        "object": "/admin/authz/admins/:id/api-tokens/:token_id",
        "action": "DELETE"
      },
      {
        "object": "/admin/authz/admins/:id/api-tokens/:token_id/rotate",
        "action": "POST"
      },
      {
        "object": "/admin/authz/admins/:id/2fa/reset",
        "action": "POST"
      },
      {
        "object": "/admin/authz/policies",
        "action": "*"
      },
      {
        "object": "/admin/authz/permissions/catalog",
        "action": "GET"
      },
      {
        "object": "/admin/authz/audit-logs",
        "action": "GET"
      },
      {
        "object": "/admin/system/version/check",
        "action": "GET"
      },
      {
        "object": "/admin/system/update/capability",
        "action": "GET"
      },
      {
        "object": "/admin/system/update/status",
        "action": "GET"
      },
      {
        "object": "/admin/system/update/start",
        "action": "POST"
      },
      {
        "object": "/admin/system/update/rollback",
        "action": "POST"
      },
      {
        "object": "/admin/system/restart",
        "action": "POST"
      },
      {
        "object": "/admin/channel-clients",
        "action": "*"
      },
      {
        "object": "/admin/channel-clients/:id",
        "action": "*"
      },
      {
        "object": "/admin/channel-clients/:id/status",
        "action": "PUT"
      },
      {
        "object": "/admin/channel-clients/:id/reset-secret",
        "action": "POST"
      },
      {
        "object": "/admin/telegram-bot/broadcasts",
        "action": "*"
      },
      {
        "object": "/admin/telegram-bot/broadcasts/:id",
        "action": "GET"
      },
      {
        "object": "/admin/telegram-bot/broadcasts/:id",
        "action": "DELETE"
      },
      {
        "object": "/admin/telegram-bot/users",
        "action": "GET"
      },
      {
        "object": "/admin/compliance/acknowledge",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/profiles/:id/disable",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/profiles/:id/restore",
        "action": "POST"
      },
      {
        "object": "/admin/resellers/domains/:id/disable",
        "action": "POST"
      }
    ],
    "immutable": true
  }
];
