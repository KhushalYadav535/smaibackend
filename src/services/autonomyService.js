import { prisma } from '../config/db.js';
import { createNotification, recordAudit } from './auditService.js';
import { resolveApprovalNotifications } from './approvalService.js';
import { enqueuePublishJob } from './publisherService.js';
import { evaluateQualityGate, extractAssetQaWarnings, isGroundingWarning } from './qualityGateService.js';

const LADDER = ['L1_ASSIST', 'L2_AUTO_APPROVE', 'L3_AUTO_PUBLISH', 'L4_FULL_LOOP'];
const PROMOTION_COOLDOWN_MS = 24 * 60 * 60 * 1000; // Z80: 24h cooldown after any manual or automated level change

function levenshteinRatio(a = '', b = '') {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (s1 === s2) return 0;
  const maxLen = Math.max(s1.length, s2.length);
  if (maxLen === 0) return 0;
  // Bounded token-level approximation for long copy
  const w1 = s1.toLowerCase().split(/\s+/).filter(Boolean);
  const w2 = s2.toLowerCase().split(/\s+/).filter(Boolean);
  const set1 = new Set(w1);
  const set2 = new Set(w2);
  let shared = 0;
  for (const w of set1) if (set2.has(w)) shared += 1;
  return Number((1 - shared / Math.max(set1.size, set2.size, 1)).toFixed(3));
}

export async function setBrandAutonomyLevel({
  tenantId,
  brandId,
  autonomyLevel,
  manualOverride = undefined,
  unpinAutoPromote = false,
  maxPostsPerDay = undefined,
  maxProactivePerDay = undefined,
  prohibitedClaims = undefined,
  proactiveEnabled = undefined,
  proactiveMinConfidence = undefined,
  userId = null,
  reason = 'Manual autonomy level update',
  correlationId = null,
}) {
  const brand = await prisma.brand.findFirst({ where: { id: brandId, tenantId } });
  if (!brand) return null;

  // Z80: Manual level changes (and especially demotions) pin autonomyOverride=true by default
  // so auto-promotion can never override a human demotion unless explicitly unpinned.
  const levelChanged = Boolean(autonomyLevel && autonomyLevel !== brand.autonomyLevel);
  const isManualDemotion =
    levelChanged && LADDER.indexOf(autonomyLevel) < LADDER.indexOf(brand.autonomyLevel);
  const resolvedOverride = isManualDemotion
    ? true
    : levelChanged && !unpinAutoPromote
      ? manualOverride === undefined
        ? true
        : Boolean(manualOverride || true)
      : manualOverride !== undefined
        ? Boolean(manualOverride)
        : unpinAutoPromote
          ? false
          : brand.autonomyOverride;

  const updated = await prisma.brand.update({
    where: { id: brand.id },
    data: {
      ...(autonomyLevel ? { autonomyLevel, autonomyOverride: resolvedOverride, autonomyUpdatedAt: new Date() } : {}),
      ...(autonomyLevel === undefined && manualOverride !== undefined ? { autonomyOverride: Boolean(manualOverride) } : {}),
      ...(maxPostsPerDay !== undefined ? { maxPostsPerDay: Math.max(1, Math.min(20, Number(maxPostsPerDay))) } : {}),
      ...(maxProactivePerDay !== undefined ? { maxProactivePerDay: Math.max(0, Math.min(20, Number(maxProactivePerDay))) } : {}),
      ...(Array.isArray(prohibitedClaims) ? { prohibitedClaims } : {}),
      ...(typeof proactiveEnabled === 'boolean' ? { proactiveEnabled } : {}),
      ...(proactiveMinConfidence !== undefined ? { proactiveMinConfidence: Math.max(0.3, Math.min(0.99, Number(proactiveMinConfidence))) } : {}),
    },
  });

  if (autonomyLevel && autonomyLevel !== brand.autonomyLevel) {
    await prisma.autonomyEvaluation.create({
      data: {
        tenantId,
        brandId: brand.id,
        fromLevel: brand.autonomyLevel,
        toLevel: autonomyLevel,
        action: 'MANUAL_OVERRIDE',
        qaPassRate: 0,
        avgEditDistance: 0,
        complaintRate: 0,
        windowDays: 30,
        reason,
        triggeredById: userId,
      },
    });
    // Z80: Emit visible notification on manual autonomy promotion/demotion too
    const manualDir =
      LADDER.indexOf(autonomyLevel) < LADDER.indexOf(brand.autonomyLevel) ? 'demoted' : 'promoted';
    await createNotification({
      tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      type: 'PROACTIVE_REMINDER',
      title: `Autonomy manually ${manualDir}: ${brand.name}`,
      message: `${brand.autonomyLevel} → ${autonomyLevel}${updated.autonomyOverride ? ' (pinned)' : ''}. ${reason}`,
      linkPath: '/automation',
      dedupeKey: `autonomy_manual::${brand.id}::${autonomyLevel}::${new Date().toISOString().slice(0, 16)}`,
      metadata: { fromLevel: brand.autonomyLevel, toLevel: autonomyLevel, action: 'MANUAL_OVERRIDE', pinned: updated.autonomyOverride },
    }).catch((err) => {
      console.error('Failed to emit manual autonomy notification:', err?.message);
    });
  }

  await recordAudit({
    tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: userId,
    action: 'BRAND_AUTONOMY_UPDATED',
    objectType: 'BRAND',
    objectId: brand.id,
    details: { fromLevel: brand.autonomyLevel, toLevel: updated.autonomyLevel, manualOverride, maxPostsPerDay: updated.maxPostsPerDay },
    correlationId,
  });

  return updated;
}

export async function toggleBrandKillSwitch({ tenantId, brandId, active, reason = '', userId = null, correlationId = null }) {
  const brand = await prisma.brand.findFirst({ where: { id: brandId, tenantId } });
  if (!brand) return null;
  const updated = await prisma.brand.update({
    where: { id: brand.id },
    data: { killSwitchActive: Boolean(active), killSwitchReason: active ? reason || 'Paused by operator' : null },
  });
  await recordAudit({
    tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: userId,
    action: active ? 'BRAND_KILL_SWITCH_ON' : 'BRAND_KILL_SWITCH_OFF',
    objectType: 'BRAND',
    objectId: brand.id,
    details: { reason: updated.killSwitchReason },
    correlationId,
  });
  return updated;
}

export async function toggleTenantKillSwitch({ tenantId, active, reason = '', userId = null, correlationId = null }) {
  const updated = await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      killSwitchActive: Boolean(active),
      killSwitchReason: active ? reason || 'Paused globally by owner' : null,
      killSwitchAt: active ? new Date() : null,
    },
  });
  await recordAudit({
    tenantId,
    actorId: userId,
    action: active ? 'TENANT_KILL_SWITCH_ON' : 'TENANT_KILL_SWITCH_OFF',
    objectType: 'TENANT',
    objectId: tenantId,
    details: { reason: updated.killSwitchReason },
    correlationId,
  });
  return updated;
}

/**
 * Evaluates measured rolling-window quality (QA pass rate, edit distance, complaint rate)
 * to recommend or apply autonomy ladder promotion/demotion (§6).
 */
export async function evaluateBrandAutonomyLadder({ tenantId, brandId, windowDays = 30, applyChange = true, allowPromote = true, correlationId = null }) {
  const [tenantRec, brand] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { killSwitchActive: true, killSwitchReason: true } }),
    prisma.brand.findFirst({ where: { id: brandId, tenantId } }),
  ]);
  if (!brand) return null;
  if (tenantRec?.killSwitchActive || brand.killSwitchActive) {
    const reason = tenantRec?.killSwitchActive
      ? `Held at ${brand.autonomyLevel} — workspace emergency kill switch is active (${tenantRec.killSwitchReason || 'Paused globally'}).`
      : `Held at ${brand.autonomyLevel} — brand emergency kill switch is active (${brand.killSwitchReason || 'Paused'}).`;
    const evaluation = await prisma.autonomyEvaluation.create({
      data: {
        tenantId,
        brandId,
        windowDays,
        fromLevel: brand.autonomyLevel,
        toLevel: brand.autonomyLevel,
        action: 'HOLD',
        reason,
        qaPassRate: 0,
        avgEditDistance: 0,
        complaintRate: 0,
      },
    });
    return { evaluation, applied: false, haltedByKillSwitch: true, level: brand.autonomyLevel };
  }

  const since = new Date(Date.now() - windowDays * 24 * 3600 * 1000);
  const [qaChecks, contentItems, interactions, underperformingProposals] = await Promise.all([
    prisma.qualityGateCheck.findMany({
      where: { tenantId, brandId, createdAt: { gte: since } },
      select: { passed: true },
    }),
    prisma.contentItem.findMany({
      where: { tenantId, brandId, createdAt: { gte: since } },
      include: { versions: { orderBy: { version: 'asc' } } },
      take: 40,
    }),
    prisma.socialInteraction.findMany({
      where: { tenantId, brandId, createdAt: { gte: since } },
      select: { sentiment: true },
    }),
    prisma.proactiveProposal.count({
      where: { tenantId, brandId, status: 'UNDERPERFORMING', updatedAt: { gte: since } },
    }),
  ]);

  const qaPassRate =
    qaChecks.length > 0 ? Number((qaChecks.filter((c) => c.passed).length / qaChecks.length).toFixed(3)) : 0;

  let editSum = 0;
  let editSamples = 0;
  for (const item of contentItems) {
    if (item.versions.length >= 2) {
      editSum += levenshteinRatio(item.versions[0].coreCopy, item.versions[item.versions.length - 1].coreCopy);
      editSamples += 1;
    }
  }
  const avgEditDistance = editSamples > 0 ? Number((editSum / editSamples).toFixed(3)) : 0;

  const complaintRate =
    interactions.length > 0
      ? Number(
          (
            interactions.filter((i) => ['NEGATIVE', 'URGENT'].includes(i.sentiment)).length /
            interactions.length
          ).toFixed(3)
        )
      : 0;

  const idx = Math.max(0, LADDER.indexOf(brand.autonomyLevel));
  let toLevel = brand.autonomyLevel;
  let action = 'HOLD';
  let reason = 'Quality metrics within current autonomy band (need >= 5 QA checks and low complaints to promote).';

  const shouldDemote =
    (qaChecks.length >= 3 && qaPassRate < 0.75) ||
    complaintRate > 0.2 ||
    underperformingProposals >= 2;
  const canPromote =
    qaChecks.length >= 5 &&
    qaPassRate >= 0.92 &&
    avgEditDistance <= 0.25 &&
    complaintRate <= 0.05 &&
    underperformingProposals === 0;

  const cooldownActive =
    Boolean(brand.autonomyUpdatedAt) &&
    Date.now() - new Date(brand.autonomyUpdatedAt).getTime() < PROMOTION_COOLDOWN_MS;

  if (shouldDemote && idx > 0) {
    toLevel = LADDER[idx - 1];
    action = 'DEMOTE';
    reason = `Demoted due to quality/complaint threshold breach (QA pass=${qaPassRate}, complaint=${complaintRate}, underperforming proactive=${underperformingProposals}).`;
  } else if (canPromote && idx < LADDER.length - 1) {
    if (brand.autonomyOverride) {
      action = 'HOLD';
      reason = `Held at ${brand.autonomyLevel} because level is pinned by human override (unpin explicitly to re-enable auto-promotion).`;
    } else if (!allowPromote) {
      action = 'HOLD';
      reason = `Held at ${brand.autonomyLevel} — background checks never auto-promote without explicit operator opt-in.`;
    } else if (cooldownActive) {
      action = 'HOLD';
      reason = `Held at ${brand.autonomyLevel} during 24h cooldown after recent autonomy change.`;
    } else {
      toLevel = LADDER[idx + 1];
      action = 'PROMOTE';
      reason = `Promoted on measured rolling ${windowDays}d quality (QA pass=${qaPassRate}, avg edit distance=${avgEditDistance}, complaint=${complaintRate}).`;
    }
  }

  // Z173: Dedupe consecutive identical HOLD evaluation entries within 24h so repeated scheduled checks do not spam identical rows.
  let evalRecord = null;
  if (action === 'HOLD') {
    const latestEval = await prisma.autonomyEvaluation.findFirst({
      where: { tenantId, brandId },
      orderBy: { createdAt: 'desc' },
    });
    const isDuplicateHold =
      latestEval &&
      latestEval.action === 'HOLD' &&
      latestEval.fromLevel === brand.autonomyLevel &&
      latestEval.toLevel === toLevel &&
      latestEval.reason === reason &&
      Number(latestEval.qaPassRate) === Number(qaPassRate) &&
      Number(latestEval.complaintRate) === Number(complaintRate) &&
      Date.now() - new Date(latestEval.createdAt).getTime() < 24 * 60 * 60 * 1000;
    if (isDuplicateHold) {
      evalRecord = latestEval;
    }
  }
  if (!evalRecord) {
    evalRecord = await prisma.autonomyEvaluation.create({
      data: {
        tenantId,
        brandId,
        fromLevel: brand.autonomyLevel,
        toLevel,
        action,
        qaPassRate,
        avgEditDistance,
        complaintRate,
        windowDays,
        reason,
      },
    });
  }

  if (applyChange && action !== 'HOLD' && toLevel !== brand.autonomyLevel && (!brand.autonomyOverride || action === 'DEMOTE')) {
    await prisma.brand.update({
      where: { id: brand.id },
      data: { autonomyLevel: toLevel, autonomyUpdatedAt: new Date() },
    });
    await createNotification({
      tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      type: 'PROACTIVE_REMINDER',
      title: `Autonomy ${action === 'PROMOTE' ? 'auto-promoted' : 'auto-demoted'}: ${brand.name}`,
      message: `${brand.autonomyLevel} → ${toLevel}. ${reason}`,
      linkPath: '/automation',
      dedupeKey: `autonomy_change::${brand.id}::${action}::${toLevel}::${new Date().toISOString().slice(0, 10)}`,
      metadata: { fromLevel: brand.autonomyLevel, toLevel, action },
    }).catch((err) => {
      console.error('Failed to emit auto autonomy notification:', err?.message);
    });
    await recordAudit({
      tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      actorType: 'SYSTEM',
      action: action === 'PROMOTE' ? 'AUTONOMY_AUTO_PROMOTED' : 'AUTONOMY_AUTO_DEMOTED',
      objectType: 'BRAND',
      objectId: brand.id,
      details: { fromLevel: brand.autonomyLevel, toLevel, qaPassRate, avgEditDistance, complaintRate },
      correlationId,
    });
  }

  return { evaluation: evalRecord, brandLevel: toLevel, metrics: { qaPassRate, avgEditDistance, complaintRate, qaSamples: qaChecks.length } };
}

/**
 * Generates an exception-based Daily Digest for L3+ brands (and morning briefing) (§6 / §10).
 */
export async function generateDailyDigest({ tenantId, brandId = null, now = new Date() }) {
  const digestDate = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - 24 * 3600 * 1000);

  const brandFilter = brandId ? { brandId } : {};
  const [publishedCount, heldJobs, failedJobs, escalatedInteractions, pendingProposals, expiringAccounts] =
    await Promise.all([
      prisma.publishJob.count({ where: { tenantId, ...brandFilter, status: 'PUBLISHED', publishedAt: { gte: since } } }),
      prisma.publishJob.findMany({ where: { tenantId, ...brandFilter, status: 'HELD' }, take: 10, select: { id: true, platform: true, holdReason: true } }),
      prisma.publishJob.findMany({ where: { tenantId, ...brandFilter, status: 'FAILED' }, take: 10, select: { id: true, platform: true, lastError: true } }),
      prisma.socialInteraction.findMany({
        where: { tenantId, ...brandFilter, status: 'DRAFTED', sentiment: { in: ['NEGATIVE', 'URGENT'] } },
        take: 10,
        select: { id: true, platform: true, authorName: true, sentiment: true, escalationReason: true },
      }),
      prisma.proactiveProposal.count({ where: { tenantId, ...brandFilter, status: 'PROPOSED' } }),
      prisma.socialAccount.findMany({
        where: {
          tenantId,
          ...brandFilter,
          status: 'CONNECTED',
          tokenExpiresAt: { lte: new Date(now.getTime() + 7 * 24 * 3600 * 1000) },
        },
        select: { id: true, platform: true, displayName: true, tokenExpiresAt: true },
      }),
    ]);

  const exceptions = [
    ...failedJobs.map((j) => ({ kind: 'PUBLISH_FAILED', severity: 'HIGH', title: `${j.platform} publish failed`, detail: j.lastError })),
    ...heldJobs.map((j) => ({ kind: 'PUBLISH_HELD', severity: 'MEDIUM', title: `${j.platform} post held by guardrail`, detail: j.holdReason })),
    ...escalatedInteractions.map((i) => ({ kind: 'INTERACTION_ESCALATED', severity: i.sentiment === 'URGENT' ? 'HIGH' : 'MEDIUM', title: `${i.platform} ${i.sentiment} message from ${i.authorName}`, detail: i.escalationReason || 'Human review required' })),
    ...expiringAccounts.map((a) => ({ kind: 'TOKEN_EXPIRING', severity: 'HIGH', title: `${a.platform} token expiring soon`, detail: `${a.displayName} expires ${a.tokenExpiresAt?.toISOString().slice(0, 10)}` })),
  ];

  const stats = {
    publishedLast24h: publishedCount,
    heldJobs: heldJobs.length,
    failedJobs: failedJobs.length,
    escalatedInteractions: escalatedInteractions.length,
    pendingProposals,
    expiringTokens: expiringAccounts.length,
  };

  const summary =
    exceptions.length === 0
      ? `All quiet: ${publishedCount} post(s) published in the last 24h, 0 failed/held items, and ${pendingProposals} proactive proposal(s) awaiting review.`
      : `${exceptions.length} exception(s) need attention (${failedJobs.length} failed, ${heldJobs.length} held, ${escalatedInteractions.length} escalated reply/replies, ${expiringAccounts.length} expiring token(s)); ${publishedCount} post(s) published automatically in the last 24h.`;

  const existing = await prisma.dailyDigest.findFirst({
    where: { tenantId, brandId: brandId || null, digestDate },
  });
  const digest = existing
    ? await prisma.dailyDigest.update({
        where: { id: existing.id },
        data: { summary, exceptions, stats },
      })
    : await prisma.dailyDigest.create({
        data: { tenantId, brandId: brandId || null, digestDate, summary, exceptions, stats },
      });

  if (brandId) {
    await prisma.brand.update({ where: { id: brandId }, data: { lastDigestAt: now } }).catch(() => {});
  }
  return digest;
}

/**
 * Checks if a newly submitted CONTENT approval can be auto-approved (L2+) and queued for auto-publish (L3+) (§6).
 */
export async function maybeAutoApproveContentAtAutonomy({
  tenantId,
  brandId,
  contentItemId,
  contentVersion,
  approvalId = null,
  userId = null,
  correlationId = null,
}) {
  const [tenant, brand, item] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: tenantId } }),
    prisma.brand.findUnique({ where: { id: brandId } }),
    prisma.contentItem.findUnique({
      where: { id: contentItemId },
      include: { versions: { where: { version: contentVersion }, take: 1 }, assets: true },
    }),
  ]);
  if (!tenant || !brand || !item || tenant.killSwitchActive || brand.killSwitchActive) {
    return { autoApproved: false };
  }
  if (brand.autonomyLevel === 'L1_ASSIST') {
    return { autoApproved: false };
  }

  const ver = item.versions[0];
  if (!ver) return { autoApproved: false };
  const qa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId: item.businessId,
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: ver.version,
    payload: { topic: item.topic, coreCopy: ver.coreCopy, cta: ver.cta || '', platformVariants: ver.platformVariants || [] },
  });
  if (!qa.passed) {
    return { autoApproved: false, routedToHumanReview: true, reason: 'QA gate blocked auto-approval.' };
  }
  // Z96 / Z187: Never L2/L3 auto-approve content carrying grounding, testimonial, UGC, social-proof, prohibited-claim, or AI visual QA warnings
  const assetWarnings = extractAssetQaWarnings(item.assets || []);
  const groundingWarnings = [...(qa.warnings || []).filter(isGroundingWarning), ...assetWarnings];
  if (groundingWarnings.length > 0) {
    await recordAudit({
      tenantId,
      businessId: item.businessId,
      brandId,
      actorType: 'SYSTEM',
      action: assetWarnings.length > 0 ? 'CONTENT_AUTO_APPROVE_HELD_FOR_VISUAL_QA' : 'CONTENT_AUTO_APPROVE_HELD_FOR_GROUNDING',
      objectType: 'CONTENT',
      objectId: item.id,
      objectVersion: ver.version,
      details: { autonomyLevel: brand.autonomyLevel, warnings: groundingWarnings },
      correlationId,
    });
    return {
      autoApproved: false,
      routedToHumanReview: true,
      reason: `Routed to human review — grounding warning(s): ${groundingWarnings.join('; ')}`,
    };
  }

  await prisma.$transaction([
    prisma.contentItem.update({ where: { id: item.id }, data: { status: 'APPROVED' } }),
    prisma.contentVersion.update({ where: { id: ver.id }, data: { status: 'APPROVED', qualityGateStatus: 'PASSED' } }),
    // Z93: Withdraw/supersede any stale PENDING approvals for older versions of this content item
    prisma.approval.updateMany({
      where: {
        tenantId,
        objectType: 'CONTENT',
        objectId: item.id,
        status: 'PENDING',
        objectVersion: { lt: ver.version },
      },
      data: { status: 'WITHDRAWN', policy: `SUPERSEDED_BY_V${ver.version}` },
    }),
    ...(approvalId
      ? [
          prisma.approval.updateMany({
            where: { id: approvalId, tenantId, status: 'PENDING' },
            data: {
              status: 'APPROVED',
              policy: `AUTO_APPROVED_${brand.autonomyLevel}`,
            },
          }),
          ...(userId
            ? [
                prisma.approvalDecision.create({
                  data: {
                    tenantId,
                    approvalId,
                    decidedById: userId,
                    decision: 'APPROVED',
                    comments: `Auto-approved under brand autonomy level ${brand.autonomyLevel} after QA gate pass.`,
                  },
                }),
              ]
            : []),
        ]
      : []),
  ]);

  const queuedJobs = [];
  if (['L3_AUTO_PUBLISH', 'L4_FULL_LOOP'].includes(brand.autonomyLevel)) {
    for (const p of item.platforms || []) {
      const q = await enqueuePublishJob({
        tenantId,
        contentItemId: item.id,
        contentVersion: ver.version,
        platform: p,
        publishAt: item.scheduledFor || new Date(),
        userId,
        correlationId,
      }).catch(() => null);
      if (q?.job) queuedJobs.push(q.job);
    }
  }

  if (approvalId) {
    await resolveApprovalNotifications({
      tenantId,
      brandId,
      approvalIds: [approvalId],
      title: `Content: ${item.topic}`,
    }).catch(() => {});
  }

  await recordAudit({
    tenantId,
    businessId: item.businessId,
    brandId,
    actorType: 'SYSTEM',
    action: 'CONTENT_AUTO_APPROVED_BY_AUTONOMY',
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: ver.version,
    details: { autonomyLevel: brand.autonomyLevel, queuedPublishJobs: queuedJobs.length },
    correlationId,
  });

  return { autoApproved: true, autonomyLevel: brand.autonomyLevel, queuedJobs };
}
