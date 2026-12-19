import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope } from '../middleware/scope.js';
import { createInteractionAndDraft, generateDraftForInteraction } from '../services/responseService.js';
import { generatePerformanceInsights, importPerformanceMetrics } from '../services/performanceService.js';
import { runAdSimulation } from '../services/adSimulationService.js';
import {
  activateSkillVersion,
  deleteSkillProposal,
  evaluateProposal,
  generateSkillProposal,
  recordFeedback,
  rollbackSkillVersion,
} from '../services/learningService.js';
import crypto from 'crypto';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';

const proposalDeleteIdempotencyCache = new Map();
const metricImportIdempotencyCache = new Map();
const pendingMetricImports = new Map();

const router = Router();
router.use(authenticate);

// ============================================================
// RESPONSE MANAGEMENT (MVP Assist Mode)
// ============================================================

router.get('/brands/:brandId/interactions', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const interactions = await prisma.socialInteraction.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    orderBy: { receivedAt: 'desc' },
  });
  res.json({ interactions });
});

router.post('/brands/:brandId/interactions', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      platform: z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X']),
      interactionType: z.enum(['COMMENT', 'DM', 'MENTION', 'REVIEW']).default('COMMENT'),
      authorName: z.string().min(1),
      authorHandle: z.string().optional(),
      messageText: z.string().min(1),
      autoDraft: z.boolean().default(true),
    })
    .parse(req.body);

  const interaction = await createInteractionAndDraft({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    ...input,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(201).json({ interaction });
});

router.post('/interactions/:interactionId/draft', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.socialInteraction.findFirst({
    where: { id: req.params.interactionId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Interaction not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const interaction = await generateDraftForInteraction({
    tenantId: req.auth.tenantId,
    interactionId: req.params.interactionId,
    previousDraft: existing.draftReply || null,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json({ interaction });
});

router.patch('/interactions/:interactionId', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existing = await prisma.socialInteraction.findFirst({
    where: { id: req.params.interactionId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Interaction not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const input = z
    .object({
      draftReply: z.string().optional(),
      status: z.enum(['NEW', 'DRAFTED', 'REVIEWED', 'EXPORTED', 'ARCHIVED']).optional(),
    })
    .parse(req.body);

  const updated = await prisma.socialInteraction.update({
    where: { id: existing.id },
    data: {
      ...input,
      reviewedById: ['REVIEWED', 'EXPORTED'].includes(input.status) ? req.auth.userId : existing.reviewedById,
    },
  });
  res.json({ interaction: updated });
});

router.delete('/interactions/:interactionId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.socialInteraction.findFirst({
    where: { id: req.params.interactionId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Interaction not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);
  await prisma.socialInteraction.delete({ where: { id: existing.id } });
  res.json({ deleted: true });
});

// ============================================================
// PERFORMANCE & AD SIMULATION
// ============================================================

router.post('/performance/imports', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      sourceType: z.enum(['MANUAL', 'CSV']).default('MANUAL'),
      filename: z.string().optional(),
      periodStart: z.string().nullable().optional(),
      periodEnd: z.string().nullable().optional(),
      currency: z.string().default('USD'),
      rows: z.array(z.record(z.any())).optional(),
      csvText: z.string().optional(),
    })
    .parse(req.body);

  const rawIdem = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
  const payloadHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        brandId: input.brandId,
        sourceType: input.sourceType,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        rows: input.rows || null,
        csvText: input.csvText || null,
      })
    )
    .digest('hex');
  const dedupeKey = rawIdem
    ? `idem:${req.auth.tenantId}:${req.auth.userId}:${input.brandId}:${rawIdem}`
    : `dup:${req.auth.tenantId}:${req.auth.userId}:${input.brandId}:${payloadHash}`;

  const cached = metricImportIdempotencyCache.get(dedupeKey);
  const ttlMs = rawIdem ? 30_000 : 8_000;
  if (cached && Date.now() - cached.ts < ttlMs) {
    await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId, req.auth.role);
    return res.status(200).json({ ...cached.result, deduplicated: true });
  }

  const existingFlight = pendingMetricImports.get(dedupeKey);
  if (existingFlight) {
    const sharedResult = await existingFlight;
    return res.status(200).json({ ...sharedResult, deduplicated: true });
  }

  const runFlight = (async () => {
    const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId, req.auth.role);
    return importPerformanceMetrics({
      ...input,
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      userId: req.auth.userId,
      correlationId: req.correlationId,
    });
  })();

  pendingMetricImports.set(dedupeKey, runFlight);
  try {
    const imported = await runFlight;
    if (metricImportIdempotencyCache.size >= 250) {
      const oldest = metricImportIdempotencyCache.keys().next().value;
      if (oldest) metricImportIdempotencyCache.delete(oldest);
    }
    metricImportIdempotencyCache.set(dedupeKey, { ts: Date.now(), result: imported });
    res.status(201).json(imported);
  } finally {
    if (pendingMetricImports.get(dedupeKey) === runFlight) {
      pendingMetricImports.delete(dedupeKey);
    }
  }
});

router.get('/brands/:brandId/performance', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const [metrics, imports, insights] = await Promise.all([
    prisma.performanceMetric.findMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id },
      orderBy: { periodEnd: 'desc' },
      take: 100,
    }),
    prisma.metricImport.findMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    prisma.performanceInsight.findMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
  ]);

  res.json({ metrics, imports, insights });
});

router.post('/brands/:brandId/performance/insights', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const insight = await generatePerformanceInsights({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    correlationId: req.correlationId,
  });
  res.status(201).json({ insight });
});

router.delete('/performance/metrics/:metricId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.performanceMetric.findFirst({
    where: { id: req.params.metricId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Performance metric not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  await prisma.$transaction([
    prisma.performanceMetric.delete({ where: { id: existing.id } }),
    // Invalidate prior PerformanceInsight snapshots whenever underlying metric records are deleted
    prisma.performanceInsight.deleteMany({
      where: { tenantId: req.auth.tenantId, brandId: existing.brandId },
    }),
  ]);
  const brandMarker = `:${existing.brandId}:`;
  for (const k of metricImportIdempotencyCache.keys()) {
    if (k.startsWith(`dup:${req.auth.tenantId}:`) && k.includes(brandMarker)) {
      metricImportIdempotencyCache.delete(k);
    }
  }
  res.json({ deleted: true });
});

router.get('/benchmarks', async (_req, res) => {
  const benchmarks = await prisma.benchmarkReference.findMany({ orderBy: { channel: 'asc' } });
  res.json({ benchmarks });
});

router.get('/ad-simulations', async (req, res) => {
  const { brandId } = req.query;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId);
  }
  const simulations = await prisma.adSimulation.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(brandId ? { brandId: String(brandId) } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 25,
  });
  res.json({ simulations });
});

router.post('/ad-simulations', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      channel: z.enum(['META_ADS', 'INSTAGRAM_ADS', 'GOOGLE_ADS', 'LINKEDIN_ADS', 'MULTI_CHANNEL']),
      channels: z.array(z.enum(['META_ADS', 'INSTAGRAM_ADS', 'GOOGLE_ADS', 'LINKEDIN_ADS'])).optional(),
      objective: z.string().default('LEADS'),
      geography: z.string().default('North America / Global Tier-1'),
      audience: z.string().default('Target ICP'),
      durationDays: z.number().int().positive(),
      totalBudget: z.number().positive(),
      currency: z.string().default('USD'),
      offerContext: z.string().optional(),
      customAssumptions: z
        .object({
          cpm: z.number().positive().optional(),
          ctr: z.number().positive().max(1).optional(),
          cvr: z.number().positive().max(1).optional(),
          avgFrequency: z.number().positive().optional(),
        })
        .nullable()
        .optional(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const simulation = await runAdSimulation({
    ...input,
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(201).json({ simulation });
});

router.get('/ad-simulations/:simulationId', async (req, res) => {
  const simulation = await prisma.adSimulation.findFirst({
    where: { id: req.params.simulationId, tenantId: req.auth.tenantId },
    include: { scenarioRows: true },
  });
  if (!simulation) throw new NotFoundError('Ad simulation not found.');
  await assertBrandScope(req.auth.tenantId, simulation.brandId, req.auth.userId);
  res.json({ simulation });
});

router.delete('/ad-simulations/:simulationId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.adSimulation.findFirst({
    where: { id: req.params.simulationId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Ad simulation not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);
  await prisma.adSimulation.delete({ where: { id: existing.id } });
  res.json({ deleted: true });
});

// ============================================================
// AGENTS, SKILLS & LEARNING ENGINE
// ============================================================

router.get('/agents', async (_req, res) => {
  const agents = await prisma.agentDefinition.findMany({ orderBy: { name: 'asc' } });
  res.json({ agents });
});

router.get('/skills', async (req, res) => {
  const requestedBrandId = req.query.brandId ? String(req.query.brandId) : null;
  const requestedBrand = requestedBrandId
    ? await assertBrandScope(req.auth.tenantId, requestedBrandId, req.auth.userId, req.auth.role)
    : null;
  const [rawSkills, activeBrands] = await Promise.all([
    prisma.skillDefinition.findMany({
      where: {
        OR: [{ tenantId: null }, { tenantId: req.auth.tenantId }],
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
      },
      orderBy: [{ name: 'asc' }, { scope: 'asc' }],
    }),
    prisma.brand.findMany({
      where: { tenantId: req.auth.tenantId },
      select: { id: true },
    }),
  ]);

  const validBrandIds = new Set(activeBrands.map((b) => b.id));
  const eligible = rawSkills.filter((s) => !s.brandId || validBrandIds.has(s.brandId));

  // Deduplicate effective skills by code for active brand (prefer matching BRAND fork > BUSINESS > AGENT > PLATFORM)
  const rank = (s) => {
    if (requestedBrandId && s.scope === 'BRAND' && s.brandId === requestedBrandId) return 4;
    if (!requestedBrandId && s.scope === 'PLATFORM') return 4;
    if (s.scope === 'BUSINESS' && s.tenantId === req.auth.tenantId && (!requestedBrand || !s.businessId || s.businessId === requestedBrand.businessId)) return 3;
    if (s.scope === 'AGENT' && s.tenantId === req.auth.tenantId) return 2;
    if (s.scope === 'PLATFORM') return 1;
    return 0;
  };

  const bestByCode = new Map();
  for (const skill of eligible) {
    if (requestedBrandId && skill.scope === 'BRAND' && skill.brandId !== requestedBrandId) {
      continue;
    }
    if (requestedBrand && skill.scope === 'BUSINESS' && skill.businessId && skill.businessId !== requestedBrand.businessId) {
      continue;
    }
    const existing = bestByCode.get(skill.code);
    if (!existing || rank(skill) > rank(existing)) {
      bestByCode.set(skill.code, skill);
    }
  }

  const skills = Array.from(bestByCode.values()).sort((a, b) => a.name.localeCompare(b.name));
  res.json({ skills });
});

router.get('/feedback', async (req, res) => {
  const { brandId } = req.query;
  const feedback = await prisma.feedback.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(brandId ? { brandId: String(brandId) } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 40,
  });
  res.json({ feedback });
});

router.post('/feedback', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      agentCode: z.string().optional(),
      skillCode: z.string().optional(),
      skillVersion: z.number().int().optional(),
      deliverableType: z.string().optional(),
      deliverableId: z.string().optional(),
      rating: z.enum(['POSITIVE', 'NEGATIVE', 'CORRECTION']),
      category: z.string().default('QUALITY'),
      comment: z.string().min(2),
      correctionDetail: z.record(z.any()).optional(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const feedback = await recordFeedback({
    ...input,
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(201).json({ feedback });
});

router.get('/learning/proposals', async (req, res) => {
  const requestedBrandId = req.query.brandId ? String(req.query.brandId) : null;
  const requestedBrand = requestedBrandId
    ? await assertBrandScope(req.auth.tenantId, requestedBrandId, req.auth.userId, req.auth.role)
    : null;
  const [rawProposals, activeBrands] = await Promise.all([
    prisma.improvementProposal.findMany({
      where: {
        tenantId: req.auth.tenantId,
        ...(requestedBrandId
          ? {
              OR: [
                { brandId: requestedBrandId },
                {
                  brandId: null,
                  OR: [{ businessId: requestedBrand.businessId }, { businessId: null }],
                },
              ],
            }
          : {}),
      },
      include: {
        skill: {
          include: { versions: { orderBy: { version: 'desc' } } },
        },
        evaluationRuns: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.brand.findMany({
      where: { tenantId: req.auth.tenantId },
      select: { id: true },
    }),
  ]);

  const validBrands = new Set(activeBrands.map((b) => b.id));
  const seenKeys = new Set();
  const proposals = [];
  for (const p of rawProposals) {
    if (p.brandId && !validBrands.has(p.brandId)) continue;
    if (requestedBrandId && p.skill?.scope === 'BRAND' && p.skill?.brandId && p.skill.brandId !== requestedBrandId) {
      continue;
    }
    const dedupeKey = `${p.skillId}::${p.brandId || ''}::${p.status}::${p.title}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const activeVer = p.skill?.activeVersionNumber ?? 1;
    const normalizedStatus =
      p.status === 'ACTIVATED' && p.candidateVersion > activeVer ? 'ROLLED_BACK' : p.status;
    proposals.push(normalizedStatus !== p.status ? { ...p, status: normalizedStatus } : p);
  }
  res.json({ proposals });
});

router.post('/learning/proposals', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      skillId: z.string().uuid(),
      brandId: z.string().uuid().nullable().optional(),
      scope: z.enum(['PLATFORM', 'AGENT', 'BUSINESS', 'BRAND']).default('BRAND'),
    })
    .parse(req.body);

  if (input.scope === 'PLATFORM') {
    if (input.brandId || !['OWNER', 'ADMIN'].includes(req.auth.role)) {
      throw new ForbiddenError(
        'PLATFORM-scoped skill proposals require OWNER or ADMIN role without a brandId.'
      );
    }
  }

  let businessId = null;
  if (input.brandId) {
    const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId, req.auth.role);
    businessId = brand.businessId;
  }

  const proposal = await generateSkillProposal({
    tenantId: req.auth.tenantId,
    businessId,
    brandId: input.brandId || null,
    skillId: input.skillId,
    scope: input.scope,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(201).json({ proposal });
});

router.get('/learning/proposals/:proposalId', async (req, res) => {
  const proposal = await prisma.improvementProposal.findFirst({
    where: { id: req.params.proposalId, tenantId: req.auth.tenantId },
    include: {
      skill: { include: { versions: { orderBy: { version: 'desc' } } } },
      evaluationRuns: { orderBy: { createdAt: 'desc' } },
    },
  });
  if (!proposal) throw new NotFoundError('Improvement proposal not found.');
  res.json({ proposal });
});

router.post('/learning/proposals/:proposalId/evaluate', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const proposal = await evaluateProposal({
    tenantId: req.auth.tenantId,
    proposalId: req.params.proposalId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json({ proposal });
});

router.post('/learning/proposals/:proposalId/approve', async (req, res) => {
  const skill = await activateSkillVersion({
    tenantId: req.auth.tenantId,
    proposalId: req.params.proposalId,
    userId: req.auth.userId,
    userRole: req.auth.role,
    correlationId: req.correlationId,
  });
  res.json({ skill });
});

router.delete('/learning/proposals/:proposalId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const rawIdemKey = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
  const cacheKey = rawIdemKey
    ? `${req.auth.tenantId}:${req.auth.userId}:${req.params.proposalId}:${rawIdemKey}`
    : '';
  const now = Date.now();
  if (cacheKey) {
    const cached = proposalDeleteIdempotencyCache.get(cacheKey);
    if (cached && now - cached.ts < 120_000) {
      return res.json({ ...cached.result, idempotentReplay: true });
    }
  }

  const result = await deleteSkillProposal({
    tenantId: req.auth.tenantId,
    proposalId: req.params.proposalId,
    userId: req.auth.userId,
    userRole: req.auth.role,
    correlationId: req.correlationId,
  });

  if (cacheKey) {
    if (proposalDeleteIdempotencyCache.size >= 250) {
      const oldestKey = proposalDeleteIdempotencyCache.keys().next().value;
      if (oldestKey) proposalDeleteIdempotencyCache.delete(oldestKey);
    }
    proposalDeleteIdempotencyCache.set(cacheKey, { ts: now, result });
  }
  res.json(result);
});

router.post('/learning/skills/:skillId/rollback', async (req, res) => {
  const input = z.object({ targetVersion: z.number().int().positive() }).parse(req.body);
  const skill = await rollbackSkillVersion({
    tenantId: req.auth.tenantId,
    skillId: req.params.skillId,
    targetVersion: input.targetVersion,
    userId: req.auth.userId,
    userRole: req.auth.role,
    correlationId: req.correlationId,
  });
  res.json({ skill });
});

export default router;
