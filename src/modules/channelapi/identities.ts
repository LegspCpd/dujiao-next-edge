import { channelFail, channelOk, q, readJson, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { channelUserIdFromQuery, channelUserIdValue } from './catalog';
import {
  bindTelegramChannelByEmailCode,
  channelIdentityErrorResponse,
  channelIdentityResp,
  provisionTelegramChannelIdentity,
  resolveTelegramChannelIdentity,
  type ChannelIdentityInput,
} from './identity';

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function identityFromBody(body: Record<string, unknown>): ChannelIdentityInput {
  return {
    channelUserId: channelUserIdValue(body.channel_user_id, body.telegram_user_id),
    username: str(body.username) || str(body.telegram_username),
    firstName: str(body.first_name),
    lastName: str(body.last_name),
    avatarUrl: str(body.avatar_url),
  };
}

export async function channelResolveTelegramIdentity(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const input = identityFromBody(body);
  if (!input.channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  try {
    const resolved = await resolveTelegramChannelIdentity(c, input);
    if (!resolved) return channelOk(c, { bound: false });
    return channelOk(c, channelIdentityResp(true, false, resolved.user, resolved.identity));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
}

export async function channelProvisionTelegramIdentity(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const input = identityFromBody(body);
  if (!input.channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  try {
    const result = await provisionTelegramChannelIdentity(c, input, str(body.invite_code));
    return channelOk(c, channelIdentityResp(true, result.created, result.user, result.identity));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
}

export async function channelBindTelegramIdentity(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const mode = str(body.bind_mode).toLowerCase();
  if (mode && mode !== 'email_code') {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  try {
    const result = await bindTelegramChannelByEmailCode(c, {
      identity: identityFromBody(body),
      email: str(body.email),
      code: str(body.code),
    });
    const resp = channelIdentityResp(true, false, result.user, result.identity);
    resp.bound = true;
    if (result.previousUserId) resp.previous_user_id = result.previousUserId;
    return channelOk(c, resp);
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
}

export async function channelGetCurrentIdentity(c: Ctx): Promise<Response> {
  const input: ChannelIdentityInput = {
    channelUserId: channelUserIdFromQuery(c),
    username: q(c, 'username').trim(),
    firstName: '',
    lastName: '',
    avatarUrl: q(c, 'avatar_url').trim(),
  };
  if (!input.channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  try {
    const resolved = await resolveTelegramChannelIdentity(c, input);
    if (!resolved) return channelOk(c, { bound: false });
    return channelOk(c, channelIdentityResp(true, false, resolved.user, resolved.identity));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
}
