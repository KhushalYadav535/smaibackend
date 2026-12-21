import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope } from '../middleware/scope.js';
import { confirmStrategyAssumptionAsFact, getBrandContextPackage } from '../services/brainService.js';
import { createAndStartWorkflow } from '../services/workflowEngine.js';
import {
  activateApprovedStrategy,
  createStrategyRecord,
  submitStrategyForApproval,
  updateStrategyRecord,
} from '../services/strategyService.js';
import {
  createCampaignRecord,
  submitCampaignForApproval,
  updateCampaignRecord,
} from '../services/campaignService.js';
import { checkProhibitedObjectiveClaims, detectGibberish, stripInternalMarkup } from '../services/qualityGateService.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);

// ============================================================
// MARKETING STRATEGY ROUTES
// ============================================================

router.get('/brands/:brandId/strategies', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const strategies = await prisma.marketingStrategy.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    include: { versions: { orderBy: { version: 'desc' } } },
    orderBy: { updatedAt: 'desc' },
  });
  res.json({ strategies });
});

router.post('/brands/:brandId/strategies', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      generateWithAi: z.boolean().optional(),
      objective: z.string().optional(),
      targetStrategyId: z.string().uuid().nullable().optional(),
      title: z.string().optional(),
      executiveSummary: z.string().optional(),
      positioning: z.string().optional(),
      valueProposition: z.string().optional(),
      objectives: z.array(z.string()).optional(),
      contentPillars: z.array(z.string()).optional(),
      submitForApproval: z.boolean().optional(),
    })
    .parse(req.body);

  if (input.generateWithAi) {
    // Z88: Validate strategy objective/title/summary synchronously BEFORE starting any agent workflow
    const objStr = String(input.objective || '').trim();
    if (objStr) {
      const objCheck = detectGibberish(objStr);
      if (objCheck.isGibberish) {
        throw new ValidationError(`Strategy objective failed quality check: ${objCheck.reason}`, [objCheck.reason]);
      }
      const badClaim = checkProhibitedObjectiveClaims(objStr);
      if (badClaim) {
        throw new ValidationError(
          `Strategy objective contains unsupported/prohibited claim ("${badClaim}"). Remove miracle, cure, weight-loss, or guaranteed-return claims.`
        );
      }
    }
    if (input.title) {
      const titleStr = String(input.title).trim();
      const titleCheck = detectGibberish(titleStr);
      if (titleCheck.isGibberish) {
        throw new ValidationError(`Strategy title failed quality check: ${titleCheck.reason}`, [titleCheck.reason]);
      }
      const titleClaim = checkProhibitedObjectiveClaims(titleStr);
      if (titleClaim) {
        throw new ValidationError(`Strategy title contains unsupported/prohibited claim ("${titleClaim}").`);
      }
    }
    if (input.executiveSummary) {
      const sumStr = stripInternalMarkup(String(input.executiveSummary));
      const sumCheck = detectGibberish(sumStr);
      if (sumCheck.isGibberish) {
        throw new ValidationError(`Strategy summary failed quality check: ${sumCheck.reason}`, [sumCheck.reason]);
      }
      const sumClaim = checkProhibitedObjectiveClaims(sumStr);
      if (sumClaim) {
        throw new ValidationError(`Strategy summary contains unsupported/prohibited claim ("${sumClaim}").`);
      }
    }
    const ctx = await getBrandContextPackage({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
    });
    const objective = input.objective || `Develop comprehensive marketing strategy for ${brand.name}`;
    const researchDomainLabel = ctx.business?.industry || brand.description || brand.name;
    const workflow = await createAndStartWorkflow({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      title: `Marketing Strategy: ${brand.name}`,
      objective,
      intent: 'STRATEGY',
      taskDefinitions: [
        {
          weight: 35,
          assignedCapability: 'research_agent',
          skillCode: 'market_research_synthesis',
          objective: `Research market and audience insights for ${researchDomainLabel}: ${objective}`,
          contextPackage: { ...ctx, researchCategory: 'MARKET_INDUSTRY' },
        },
        {
          weight: 65,
          assignedCapability: 'marketing_strategist',
          skillCode: 'positioning_and_messaging',
          objective,
          contextPackage: { ...ctx, targetStrategyId: input.targetStrategyId || null },
          dependencies: ['research_agent'],
        },
      ],
      userId: req.auth.userId,
      correlationId: req.correlationId,
    });

    return res.status(202).json({ workflow, message: 'Strategy generation workflow started.' });
  }

  const strategy = await createStrategyRecord({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    title: input.title || `${brand.name} Strategy Draft`,
    userId: req.auth.userId,
    versionPayload: {
      executiveSummary: input.executiveSummary || '',
      positioning: input.positioning || brand.positioning || '',
      valueProposition: input.valueProposition || '',
      objectives: input.objectives || [],
      contentPillars: input.contentPillars || [],
      rationale: 'Created manually by workspace operator.',
    },
    submitForApproval: Boolean(input.submitForApproval),
    correlationId: req.correlationId,
  });

  res.status(201).json({ strategy });
});

router.patch('/strategies/:strategyId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.marketingStrategy.findFirst({
    where: { id: req.params.strategyId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Marketing strategy not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const { title, expectedVersion, ...versionPayload } = req.body;
  const strategy = await updateStrategyRecord({
    tenantId: req.auth.tenantId,
    strategyId: req.params.strategyId,
    title,
    versionPayload,
    userId: req.auth.userId,
    expectedVersion,
    correlationId: req.correlationId,
  });
  res.json({ strategy });
});

router.post('/strategies/:strategyId/submit', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.marketingStrategy.findFirst({
    where: { id: req.params.strategyId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Marketing strategy not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const result = await submitStrategyForApproval({
    tenantId: req.auth.tenantId,
    strategyId: req.params.strategyId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.post('/strategies/:strategyId/activate', requireRole('OWNER', 'ADMIN', 'APPROVER'), async (req, res) => {
  const existing = await prisma.marketingStrategy.findFirst({
    where: { id: req.params.strategyId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Marketing strategy not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const strategy = await activateApprovedStrategy({
    tenantId: req.auth.tenantId,
    strategyId: req.params.strategyId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json({ strategy });
});

router.post('/strategies/:strategyId/confirm-assumption', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existing = await prisma.marketingStrategy.findFirst({
    where: { id: req.params.strategyId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Marketing strategy not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);
  const input = z
    .object({
      assumptionIndex: z.number().int().min(0),
      title: z.string().optional(),
      category: z.string().optional(),
    })
    .parse(req.body);

  const fact = await confirmStrategyAssumptionAsFact({
    tenantId: req.auth.tenantId,
    strategyId: existing.id,
    assumptionIndex: input.assumptionIndex,
    title: input.title || null,
    category: input.category || 'OTHER',
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.status(201).json({ fact });
});

router.delete('/strategies/:strategyId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.marketingStrategy.findFirst({
    where: { id: req.params.strategyId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Marketing strategy not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  await prisma.$transaction([
    prisma.approval.updateMany({
      where: { tenantId: req.auth.tenantId, objectType: 'STRATEGY', objectId: existing.id, status: 'PENDING' },
      data: { status: 'WITHDRAWN' },
    }),
    prisma.marketingStrategy.delete({ where: { id: existing.id } }),
  ]);
  res.json({ deleted: true });
});

// ============================================================
// CAMPAIGN ROUTES
// ============================================================

router.get('/brands/:brandId/campaigns', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const campaigns = await prisma.campaign.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    include: {
      versions: { orderBy: { version: 'desc' } },
      strategy: { select: { id: true, title: true, status: true } },
      _count: { select: { contentItems: true, contentPlans: true } },
    },
    orderBy: { updatedAt: 'desc' },
  });
  res.json({ campaigns });
});

router.post('/brands/:brandId/campaigns', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      generateWithAi: z.boolean().optional(),
      strategyId: z.string().uuid().nullable().optional(),
      name: z.string().optional(),
      objective: z.string().min(1),
      audience: z.string().optional(),
      coreMessage: z.string().optional(),
      offerCta: z.string().optional(),
      channels: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).optional(),
      optionalBudget: z.number().nullable().optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      submitForApproval: z.boolean().optional(),
    })
    .parse(req.body);

  if (input.generateWithAi) {
    // Z77 / Z83: Validate campaign objective/name/CTA synchronously BEFORE starting any agent workflow
    const objStr = String(input.objective || '').trim();
    const objCheck = detectGibberish(objStr);
    if (objCheck.isGibberish) {
      throw new ValidationError(`Campaign objective failed quality check: ${objCheck.reason}`, [objCheck.reason]);
    }
    const badCampClaim = checkProhibitedObjectiveClaims(objStr);
    if (badCampClaim) {
      throw new ValidationError(
        `Campaign objective contains unsupported/prohibited claim ("${badCampClaim}"). Remove miracle, cure, weight-loss, or guaranteed-return claims.`
      );
    }
    if (input.name) {
      const nameStr = String(input.name).trim();
      const nameCheck = detectGibberish(nameStr);
      if (nameCheck.isGibberish) {
        throw new ValidationError(`Campaign name failed quality check: ${nameCheck.reason}`, [nameCheck.reason]);
      }
      const nameClaim = checkProhibitedObjectiveClaims(nameStr);
      if (nameClaim) {
        throw new ValidationError(`Campaign name contains unsupported/prohibited claim ("${nameClaim}").`);
      }
    }
    if (input.offerCta) {
      const ctaCheck = detectGibberish(stripInternalMarkup(String(input.offerCta)));
      if (ctaCheck.isGibberish) {
        throw new ValidationError(`Campaign CTA failed quality check: ${ctaCheck.reason}`, [ctaCheck.reason]);
      }
    }
    const channelsExplicitlyEmpty = Array.isArray(input.channels) && input.channels.length === 0;
    const resolvedInputChannels = channelsExplicitlyEmpty
      ? []
      : Array.isArray(input.channels) && input.channels.length > 0
        ? input.channels
        : brand.preferredChannels || [];
    const ctx = await getBrandContextPackage({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
    });
    const workflow = await createAndStartWorkflow({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      title: `Campaign Plan: ${input.name || input.objective.slice(0, 50)}`,
      objective: input.objective,
      intent: 'CAMPAIGN',
      taskDefinitions: [
        {
          weight: 50,
          assignedCapability: 'campaign_planner',
          skillCode: 'campaign_brief_generation',
          objective: input.objective,
          contextPackage: {
            ...ctx,
            requestedName: input.name || '',
            audience: input.audience || '',
            offerCta: input.offerCta || '',
            optionalBudget: input.optionalBudget ?? null,
            channels: resolvedInputChannels,
            platforms: resolvedInputChannels,
            channelsExplicitlyEmpty,
          },
        },
        {
          weight: 25,
          assignedCapability: 'content_strategist',
          skillCode: 'content_plan_creation',
          objective: `Build initial 2-week content calendar for campaign: ${input.objective}`,
          contextPackage: {
            ...ctx,
            channels: resolvedInputChannels,
            platforms: resolvedInputChannels,
            horizonWeeks: 2,
            cadencePerWeek: 3,
            submitForApproval: false,
          },
          dependencies: ['campaign_planner'],
        },
        {
          weight: 25,
          assignedCapability: 'content_creator',
          skillCode: 'platform_adaptation',
          objective: `Create launch post batch for campaign: ${input.objective}`,
          contextPackage: { ...ctx, channels: resolvedInputChannels, platforms: resolvedInputChannels },
          dependencies: ['content_strategist'],
        },
      ],
      userId: req.auth.userId,
      correlationId: req.correlationId,
    });
    return res.status(202).json({ workflow, message: 'Campaign planning workflow started.' });
  }

  if (Array.isArray(input.channels) && input.channels.length === 0) {
    throw new ValidationError('Select at least one target channel (LINKEDIN, INSTAGRAM, FACEBOOK, or X).');
  }

  const campaign = await createCampaignRecord({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    strategyId: input.strategyId || null,
    origin: 'CLIENT_SUPPLIED',
    name: input.name || `${brand.name} Campaign`,
    userId: req.auth.userId,
    versionPayload: {
      objective: input.objective,
      audience: input.audience || (brand.targetAudience || ['Core audience']).join(', '),
      coreMessage: input.coreMessage || brand.keyMessages?.[0] || brand.positioning || input.objective || '',
      offerCta: input.offerCta || 'Learn more',
      channels: input.channels && input.channels.length > 0 ? input.channels : brand.preferredChannels || [],
      optionalBudget: input.optionalBudget ?? null,
      startDate: input.startDate || null,
      endDate: input.endDate || null,
      rationale: 'Created by operator in Campaigns workspace.',
    },
    submitForApproval: Boolean(input.submitForApproval),
    correlationId: req.correlationId,
  });

  res.status(201).json({ campaign });
});

router.patch('/campaigns/:campaignId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.campaign.findFirst({
    where: { id: req.params.campaignId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Campaign not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const { name, status, expectedVersion, ...versionPayload } = req.body;
  const campaign = await updateCampaignRecord({
    tenantId: req.auth.tenantId,
    campaignId: req.params.campaignId,
    name,
    status,
    versionPayload,
    userId: req.auth.userId,
    expectedVersion,
    correlationId: req.correlationId,
  });
  res.json({ campaign });
});

router.post('/campaigns/:campaignId/submit', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.campaign.findFirst({
    where: { id: req.params.campaignId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Campaign not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const result = await submitCampaignForApproval({
    tenantId: req.auth.tenantId,
    campaignId: req.params.campaignId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json(result);
});

router.delete('/campaigns/:campaignId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.campaign.findFirst({
    where: { id: req.params.campaignId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Campaign not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  await prisma.$transaction([
    prisma.approval.updateMany({
      where: { tenantId: req.auth.tenantId, objectType: 'CAMPAIGN', objectId: existing.id, status: 'PENDING' },
      data: { status: 'WITHDRAWN' },
    }),
    prisma.campaign.delete({ where: { id: existing.id } }),
  ]);
  res.json({ deleted: true });
});

export default router;
