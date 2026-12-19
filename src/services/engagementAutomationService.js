import crypto from 'crypto';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { createNotification, recordAudit } from './auditService.js';
import { generateDraftForInteraction } from './responseService.js';
import { getDecryptedAccountCredentials } from './tokenVaultService.js';
import { getPlatformAdapter } from './platformAdapters.js';
import { computeDerivedMetrics } from './performanceService.js';

const SENSITIVE_ESCALATION_RE =
  /\b(?:complaint|lawsuit|legal|attorney|lawyer|sue|scam|fraud|refund|chargeback|medical|doctor|injury|allergy|poison|hospital|financial|bank|tax|crisis|boycott|police|report\s+you|worst\s+company|broken|defective)\b/i;

/**
 * Verifies Meta X-Hub-Signature-256 HMAC against raw webhook payload (§7).
 */
export function verifyMetaWebhookSignature(rawBodyBuffer, signatureHeader) {
  if (!env.meta.appSecret) return { valid: false, reason: 'META_APP_SECRET is not configured.' };
  const sig = String(signatureHeader || '').trim();
  if (!sig.startsWith('sha256=')) return { valid: false, reason: 'Missing sha256= signature prefix.' };
  const expected = `sha256=${crypto.createHmac('sha256', env.meta.appSecret).update(rawBodyBuffer).digest('hex')}`;
  if (expected.length !== sig.length) return { valid: false, reason: 'Signature length mismatch.' };
  const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  return ok ? { valid: true } : { valid: false, reason: 'HMAC signature mismatch.' };
}

export function classifyEscalationNeed({ messageText, sentiment }) {
  const hit = String(messageText || '').match(SENSITIVE_ESCALATION_RE);
  if (hit) {
    return {
      escalate: true,
      reason: `Sensitive/high-risk keyword detected ("${hit[0]}") — requires human review before sending reply.`,
    };
  }
  if (sentiment === 'URGENT' || sentiment === 'NEGATIVE') {
    return {
      escalate: true,
      reason: `Interaction sentiment is ${sentiment} — auto-reply suppressed for human review.`,
    };
  }
  return { escalate: false, reason: null };
}

/**
 * Drafts, escalates sensitive items, or auto-replies routine inquiries at L3+ when kill switch is OFF (§7).
 */
export async function processInteractionAutomation({ tenantId, interactionId, correlationId = null }) {
  const interaction = await prisma.socialInteraction.findFirst({
    where: { id: interactionId, tenantId },
    include: { brand: true, tenant: true },
  });
  if (!interaction) return null;

  // Step 1: Ensure draft reply & classification exist (grounded in Brain facts)
  const drafted = await generateDraftForInteraction({
    tenantId,
    interactionId: interaction.id,
    correlationId,
  });

  const check = classifyEscalationNeed({
    messageText: drafted.messageText,
    sentiment: drafted.sentiment,
  });

  if (check.escalate) {
    const escalated = await prisma.socialInteraction.update({
      where: { id: drafted.id },
      data: { escalationReason: check.reason },
    });
    await createNotification({
      tenantId,
      businessId: interaction.businessId,
      brandId: interaction.brandId,
      type: 'PROACTIVE_REMINDER',
      title: `Escalated ${interaction.platform} interaction (${drafted.sentiment})`,
      message: `${interaction.authorName}: "${String(interaction.messageText).slice(0, 120)}" — ${check.reason}`,
      linkPath: '/responses',
      dedupeKey: `esc_int::${drafted.id}`,
      metadata: { interactionId: drafted.id, sentiment: drafted.sentiment },
    });
    await recordAudit({
      tenantId,
      businessId: interaction.businessId,
      brandId: interaction.brandId,
      actorType: 'SYSTEM',
      action: 'INTERACTION_ESCALATED',
      objectType: 'SOCIAL_INTERACTION',
      objectId: drafted.id,
      details: { reason: check.reason, sentiment: drafted.sentiment },
      correlationId,
    });
    return { interaction: escalated, autoReplied: false, escalated: true, reason: check.reason };
  }

  // Step 2: Check autonomy level + kill switches for routine auto-reply
  const canAutoReply =
    ['L3_AUTO_PUBLISH', 'L4_FULL_LOOP'].includes(interaction.brand?.autonomyLevel) &&
    !interaction.tenant?.killSwitchActive &&
    !interaction.brand?.killSwitchActive &&
    Boolean(interaction.socialAccountId && interaction.externalInteractionId) &&
    !drafted.autoReplied &&
    drafted.draftConfidence === 'HIGH';

  if (!canAutoReply) {
    return { interaction: drafted, autoReplied: false, escalated: false, reason: 'Draft prepared (manual review required at current autonomy/confidence/channel state).' };
  }

  const creds = await getDecryptedAccountCredentials(interaction.socialAccountId, tenantId);
  if (!creds?.accessToken || creds.account.status !== 'CONNECTED') {
    return { interaction: drafted, autoReplied: false, escalated: false, reason: 'Social account token unavailable/disconnected.' };
  }

  const adapter = getPlatformAdapter(interaction.platform);
  const replyRes = await adapter.replyToInteraction({
    account: creds.account,
    accessToken: creds.accessToken,
    externalInteractionId: interaction.externalInteractionId,
    message: drafted.draftReply,
  });

  if (!replyRes.ok) {
    await prisma.socialInteraction.update({
      where: { id: drafted.id },
      data: { escalationReason: `Auto-reply degraded (${replyRes.errorCode}): ${replyRes.humanMessage}` },
    });
    return { interaction: drafted, autoReplied: false, escalated: true, degraded: true, reason: replyRes.humanMessage };
  }

  const sent = await prisma.socialInteraction.update({
    where: { id: drafted.id },
    data: {
      autoReplied: true,
      repliedAt: new Date(),
      externalReplyId: replyRes.externalReplyId || null,
      status: 'REVIEWED',
    },
  });
  await recordAudit({
    tenantId,
    businessId: interaction.businessId,
    brandId: interaction.brandId,
    actorType: 'SYSTEM',
    action: 'INTERACTION_AUTO_REPLIED',
    objectType: 'SOCIAL_INTERACTION',
    objectId: sent.id,
    details: { externalReplyId: sent.externalReplyId, platform: sent.platform },
    correlationId,
  });
  return { interaction: sent, autoReplied: true, escalated: false };
}

/**
 * Handles verified Meta webhook events for Page/Instagram comments & messages (§7).
 */
export async function handleMetaWebhookPayload({ payload, correlationId = null }) {
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  let ingested = 0;
  let processed = 0;

  for (const entry of entries) {
    const extAccountId = String(entry.id || '');
    if (!extAccountId) continue;
    const account = await prisma.socialAccount.findFirst({
      where: { externalAccountId: extAccountId, status: 'CONNECTED' },
    });
    if (!account) continue;

    for (const change of entry.changes || []) {
      const v = change.value || {};
      const messageText = String(v.message || v.text || '').trim();
      const commentId = v.comment_id || v.id;
      if (!messageText || !commentId) continue;
      const extIntId = `${payload.object === 'instagram' ? 'ig' : 'fb'}:${commentId}`;
      const existing = await prisma.socialInteraction.findUnique({ where: { externalInteractionId: extIntId } });
      if (existing) continue;

      const created = await prisma.socialInteraction.create({
        data: {
          tenantId: account.tenantId,
          businessId: account.businessId,
          brandId: account.brandId,
          socialAccountId: account.id,
          platform: account.platform,
          interactionType: 'COMMENT',
          authorName: v.from?.name || v.from?.username || 'Social User',
          authorHandle: v.from?.id ? `${account.platform.toLowerCase()}:${v.from.id}` : null,
          messageText,
          externalInteractionId: extIntId,
          externalPostId: v.post_id || v.media?.id || null,
          status: 'NEW',
        },
      });
      ingested += 1;
      await processInteractionAutomation({ tenantId: account.tenantId, interactionId: created.id, correlationId });
      processed += 1;
    }
  }
  return { ingested, processed };
}

/**
 * Polls connected accounts for new comments/engagement and runs automation (§7).
 */
export async function pollConnectedEngagement({ tenantId = null, brandId = null, correlationId = null } = {}) {
  const accounts = await prisma.socialAccount.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(brandId ? { brandId } : {}),
      status: 'CONNECTED',
    },
    take: 30,
  });

  const results = [];
  for (const acc of accounts) {
    const creds = await getDecryptedAccountCredentials(acc.id, acc.tenantId);
    if (!creds?.accessToken) {
      results.push({ accountId: acc.id, platform: acc.platform, ok: false, degraded: true, reason: 'No access token stored.' });
      continue;
    }
    const adapter = getPlatformAdapter(acc.platform);
    const poll = await adapter.fetchEngagement({ account: creds.account, accessToken: creds.accessToken });
    if (!poll.ok) {
      results.push({ accountId: acc.id, platform: acc.platform, ok: false, degraded: true, errorCode: poll.errorCode, reason: poll.humanMessage });
      continue;
    }

    let createdCount = 0;
    let autoRepliedCount = 0;
    let escalatedCount = 0;
    for (const item of poll.items || []) {
      const exists = await prisma.socialInteraction.findUnique({ where: { externalInteractionId: item.externalInteractionId } });
      if (exists) continue;
      const row = await prisma.socialInteraction.create({
        data: {
          tenantId: acc.tenantId,
          businessId: acc.businessId,
          brandId: acc.brandId,
          socialAccountId: acc.id,
          platform: acc.platform,
          interactionType: item.interactionType || 'COMMENT',
          authorName: item.authorName,
          authorHandle: item.authorHandle || null,
          messageText: item.messageText,
          externalInteractionId: item.externalInteractionId,
          externalPostId: item.externalPostId || null,
          receivedAt: item.receivedAt || new Date(),
          status: 'NEW',
        },
      });
      createdCount += 1;
      const outcome = await processInteractionAutomation({ tenantId: acc.tenantId, interactionId: row.id, correlationId });
      if (outcome?.autoReplied) autoRepliedCount += 1;
      if (outcome?.escalated) escalatedCount += 1;
    }
    results.push({ accountId: acc.id, platform: acc.platform, ok: true, createdCount, autoRepliedCount, escalatedCount });
  }
  return { checkedAccounts: accounts.length, results };
}

/**
 * Pulls post-level Insights from connected platform APIs, stores against externalPostId,
 * and records real outcome LearningSignals for the Learning Engine (§7).
 */
export async function syncConnectedMetrics({ tenantId = null, brandId = null, now = new Date(), correlationId = null } = {}) {
  const publishedJobs = await prisma.publishJob.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(brandId ? { brandId } : {}),
      status: 'PUBLISHED',
      externalPostId: { not: null },
      socialAccountId: { not: null },
    },
    orderBy: { publishedAt: 'desc' },
    take: 30,
  });

  let synced = 0;
  let degraded = 0;
  const details = [];

  for (const job of publishedJobs) {
    const creds = await getDecryptedAccountCredentials(job.socialAccountId, job.tenantId);
    if (!creds?.accessToken) {
      degraded += 1;
      details.push({ publishJobId: job.id, platform: job.platform, ok: false, reason: 'Token unavailable.' });
      continue;
    }
    const adapter = getPlatformAdapter(job.platform);
    const res = await adapter.fetchMetrics({
      account: creds.account,
      accessToken: creds.accessToken,
      externalPostId: job.externalPostId,
    });
    if (!res.ok) {
      degraded += 1;
      details.push({ publishJobId: job.id, platform: job.platform, ok: false, errorCode: res.errorCode, reason: res.humanMessage });
      continue;
    }

    const mImport = await prisma.metricImport.create({
      data: {
        tenantId: job.tenantId,
        businessId: job.businessId,
        brandId: job.brandId,
        sourceType: 'CONNECTED_API',
        filename: `api_sync_${job.platform.toLowerCase()}_${job.externalPostId}`,
        periodStart: job.publishedAt || now,
        periodEnd: now,
        rowCount: 1,
      },
    });
    const derived = computeDerivedMetrics(res.metrics || {});
    await prisma.performanceMetric.create({
      data: {
        tenantId: job.tenantId,
        businessId: job.businessId,
        brandId: job.brandId,
        importId: mImport.id,
        platform: job.platform,
        contentItemId: job.contentItemId,
        externalPostId: job.externalPostId,
        source: 'CONNECTED_API',
        label: job.payloadSnapshot?.topic || `${job.platform} Post`,
        periodStart: job.publishedAt || now,
        periodEnd: now,
        impressions: res.metrics?.impressions ?? null,
        reach: res.metrics?.reach ?? null,
        engagements: res.metrics?.engagements ?? null,
        reactions: res.metrics?.reactions ?? null,
        comments: res.metrics?.comments ?? null,
        shares: res.metrics?.shares ?? null,
        clicks: res.metrics?.clicks ?? null,
        ...derived,
        rawMetrics: { ...res.metrics, _hasExplicitDateRange: true },
      },
    });

    // Feed real post outcomes straight into Learning Engine
    await prisma.learningSignal.create({
      data: {
        tenantId: job.tenantId,
        businessId: job.businessId,
        brandId: job.brandId,
        signalType: 'REAL_POST_OUTCOME',
        sourceId: job.contentItemId,
        skillCode: 'social_post_generation',
        payload: {
          platform: job.platform,
          externalPostId: job.externalPostId,
          metrics: res.metrics,
          derived,
        },
      },
    });

    synced += 1;
    details.push({ publishJobId: job.id, platform: job.platform, ok: true, externalPostId: job.externalPostId, metrics: res.metrics });
  }

  if (synced > 0) {
    await recordAudit({
      tenantId: tenantId || publishedJobs[0]?.tenantId,
      brandId: brandId || null,
      actorType: 'SYSTEM',
      action: 'CONNECTED_METRICS_SYNCED',
      objectType: 'METRIC_IMPORT',
      details: { synced, degraded },
      correlationId,
    });
  }

  return { checkedPosts: publishedJobs.length, synced, degraded, details };
}
