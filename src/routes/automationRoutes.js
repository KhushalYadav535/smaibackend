import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope } from '../middleware/scope.js';
import {
  refreshSocialAccountToken,
  runProactiveTokenRefreshJob,
  sanitizeSocialAccount,
} from '../services/tokenVaultService.js';
import { listSupportedAdapters } from '../services/platformAdapters.js';
import { enqueuePublishJob, processPublishQueue } from '../services/publisherService.js';
import {
  evaluateBrandAutonomyLadder,
  generateDailyDigest,
  setBrandAutonomyLevel,
  toggleBrandKillSwitch,
  toggleTenantKillSwitch,
} from '../services/autonomyService.js';
import {
  handleMetaWebhookPayload,
  pollConnectedEngagement,
  syncConnectedMetrics,
  verifyMetaWebhookSignature,
} from '../services/engagementAutomationService.js';
import {
  executeProactiveProposal,
  runProactiveSensingForBrand,
} from '../services/proactiveService.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';

const router = Router();

// ============================================================
// PUBLIC META WEBHOOKS (§7) — signature verified via META_APP_SECRET
// ============================================================
router.get('/webhooks/meta', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && env.meta.webhookVerifyToken && token === env.meta.webhookVerifyToken) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Webhook verify token mismatch.' } });
});

router.post('/webhooks/meta', async (req, res) => {
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const check = verifyMetaWebhookSignature(rawBody, req.headers['x-hub-signature-256']);
  if (!check.valid) {
    return res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: check.reason } });
  }
  const result = await handleMetaWebhookPayload({ payload: req.body || {}, correlationId: req.correlationId });
  res.json({ ok: true, ...result });
});

router.use(authenticate);

// ============================================================
// TOKEN VAULT & PLATFORM ADAPTERS (§2 & §4)
// ============================================================
router.get('/platform-adapters', (_req, res) => {
  res.json({ adapters: listSupportedAdapters() });
});

router.get('/brands/:brandId/social-accounts/health', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const accounts = await prisma.socialAccount.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    orderBy: { updatedAt: 'desc' },
  });
  res.json({
    accounts: accounts.map(sanitizeSocialAccount),
    adapters: listSupportedAdapters(),
  });
});

router.post('/social-accounts/:accountId/refresh', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.socialAccount.findFirst({
    where: { id: req.params.accountId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Social account not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  const result = await refreshSocialAccountToken({
    accountId: existing.id,
    tenantId: req.auth.tenantId,
    correlationId: req.correlationId,
  });
  // Z69: Return labelled degraded payload as 200 so UI renders the exact humanMessage instead of raw "Request failed (400)"
  res.status(result.errorCode === 'NOT_FOUND' ? 404 : 200).json(result);
});

router.post('/brands/:brandId/social-accounts/refresh-all', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const summary = await runProactiveTokenRefreshJob({
    tenantId: req.auth.tenantId,
    correlationId: req.correlationId,
  });
  const accounts = await prisma.socialAccount.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    orderBy: { updatedAt: 'desc' },
  });
  res.json({ summary, accounts: accounts.map(sanitizeSocialAccount) });
});

// ============================================================
// PUBLISHER QUEUE (§3)
// ============================================================
router.get('/brands/:brandId/publish-queue', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const parsedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
  const effectiveLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 50;
  const parsedOffset = Number.parseInt(String(req.query.offset ?? ''), 10);
  const effectiveOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
  const whereClause = { tenantId: req.auth.tenantId, brandId: brand.id };

  const [jobs, totalJobs, grouped] = await Promise.all([
    prisma.publishJob.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      take: effectiveLimit,
      skip: effectiveOffset,
    }),
    prisma.publishJob.count({ where: whereClause }),
    prisma.publishJob.groupBy({
      by: ['status'],
      where: whereClause,
      _count: { _all: true },
    }),
  ]);
  const countMap = Object.fromEntries(grouped.map((g) => [g.status, g._count._all]));
  const queued = countMap.QUEUED || 0;
  const publishing = countMap.PUBLISHING || 0;
  const held = countMap.HELD || 0;
  const failed = countMap.FAILED || 0;
  const published = countMap.PUBLISHED || 0;
  const cancelled = countMap.CANCELLED || 0;
  res.json({
    jobs,
    counts: {
      queued,
      publishing,
      held,
      failed,
      published,
      cancelled,
      activeTotal: queued + publishing + held + failed,
      nonCancelledTotal: queued + publishing + held + failed + published,
    },
    meta: {
      total: totalJobs,
      limit: effectiveLimit,
      offset: effectiveOffset,
      hasMore: effectiveOffset + jobs.length < totalJobs,
    },
  });
});

router.post('/publish-queue', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const input = z
    .object({
      contentItemId: z.string().uuid(),
      contentVersion: z.number().int().positive().optional(),
      platform: z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X']),
      socialAccountId: z.string().uuid().optional(),
      publishAt: z.string().optional(),
      idempotencyKey: z.string().max(160).optional(),
    })
    .parse(req.body || {});
  const item = await prisma.contentItem.findFirst({
    where: { id: input.contentItemId, tenantId: req.auth.tenantId },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId, req.auth.role);
  const result = await enqueuePublishJob({
    tenantId: req.auth.tenantId,
    ...input,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.status(result.created ? 201 : 200).json(result);
});

router.post('/publish-queue/:jobId/retry', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.publishJob.findFirst({
    where: { id: req.params.jobId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Publish job not found.');
  const brand = await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  const tenant = await prisma.tenant.findUnique({
    where: { id: req.auth.tenantId },
    select: { killSwitchActive: true, killSwitchReason: true },
  });
  // Z87: Honest Retry-while-held behavior when emergency kill switch is active
  if (tenant?.killSwitchActive || brand?.killSwitchActive) {
    const holdMsg = tenant?.killSwitchActive
      ? `Tenant-wide kill switch is active (${tenant.killSwitchReason || 'Paused globally'}) — job remains HELD.`
      : `Brand kill switch is active (${brand.killSwitchReason || 'Paused'}) — job remains HELD.`;
    const heldJob = await prisma.publishJob.update({
      where: { id: existing.id },
      data: { status: 'HELD', holdReason: holdMsg },
    });
    return res.json({ job: heldJob, heldByKillSwitch: true, message: holdMsg });
  }
  const job = await prisma.publishJob.update({
    where: { id: existing.id },
    data: { status: 'QUEUED', holdReason: null, nextRetryAt: null, publishAt: new Date() },
  });
  res.json({ job, heldByKillSwitch: false, message: `Re-queued ${job.platform} publish job.` });
});

router.post('/publish-queue/:jobId/cancel', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.publishJob.findFirst({
    where: { id: req.params.jobId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Publish job not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  const job = await prisma.publishJob.update({
    where: { id: existing.id },
    data: { status: 'CANCELLED', holdReason: 'Cancelled by operator.' },
  });
  res.json({ job });
});

router.post('/publish-queue/process-now', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brandId = typeof req.body?.brandId === 'string' && req.body.brandId.trim() ? req.body.brandId.trim() : null;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, brandId, req.auth.userId, req.auth.role);
  }
  const summary = await processPublishQueue({
    tenantId: req.auth.tenantId,
    brandId,
    correlationId: req.correlationId,
  });
  res.json({ summary });
});

// ============================================================
// AUTONOMY LADDER, KILL SWITCH & DAILY DIGEST (§6)
// ============================================================
router.get('/brands/:brandId/autonomy', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const [tenant, fullBrand, evaluations] = await Promise.all([
    prisma.tenant.findUnique({
      where: { id: req.auth.tenantId },
      select: { killSwitchActive: true, killSwitchReason: true, killSwitchAt: true, digestEnabled: true },
    }),
    prisma.brand.findUnique({
      where: { id: brand.id },
      select: {
        id: true,
        name: true,
        autonomyLevel: true,
        autonomyOverride: true,
        autonomyUpdatedAt: true,
        killSwitchActive: true,
        killSwitchReason: true,
        maxPostsPerDay: true,
        maxProactivePerDay: true,
        prohibitedClaims: true,
        proactiveEnabled: true,
        proactiveMinConfidence: true,
        lastDigestAt: true,
      },
    }),
    prisma.autonomyEvaluation.findMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
  ]);
  res.json({ tenant, brand: fullBrand, evaluations });
});

router.patch('/brands/:brandId/autonomy', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const input = z
    .object({
      autonomyLevel: z.enum(['L1_ASSIST', 'L2_AUTO_APPROVE', 'L3_AUTO_PUBLISH', 'L4_FULL_LOOP']).optional(),
      manualOverride: z.boolean().optional(),
      unpinAutoPromote: z.boolean().optional(),
      maxPostsPerDay: z.number().int().min(1).max(20).optional(),
      maxProactivePerDay: z.number().int().min(0).max(20).optional(),
      prohibitedClaims: z.array(z.string()).optional(),
      proactiveEnabled: z.boolean().optional(),
      proactiveMinConfidence: z.number().min(0.3).max(0.99).optional(),
      reason: z.string().optional(),
    })
    .parse(req.body || {});
  const updated = await setBrandAutonomyLevel({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    ...input,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json({ brand: updated });
});

router.post('/brands/:brandId/autonomy/evaluate', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const result = await evaluateBrandAutonomyLadder({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    applyChange: req.body?.applyChange ?? true,
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.post('/brands/:brandId/kill-switch', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const input = z.object({ active: z.boolean(), reason: z.string().optional() }).parse(req.body || {});
  // Z181: Preserve operator-entered halt reason verbatim (trimmed) across brand record and held queue jobs.
  const cleanReason = String(input.reason || '').trim();
  const effectiveReason = input.active ? cleanReason || 'Paused by operator' : cleanReason || 'Resumed';
  const updated = await toggleBrandKillSwitch({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    active: input.active,
    reason: effectiveReason,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  // Z87 / Z150: Immediately transition QUEUED jobs to HELD on halt, and un-hold kill-switch HELD jobs back to QUEUED on resume
  // (only when tenant kill switch is not active; jobs held for QA/other reasons remain HELD).
  let heldCount = 0;
  let unheldCount = 0;
  let stillHeldCount = 0;
  const holdReasonMsg = `Held by emergency brand kill switch: ${effectiveReason}`;
  if (input.active) {
    const held = await prisma.publishJob.updateMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id, status: 'QUEUED' },
      data: { status: 'HELD', holdReason: holdReasonMsg },
    });
    heldCount = held.count;
  } else {
    const tenantRec = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId }, select: { killSwitchActive: true } });
    if (!tenantRec?.killSwitchActive) {
      const unheld = await prisma.publishJob.updateMany({
        where: {
          tenantId: req.auth.tenantId,
          brandId: brand.id,
          status: 'HELD',
          holdReason: { startsWith: 'Held by emergency brand kill switch' },
        },
        data: { status: 'QUEUED', holdReason: null },
      });
      unheldCount = unheld.count;
    }
    stillHeldCount = await prisma.publishJob.count({
      where: { tenantId: req.auth.tenantId, brandId: brand.id, status: 'HELD' },
    });
  }
  res.json({ brand: updated, reason: updated?.killSwitchReason || effectiveReason, holdReason: input.active ? holdReasonMsg : null, heldCount, unheldCount, stillHeldCount });
});

router.post('/tenant/kill-switch', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const input = z.object({ active: z.boolean(), reason: z.string().optional() }).parse(req.body || {});
  const cleanReason = String(input.reason || '').trim();
  const effectiveReason = input.active ? cleanReason || 'Paused globally by owner' : cleanReason || 'Resumed';
  const tenant = await toggleTenantKillSwitch({
    tenantId: req.auth.tenantId,
    active: input.active,
    reason: effectiveReason,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  let heldCount = 0;
  let unheldCount = 0;
  let stillHeldCount = 0;
  const holdReasonMsg = `Held by tenant-wide emergency kill switch: ${effectiveReason}`;
  if (input.active) {
    const held = await prisma.publishJob.updateMany({
      where: { tenantId: req.auth.tenantId, status: 'QUEUED' },
      data: { status: 'HELD', holdReason: holdReasonMsg },
    });
    heldCount = held.count;
  } else {
    const activeBrandIds = (
      await prisma.brand.findMany({
        where: { tenantId: req.auth.tenantId, killSwitchActive: false },
        select: { id: true },
      })
    ).map((b) => b.id);
    if (activeBrandIds.length > 0) {
      const unheld = await prisma.publishJob.updateMany({
        where: {
          tenantId: req.auth.tenantId,
          brandId: { in: activeBrandIds },
          status: 'HELD',
          holdReason: { startsWith: 'Held by tenant-wide emergency kill switch' },
        },
        data: { status: 'QUEUED', holdReason: null },
      });
      unheldCount = unheld.count;
    }
    stillHeldCount = await prisma.publishJob.count({
      where: { tenantId: req.auth.tenantId, status: 'HELD' },
    });
  }
  res.json({ tenant, reason: tenant?.killSwitchReason || effectiveReason, holdReason: input.active ? holdReasonMsg : null, heldCount, unheldCount, stillHeldCount });
});

router.get('/brands/:brandId/daily-digest', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const [digests, livePendingProposals] = await Promise.all([
    prisma.dailyDigest.findMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id },
      orderBy: { digestDate: 'desc' },
      take: 14,
    }),
    prisma.proactiveProposal.count({
      where: { tenantId: req.auth.tenantId, brandId: brand.id, status: 'PROPOSED' },
    }),
  ]);
  // Z105: Overlay live pendingProposals count onto the latest digest so digest counts never lag behind active proposals
  const syncedDigests = digests.map((d, idx) => {
    if (idx !== 0) return d;
    const stats = { ...(d.stats && typeof d.stats === 'object' ? d.stats : {}), pendingProposals: livePendingProposals };
    const updatedSummary =
      typeof d.summary === 'string'
        ? d.summary.replace(/\d+\s+proactive\s+proposal\(s\)\s+awaiting\s+review/i, `${livePendingProposals} proactive proposal(s) awaiting review`)
        : d.summary;
    return { ...d, stats, summary: updatedSummary };
  });
  res.json({ digests: syncedDigests, livePendingProposals });
});

router.post('/brands/:brandId/daily-digest/generate', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const digest = await generateDailyDigest({ tenantId: req.auth.tenantId, brandId: brand.id });
  res.status(201).json({ digest });
});

// ============================================================
// ENGAGEMENT POLL & CONNECTED METRICS SYNC (§7)
// ============================================================
router.post('/brands/:brandId/engagement/poll', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const result = await pollConnectedEngagement({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.post('/brands/:brandId/metrics/sync', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const result = await syncConnectedMetrics({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    correlationId: req.correlationId,
  });
  res.json(result);
});

// ============================================================
// PROACTIVE SENSING & OPPORTUNITY LAYER (§10)
// ============================================================
router.get('/brands/:brandId/proactive', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const parsedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
  const effectiveLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 30;
  const parsedOffset = Number.parseInt(String(req.query.offset ?? ''), 10);
  const effectiveOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
  const whereClause = { tenantId: req.auth.tenantId, brandId: brand.id };

  const [signals, proposals, signalsTotal, proposalsTotal] = await Promise.all([
    prisma.proactiveSignal.findMany({
      where: whereClause,
      orderBy: { detectedAt: 'desc' },
      take: effectiveLimit,
      skip: effectiveOffset,
    }),
    prisma.proactiveProposal.findMany({
      where: whereClause,
      include: { signal: true },
      orderBy: { createdAt: 'desc' },
      take: effectiveLimit,
      skip: effectiveOffset,
    }),
    prisma.proactiveSignal.count({ where: whereClause }),
    prisma.proactiveProposal.count({ where: whereClause }),
  ]);
  res.json({
    signals,
    proposals,
    meta: {
      signalsTotal,
      proposalsTotal,
      limit: effectiveLimit,
      offset: effectiveOffset,
      hasMoreSignals: effectiveOffset + signals.length < signalsTotal,
      hasMoreProposals: effectiveOffset + proposals.length < proposalsTotal,
    },
  });
});

router.post('/brands/:brandId/proactive/sense', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const result = await runProactiveSensingForBrand({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    correlationId: req.correlationId,
  });
  const digest = await generateDailyDigest({ tenantId: req.auth.tenantId, brandId: brand.id }).catch(() => null);
  res.json({ ...result, digest });
});

router.post('/proactive/proposals/:proposalId/approve', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existing = await prisma.proactiveProposal.findFirst({
    where: { id: req.params.proposalId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Proactive proposal not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  const result = await executeProactiveProposal({
    tenantId: req.auth.tenantId,
    proposalId: existing.id,
    userId: req.auth.userId,
    autoMode: false,
    correlationId: req.correlationId,
  });
  const digest = await generateDailyDigest({ tenantId: req.auth.tenantId, brandId: existing.brandId }).catch(() => null);
  const pendingProposalsCount = await prisma.proactiveProposal.count({
    where: { tenantId: req.auth.tenantId, brandId: existing.brandId, status: 'PROPOSED' },
  });
  res.json({
    ...result,
    signalStatus: result.executed ? 'EXECUTED' : undefined,
    pendingProposalsCount,
    digest,
  });
});

router.post('/proactive/proposals/:proposalId/dismiss', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existing = await prisma.proactiveProposal.findFirst({
    where: { id: req.params.proposalId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Proactive proposal not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  // Z178: Never allow a stray/late dismiss call to flip an already EXECUTED/APPROVED proposal to DISMISSED.
  if (['APPROVED', 'EXECUTED', 'AUTO_EXECUTED'].includes(existing.status)) {
    throw new ConflictError(`Cannot dismiss proposal because it was already executed (status: ${existing.status}).`);
  }
  const proposal =
    existing.status === 'DISMISSED'
      ? existing
      : await prisma.proactiveProposal.update({
          where: { id: existing.id },
          data: { status: 'DISMISSED', decidedById: req.auth.userId, decidedAt: new Date() },
        });
  await prisma.proactiveSignal.update({ where: { id: existing.signalId }, data: { status: 'DISMISSED' } });
  const digest = await generateDailyDigest({ tenantId: req.auth.tenantId, brandId: existing.brandId }).catch(() => null);
  const pendingProposalsCount = await prisma.proactiveProposal.count({
    where: { tenantId: req.auth.tenantId, brandId: existing.brandId, status: 'PROPOSED' },
  });
  res.json({ proposal, signalStatus: 'DISMISSED', pendingProposalsCount, digest });
});

export default router;
