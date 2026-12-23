import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope } from '../middleware/scope.js';
import {
  approveContentBatchForPlan,
  createContentPlanWithAI,
  createContentRecord,
  generatePlatformVariantsWithAI,
  recordPostedContent,
  submitContentForApproval,
  submitContentPlanForApproval,
  updateContentPlanRecord,
  updateContentRecord,
} from '../services/contentService.js';
import {
  attachExistingAssetToContent,
  completeStagedUpload,
  createSignedUploadSession,
  generateBrandVisualCardAsset,
  readAssetFile,
  saveUploadedCreativeAsset,
  serializeAsset,
  stageUploadBuffer,
} from '../services/assetService.js';
import { verifyAssetSignature } from '../utils/crypto.js';
import { extractAssetQaWarnings } from '../services/qualityGateService.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Signed, expiring URL download handler (no Bearer header required; HMAC-verified)
export async function serveSignedAssetFile(req, res) {
  const { tenant, expires, sig } = req.query;
  if (!verifyAssetSignature(req.params.assetId, String(tenant || ''), expires, String(sig || ''))) {
    throw new ForbiddenError('Signed asset URL is invalid or has expired.');
  }
  const { asset, buffer } = await readAssetFile({
    assetId: req.params.assetId,
    tenantId: String(tenant),
  });
  res.setHeader('Content-Type', asset.mimeType);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(buffer);
}

// Signed, expiring two-step upload staging handler (no Bearer header required; HMAC-verified)
export async function stageSignedAssetUpload(req, res) {
  const { tenant, brand, filename, expires, sig } = req.query;
  const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
  if (!buffer.length) {
    throw new ValidationError('Empty upload body.');
  }
  const staged = await stageUploadBuffer({
    uploadId: req.params.uploadId,
    tenantId: String(tenant || ''),
    brandId: String(brand || ''),
    filename: String(filename || 'asset.png'),
    expires,
    sig: String(sig || ''),
    buffer,
  });
  res.json({ ...staged, staged: true });
}

router.use(authenticate);

// ============================================================
// CONTENT PLANS & CONTENT STUDIO ROUTES
// ============================================================

router.get('/brands/:brandId/content-plans', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const contentPlans = await prisma.contentPlan.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    include: {
      slots: { orderBy: { slotIndex: 'asc' } },
      campaign: { select: { id: true, name: true, status: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  // Z136: Reconcile plan status with exact-version Approval records so APPROVED/PENDING plans never show stale DRAFT + Submit.
  if (contentPlans.length > 0) {
    const planApprovals = await prisma.approval.findMany({
      where: {
        tenantId: req.auth.tenantId,
        brandId: brand.id,
        objectType: 'CONTENT_PLAN',
        objectId: { in: contentPlans.map((p) => p.id) },
      },
      orderBy: { updatedAt: 'desc' },
      select: { objectId: true, objectVersion: true, status: true },
    });
    for (const plan of contentPlans) {
      const exactApps = planApprovals.filter(
        (a) => a.objectId === plan.id && a.objectVersion === plan.version
      );
      const hasApproved = exactApps.some((a) => a.status === 'APPROVED');
      const hasPending = exactApps.some((a) => a.status === 'PENDING');
      if (hasApproved && plan.status !== 'APPROVED') {
        plan.status = 'APPROVED';
        await prisma.$transaction([
          prisma.contentPlan.update({ where: { id: plan.id }, data: { status: 'APPROVED' } }),
          prisma.contentPlanSlot.updateMany({ where: { contentPlanId: plan.id, tenantId: req.auth.tenantId }, data: { status: 'APPROVED' } }),
        ]).catch(() => {});
      } else if (hasPending && plan.status === 'DRAFT') {
        plan.status = 'IN_REVIEW';
        await prisma.contentPlan.update({ where: { id: plan.id }, data: { status: 'IN_REVIEW' } }).catch(() => {});
      }
    }
  }

  res.json({ contentPlans });
});

router.post('/brands/:brandId/content-plans', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      objective: z.string().min(3),
      campaignId: z.string().uuid().nullable().optional(),
      platforms: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).optional(),
      cadencePerWeek: z.number().int().min(1).max(21).optional(),
      horizonWeeks: z.number().int().min(1).max(8).optional(),
      submitForApproval: z.boolean().optional(),
    })
    .parse(req.body);

  const resolvedPlatforms = input.platforms?.length
    ? input.platforms
    : Array.isArray(brand.preferredChannels) && brand.preferredChannels.length
      ? brand.preferredChannels
      : ['LINKEDIN', 'INSTAGRAM'];

  const contentPlan = await createContentPlanWithAI({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    campaignId: input.campaignId || null,
    objective: input.objective,
    platforms: resolvedPlatforms,
    cadencePerWeek: input.cadencePerWeek || 3,
    horizonWeeks: input.horizonWeeks,
    submitForApproval: Boolean(input.submitForApproval),
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(201).json({ contentPlan });
});

router.patch('/content-plans/:planId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.contentPlan.findFirst({
    where: { id: req.params.planId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Content plan not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);
  const contentPlan = await updateContentPlanRecord({
    tenantId: req.auth.tenantId,
    contentPlanId: existing.id,
    updates: req.body || {},
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json({ contentPlan });
});

router.post('/content-plans/:planId/submit', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.contentPlan.findFirst({
    where: { id: req.params.planId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Content plan not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);
  const result = await submitContentPlanForApproval({
    tenantId: req.auth.tenantId,
    contentPlanId: existing.id,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.delete('/content-plans/:planId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.contentPlan.findFirst({
    where: { id: req.params.planId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Content plan not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);
  await prisma.approval.updateMany({
    where: { tenantId: req.auth.tenantId, objectType: 'CONTENT_PLAN', objectId: existing.id, status: 'PENDING' },
    data: { status: 'WITHDRAWN' },
  });
  await prisma.contentPlan.delete({ where: { id: existing.id } });
  res.json({ deleted: true });
});

router.get('/brands/:brandId/content', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const items = await prisma.contentItem.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: { where: { erasedAt: null }, include: { variants: true } },
      campaign: { select: { id: true, name: true } },
      contentPlan: { select: { id: true, title: true } },
      slot: true,
      postRecords: { orderBy: { postedAt: 'desc' } },
    },
    orderBy: { updatedAt: 'desc' },
  });

  const serialized = items.map((item) => ({
    ...item,
    assets: item.assets.map(serializeAsset),
  }));

  res.json({ contentItems: serialized });
});

router.post('/brands/:brandId/content/approve-batch', requireRole('OWNER', 'ADMIN', 'APPROVER'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      contentPlanId: z.string().uuid().nullable().optional(),
      contentIds: z.array(z.string().uuid()).optional(),
      comments: z.string().optional(),
      advanceChain: z.boolean().optional(),
    })
    .parse(req.body || {});
  const result = await approveContentBatchForPlan({
    tenantId: req.auth.tenantId,
    brandId: brand.id,
    contentPlanId: input.contentPlanId || null,
    contentIds: input.contentIds || [],
    userId: req.auth.userId,
    userRole: req.auth.role,
    comments: input.comments || 'Batch approved for manual export.',
    advanceChain: Boolean(input.advanceChain),
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.post('/content/:contentId/record-posted', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existing = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const input = z
    .object({
      platform: z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X']).default('LINKEDIN'),
      postedAt: z.string().nullable().optional(),
      postUrl: z.string().nullable().optional(),
      externalRef: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
    })
    .parse(req.body || {});

  const postRecord = await recordPostedContent({
    tenantId: req.auth.tenantId,
    contentId: existing.id,
    platform: input.platform,
    postedAt: input.postedAt || null,
    postUrl: input.postUrl || null,
    externalRef: input.externalRef || null,
    notes: input.notes || null,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(201).json({ postRecord });
});

router.post('/brands/:brandId/content', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      generateWithAi: z.boolean().optional(),
      generateVisualCard: z.boolean().optional(),
      campaignId: z.string().uuid().nullable().optional(),
      contentPlanId: z.string().uuid().nullable().optional(),
      slotId: z.string().uuid().nullable().optional(),
      contentType: z
        .enum(['TEXT_POST', 'SINGLE_IMAGE', 'CAROUSEL', 'SHORT_VIDEO_SCRIPT', 'CAPTION_VARIANTS'])
        .default('SINGLE_IMAGE'),
      topic: z.string().min(2),
      objective: z.string().optional(),
      targetAudience: z.string().optional(),
      platforms: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).min(1),
      scheduledFor: z.string().nullable().optional(),
      coreCopy: z.string().optional(),
      cta: z.string().optional(),
      hashtags: z.array(z.string()).optional(),
      creativeBrief: z.string().optional(),
      platformVariants: z.array(z.any()).optional(),
      submitForApproval: z.boolean().optional(),
    })
    .parse(req.body);

  const selectedPlatforms = Array.from(new Set(input.platforms));
  let versionPayload;
  if (input.generateWithAi) {
    versionPayload = await generatePlatformVariantsWithAI({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      topic: input.topic,
      objective: input.objective || input.topic,
      contentType: input.contentType,
      platforms: selectedPlatforms,
      coreCopyDraft: input.coreCopy || '',
    });
  } else {
    // Z58 / Z138: Manual Create Post (AI copy off) honors objective & CTA in coreCopy (Z58),
    // while keeping platformVariants[].copy free of duplicate CTA so v.cta is the single CTA source on tiles & exports (Z138).
    const variantBaseBody = String(input.coreCopy || '').trim()
      ? String(input.coreCopy).trim()
      : [
          input.topic,
          input.objective && input.objective.trim().toLowerCase() !== input.topic.trim().toLowerCase()
            ? input.objective.trim()
            : null,
        ]
          .filter(Boolean)
          .join(' — ');
    const manualBody = String(input.coreCopy || '').trim()
      ? String(input.coreCopy).trim()
      : [variantBaseBody, input.cta ? input.cta.trim() : null].filter(Boolean).join(' — ');
    versionPayload = {
      coreCopy: manualBody,
      cta: input.cta || '',
      hashtags: input.hashtags || [],
      creativeBrief: input.creativeBrief || '',
      platformVariants:
        input.platformVariants ||
        selectedPlatforms.map((p) => ({
          platform: p,
          copy: variantBaseBody,
          cta: input.cta || '',
          hashtags: input.hashtags || [],
          formatTip: '',
        })),
      rationale: String(input.coreCopy || '').trim()
        ? 'Created manually in Content Studio.'
        : 'Built from supplied Topic / Objective / CTA brief fields (AI copy disabled) — review and customize before publishing.',
    };
  }

  const item = await createContentRecord({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    campaignId: input.campaignId || null,
    contentPlanId: input.contentPlanId || null,
    slotId: input.slotId || null,
    contentType: input.contentType,
    topic: input.topic,
    objective: input.objective || input.topic,
    targetAudience: input.targetAudience || null,
    platforms: selectedPlatforms,
    scheduledFor: input.scheduledFor || null,
    userId: req.auth.userId,
    versionPayload,
    submitForApproval: Boolean(input.submitForApproval),
    correlationId: req.correlationId,
  });

  let visualCardError = null;
  if (input.generateVisualCard) {
    try {
      await generateBrandVisualCardAsset({
        tenantId: req.auth.tenantId,
        businessId: brand.businessId,
        brandId: brand.id,
        contentItemId: item.id,
        headline: input.topic,
        subtext: versionPayload.cta || brand.positioning || '',
        userId: req.auth.userId,
        correlationId: req.correlationId,
      });
    } catch (err) {
      // Z90: Do not crash a committed ContentItem creation with 500 if visual-card generation fails/times out
      visualCardError = err?.message || 'Visual concept card generation failed.';
      console.error('generateBrandVisualCardAsset failed after content create:', visualCardError);
    }
  }

  let fresh = null;
  try {
    fresh = await prisma.contentItem.findUnique({
      where: { id: item.id },
      include: {
        versions: { orderBy: { version: 'desc' } },
        assets: { include: { variants: true } },
        campaign: { select: { id: true, name: true } },
      },
    });
  } catch (err) {
    console.error('Content post-create refresh failed:', err?.message);
    fresh = item;
  }

  const safeAssets = Array.isArray(fresh?.assets) ? fresh.assets.map(serializeAsset) : [];
  res.status(201).json({
    contentItem: { ...(fresh || item), assets: safeAssets },
    autonomy: item._autonomy || { autoApproved: false },
    ...(visualCardError ? { visualCardError } : {}),
  });
});

router.get('/content/:contentId', async (req, res) => {
  const item = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: { include: { variants: true } },
      campaign: { select: { id: true, name: true } },
    },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId);
  res.json({ contentItem: { ...item, assets: item.assets.map(serializeAsset) } });
});

router.patch('/content/:contentId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const { topic, objective, platforms, campaignId, scheduledFor, expectedVersion, ...versionPayload } = req.body;
  const updated = await updateContentRecord({
    tenantId: req.auth.tenantId,
    contentId: req.params.contentId,
    updates: { topic, objective, platforms, campaignId, scheduledFor },
    versionPayload,
    userId: req.auth.userId,
    expectedVersion,
    correlationId: req.correlationId,
  });

  res.json({ contentItem: { ...updated, assets: updated.assets.map(serializeAsset) } });
});

router.post('/content/:contentId/assets', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const item = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId);

  const input = z
    .object({
      assetId: z.string().uuid(),
    })
    .parse(req.body);

  const attachedAsset = await attachExistingAssetToContent({
    tenantId: req.auth.tenantId,
    assetId: input.assetId,
    contentItemId: item.id,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  const refreshed = await prisma.contentItem.findUnique({
    where: { id: item.id },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: { include: { variants: true } },
      campaign: { select: { id: true, name: true } },
    },
  });

  res.status(201).json({
    asset: attachedAsset,
    contentItem: { ...refreshed, assets: refreshed.assets.map(serializeAsset) },
  });
});

router.post('/content/:contentId/generate-variants', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const item = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId);

  const previousVersion = item.versions[0];
  const platforms = req.body.platforms?.length ? req.body.platforms : item.platforms;
  const existingCoreCopy = req.body.coreCopy || previousVersion?.coreCopy || '';
  const existingCta = req.body.cta !== undefined ? String(req.body.cta) : String(previousVersion?.cta || '');
  const previousVariants = previousVersion?.platformVariants || [];
  const generated = await generatePlatformVariantsWithAI({
    tenantId: req.auth.tenantId,
    businessId: item.businessId,
    brandId: item.brandId,
    topic: item.topic,
    objective: item.objective,
    contentType: item.contentType,
    platforms,
    coreCopyDraft: existingCoreCopy,
    coreHashtagsOverride: Array.isArray(previousVersion?.hashtags) ? previousVersion.hashtags : null,
    ctaOverride: existingCta.trim() ? existingCta.trim() : null,
    previousCta: String(previousVersion?.cta || ''),
    previousVariants,
    regenerateVariation: true,
  });

  const updated = await updateContentRecord({
    tenantId: req.auth.tenantId,
    contentId: item.id,
    updates: { platforms },
    versionPayload: {
      ...generated,
      coreCopy: generated.coreCopy || existingCoreCopy,
    },
    forceNewVersion: true, // Z91: Regenerate Variants always creates a new version, never overwrites in place
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.json({ contentItem: { ...updated, assets: updated.assets.map(serializeAsset) } });
});

router.post('/content/:contentId/assets', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const item = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId);

  const input = z
    .object({
      assetId: z.string().uuid(),
    })
    .parse(req.body);

  const attachedAsset = await attachExistingAssetToContent({
    tenantId: req.auth.tenantId,
    assetId: input.assetId,
    contentItemId: item.id,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  const refreshed = await prisma.contentItem.findUnique({
    where: { id: item.id },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: { include: { variants: true } },
      campaign: { select: { id: true, name: true } },
    },
  });

  res.status(201).json({
    asset: attachedAsset,
    contentItem: { ...refreshed, assets: refreshed.assets.map(serializeAsset) },
  });
});

router.delete('/content/:contentId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  await prisma.$transaction([
    prisma.approval.updateMany({
      where: { tenantId: req.auth.tenantId, objectType: 'CONTENT', objectId: existing.id, status: 'PENDING' },
      data: { status: 'WITHDRAWN' },
    }),
    prisma.contentItem.delete({ where: { id: existing.id } }),
  ]);
  res.json({ deleted: true });
});

router.post('/content/:contentId/submit', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const item = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId);

  const result = await submitContentForApproval({
    tenantId: req.auth.tenantId,
    contentId: req.params.contentId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.get('/content/:contentId/export', async (req, res) => {
  const requestedVersion = req.query.version ? Number(req.query.version) : null;
  const item = await prisma.contentItem.findFirst({
    where: { id: req.params.contentId, tenantId: req.auth.tenantId },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: true,
      brand: { select: { id: true, name: true } },
    },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  await assertBrandScope(req.auth.tenantId, item.brandId, req.auth.userId);

  const targetVersion = requestedVersion
    ? item.versions.find((v) => v.version === requestedVersion)
    : item.versions.find((v) => v.version === item.currentVersion) ||
      item.versions.find((v) => ['APPROVED', 'READY'].includes(v.status)) ||
      item.versions[0];
  if (!targetVersion) {
    throw new NotFoundError('Requested content version not found.');
  }

  const isVersionReady = ['APPROVED', 'READY'].includes(targetVersion.status);
  const isItemReadyWithoutRequestedVer = !requestedVersion && ['APPROVED', 'READY'].includes(item.status);
  if (!isVersionReady && !isItemReadyWithoutRequestedVer) {
    throw new ValidationError('Only APPROVED or READY content versions can be exported as ready packages.');
  }

  // Z187: Hold export when attached AI visual carries QA warnings unless explicitly acknowledged.
  const assetWarnings = extractAssetQaWarnings(item.assets || []);
  const acknowledgeVisualWarnings = String(req.query.acknowledgeVisualWarnings || '').toLowerCase() === 'true';
  if (assetWarnings.length > 0 && !acknowledgeVisualWarnings) {
    throw new ValidationError(
      `Export held due to visual QA warning(s): ${assetWarnings.join(' | ')}. Replace the flagged asset or tick "Acknowledge AI visual QA warning(s)" in the Export dialog to proceed.`,
      assetWarnings
    );
  }

  res.json({
    exportPackage: {
      exportedAt: new Date().toISOString(),
      publishingStatus: 'READY_FOR_MANUAL_PUBLISHING_NOT_PUBLISHED',
      brand: item.brand.name,
      topic: item.topic,
      version: targetVersion.version,
      currentVersion: item.currentVersion,
      sourceVersionNote:
        targetVersion.version !== item.currentVersion
          ? `Exported approved v${targetVersion.version}; latest draft version in Studio is v${item.currentVersion}.`
          : null,
      platforms: item.platforms,
      coreCopy: targetVersion.coreCopy,
      platformVariants: (Array.isArray(targetVersion.platformVariants) ? targetVersion.platformVariants : []).map((v) => ({
        platform: v.platform,
        copy: v.copy,
        cta: v.cta !== undefined && v.cta !== null && String(v.cta).trim() ? v.cta : targetVersion.cta || '',
        hashtags: Array.isArray(v.hashtags)
          ? v.hashtags
          : Array.isArray(targetVersion.hashtags)
          ? targetVersion.hashtags
          : [],
        ...(v.formatTip ? { formatTip: v.formatTip } : {}),
      })),
      hashtags: targetVersion.hashtags,
      cta: targetVersion.cta,
      creativeBrief: targetVersion.creativeBrief,
      assets: item.assets.map((a) => {
        const serialized = serializeAsset(a);
        const reqHost = req.get('x-forwarded-host') || req.get('host') || '';
        const reqProto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
        let absoluteSignedUrl = serialized.publicUrl || serialized.signedUrl;
        if (
          absoluteSignedUrl &&
          /^http:\/\/localhost/i.test(absoluteSignedUrl) &&
          reqHost &&
          !/^localhost/i.test(reqHost)
        ) {
          absoluteSignedUrl = `${reqProto}://${reqHost}${serialized.signedUrl}`;
        }
        if (absoluteSignedUrl && !/^https?:\/\//i.test(absoluteSignedUrl) && reqHost) {
          absoluteSignedUrl = `${reqProto}://${reqHost}${absoluteSignedUrl.startsWith('/') ? '' : '/'}${absoluteSignedUrl}`;
        }
        return {
          id: a.id,
          filename: a.originalFilename,
          mimeType: a.mimeType,
          signedUrl: absoluteSignedUrl,
        };
      }),
    },
  });
});

// ============================================================
// CREATIVE ASSET ROUTES
// ============================================================

router.get('/brands/:brandId/assets', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const assets = await prisma.creativeAsset.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id, erasedAt: null },
    include: { variants: true },
    orderBy: { createdAt: 'desc' },
  });
  // Deduplicate linked/re-attached clones referencing the same canonical asset/checksum (S1)
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const seenChecksums = new Set();
  const deduped = [];
  // Prefer canonical rows (without linkedFromAssetId) first, keeping newest canonical per checksum
  const sortedCanonicalFirst = [...assets].sort((a, b) => {
    const aLinked = Boolean(a.aiMetadata?.linkedFromAssetId);
    const bLinked = Boolean(b.aiMetadata?.linkedFromAssetId);
    if (aLinked !== bLinked) return aLinked ? 1 : -1;
    return 0;
  });
  for (const a of sortedCanonicalFirst) {
    const linkedParentId = a.aiMetadata?.linkedFromAssetId;
    if (linkedParentId && assetById.has(linkedParentId)) continue;
    const dedupKey = a.checksum ? `${a.source}:${a.mimeType}:${a.checksum}` : a.id;
    if (seenChecksums.has(dedupKey)) continue;
    seenChecksums.add(dedupKey);
    deduped.push(a);
  }
  const dedupIds = new Set(deduped.map((a) => a.id));
  const ordered = assets.filter((a) => dedupIds.has(a.id));
  res.json({ assets: ordered.map(serializeAsset) });
});

router.post('/assets/upload-url', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      filename: z.string().min(1),
      mimeType: z.string().min(1),
      sizeBytes: z.number().int().positive(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const session = createSignedUploadSession({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
  });
  res.status(201).json(session);
});

router.post('/assets/complete-upload', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      uploadId: z.string().uuid(),
      brandId: z.string().uuid(),
      filename: z.string().min(1),
      mimeType: z.string().min(1),
      uploadToken: z.string().min(1),
      contentItemId: z.string().uuid().nullable().optional(),
      campaignId: z.string().uuid().nullable().optional(),
      origin: z.enum(['CLIENT_SUPPLIED', 'THIRD_PARTY_REFERENCE']).optional(),
      rightsNotes: z.string().optional(),
      runAiAnalysis: z.boolean().optional(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const asset = await completeStagedUpload({
    uploadId: input.uploadId,
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    filename: input.filename,
    mimeType: input.mimeType,
    uploadToken: input.uploadToken,
    contentItemId: input.contentItemId || null,
    campaignId: input.campaignId || null,
    origin: input.origin || 'CLIENT_SUPPLIED',
    rightsNotes: input.rightsNotes || '',
    runAiAnalysis: input.runAiAnalysis ?? true,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.status(asset._deduplicated ? 200 : 201).json({ asset, deduplicated: Boolean(asset._deduplicated) });
});

router.post(
  '/assets/upload',
  requireRole('OWNER', 'ADMIN', 'OPERATOR'),
  upload.single('file'),
  async (req, res) => {
    const { brandId, contentItemId, campaignId, origin, rightsNotes, runAiAnalysis } = req.body;
    if (!brandId) throw new ValidationError('brandId is required.');
    const brand = await assertBrandScope(req.auth.tenantId, brandId, req.auth.userId);

    const asset = await saveUploadedCreativeAsset({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      contentItemId: contentItemId || null,
      campaignId: campaignId || null,
      origin: origin === 'THIRD_PARTY_REFERENCE' ? 'THIRD_PARTY_REFERENCE' : 'CLIENT_SUPPLIED',
      file: req.file,
      rightsNotes: rightsNotes || '',
      runAiAnalysis: runAiAnalysis !== 'false',
      userId: req.auth.userId,
      correlationId: req.correlationId,
    });

    res.status(asset._deduplicated ? 200 : 201).json({ asset, deduplicated: Boolean(asset._deduplicated) });
  }
);

router.post('/assets/generate-concept', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      contentItemId: z.string().uuid().nullable().optional(),
      campaignId: z.string().uuid().nullable().optional(),
      headline: z.string().min(2),
      subtext: z.string().optional(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const asset = await generateBrandVisualCardAsset({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    contentItemId: input.contentItemId || null,
    campaignId: input.campaignId || null,
    headline: input.headline,
    subtext: input.subtext || '',
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(asset._deduplicated ? 200 : 201).json({ asset, deduplicated: Boolean(asset._deduplicated) });
});

router.post('/assets/:assetId/confirm-metadata', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const asset = await prisma.creativeAsset.findFirst({
    where: { id: req.params.assetId, tenantId: req.auth.tenantId },
  });
  if (!asset) throw new NotFoundError('Asset not found.');
  await assertBrandScope(req.auth.tenantId, asset.brandId, req.auth.userId);

  const updated = await prisma.creativeAsset.update({
    where: { id: asset.id },
    data: {
      aiMetadata: {
        ...(asset.aiMetadata || {}),
        ...req.body,
        confirmed: true,
        status: 'USER_CONFIRMED',
      },
    },
  });

  res.json({ asset: serializeAsset(updated) });
});

router.delete('/assets/:assetId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const asset = await prisma.creativeAsset.findFirst({
    where: { id: req.params.assetId, tenantId: req.auth.tenantId },
  });
  if (!asset) throw new NotFoundError('Asset not found.');
  await assertBrandScope(req.auth.tenantId, asset.brandId, req.auth.userId);
  const brandAssets = await prisma.creativeAsset.findMany({
    where: { tenantId: req.auth.tenantId, brandId: asset.brandId },
    select: { id: true, aiMetadata: true },
  });
  const idsToDelete = [
    asset.id,
    ...brandAssets
      .filter((a) => a.id !== asset.id && a.aiMetadata?.linkedFromAssetId === asset.id)
      .map((a) => a.id),
  ];
  await prisma.creativeAsset.deleteMany({
    where: { id: { in: idsToDelete }, tenantId: req.auth.tenantId },
  });
  res.json({ deleted: true });
});

export default router;
