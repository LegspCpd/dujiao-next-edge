import { fromUtf8 } from '../../../core/crypto';
import { formatMoney } from '../../../core/money';
import {
  md5HexLower,
  providerNotSupported,
  sortedQuery,
  str,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
  type GatewayPayerIPCheckResult,
  type GatewayQueryResult,
} from './common';
import { createEpayPayment, normalizeEpayConfig, queryEpayPayerIP, requiresEpayPayerIPCheck, validateEpayConfig, verifyEpayCallback } from './epay';
import { createBepusdtPayment, normalizeBepusdtConfig, validateBepusdtConfig, verifyBepusdtCallback } from './bepusdt';
import { createEpusdtPayment, normalizeEpusdtConfig, validateEpusdtConfig, verifyEpusdtCallback } from './epusdt';
import { createOkpayPayment, normalizeOkpayConfig, validateOkpayConfig, verifyOkpayCallback } from './okpay';
import { createTokenpayPayment, normalizeTokenpayConfig, validateTokenpayConfig, verifyTokenpayCallback } from './tokenpay';
import { createDujiaopayPayment, parseDujiaopayWebhook, validateDujiaopayChannelConfig } from './dujiaopay';
import { createStripePayment, normalizeStripeConfig, parseStripeWebhook, queryStripePayment, validateStripeConfig } from './stripe';
import { createPaypalPayment, normalizePaypalConfig, parsePaypalWebhook, queryPaypalPayment, validatePaypalConfig } from './paypal';
import { createAlipayPayment, normalizeAlipayConfig, validateAlipayConfig, verifyAlipayCallback } from './alipay';
import { createWechatpayPayment, normalizeWechatpayConfig, parseWechatpayWebhook, queryWechatpayPayment, testWechatPayPublicKey, validateWechatpayConfig } from './wechatpay';

export * from './common';
export { testWechatPayPublicKey };
export { formatMoney, fromUtf8 };

function normalizeInput(channelType: string, input: GatewayCreateInput): GatewayCreateInput {
  return {
    ...input,
    channelType: str(input.channelType) || str(channelType),
    businessOrderNo: str(input.businessOrderNo) || str(input.orderNo),
    interactionMode: str(input.interactionMode),
    notifyUrl: str(input.notifyUrl),
    returnUrl: str(input.returnUrl),
    returnUrlQuery: input.returnUrlQuery || {},
    orderUserKey: str(input.orderUserKey),
    cancelUrl: str(input.cancelUrl),
    fallbackReturnUrl: str(input.fallbackReturnUrl),
    siteUrl: str(input.siteUrl),
  };
}

export async function createGatewayPayment(
  providerType: string,
  channelType: string,
  config: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const provider = str(providerType).toLowerCase();
  const ctype = str(channelType).toLowerCase();
  const normalized = normalizeInput(ctype, input);
  switch (provider) {
    case 'epay':
      return createEpayPayment(config, normalized);
    case 'bepusdt':
      return createBepusdtPayment(config, normalized);
    case 'epusdt':
      return createEpusdtPayment(config, normalized);
    case 'okpay':
      return createOkpayPayment(config, normalized);
    case 'tokenpay':
      return createTokenpayPayment(config, normalized);
    case 'dujiaopay':
      return createDujiaopayPayment(config, normalized);
    case 'official':
      if (ctype === 'stripe') return createStripePayment(config, normalized);
      if (ctype === 'paypal') return createPaypalPayment(config, normalized);
      if (ctype === 'alipay') return createAlipayPayment(config, normalized);
      if (ctype === 'wechat' || ctype === 'wxpay') return createWechatpayPayment(config, normalized);
      throw providerNotSupported();
    default:
      throw providerNotSupported();
  }
}

export async function validateGatewayConfig(
  providerType: string,
  channelType: string,
  config: Record<string, any>,
  interactionModeOrChannelType = '',
): Promise<void> {
  const provider = str(providerType).toLowerCase();
  const ctype = str(channelType).toLowerCase();
  const param = str(interactionModeOrChannelType).toLowerCase();
  switch (provider) {
    case 'epay':
      validateEpayConfig(normalizeEpayConfig(config), param || ctype);
      return;
    case 'bepusdt':
      validateBepusdtConfig(normalizeBepusdtConfig(config), param || ctype);
      return;
    case 'epusdt':
      validateEpusdtConfig(normalizeEpusdtConfig(config));
      return;
    case 'okpay':
      validateOkpayConfig(normalizeOkpayConfig(config), param || ctype);
      return;
    case 'tokenpay':
      validateTokenpayConfig(normalizeTokenpayConfig(config));
      return;
    case 'dujiaopay':
      validateDujiaopayChannelConfig(config, param || ctype);
      return;
    case 'official':
      if (ctype === 'stripe') {
        validateStripeConfig(normalizeStripeConfig(config), param);
        return;
      }
      if (ctype === 'paypal') {
        validatePaypalConfig(normalizePaypalConfig(config));
        return;
      }
      if (ctype === 'alipay') {
        validateAlipayConfig(normalizeAlipayConfig(config), param || 'qr');
        return;
      }
      if (ctype === 'wechat' || ctype === 'wxpay') {
        await validateWechatpayConfig(normalizeWechatpayConfig(config), param || 'qr');
        return;
      }
      throw providerNotSupported();
    default:
      throw providerNotSupported();
  }
}

export async function verifySyncCallback(
  providerType: string,
  channelType: string,
  config: Record<string, any>,
  form: Record<string, string[]>,
  body: string,
): Promise<GatewayCallbackResult> {
  const provider = str(providerType).toLowerCase();
  const ctype = str(channelType).toLowerCase();
  switch (provider) {
    case 'epay':
      return verifyEpayCallback(config, form);
    case 'official':
      if (ctype === 'alipay') return verifyAlipayCallback(config, form);
      throw providerNotSupported();
    case 'epusdt':
      return verifyEpusdtCallback(config, body);
    case 'bepusdt':
      return verifyBepusdtCallback(config, body);
    case 'tokenpay':
      return verifyTokenpayCallback(config, body);
    case 'okpay':
      return verifyOkpayCallback(config, body);
    default:
      throw providerNotSupported();
  }
}

export async function parseWebhook(
  providerType: string,
  channelType: string,
  config: Record<string, any>,
  headers: Record<string, string>,
  body: string,
  nowMs: number = Date.now(),
): Promise<GatewayCallbackResult> {
  const provider = str(providerType).toLowerCase();
  const ctype = str(channelType).toLowerCase();
  if (provider === 'official') {
    if (ctype === 'stripe') return parseStripeWebhook(config, headers, body, nowMs);
    if (ctype === 'paypal') return parsePaypalWebhook(config, headers, body);
    if (ctype === 'wechat' || ctype === 'wxpay') return parseWechatpayWebhook(config, headers, body, nowMs);
    throw providerNotSupported();
  }
  if (provider === 'dujiaopay') return parseDujiaopayWebhook(config, headers, body, nowMs);
  throw providerNotSupported();
}

export async function queryGatewayPayment(
  providerType: string,
  channelType: string,
  config: Record<string, any>,
  providerRef: string,
): Promise<GatewayQueryResult> {
  const provider = str(providerType).toLowerCase();
  const ctype = str(channelType).toLowerCase();
  if (provider === 'official') {
    if (ctype === 'stripe') return queryStripePayment(config, providerRef);
    if (ctype === 'paypal') return queryPaypalPayment(config, providerRef);
    if (ctype === 'wechat' || ctype === 'wxpay') return queryWechatpayPayment(config, providerRef);
  }
  throw providerNotSupported();
}

export function requiresPayerIPCheck(providerType: string, config: Record<string, any>): boolean {
  if (str(providerType).toLowerCase() !== 'epay') return false;
  return requiresEpayPayerIPCheck(config);
}

export async function queryPayerIP(
  providerType: string,
  config: Record<string, any>,
  input: { orderNo: string; providerRef: string },
): Promise<GatewayPayerIPCheckResult> {
  if (str(providerType).toLowerCase() !== 'epay') throw providerNotSupported();
  return queryEpayPayerIP(config, input);
}

export async function verifyEpaySign(params: Record<string, string>, merchantKey: string): Promise<boolean> {
  const sign = str(params.sign);
  if (!sign) return false;
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'sign_type') continue;
    if (v === undefined || v === null || v === '') continue;
    filtered[k] = v;
  }
  const expected = await md5HexLower(sortedQuery(filtered) + merchantKey);
  return expected.toLowerCase() === sign.toLowerCase();
}
