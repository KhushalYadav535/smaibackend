import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import { createNotification, recordAudit } from './auditService.js';

/**
 * Redacts raw token fields from any SocialAccount object returned to clients or logged (§2).
 */
export function sanitizeSocialAccount(account) {
  if (!account) return null;
  const { encryptedToken, encryptedRefreshToken, ...rest } = account;
  const now = Date.now();
  const expiresAtMs = rest.tokenExpiresAt ? new Date(rest.tokenExpiresAt).getTime() : null;
  const hoursUntilExpiry = expiresAtMs ? Math.round((expiresAtMs - now) / 3600000) : null;
  const isExpired = expiresAtMs !== null && expiresAtMs <= now;
  const isExpiringSoon = expiresAtMs !== null && !isExpired && hoursUntilExpiry <= 24 * 7;

  return {
    ...rest,
    hasAccessToken: Boolean(encryptedToken),
    hasRefreshToken: Boolean(encryptedRefreshToken),
    hoursUntilExpiry,
    tokenHealth:
      rest.status !== 'CONNECTED'
        ? 'DISCONNECTED'
        : isExpired
          ? 'EXPIRED'
          : isExpiringSoon
            ? 'EXPIRING_SOON'
            : rest.lastError
              ? 'DEGRADED'
              : 'HEALTHY',
  };
}

/**
 * Exchanges a short-lived Meta user token for a long-lived user token (~60d),
 * then fetches managed Facebook Pages (long-lived Page tokens) and linked Instagram Business Accounts (§2).
 */
export async function exchangeMetaLongLivedPageTokens({ shortLivedUserToken }) {
  if (!env.meta.appId || !env.meta.appSecret) {
    return {
      ok: false,
      degraded: true,
      errorCode: 'META_APP_CREDENTIALS_MISSING',
      humanMessage: 'META_APP_ID and META_APP_SECRET are required to exchange long-lived Meta Page tokens.',
      pages: [],
    };
  }

  let longLivedUserToken = shortLivedUserToken;
  let userExpiresInSec = null;
  let tokenType = 'SHORT_LIVED';

  try {
    const llRes = await fetch(
      `https://graph.facebook.com/${env.meta.graphApiVersion}/oauth/access_token?grant_type=fb_exchange_token&client_id=${encodeURIComponent(
        env.meta.appId
      )}&client_secret=${encodeURIComponent(env.meta.appSecret)}&fb_exchange_token=${encodeURIComponent(
        shortLivedUserToken
      )}`
    );
    const llJson = await llRes.json().catch(() => ({}));
    if (llRes.ok && llJson?.access_token) {
      longLivedUserToken = llJson.access_token;
      userExpiresInSec = typeof llJson.expires_in === 'number' ? llJson.expires_in : 60 * 24 * 3600;
      tokenType = 'LONG_LIVED';
    }
  } catch (err) {
    return {
      ok: false,
      degraded: true,
      errorCode: 'META_EXCHANGE_NETWORK_ERROR',
      humanMessage: `Could not reach Meta token exchange endpoint: ${err?.message || 'network error'}`,
      pages: [],
    };
  }

  const pages = [];
  let pagesError = null;
  try {
    const pagesRes = await fetch(
      `https://graph.facebook.com/${env.meta.graphApiVersion}/me/accounts?fields=id,name,access_token,category,instagram_business_account{id,username,name}&access_token=${encodeURIComponent(
        longLivedUserToken
      )}`
    );
    const pagesJson = await pagesRes.json().catch(() => ({}));
    if (pagesRes.ok && Array.isArray(pagesJson.data)) {
      for (const p of pagesJson.data) {
        if (!p?.id || !p?.access_token) continue;
        pages.push({
          pageId: String(p.id),
          pageName: String(p.name || `Page ${p.id}`),
          pageAccessToken: String(p.access_token),
          category: p.category || null,
          instagramBusinessAccount: p.instagram_business_account?.id
            ? {
                igUserId: String(p.instagram_business_account.id),
                username: p.instagram_business_account.username || '',
                name: p.instagram_business_account.name || p.name || '',
              }
            : null,
        });
      }
    } else if (pagesJson?.error?.message) {
      pagesError = pagesJson.error.message;
    }
  } catch (err) {
    pagesError = err?.message || 'Failed to list Facebook Pages.';
  }

  return {
    ok: true,
    userAccessToken: longLivedUserToken,
    userTokenType: tokenType,
    userExpiresInSec,
    pages,
    pagesError,
  };
}

/**
 * Safely decrypts stored tokens for internal server-side adapter use ONLY.
 * Never log or serialize the return value to HTTP responses.
 */
export async function getDecryptedAccountCredentials(accountId, tenantId) {
  const account = await prisma.socialAccount.findFirst({
    where: { id: accountId, tenantId },
  });
  if (!account) return null;
  return {
    account,
    accessToken: decryptSecret(account.encryptedToken),
    refreshToken: decryptSecret(account.encryptedRefreshToken),
  };
}

/**
 * Refreshes a single social account token using refresh-token rotation (§2).
 * LinkedIn rotates both access_token and refresh_token when provided.
 * Meta long-lived Page tokens do not normally expire; validates token via debug_token when possible.
 */
export async function refreshSocialAccountToken({ accountId, tenantId = null, correlationId = null }) {
  const account = await prisma.socialAccount.findFirst({
    where: { id: accountId, ...(tenantId ? { tenantId } : {}) },
  });
  if (!account) {
    return { ok: false, errorCode: 'NOT_FOUND', humanMessage: 'Social account not found.' };
  }

  if (!account.encryptedToken && !account.encryptedRefreshToken) {
    const msg = `No OAuth token stored for this handle-only ${account.platform} account — reconnect via OAuth to enable automatic refresh and publishing.`;
    await prisma.socialAccount.update({
      where: { id: account.id },
      data: { lastError: msg },
    });
    return { ok: false, degraded: true, errorCode: 'HANDLE_ONLY_ACCOUNT', humanMessage: msg };
  }

  if (account.platform === 'LINKEDIN') {
    const refreshToken = decryptSecret(account.encryptedRefreshToken);
    if (!refreshToken) {
      const msg = 'No LinkedIn refresh token stored — reconnect LinkedIn OAuth to obtain a fresh token.';
      await prisma.socialAccount.update({
        where: { id: account.id },
        data: { lastError: msg },
      });
      return { ok: false, degraded: true, errorCode: 'REFRESH_TOKEN_MISSING', humanMessage: msg };
    }
    if (!env.linkedin.clientId || !env.linkedin.clientSecret) {
      return {
        ok: false,
        degraded: true,
        errorCode: 'LINKEDIN_CREDENTIALS_MISSING',
        humanMessage: 'Linkedin_Client_Id / Linkedin_Secret_Token are not configured on the server.',
      };
    }

    try {
      const res = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: env.linkedin.clientId,
          client_secret: env.linkedin.clientSecret,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.access_token) {
        const errMsg = json.error_description || json.error || `LinkedIn refresh returned HTTP ${res.status}`;
        await prisma.socialAccount.update({
          where: { id: account.id },
          data: {
            status: res.status === 401 || res.status === 400 ? 'PENDING_AUTH' : account.status,
            lastError: errMsg,
            metadata: {
              ...(account.metadata && typeof account.metadata === 'object' ? account.metadata : {}),
              tokenExpired: res.status === 401 || res.status === 400,
            },
          },
        });
        await recordAudit({
          tenantId: account.tenantId,
          businessId: account.businessId,
          brandId: account.brandId,
          actorType: 'SYSTEM',
          action: 'SOCIAL_TOKEN_REFRESH_FAILED',
          objectType: 'SOCIAL_ACCOUNT',
          objectId: account.id,
          outcome: 'FAILED',
          details: { platform: 'LINKEDIN', errorCode: json.error || res.status },
          correlationId,
        });
        return { ok: false, degraded: true, errorCode: 'LINKEDIN_REFRESH_FAILED', humanMessage: errMsg };
      }

      const nextExpiresAt = typeof json.expires_in === 'number'
        ? new Date(Date.now() + json.expires_in * 1000)
        : account.tokenExpiresAt;
      const nextRefreshExpiresAt = typeof json.refresh_token_expires_in === 'number'
        ? new Date(Date.now() + json.refresh_token_expires_in * 1000)
        : account.refreshTokenExpiresAt;
      // Rotate refresh token when LinkedIn issues a new one; otherwise preserve existing encrypted refresh token
      const nextEncryptedRefresh = json.refresh_token
        ? encryptSecret(String(json.refresh_token))
        : account.encryptedRefreshToken;

      const updated = await prisma.socialAccount.update({
        where: { id: account.id },
        data: {
          status: 'CONNECTED',
          encryptedToken: encryptSecret(String(json.access_token)),
          encryptedRefreshToken: nextEncryptedRefresh,
          tokenExpiresAt: nextExpiresAt,
          refreshTokenExpiresAt: nextRefreshExpiresAt,
          lastRefreshedAt: new Date(),
          expiryAlertSentAt: null,
          lastError: null,
          metadata: {
            ...(account.metadata && typeof account.metadata === 'object' ? account.metadata : {}),
            hasRefreshToken: Boolean(nextEncryptedRefresh),
            tokenRotatedAt: new Date().toISOString(),
            tokenExpiresAt: nextExpiresAt ? nextExpiresAt.toISOString() : null,
          },
        },
      });

      await recordAudit({
        tenantId: account.tenantId,
        businessId: account.businessId,
        brandId: account.brandId,
        actorType: 'SYSTEM',
        action: 'SOCIAL_TOKEN_REFRESHED',
        objectType: 'SOCIAL_ACCOUNT',
        objectId: account.id,
        details: { platform: 'LINKEDIN', rotatedRefreshToken: Boolean(json.refresh_token) },
        correlationId,
      });

      return { ok: true, account: sanitizeSocialAccount(updated) };
    } catch (err) {
      const msg = `LinkedIn token refresh network failure: ${err?.message || 'unknown error'}`;
      await prisma.socialAccount.update({ where: { id: account.id }, data: { lastError: msg } });
      return { ok: false, degraded: true, errorCode: 'NETWORK_ERROR', humanMessage: msg };
    }
  }

  if (account.platform === 'FACEBOOK' || account.platform === 'INSTAGRAM') {
    const accessToken = decryptSecret(account.encryptedToken);
    if (!accessToken) {
      return { ok: false, degraded: true, errorCode: 'TOKEN_MISSING', humanMessage: 'No Meta token stored.' };
    }
    if (!env.meta.appId || !env.meta.appSecret) {
      return {
        ok: false,
        degraded: true,
        errorCode: 'META_CREDENTIALS_MISSING',
        humanMessage: 'META_APP_ID / META_APP_SECRET are not configured on the server.',
      };
    }

    try {
      const debugRes = await fetch(
        `https://graph.facebook.com/${env.meta.graphApiVersion}/debug_token?input_token=${encodeURIComponent(
          accessToken
        )}&access_token=${encodeURIComponent(`${env.meta.appId}|${env.meta.appSecret}`)}`
      );
      const debugJson = await debugRes.json().catch(() => ({}));
      const data = debugJson?.data;
      if (!debugRes.ok || !data || data.is_valid === false) {
        const msg = data?.error?.message || 'Meta token is invalid or revoked — reconnect Meta OAuth.';
        await prisma.socialAccount.update({
          where: { id: account.id },
          data: {
            status: 'PENDING_AUTH',
            lastError: msg,
            metadata: {
              ...(account.metadata && typeof account.metadata === 'object' ? account.metadata : {}),
              tokenExpired: true,
            },
          },
        });
        return { ok: false, degraded: true, errorCode: 'META_TOKEN_INVALID', humanMessage: msg };
      }

      const nextExpiresAt = data.expires_at && data.expires_at > 0 ? new Date(data.expires_at * 1000) : null;
      const updated = await prisma.socialAccount.update({
        where: { id: account.id },
        data: {
          status: 'CONNECTED',
          tokenExpiresAt: nextExpiresAt,
          lastRefreshedAt: new Date(),
          lastError: null,
          ...(data.scopes ? { scopes: Array.isArray(data.scopes) ? data.scopes.join(',') : String(data.scopes) } : {}),
        },
      });
      await recordAudit({
        tenantId: account.tenantId,
        businessId: account.businessId,
        brandId: account.brandId,
        actorType: 'SYSTEM',
        action: 'SOCIAL_TOKEN_VERIFIED',
        objectType: 'SOCIAL_ACCOUNT',
        objectId: account.id,
        details: { platform: account.platform, expiresAt: nextExpiresAt ? nextExpiresAt.toISOString() : 'NEVER' },
        correlationId,
      });
      return { ok: true, account: sanitizeSocialAccount(updated) };
    } catch (err) {
      const msg = `Meta token validation failed: ${err?.message || 'network error'}`;
      await prisma.socialAccount.update({ where: { id: account.id }, data: { lastError: msg } });
      return { ok: false, degraded: true, errorCode: 'NETWORK_ERROR', humanMessage: msg };
    }
  }

  return {
    ok: false,
    degraded: true,
    errorCode: 'UNSUPPORTED_PLATFORM',
    humanMessage: `Proactive token refresh is not yet supported for ${account.platform}.`,
  };
}

/**
 * Scheduled job: refreshes tokens expiring within 7 days and alerts operators before expiry (§2).
 */
export async function runProactiveTokenRefreshJob({ tenantId = null, now = new Date(), correlationId = null } = {}) {
  const warnCutoff = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
  const accounts = await prisma.socialAccount.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      status: 'CONNECTED',
      OR: [
        { tokenExpiresAt: { lte: warnCutoff } },
        { tokenExpiresAt: null },
      ],
    },
    include: { brand: { select: { name: true } } },
    take: 50,
  });

  let refreshedCount = 0;
  let alertedCount = 0;
  let failedCount = 0;

  for (const acc of accounts) {
    const expiresSoon = acc.tokenExpiresAt && acc.tokenExpiresAt <= warnCutoff;
    if (!expiresSoon) continue;

    const refreshRes = await refreshSocialAccountToken({
      accountId: acc.id,
      tenantId: acc.tenantId,
      correlationId,
    });
    if (refreshRes.ok) {
      refreshedCount += 1;
      continue;
    }

    failedCount += 1;
    const shouldAlert = !acc.expiryAlertSentAt || now.getTime() - acc.expiryAlertSentAt.getTime() > 24 * 3600 * 1000;
    if (shouldAlert) {
      const daysLeft = acc.tokenExpiresAt
        ? Math.max(0, Math.round((acc.tokenExpiresAt.getTime() - now.getTime()) / 86400000))
        : 0;
      await createNotification({
        tenantId: acc.tenantId,
        businessId: acc.businessId,
        brandId: acc.brandId,
        type: 'TOKEN_EXPIRY_ALERT',
        title: `${acc.platform} token needs reconnection (${acc.brand?.name || 'Brand'})`,
        message: `${acc.displayName} token expires in ~${daysLeft} day(s) and automatic refresh failed: ${refreshRes.humanMessage}`,
        linkPath: '/brands?tab=permissions',
        dedupeKey: `token_expiry::${acc.id}::${now.toISOString().slice(0, 10)}`,
        metadata: { socialAccountId: acc.id, platform: acc.platform, daysLeft, errorCode: refreshRes.errorCode },
      });
      await prisma.socialAccount.update({
        where: { id: acc.id },
        data: { expiryAlertSentAt: now },
      });
      alertedCount += 1;
    }
  }

  return { checkedCount: accounts.length, refreshedCount, failedCount, alertedCount };
}
