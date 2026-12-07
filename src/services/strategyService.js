import { prisma } from '../config/db.js';
import { createApprovalRequest } from './approvalService.js';
import { recordAudit } from './auditService.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';

export async function createStrategyRecord({
  tenantId,
  businessId,
  brandId,
  title,
  sourceWorkflowId = null,
  userId = null,
  versionPayload,
  submitForApproval = false,
  correlationId = null,
}) {
  const initialStatus = submitForApproval ? 'IN_REVIEW' : 'DRAFT';

  const strategy = await prisma.$transaction(async (tx) => {
    const created = await tx.marketingStrategy.create({
      data: {
        tenantId,
        businessId,
        brandId,
        title,
        status: initialStatus,
        currentVersion: 1,
        sourceWorkflowId,
        createdById: userId,
      },
    });

    await tx.strategyVersion.create({
      data: {
        tenantId,
        strategyId: created.id,
        version: 1,
        executiveSummary: versionPayload.executiveSummary || '',
        objectives: versionPayload.objectives || [],
        audienceSegments: versionPayload.audienceSegments || [],
        painPoints: versionPayload.painPoints || [],
        positioning: versionPayload.positioning || '',
        valueProposition: versionPayload.valueProposition || '',
        messagingPillars: versionPayload.messagingPillars || [],
        channelRecommendations: versionPayload.channelRecommendations || [],
        contentPillars: versionPayload.contentPillars || [],
        campaignOpportunities: versionPayload.campaignOpportunities || [],
        measurementFramework: versionPayload.measurementFramework || [],
        rationale: versionPayload.rationale || '',
        evidenceRefs: versionPayload.evidenceRefs || [],
        assumptions: versionPayload.assumptions || [],
        risks: versionPayload.risks || [],
        priorities: versionPayload.priorities || [],
        qualityChecks: [
          ...((versionPayload.qualityChecks || []).filter((q) => q?.check !== 'version_title')),
          { check: 'version_title', status: 'PASS', detail: title },
        ],
        status: initialStatus,
        createdById: userId,
      },
    });

    return tx.marketingStrategy.findUnique({
      where: { id: created.id },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
  });

  if (submitForApproval) {
    await createApprovalRequest({
      tenantId,
      businessId,
      brandId,
      objectType: 'STRATEGY',
      objectId: strategy.id,
      objectVersion: 1,
      title: `Strategy: ${strategy.title}`,
      summary: versionPayload.executiveSummary || 'Review generated marketing strategy.',
      workflowId: sourceWorkflowId,
      requestedById: userId,
      correlationId,
    });
  }

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    action: 'STRATEGY_CREATED',
    objectType: 'STRATEGY',
    objectId: strategy.id,
    objectVersion: 1,
    correlationId,
  });

  return strategy;
}

/**
 * Edits a strategy. Editing an APPROVED/ACTIVE/IN_REVIEW strategy creates a new DRAFT version
 * without mutating the approved snapshot (v2.0 Section 14).
 */
export async function updateStrategyRecord({
  tenantId,
  strategyId,
  title,
  versionPayload,
  userId,
  expectedVersion = null,
  correlationId = null,
}) {
  const strategy = await prisma.marketingStrategy.findFirst({
    where: { id: strategyId, tenantId },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  if (!strategy) throw new NotFoundError('Marketing strategy not found.');
  if (expectedVersion && strategy.currentVersion !== expectedVersion) {
    throw new ConflictError('Strategy has been modified concurrently. Reload the latest version.');
  }

  const latest = strategy.versions[0];
  const needsNewVersion = !['DRAFT', 'CHANGES_REQUESTED'].includes(strategy.status);
  const targetVersion = needsNewVersion ? strategy.currentVersion + 1 : strategy.currentVersion;

  const mergedData = {
    executiveSummary: versionPayload.executiveSummary ?? latest?.executiveSummary ?? '',
    objectives: versionPayload.objectives ?? latest?.objectives ?? [],
    audienceSegments: versionPayload.audienceSegments ?? latest?.audienceSegments ?? [],
    painPoints: versionPayload.painPoints ?? latest?.painPoints ?? [],
    positioning: versionPayload.positioning ?? latest?.positioning ?? '',
    valueProposition: versionPayload.valueProposition ?? latest?.valueProposition ?? '',
    messagingPillars: versionPayload.messagingPillars ?? latest?.messagingPillars ?? [],
    channelRecommendations: versionPayload.channelRecommendations ?? latest?.channelRecommendations ?? [],
    contentPillars: versionPayload.contentPillars ?? latest?.contentPillars ?? [],
    campaignOpportunities: versionPayload.campaignOpportunities ?? latest?.campaignOpportunities ?? [],
    measurementFramework: versionPayload.measurementFramework ?? latest?.measurementFramework ?? [],
    rationale: versionPayload.rationale ?? latest?.rationale ?? '',
    evidenceRefs: versionPayload.evidenceRefs ?? latest?.evidenceRefs ?? [],
    assumptions: versionPayload.assumptions ?? latest?.assumptions ?? [],
    risks: versionPayload.risks ?? latest?.risks ?? [],
    priorities: versionPayload.priorities ?? latest?.priorities ?? [],
    qualityChecks: [
      ...((versionPayload.qualityChecks ?? latest?.qualityChecks ?? []).filter((q) => q?.check !== 'version_title')),
      { check: 'version_title', status: 'PASS', detail: title ?? strategy.title },
    ],
  };

  const updated = await prisma.$transaction(async (tx) => {
    if (needsNewVersion) {
      await tx.strategyVersion.create({
        data: {
          tenantId,
          strategyId: strategy.id,
          version: targetVersion,
          ...mergedData,
          status: 'DRAFT',
          createdById: userId,
        },
      });
    } else if (latest) {
      await tx.strategyVersion.update({
        where: { id: latest.id },
        data: { ...mergedData, status: 'DRAFT' },
      });
    }

    return tx.marketingStrategy.update({
      where: { id: strategy.id },
      data: {
        title: title ?? strategy.title,
        currentVersion: targetVersion,
        status: 'DRAFT',
      },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
  });

  await recordAudit({
    tenantId,
    businessId: strategy.businessId,
    brandId: strategy.brandId,
    actorId: userId,
    action: needsNewVersion ? 'STRATEGY_NEW_VERSION_DRAFTED' : 'STRATEGY_DRAFT_UPDATED',
    objectType: 'STRATEGY',
    objectId: strategy.id,
    objectVersion: targetVersion,
    correlationId,
  });

  return updated;
}

export async function submitStrategyForApproval({ tenantId, strategyId, userId, correlationId }) {
  const strategy = await prisma.marketingStrategy.findFirst({
    where: { id: strategyId, tenantId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  if (!strategy) throw new NotFoundError('Marketing strategy not found.');
  const latest = strategy.versions[0];

  await prisma.$transaction([
    prisma.marketingStrategy.update({
      where: { id: strategy.id },
      data: { status: 'IN_REVIEW' },
    }),
    prisma.strategyVersion.updateMany({
      where: { strategyId: strategy.id, version: strategy.currentVersion },
      data: { status: 'IN_REVIEW' },
    }),
  ]);

  const approval = await createApprovalRequest({
    tenantId,
    businessId: strategy.businessId,
    brandId: strategy.brandId,
    objectType: 'STRATEGY',
    objectId: strategy.id,
    objectVersion: strategy.currentVersion,
    title: `Strategy: ${strategy.title}`,
    summary: latest?.executiveSummary || 'Marketing strategy submitted for approval.',
    workflowId: strategy.sourceWorkflowId,
    requestedById: userId,
    correlationId,
  });

  return { strategyId: strategy.id, version: strategy.currentVersion, approval };
}

export async function activateApprovedStrategy({ tenantId, strategyId, userId, correlationId }) {
  const strategy = await prisma.marketingStrategy.findFirst({
    where: { id: strategyId, tenantId },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  if (!strategy) throw new NotFoundError('Marketing strategy not found.');
  if (!['APPROVED', 'ACTIVE'].includes(strategy.status)) {
    throw new ValidationError('Only APPROVED strategies can be activated.');
  }

  await prisma.$transaction([
    prisma.marketingStrategy.updateMany({
      where: { tenantId, brandId: strategy.brandId, status: 'ACTIVE', id: { not: strategy.id } },
      data: { status: 'SUPERSEDED' },
    }),
    prisma.marketingStrategy.update({
      where: { id: strategy.id },
      data: { status: 'ACTIVE' },
    }),
    prisma.strategyVersion.updateMany({
      where: { strategyId: strategy.id, version: strategy.currentVersion },
      data: { status: 'ACTIVE' },
    }),
  ]);

  await recordAudit({
    tenantId,
    businessId: strategy.businessId,
    brandId: strategy.brandId,
    actorId: userId,
    action: 'STRATEGY_ACTIVATED',
    objectType: 'STRATEGY',
    objectId: strategy.id,
    objectVersion: strategy.currentVersion,
    correlationId,
  });

  return prisma.marketingStrategy.findFirst({
    where: { id: strategy.id },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
}
