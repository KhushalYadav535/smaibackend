import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope, assertBusinessScope, assertDirectRecordScope } from '../middleware/scope.js';
import {
  adoptAgencyArtifactAsFact,
  confirmDocumentExtraction,
  getBrandContextPackage,
  ingestKnowledgeFile,
  ingestKnowledgeUrl,
  replaceKnowledgeDocument,
  resolveFactConflict,
  upsertBrainFact,
} from '../services/brainService.js';
import {
  executePermittedResearch,
  getOrCreateResearchPermission,
  updateResearchPermission,
} from '../services/researchService.js';
import { computeBrandReadiness } from '../services/onboardingGateService.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.get('/brands/:brandId/brain', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const [ctx, documents, researchJobs] = await Promise.all([
    getBrandContextPackage({
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      preloadedBrand: brand,
    }),
    prisma.knowledgeDocument.findMany({
      where: {
        tenantId: req.auth.tenantId,
        businessId: brand.businessId,
        erasedAt: null,
        isReplaced: false,
        OR: [{ brandId: brand.id }, ...(brand.shareBusinessFacts ? [{ brandId: null }] : [])],
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.researchJob.findMany({
      where: { tenantId: req.auth.tenantId, brandId: brand.id },
      include: { findings: true },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
  ]);

  res.json({
    ...ctx,
    documents,
    researchJobs,
  });
});

router.post('/brain/facts', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      businessId: z.string().uuid(),
      brandId: z.string().uuid().nullable().optional(),
      scopeType: z.enum(['BUSINESS', 'BRAND']).default('BRAND'),
      category: z
        .enum(['PROFILE', 'PRODUCT', 'AUDIENCE', 'TONE', 'GUIDELINES', 'CLAIM', 'OFFER', 'COMPETITOR', 'OBJECTIVE', 'OTHER'])
        .default('PROFILE'),
      key: z.string().min(2),
      title: z.string().min(2),
      value: z.string().min(1),
      provenance: z
        .enum(['USER_CONFIRMED', 'SOURCE_VERIFIED', 'AI_INFERRED', 'AI_GENERATED', 'PENDING_CONFIRMATION'])
        .default('USER_CONFIRMED'),
      sourceType: z.enum(['MANUAL', 'DOCUMENT', 'URL', 'CONVERSATION', 'RESEARCH']).default('MANUAL'),
      sourceRef: z.string().optional(),
      sourceUrl: z.string().optional(),
      forceOverwrite: z.boolean().optional(),
    })
    .parse(req.body);

  await assertBusinessScope(req.auth.tenantId, input.businessId);
  if (input.brandId) {
    const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
    if (brand.businessId !== input.businessId) {
      throw new ValidationError('Brand does not belong to specified businessId.');
    }
  }

  const result = await upsertBrainFact({
    ...input,
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  const readiness = input.brandId
    ? await computeBrandReadiness({ tenantId: req.auth.tenantId, brandId: input.brandId }).catch(() => null)
    : null;

  res.status(201).json({ ...result, readiness });
});

router.patch('/brain/facts/:factId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const fact = await prisma.brainFact.findFirst({
    where: { id: req.params.factId, tenantId: req.auth.tenantId },
  });
  if (!fact) throw new NotFoundError('Brain fact not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: fact.businessId,
    brandId: fact.brandId,
  });

  const input = z
    .object({
      title: z.string().min(2).optional(),
      value: z.string().min(1).optional(),
      category: z
        .enum(['PROFILE', 'PRODUCT', 'AUDIENCE', 'TONE', 'GUIDELINES', 'CLAIM', 'OFFER', 'COMPETITOR', 'OBJECTIVE', 'OTHER'])
        .optional(),
      provenance: z
        .enum(['USER_CONFIRMED', 'SOURCE_VERIFIED', 'AI_INFERRED', 'AI_GENERATED', 'PENDING_CONFIRMATION', 'SUPERSEDED'])
        .optional(),
    })
    .parse(req.body);

  await prisma.brainFactVersion.create({
    data: {
      tenantId: req.auth.tenantId,
      factId: fact.id,
      version: fact.version,
      value: fact.value,
      provenance: fact.provenance,
      sourceRef: fact.sourceRef,
      changedById: req.auth.userId,
      changeReason: 'Direct user update',
    },
  });

  const updated = await prisma.brainFact.update({
    where: { id: fact.id },
    data: {
      ...input,
      version: fact.version + 1,
      confirmedById: input.provenance === 'USER_CONFIRMED' ? req.auth.userId : fact.confirmedById,
      confirmedAt: input.provenance === 'USER_CONFIRMED' ? new Date() : fact.confirmedAt,
    },
    include: { versions: { orderBy: { version: 'desc' } } },
  });

  const readiness = updated.brandId
    ? await computeBrandReadiness({ tenantId: req.auth.tenantId, brandId: updated.brandId }).catch(() => null)
    : null;

  res.json({ fact: updated, readiness });
});

router.delete('/brain/facts/:factId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const fact = await prisma.brainFact.findFirst({
    where: { id: req.params.factId, tenantId: req.auth.tenantId },
  });
  if (!fact) throw new NotFoundError('Brain fact not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: fact.businessId,
    brandId: fact.brandId,
  });
  await prisma.brainFact.delete({ where: { id: fact.id } });
  const readiness = fact.brandId
    ? await computeBrandReadiness({ tenantId: req.auth.tenantId, brandId: fact.brandId }).catch(() => null)
    : null;
  res.json({ deleted: true, readiness });
});

router.get('/brain/facts/:factId/versions', async (req, res) => {
  const fact = await prisma.brainFact.findFirst({
    where: { id: req.params.factId, tenantId: req.auth.tenantId },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  if (!fact) throw new NotFoundError('Brain fact not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: fact.businessId,
    brandId: fact.brandId,
  });
  res.json({ fact });
});

router.post('/brain/facts/:factId/resolve-conflict', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existingFact = await prisma.brainFact.findFirst({
    where: { id: req.params.factId, tenantId: req.auth.tenantId },
  });
  if (!existingFact) throw new NotFoundError('Brain fact not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: existingFact.businessId,
    brandId: existingFact.brandId,
  });
  const input = z
    .object({
      resolution: z.enum(['KEEP_EXISTING', 'ACCEPT_NEW', 'EDIT']),
      editedValue: z.string().optional(),
    })
    .parse(req.body);

  const fact = await resolveFactConflict({
    tenantId: req.auth.tenantId,
    factId: req.params.factId,
    resolution: input.resolution,
    editedValue: input.editedValue,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.json({ fact });
});

router.post(
  '/knowledge/documents',
  requireRole('OWNER', 'ADMIN', 'OPERATOR'),
  upload.single('file'),
  async (req, res) => {
    const businessId = req.body.businessId;
    const brandId = req.body.brandId || null;
    if (!businessId) throw new ValidationError('businessId is required.');
    await assertBusinessScope(req.auth.tenantId, businessId);
    if (brandId) {
      const brand = await assertBrandScope(req.auth.tenantId, brandId, req.auth.userId);
      if (brand.businessId !== businessId) {
        throw new ValidationError('Brand does not belong to specified businessId.');
      }
    }

    const resolvedOrigin =
      req.body.origin === 'THIRD_PARTY_REFERENCE' || req.body.isThirdParty === 'true' || req.body.isThirdParty === true
        ? 'THIRD_PARTY_REFERENCE'
        : 'CLIENT_SUPPLIED';

    if (req.file) {
      const doc = await ingestKnowledgeFile({
        tenantId: req.auth.tenantId,
        businessId,
        brandId,
        file: req.file,
        title: req.body.title,
        origin: resolvedOrigin,
        userId: req.auth.userId,
        correlationId: req.correlationId,
      });
      return res.status(doc._deduplicated ? 200 : 201).json({
        document: doc,
        ...(doc._deduplicated
          ? {
              deduplicated: true,
              deduplicatedReason: doc._deduplicatedReason || 'MATCHED_FILENAME_AND_CONTENT',
              message: `Duplicate document detected: identical content already exists as "${doc.originalFilename}" — reused existing Brand Brain record without creating a duplicate.`,
            }
          : {
              message: `Uploaded "${doc.originalFilename}" and extracted candidate facts for review.`,
            }),
      });
    }

    if (req.body.url) {
      const doc = await ingestKnowledgeUrl({
        tenantId: req.auth.tenantId,
        businessId,
        brandId,
        url: req.body.url,
        title: req.body.title,
        origin: resolvedOrigin,
        userId: req.auth.userId,
        correlationId: req.correlationId,
      });
      return res.status(doc._deduplicated ? 200 : 201).json({
        document: doc,
        ...(doc._deduplicated
          ? {
              deduplicated: true,
              deduplicatedReason: doc._deduplicatedReason || 'MATCHED_FILENAME_AND_CONTENT',
              message: `Duplicate document detected: identical content already exists as "${doc.originalFilename}" — reused existing Brand Brain record without creating a duplicate.`,
            }
          : {
              message: `Uploaded "${doc.originalFilename}" and extracted candidate facts for review.`,
            }),
      });
    }

    throw new ValidationError('Provide either a file upload or a reference URL.');
  }
);

router.get('/knowledge/documents/:documentId', async (req, res) => {
  const doc = await prisma.knowledgeDocument.findFirst({
    where: { id: req.params.documentId, tenantId: req.auth.tenantId },
  });
  if (!doc) throw new NotFoundError('Knowledge document not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: doc.businessId,
    brandId: doc.brandId,
  });
  res.json({ document: doc });
});

router.delete('/knowledge/documents/:documentId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const doc = await prisma.knowledgeDocument.findFirst({
    where: { id: req.params.documentId, tenantId: req.auth.tenantId },
  });
  if (!doc) throw new NotFoundError('Knowledge document not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: doc.businessId,
    brandId: doc.brandId,
  });
  await prisma.knowledgeDocument.delete({ where: { id: doc.id } });
  res.json({ deleted: true });
});

router.post('/knowledge/documents/:documentId/confirm-extraction', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existingDoc = await prisma.knowledgeDocument.findFirst({
    where: { id: req.params.documentId, tenantId: req.auth.tenantId },
  });
  if (!existingDoc) throw new NotFoundError('Knowledge document not found.');
  await assertDirectRecordScope({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    businessId: existingDoc.businessId,
    brandId: existingDoc.brandId,
  });
  const input = z
    .object({
      approvedFacts: z.array(
        z.object({
          scopeType: z.enum(['BUSINESS', 'BRAND']).optional(),
          category: z
            .enum(['PROFILE', 'PRODUCT', 'AUDIENCE', 'TONE', 'GUIDELINES', 'CLAIM', 'OFFER', 'COMPETITOR', 'OBJECTIVE', 'OTHER'])
            .optional(),
          key: z.string().min(1),
          title: z.string().min(1),
          value: z.string().min(1),
          confidence: z.number().optional(),
          forceOverwrite: z.boolean().optional(),
        })
      ),
    })
    .parse(req.body);

  const result = await confirmDocumentExtraction({
    tenantId: req.auth.tenantId,
    documentId: req.params.documentId,
    approvedFacts: input.approvedFacts,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  const targetBrandId = result?.document?.brandId || req.body?.brandId || null;
  const readiness = targetBrandId
    ? await computeBrandReadiness({ tenantId: req.auth.tenantId, brandId: targetBrandId }).catch(() => null)
    : null;

  res.json({ ...result, readiness });
});

router.post(
  '/knowledge/documents/:documentId/replace',
  requireRole('OWNER', 'ADMIN', 'OPERATOR'),
  upload.single('file'),
  async (req, res) => {
    const existingDoc = await prisma.knowledgeDocument.findFirst({
      where: { id: req.params.documentId, tenantId: req.auth.tenantId },
    });
    if (!existingDoc) throw new NotFoundError('Knowledge document not found.');
    await assertDirectRecordScope({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      businessId: existingDoc.businessId,
      brandId: existingDoc.brandId,
    });
    const replacedOrigin =
      req.body.origin === 'THIRD_PARTY_REFERENCE' || req.body.origin === 'CLIENT_SUPPLIED'
        ? req.body.origin
        : existingDoc.origin;

    const newDocument = await replaceKnowledgeDocument({
      tenantId: req.auth.tenantId,
      documentId: existingDoc.id,
      file: req.file || null,
      url: req.body.url || null,
      title: req.body.title || null,
      origin: replacedOrigin,
      userId: req.auth.userId,
      correlationId: req.correlationId,
    });

    res.status(201).json({ document: newDocument, replacedDocumentId: existingDoc.id });
  }
);

router.post('/brain/adopt-artifact', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      objectType: z.enum(['STRATEGY', 'CAMPAIGN', 'CONTENT', 'BRAND_SLOGAN']),
      objectId: z.string().uuid(),
      objectVersion: z.number().int().positive().optional(),
      phrase: z.string().min(3),
      title: z.string().optional(),
      category: z.string().optional(),
    })
    .parse(req.body);

  await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const fact = await adoptAgencyArtifactAsFact({
    ...input,
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  const readiness = fact.brandId
    ? await computeBrandReadiness({ tenantId: req.auth.tenantId, brandId: fact.brandId }).catch(() => null)
    : null;

  res.status(201).json({ fact, readiness });
});

router.post('/brain/confirm-pending', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      factIds: z.array(z.string().uuid()).optional(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const where = {
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    origin: { not: 'THIRD_PARTY_REFERENCE' },
    provenance: 'PENDING_CONFIRMATION',
    ...(input.factIds?.length ? { id: { in: input.factIds } } : {}),
  };

  const pending = await prisma.brainFact.findMany({ where, select: { id: true } });
  const ids = pending.map((f) => f.id);
  if (ids.length > 0) {
    await prisma.brainFact.updateMany({
      where: { id: { in: ids }, tenantId: req.auth.tenantId },
      data: {
        provenance: 'USER_CONFIRMED',
        confirmedById: req.auth.userId,
        confirmedAt: new Date(),
      },
    });
  }
  const confirmed = ids.length
    ? await prisma.brainFact.findMany({ where: { id: { in: ids }, tenantId: req.auth.tenantId } })
    : [];
  const readiness = await computeBrandReadiness({ tenantId: req.auth.tenantId, brandId: brand.id }).catch(() => null);
  res.json({ confirmedCount: confirmed.length, facts: confirmed, readiness });
});

router.get('/brands/:brandId/research-permissions', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const permissions = await getOrCreateResearchPermission({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
  });
  res.json({ permissions });
});

router.patch('/brands/:brandId/research-permissions', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const updates = z
    .object({
      generalWeb: z.boolean().optional(),
      marketIndustry: z.boolean().optional(),
      competitorResearch: z.boolean().optional(),
      audienceTrends: z.boolean().optional(),
      specifiedWebsitesOnly: z.boolean().optional(),
      allowedDomains: z.array(z.string()).optional(),
      connectedSocialData: z.boolean().optional(),
    })
    .parse(req.body);

  const permissions = await updateResearchPermission({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    updates,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.json({ permissions });
});

router.post('/brands/:brandId/research-jobs', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      category: z.enum(['GENERAL_WEB', 'MARKET_INDUSTRY', 'COMPETITOR', 'AUDIENCE_TREND', 'SPECIFIED_SITES', 'SOCIAL_DATA']),
      question: z.string().min(4),
      targetUrls: z.array(z.string()).optional(),
    })
    .parse(req.body);

  const result = await executePermittedResearch({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    category: input.category,
    question: input.question,
    targetUrls: input.targetUrls || [],
    brandContextSummary: `${brand.name}: ${brand.description || ''}`,
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.status(result.allowed ? 201 : 200).json(result);
});

router.delete('/research-jobs/:jobId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const job = await prisma.researchJob.findFirst({
    where: { id: req.params.jobId, tenantId: req.auth.tenantId },
  });
  if (!job) throw new NotFoundError('Research job not found.');
  await assertBrandScope(req.auth.tenantId, job.brandId, req.auth.userId);
  await prisma.researchJob.delete({ where: { id: job.id } });
  res.json({ deleted: true });
});

export default router;
