import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { createNotification, recordAudit } from './auditService.js';
import { evaluateQualityGate } from './qualityGateService.js';
import { isWithinQuietHours } from './schedulerService.js';
import { getDecryptedAccountCredentials } from './tokenVaultService.js';
import { getPlatformAdapter } from './platformAdapters.js';
import { signAssetUrl } from '../utils/crypto.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';

const PLATFORM_MIN_GAP_MS = {
  FACEBOOK: 30_000,
  INSTAGRAM: 60_000,
  LINKEDIN: 45_000,
  X: 30_000,
};
const lastPublishAttemptByAccount = new Map();

export function buildPublicAssetUrl(asset) {
  if (!asset) return null;
  if (env.mediaCdnBaseUrl) {
    return `${env.mediaCdnBaseUrl.replace(/\/+$/, '')}/${String(asset.storageKey || '').replace(/^\/+/, '')}`;
  }
  const signedPath = signAssetUrl(asset.id, asset.tenantId, 7 * 24 * 3600);
  return `${env.publicBackendUrl.replace(/\/+$/, '')}${signedPath}`;
}

/**
 * Enqueues an approved/READY content version into the DB-backed PublishJob queue (§3).
 * Guaranteed idempotent per idempotencyKey.
 */
export async function enqueuePublishJob({
  tenantId,
  contentItemId,
  contentVersion = null,
  platform,
  socialAccountId = null,
  publishAt = null,
  idempotencyKey = null,
  userId = null,
  correlationId = null,
}) {
  const item = await prisma.contentItem.findFirst({
    where: { id: contentItemId, tenantId },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: { where: { erasedAt: null } },
      brand: true,
    },
  });
  if (!item) throw new NotFoundError('Content item not found.');

  const targetVer = contentVersion
    ? item.versions.find((v) => v.version === Number(contentVersion))
    : item.versions.find((v) => ['APPROVED', 'READY'].includes(v.status)) || item.versions[0];
  if (!targetVer) throw new NotFoundError('Content version not found.');
  if (!['APPROVED', 'READY'].includes(targetVer.status) && !['APPROVED', 'READY'].includes(item.status)) {
    throw new ValidationError('Only APPROVED or READY content versions can be queued for publishing.');
  }

  const normalizedPlatform = String(platform || item.platforms?.[0] || 'LINKEDIN').toUpperCase();
  const resolvedIdemKey =
    idempotencyKey || `pub:${tenantId}:${item.id}:v${targetVer.version}:${normalizedPlatform}`;

  const existing = await prisma.publishJob.findUnique({ where: { idempotencyKey: resolvedIdemKey } });
  if (existing) {
    return { job: existing, created: false, idempotentReplay: true };
  }

  let resolvedAccountId = socialAccountId;
  if (!resolvedAccountId) {
    const connected = await prisma.socialAccount.findFirst({
      where: { tenantId, brandId: item.brandId, platform: normalizedPlatform, status: 'CONNECTED' },
      orderBy: { connectedAt: 'desc' },
    });
    resolvedAccountId = connected?.id || null;
  }

  const variant = Array.isArray(targetVer.platformVariants)
    ? targetVer.platformVariants.find((v) => String(v.platform || '').toUpperCase() === normalizedPlatform)
    : null;
  const captionText = [
    variant?.copy || targetVer.coreCopy || '',
    Array.isArray(variant?.hashtags || targetVer.hashtags) && (variant?.hashtags || targetVer.hashtags).length > 0
      ? (variant?.hashtags || targetVer.hashtags).join(' ')
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')
    .trim();

  const mediaUrls = (item.assets || []).map((a) => buildPublicAssetUrl(a)).filter(Boolean);

  const resolvedPublishAt = publishAt
    ? new Date(publishAt)
    : item.scheduledFor
    ? new Date(item.scheduledFor)
    : new Date();
  if (Number.isNaN(resolvedPublishAt.getTime())) {
    throw new ValidationError('Invalid publishAt scheduled date.');
  }

  const job = await prisma.publishJob.create({
    data: {
      tenantId,
      businessId: item.businessId,
      brandId: item.brandId,
      contentItemId: item.id,
      contentVersion: targetVer.version,
      socialAccountId: resolvedAccountId,
      platform: normalizedPlatform,
      payloadSnapshot: {
        topic: item.topic,
        text: captionText,
        coreCopy: targetVer.coreCopy,
        cta: variant?.cta || targetVer.cta || null,
        hashtags: variant?.hashtags || targetVer.hashtags || [],
        platformVariants: targetVer.platformVariants || [],
      },
      mediaUrls,
      publishAt: resolvedPublishAt,
      idempotencyKey: resolvedIdemKey,
      status: 'QUEUED',
      createdById: userId,
    },
  });

  await recordAudit({
    tenantId,
    businessId: item.businessId,
    brandId: item.brandId,
    actorId: userId,
    actorType: userId ? 'USER' : 'SYSTEM',
    action: 'PUBLISH_JOB_QUEUED',
    objectType: 'PUBLISH_JOB',
    objectId: job.id,
    details: { platform: normalizedPlatform, contentItemId: item.id, version: targetVer.version, publishAt: job.publishAt },
    correlationId,
  });

  return { job, created: true };
}

/**
 * Pre-publish gate (§3): Kill switch, QA + claim check vs Brain facts, prohibited claims, frequency caps, quiet hours.
 * Returns { allowed: boolean, holdReason: string | null }.
 */
export async function evaluatePrePublishGate({ job, now = new Date() }) {
  const [tenant, brand] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: job.tenantId } }),
    prisma.brand.findUnique({ where: { id: job.brandId } }),
  ]);
  if (!tenant || !brand) {
    return { allowed: false, holdReason: 'Tenant or brand record no longer exists.' };
  }
  if (tenant.killSwitchActive) {
    return { allowed: false, holdReason: `Tenant kill switch is active: ${tenant.killSwitchReason || 'Paused by owner'}` };
  }
  if (brand.killSwitchActive) {
    return { allowed: false, holdReason: `Brand kill switch is active: ${brand.killSwitchReason || 'Paused by owner'}` };
  }

  // Quiet hours
  if (
    isWithinQuietHours({
      quietHoursStart: tenant.quietHoursStart,
      quietHoursEnd: tenant.quietHoursEnd,
      timezone: tenant.schedulerTimezone,
      now,
    })
  ) {
    return { allowed: false, holdReason: 'Deferred by tenant quiet hours window.' };
  }

  // Frequency cap (per brand, rolling 24h)
  const dayStart = new Date(now.getTime() - 24 * 3600 * 1000);
  const publishedToday = await prisma.publishJob.count({
    where: {
      tenantId: job.tenantId,
      brandId: job.brandId,
      status: 'PUBLISHED',
      publishedAt: { gte: dayStart },
    },
  });
  const cap = Number(brand.maxPostsPerDay || 3);
  if (publishedToday >= cap) {
    return { allowed: false, holdReason: `Daily frequency cap reached (${publishedToday}/${cap} posts in rolling 24h).` };
  }

  // Brand prohibited claims list
  const payload = job.payloadSnapshot || {};
  const combinedText = `${payload.topic || ''} ${payload.text || ''} ${payload.coreCopy || ''}`.toLowerCase();
  const prohibited = Array.isArray(brand.prohibitedClaims) ? brand.prohibitedClaims : [];
  for (const phrase of prohibited) {
    const clean = String(phrase || '').trim().toLowerCase();
    if (clean && combinedText.includes(clean)) {
      return { allowed: false, holdReason: `Prohibited brand claim detected: "${phrase}".` };
    }
  }

  // Independent QA + claim verification gate vs Brand Brain
  try {
    const qa = await evaluateQualityGate({
      tenantId: job.tenantId,
      brandId: job.brandId,
      businessId: job.businessId,
      objectType: 'CONTENT',
      objectId: job.contentItemId,
      objectVersion: job.contentVersion,
      payload: {
        topic: payload.topic,
        coreCopy: payload.coreCopy || payload.text,
        cta: payload.cta || 'Learn more',
        platformVariants: payload.platformVariants?.length
          ? payload.platformVariants
          : [{ platform: job.platform, copy: payload.text || payload.coreCopy || '' }],
      },
    });
    if (!qa.passed) {
      return {
        allowed: false,
        holdReason: `Pre-publish QA blocked: ${qa.criticalIssues.join('; ')}`,
      };
    }
  } catch (err) {
    return {
      allowed: false,
      holdReason: `Pre-publish QA could not complete (fail-closed): ${err?.message || 'verifier error'}`,
    };
  }

  return { allowed: true, holdReason: null };
}

/**
 * Processes due jobs from PublishJob queue with rate limits, exponential backoff, dead-letter alerts,
 * and publish-exactly-once external-ID check before retry (§3).
 */
export async function processPublishQueue({ tenantId = null, brandId = null, limit = 10, now = new Date(), correlationId = null } = {}) {
  const scopeWhere = {
    ...(tenantId ? { tenantId } : {}),
    ...(brandId ? { brandId } : {}),
  };
  const candidates = await prisma.publishJob.findMany({
    where: {
      ...scopeWhere,
      status: 'QUEUED',
      publishAt: { lte: now },
      OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
    },
    orderBy: { publishAt: 'asc' },
    take: limit,
  });

  const summary = { checked: candidates.length, published: 0, held: 0, retried: 0, failed: 0, skippedRateLimit: 0 };

  for (const job of candidates) {
    // Publish-exactly-once safeguard: never republish if externalPostId already recorded!
    if (job.externalPostId) {
      await prisma.publishJob.update({
        where: { id: job.id },
        data: { status: 'PUBLISHED', publishedAt: job.publishedAt || now },
      });
      summary.published += 1;
      continue;
    }

    // Per-platform rate limit check
    const rateKey = `${job.socialAccountId || job.brandId}:${job.platform}`;
    const lastMs = lastPublishAttemptByAccount.get(rateKey) || 0;
    const minGap = PLATFORM_MIN_GAP_MS[job.platform] || 30_000;
    if (now.getTime() - lastMs < minGap) {
      summary.skippedRateLimit += 1;
      continue;
    }

    // Atomic claim
    const claimed = await prisma.publishJob.updateMany({
      where: { id: job.id, status: 'QUEUED' },
      data: { status: 'PUBLISHING', lockedAt: now },
    });
    if (claimed.count === 0) continue;

    // Pre-publish gate
    const gate = await evaluatePrePublishGate({ job, now });
    if (!gate.allowed) {
      await prisma.publishJob.update({
        where: { id: job.id },
        data: { status: 'HELD', holdReason: gate.holdReason, lockedAt: null },
      });
      await recordAudit({
        tenantId: job.tenantId,
        businessId: job.businessId,
        brandId: job.brandId,
        actorType: 'SYSTEM',
        action: 'PUBLISH_JOB_HELD',
        objectType: 'PUBLISH_JOB',
        objectId: job.id,
        outcome: 'HELD',
        details: { holdReason: gate.holdReason, platform: job.platform },
        correlationId,
      });
      summary.held += 1;
      continue;
    }

    if (!job.socialAccountId) {
      const msg = `No connected ${job.platform} account linked to this brand. Connect OAuth in Business & Brands.`;
      await prisma.publishJob.update({
        where: { id: job.id },
        data: { status: 'HELD', holdReason: msg, lockedAt: null },
      });
      summary.held += 1;
      continue;
    }

    const creds = await getDecryptedAccountCredentials(job.socialAccountId, job.tenantId);
    if (!creds || !creds.accessToken || creds.account.status !== 'CONNECTED') {
      const msg = `${job.platform} account is disconnected or token missing/expired. Reconnect OAuth.`;
      await prisma.publishJob.update({
        where: { id: job.id },
        data: { status: 'HELD', holdReason: msg, lockedAt: null },
      });
      summary.held += 1;
      continue;
    }

    lastPublishAttemptByAccount.set(rateKey, Date.now());
    const adapter = getPlatformAdapter(job.platform);
    const result = await adapter.publish({
      account: creds.account,
      accessToken: creds.accessToken,
      text: job.payloadSnapshot?.text || job.payloadSnapshot?.coreCopy || '',
      mediaUrls: Array.isArray(job.mediaUrls) ? job.mediaUrls : [],
    });

    if (result.ok) {
      await prisma.publishJob.update({
        where: { id: job.id },
        data: {
          status: 'PUBLISHED',
          externalPostId: result.externalPostId,
          externalPostUrl: result.externalPostUrl || null,
          publishedAt: new Date(),
          lockedAt: null,
          lastError: null,
          holdReason: null,
          attempts: job.attempts + 1,
        },
      });
      await prisma.contentPostRecord.create({
        data: {
          tenantId: job.tenantId,
          businessId: job.businessId,
          brandId: job.brandId,
          contentItemId: job.contentItemId,
          platform: job.platform,
          postedAt: new Date(),
          postUrl: result.externalPostUrl || null,
          externalRef: result.externalPostId,
          publishedVia: 'AUTO_PUBLISHER',
          notes: `Published natively via ${job.platform} adapter (PublishJob ${job.id}).`,
        },
      });
      await recordAudit({
        tenantId: job.tenantId,
        businessId: job.businessId,
        brandId: job.brandId,
        actorType: 'SYSTEM',
        action: 'PUBLISH_JOB_PUBLISHED',
        objectType: 'PUBLISH_JOB',
        objectId: job.id,
        details: { platform: job.platform, externalPostId: result.externalPostId, externalPostUrl: result.externalPostUrl },
        correlationId,
      });
      summary.published += 1;
    } else {
      const nextAttempts = job.attempts + 1;
      const exhausted = !result.retryable || nextAttempts >= job.maxAttempts;
      const backoffMs = Math.min(3600_000, 30_000 * 2 ** nextAttempts);
      const nextRetryAt = exhausted ? null : new Date(Date.now() + backoffMs);
      const errDetail = `[${result.errorCode}] ${result.humanMessage}`;

      await prisma.publishJob.update({
        where: { id: job.id },
        data: {
          status: exhausted ? 'FAILED' : 'QUEUED',
          attempts: nextAttempts,
          nextRetryAt,
          lockedAt: null,
          lastError: errDetail,
        },
      });

      await recordAudit({
        tenantId: job.tenantId,
        businessId: job.businessId,
        brandId: job.brandId,
        actorType: 'SYSTEM',
        action: exhausted ? 'PUBLISH_JOB_DEAD_LETTERED' : 'PUBLISH_JOB_RETRY_SCHEDULED',
        objectType: 'PUBLISH_JOB',
        objectId: job.id,
        outcome: exhausted ? 'FAILED' : 'RETRYING',
        details: { platform: job.platform, attempts: nextAttempts, errorCode: result.errorCode, humanMessage: result.humanMessage, nextRetryAt },
        correlationId,
      });

      if (exhausted) {
        await createNotification({
          tenantId: job.tenantId,
          businessId: job.businessId,
          brandId: job.brandId,
          type: 'PUBLISH_FAILED',
          title: `${job.platform} auto-publish failed (action required)`,
          message: `"${job.payloadSnapshot?.topic || 'Post'}" moved to dead-letter after ${nextAttempts} attempt(s): ${errDetail}`,
          linkPath: '/automation',
          dedupeKey: `pub_fail::${job.id}`,
          metadata: { publishJobId: job.id, platform: job.platform, errorCode: result.errorCode },
        });
        summary.failed += 1;
      } else {
        summary.retried += 1;
      }
    }
  }

  // Z161: Attach authoritative post-run queue totals scoped to tenant (or brand) so UI messaging always matches the table.
  const [groupedCounts, dueRemaining] = await Promise.all([
    prisma.publishJob.groupBy({
      by: ['status'],
      where: scopeWhere,
      _count: { _all: true },
    }),
    prisma.publishJob.count({
      where: {
        ...scopeWhere,
        status: 'QUEUED',
        publishAt: { lte: now },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
    }),
  ]);
  const countByStatus = Object.fromEntries(groupedCounts.map((g) => [g.status, g._count._all]));
  const totalQueued = countByStatus.QUEUED || 0;
  const totalPublishing = countByStatus.PUBLISHING || 0;
  const totalHeld = countByStatus.HELD || 0;
  const totalFailed = countByStatus.FAILED || 0;
  const totalPublished = countByStatus.PUBLISHED || 0;
  const totalCancelled = countByStatus.CANCELLED || 0;
  return {
    ...summary,
    dueRemaining,
    totalQueued,
    totalPublishing,
    totalHeld,
    totalFailed,
    totalPublished,
    totalCancelled,
    // Z169: Authoritative non-cancelled active count
    activeTotal: totalQueued + totalPublishing + totalHeld + totalFailed,
    nonCancelledTotal: totalQueued + totalPublishing + totalHeld + totalFailed + totalPublished,
  };
}
