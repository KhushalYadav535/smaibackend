import { prisma } from '../config/db.js';
import { createApprovalRequest } from './approvalService.js';
import { recordAudit } from './auditService.js';
import { propagateUpstreamNeedsReview } from './marketingDeliveryService.js';
import { enforceQualityGateBeforeApproval, evaluateQualityGate, isGroundingWarning } from './qualityGateService.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';

export async function createStrategyRecord({
  tenantId,
  businessId,
  brandId,
  title,
  sourceWorkflowId = null,
  idempotencyKey = null,
  sourceLinks = [],
  origin = 'AGENCY_GENERATED',
  userId = null,
  versionPayload,
  submitForApproval = false,
  correlationId = null,
}) {
  // Z52: Idempotent guard so re-running/resuming a workflow stage never creates duplicate strategies
  const resolvedIdemKey = idempotencyKey || (sourceWorkflowId ? `wf_strategy:${sourceWorkflowId}` : null);
  if (resolvedIdemKey || sourceWorkflowId) {
    const existing = await prisma.marketingStrategy.findFirst({
      where: {
        tenantId,
        OR: [
          ...(resolvedIdemKey ? [{ idempotencyKey: resolvedIdemKey }] : []),
          ...(sourceWorkflowId ? [{ sourceWorkflowId }] : []),
        ],
      },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    if (existing) return existing;
  }

  let qaRes;
  if (submitForApproval) {
    qaRes = await enforceQualityGateBeforeApproval({
      tenantId,
      brandId,
      businessId,
      objectType: 'STRATEGY',
      objectId: `draft_${Date.now()}`,
      objectVersion: 1,
      payload: { title, ...versionPayload },
    });
  } else {
    try {
      qaRes = await evaluateQualityGate({
        tenantId,
        brandId,
        businessId,
        objectType: 'STRATEGY',
        objectId: `draft_${Date.now()}`,
        objectVersion: 1,
        payload: { title, ...versionPayload },
      });
    } catch {
      qaRes = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED' };
    }
  }

  const initialStatus = submitForApproval ? 'IN_REVIEW' : 'DRAFT';
  // Z180: Hold strategies with grounding warnings (unverified sustainability/personal-care/citations/drift) as NEEDS_REVIEW in QA.
  const createGroundingWarnings = (Array.isArray(qaRes?.warnings) ? qaRes.warnings : []).filter((w) => isGroundingWarning(w));
  const resolvedCreateQaStatus =
    qaRes?.qualityGateStatus === 'PASSED' && createGroundingWarnings.length > 0
      ? 'NEEDS_REVIEW'
      : qaRes.qualityGateStatus;

  const strategy = await prisma.$transaction(async (tx) => {
    const created = await tx.marketingStrategy.create({
      data: {
        tenantId,
        businessId,
        brandId,
        title,
        origin,
        sourceLinks,
        status: initialStatus,
        currentVersion: 1,
        sourceWorkflowId,
        idempotencyKey: resolvedIdemKey,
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
        qualityGateStatus: resolvedCreateQaStatus,
        qualityChecks: [
          ...((versionPayload.qualityChecks || []).filter((q) => q?.check !== 'version_title' && q?.check !== 'grounding_hold')),
          { check: 'version_title', status: 'PASS', detail: title },
          ...(createGroundingWarnings.length > 0
            ? [{ check: 'grounding_hold', status: 'WARN', detail: createGroundingWarnings.join(' | ') }]
            : []),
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

  // A1.4: Log ActivityEvent even when created directly via API outside a conversation workflow
  await prisma.activityEvent
    .create({
      data: {
        tenantId,
        businessId,
        brandId,
        workflowId: sourceWorkflowId,
        eventType: 'STRATEGY_CREATED',
        title: `Strategy created: ${strategy.title}`,
        detail: `Status: ${initialStatus} (v1)${sourceWorkflowId ? '' : ' — created from Marketing Strategy workspace'}.`,
        actorType: userId ? 'USER' : 'AGENT',
        actorId: userId,
        metadata: { strategyId: strategy.id, version: 1, submitForApproval },
        correlationId,
      },
    })
    .catch(() => {});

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

  let editQa;
  try {
    editQa = await evaluateQualityGate({
      tenantId,
      brandId: strategy.brandId,
      businessId: strategy.businessId,
      objectType: 'STRATEGY',
      objectId: strategy.id,
      objectVersion: targetVersion,
      payload: { title: title ?? strategy.title, ...mergedData },
    });
  } catch {
    editQa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED', criticalIssues: ['QA checks could not be completed.'] };
  }

  // Z167 (P1): Strategy manual-edit save must QA-block prohibited claims, junk/gibberish, guarantees, or third-party leakage
  // synchronously (matching Z157 content edit protection) — never persist failing edits or propagate NEEDS_REVIEW from blocked saves.
  if (!editQa.passed) {
    const issues = Array.isArray(editQa.criticalIssues) ? editQa.criticalIssues : [];
    const shouldBlock =
      editQa.qualityGateStatus === 'VERIFICATION_FAILED' ||
      issues.some((iss) =>
        /prohibits|unsupported or prohibited|testimonial|ugc|social proof|leader|exclusive|exclusivity|unique|superlative|third-party reference|unsafe instruction|internal markup|gibberish|keyboard-mash|repetitive filler|too short|missing/i.test(
          String(iss || '')
        )
      );
    if (shouldBlock) {
      throw new ValidationError(
        `Edit Strategy blocked by Quality Gate: ${issues.join(' | ') || 'QA checks could not be completed.'}`
      );
    }
  }

  const editGroundingWarnings = (Array.isArray(editQa?.warnings) ? editQa.warnings : []).filter((w) => isGroundingWarning(w));
  const resolvedEditQaStatus =
    editQa?.qualityGateStatus === 'PASSED' && editGroundingWarnings.length > 0
      ? 'NEEDS_REVIEW'
      : editQa.qualityGateStatus;
  if (editGroundingWarnings.length > 0) {
    mergedData.qualityChecks = [
      ...mergedData.qualityChecks.filter((q) => q?.check !== 'grounding_hold'),
      { check: 'grounding_hold', status: 'WARN', detail: editGroundingWarnings.join(' | ') },
    ];
  }

  const updated = await prisma.$transaction(async (tx) => {
    if (needsNewVersion) {
      await tx.strategyVersion.create({
        data: {
          tenantId,
          strategyId: strategy.id,
          version: targetVersion,
          ...mergedData,
          qualityGateStatus: resolvedEditQaStatus,
          status: 'DRAFT',
          createdById: userId,
        },
      });
    } else if (latest) {
      await tx.strategyVersion.update({
        where: { id: latest.id },
        data: { ...mergedData, qualityGateStatus: resolvedEditQaStatus, status: 'DRAFT' },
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

  if (needsNewVersion) {
    await propagateUpstreamNeedsReview({
      tenantId,
      businessId: strategy.businessId,
      brandId: strategy.brandId,
      sourceType: 'STRATEGY',
      sourceId: strategy.id,
      newVersion: targetVersion,
      reason: `Strategy "${updated.title}" was revised to v${targetVersion} (${updated.status}). Dependent campaigns, plans, and posts require review.`,
      userId,
      correlationId,
    });
  }

  return updated;
}

export async function submitStrategyForApproval({ tenantId, strategyId, userId, correlationId }) {
  const strategy = await prisma.marketingStrategy.findFirst({
    where: { id: strategyId, tenantId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  if (!strategy) throw new NotFoundError('Marketing strategy not found.');
  const latest = strategy.versions[0];

  const qa = await enforceQualityGateBeforeApproval({
    tenantId,
    brandId: strategy.brandId,
    businessId: strategy.businessId,
    objectType: 'STRATEGY',
    objectId: strategy.id,
    objectVersion: strategy.currentVersion,
    payload: { title: strategy.title, ...(latest || {}) },
  });

  // Z186: Preserve NEEDS_REVIEW QA hold and grounding_hold check on submit instead of overwriting back to PASSED.
  const submitGroundingWarnings = (Array.isArray(qa?.warnings) ? qa.warnings : []).filter((w) => isGroundingWarning(w));
  const resolvedSubmitQaStatus =
    qa?.qualityGateStatus === 'PASSED' && submitGroundingWarnings.length > 0
      ? 'NEEDS_REVIEW'
      : qa.qualityGateStatus;
  const existingChecks = Array.isArray(latest?.qualityChecks) ? latest.qualityChecks : [];
  const updatedQualityChecks = [
    ...existingChecks.filter((q) => q?.check !== 'grounding_hold'),
    ...(submitGroundingWarnings.length > 0
      ? [{ check: 'grounding_hold', status: 'WARN', detail: submitGroundingWarnings.join(' | ') }]
      : []),
  ];

  await prisma.$transaction([
    prisma.marketingStrategy.update({
      where: { id: strategy.id },
      data: { status: 'IN_REVIEW' },
    }),
    prisma.strategyVersion.updateMany({
      where: { strategyId: strategy.id, version: strategy.currentVersion },
      data: {
        status: 'IN_REVIEW',
        qualityGateStatus: resolvedSubmitQaStatus,
        qualityChecks: updatedQualityChecks,
      },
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
