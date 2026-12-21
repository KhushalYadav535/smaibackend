import { prisma } from '../config/db.js';
import { createApprovalRequest, resolveApprovalNotifications } from './approvalService.js';
import { recordAudit } from './auditService.js';
import { propagateUpstreamNeedsReview } from './marketingDeliveryService.js';
import { enforceQualityGateBeforeApproval, evaluateQualityGate } from './qualityGateService.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';

export async function createCampaignRecord({
  tenantId,
  businessId,
  brandId,
  strategyId = null,
  sourceStrategyVersion = null,
  sourceLinks = [],
  origin = 'AGENCY_GENERATED',
  name,
  sourceWorkflowId = null,
  idempotencyKey = null,
  userId = null,
  versionPayload,
  submitForApproval = false,
  correlationId = null,
}) {
  // Z52: Idempotent guard so re-running/resuming a workflow stage never creates duplicate campaigns
  const resolvedIdemKey = idempotencyKey || (sourceWorkflowId ? `wf_campaign:${sourceWorkflowId}` : null);
  if (resolvedIdemKey || sourceWorkflowId) {
    const existing = await prisma.campaign.findFirst({
      where: {
        tenantId,
        OR: [
          ...(resolvedIdemKey ? [{ idempotencyKey: resolvedIdemKey }] : []),
          ...(sourceWorkflowId ? [{ sourceWorkflowId }] : []),
        ],
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
        strategy: { select: { id: true, title: true, status: true } },
      },
    });
    if (existing) return existing;
  }

  // Link to active/approved brand strategy automatically if omitted
  let resolvedStrategyId = strategyId;
  let resolvedStrategyVersion = sourceStrategyVersion;
  if (!resolvedStrategyId) {
    const activeStrat = await prisma.marketingStrategy.findFirst({
      where: { tenantId, brandId, status: { in: ['ACTIVE', 'APPROVED'] } },
      orderBy: { updatedAt: 'desc' },
    });
    if (activeStrat) {
      resolvedStrategyId = activeStrat.id;
      resolvedStrategyVersion = resolvedStrategyVersion ?? activeStrat.currentVersion;
    }
  } else if (!resolvedStrategyVersion) {
    const linkedStrat = await prisma.marketingStrategy.findFirst({
      where: { id: resolvedStrategyId, tenantId },
      select: { currentVersion: true },
    });
    resolvedStrategyVersion = linkedStrat?.currentVersion ?? null;
  }

  // Z121 / Z126: Prevent duplicate automated campaigns/approvals for the same (brand, strategy, strategyVersion)
  // whether the existing non-cancelled campaign was created manually or by an automated workflow.
  if (origin === 'AGENCY_GENERATED' && sourceWorkflowId && resolvedStrategyId) {
    const existingForStrategy = await prisma.campaign.findFirst({
      where: {
        tenantId,
        brandId,
        strategyId: resolvedStrategyId,
        status: { notIn: ['CANCELLED'] },
        ...(resolvedStrategyVersion !== null
          ? {
              OR: [
                { sourceStrategyVersion: resolvedStrategyVersion },
                { sourceStrategyVersion: null },
              ],
            }
          : {}),
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
        strategy: { select: { id: true, title: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existingForStrategy) return existingForStrategy;
  }

  let qa;
  if (submitForApproval) {
    qa = await enforceQualityGateBeforeApproval({
      tenantId,
      brandId,
      businessId,
      objectType: 'CAMPAIGN',
      objectId: `draft_camp_${Date.now()}`,
      objectVersion: 1,
      payload: { name, ...versionPayload },
    });
  } else {
    try {
      qa = await evaluateQualityGate({
        tenantId,
        brandId,
        businessId,
        objectType: 'CAMPAIGN',
        objectId: `draft_camp_${Date.now()}`,
        objectVersion: 1,
        payload: { name, ...versionPayload },
      });
    } catch {
      qa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED' };
    }
  }

  const initialStatus = submitForApproval ? 'IN_REVIEW' : 'BRIEF_DRAFT';

  const campaign = await prisma.$transaction(async (tx) => {
    const created = await tx.campaign.create({
      data: {
        tenantId,
        businessId,
        brandId,
        strategyId: resolvedStrategyId,
        sourceStrategyVersion: resolvedStrategyVersion,
        origin,
        sourceLinks,
        name,
        status: initialStatus,
        currentVersion: 1,
        sourceWorkflowId,
        idempotencyKey: resolvedIdemKey,
        createdById: userId,
      },
    });

    await tx.campaignVersion.create({
      data: {
        tenantId,
        campaignId: created.id,
        version: 1,
        objective: versionPayload.objective || '',
        audience: versionPayload.audience || '',
        coreMessage: versionPayload.coreMessage || '',
        offerCta: versionPayload.offerCta || '',
        channels: versionPayload.channels || [],
        startDate: versionPayload.startDate ? new Date(versionPayload.startDate) : null,
        endDate: versionPayload.endDate ? new Date(versionPayload.endDate) : null,
        optionalBudget: versionPayload.optionalBudget ?? null,
        currency: versionPayload.currency || 'USD',
        contentRequirements: versionPayload.contentRequirements || [],
        milestones: versionPayload.milestones || [],
        successMetrics: versionPayload.successMetrics || [],
        dependencies: versionPayload.dependencies || [],
        assumptions: versionPayload.assumptions || [],
        risks: versionPayload.risks || [],
        rationale: versionPayload.rationale || '',
        evidenceRefs: versionPayload.evidenceRefs || [],
        qualityChecks: versionPayload.qualityChecks || [],
        qualityGateStatus: qa.qualityGateStatus,
        status: initialStatus,
        createdById: userId,
      },
    });

    return tx.campaign.findUnique({
      where: { id: created.id },
      include: {
        versions: { orderBy: { version: 'desc' } },
        strategy: { select: { id: true, title: true, status: true } },
      },
    });
  });

  const safeCampTitle = `Campaign: ${String(campaign.name || '').replace(/\bundefined\b/gi, '').replace(/^\s*[-—:]+\s*/, '').trim() || 'Brand Campaign'}`;
  if (submitForApproval) {
    await createApprovalRequest({
      tenantId,
      businessId,
      brandId,
      objectType: 'CAMPAIGN',
      objectId: campaign.id,
      objectVersion: 1,
      title: safeCampTitle,
      summary: versionPayload.objective || 'Review generated campaign brief.',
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
    action: 'CAMPAIGN_CREATED',
    objectType: 'CAMPAIGN',
    objectId: campaign.id,
    objectVersion: 1,
    correlationId,
  });

  return campaign;
}

export async function updateCampaignRecord({
  tenantId,
  campaignId,
  name,
  status,
  versionPayload = {},
  userId,
  expectedVersion = null,
  correlationId = null,
}) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, tenantId },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  if (!campaign) throw new NotFoundError('Campaign not found.');
  if (expectedVersion && campaign.currentVersion !== expectedVersion) {
    throw new ConflictError('Campaign version changed concurrently.');
  }
  if (['CANCELLED', 'COMPLETED'].includes(campaign.status)) {
    throw new ValidationError(`Campaign is ${campaign.status} and cannot be edited or reopened.`);
  }

  // Operational state transitions on an already approved campaign (including resuming from ON_HOLD)
  if (status && Object.keys(versionPayload).length === 0 && !name) {
    if (['IN_PREPARATION', 'READY', 'COMPLETED'].includes(status)) {
      const statusAllowed = ['APPROVED', 'IN_PREPARATION', 'READY'].includes(campaign.status);
      const isResumingApprovedHold =
        campaign.status === 'ON_HOLD' &&
        (campaign.versions.some((v) =>
          ['APPROVED', 'IN_PREPARATION', 'READY', 'ON_HOLD', 'COMPLETED'].includes(v.status)
        ) ||
          Boolean(
            await prisma.approval.findFirst({
              where: {
                tenantId,
                objectType: 'CAMPAIGN',
                objectId: campaign.id,
                status: 'APPROVED',
              },
              select: { id: true },
            })
          ));

      if (!statusAllowed && !isResumingApprovedHold) {
        throw new ValidationError(`Campaign must be APPROVED before moving to ${status}.`);
      }
    }
    const updatedState = await prisma.campaign.update({
      where: { id: campaign.id },
      data: { status },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    await prisma.campaignVersion.updateMany({
      where: { campaignId: campaign.id, version: campaign.currentVersion },
      data: { status },
    });
    if (status === 'CANCELLED') {
      const pendingApprovals = await prisma.approval.findMany({
        where: { tenantId, objectType: 'CAMPAIGN', objectId: campaign.id, status: 'PENDING' },
        select: { id: true },
      });
      if (pendingApprovals.length > 0) {
        const ids = pendingApprovals.map((a) => a.id);
        await prisma.approval.updateMany({
          where: { id: { in: ids } },
          data: { status: 'WITHDRAWN' },
        });
        await resolveApprovalNotifications({
          tenantId,
          brandId: campaign.brandId,
          approvalIds: ids,
          title: `Campaign: ${campaign.name}`,
        });
      }
    }
    await recordAudit({
      tenantId,
      businessId: campaign.businessId,
      brandId: campaign.brandId,
      actorId: userId,
      action: `CAMPAIGN_STATUS_${status}`,
      objectType: 'CAMPAIGN',
      objectId: campaign.id,
      objectVersion: campaign.currentVersion,
      correlationId,
    });
    return updatedState;
  }

  const latest = campaign.versions[0];
  const needsNewVersion = !['IDEA', 'BRIEF_DRAFT', 'CHANGES_REQUESTED'].includes(campaign.status);
  const targetVersion = needsNewVersion ? campaign.currentVersion + 1 : campaign.currentVersion;

  const merged = {
    objective: versionPayload.objective ?? latest?.objective ?? '',
    audience: versionPayload.audience ?? latest?.audience ?? '',
    coreMessage: versionPayload.coreMessage ?? latest?.coreMessage ?? '',
    offerCta: versionPayload.offerCta ?? latest?.offerCta ?? '',
    channels: versionPayload.channels ?? latest?.channels ?? [],
    startDate: versionPayload.startDate ? new Date(versionPayload.startDate) : latest?.startDate ?? null,
    endDate: versionPayload.endDate ? new Date(versionPayload.endDate) : latest?.endDate ?? null,
    optionalBudget: versionPayload.optionalBudget !== undefined ? versionPayload.optionalBudget : latest?.optionalBudget ?? null,
    currency: versionPayload.currency ?? latest?.currency ?? 'USD',
    contentRequirements: versionPayload.contentRequirements ?? latest?.contentRequirements ?? [],
    milestones: versionPayload.milestones ?? latest?.milestones ?? [],
    successMetrics: versionPayload.successMetrics ?? latest?.successMetrics ?? [],
    dependencies: versionPayload.dependencies ?? latest?.dependencies ?? [],
    assumptions: versionPayload.assumptions ?? latest?.assumptions ?? [],
    risks: versionPayload.risks ?? latest?.risks ?? [],
    rationale: versionPayload.rationale ?? latest?.rationale ?? '',
    evidenceRefs: versionPayload.evidenceRefs ?? latest?.evidenceRefs ?? [],
    qualityChecks: versionPayload.qualityChecks ?? latest?.qualityChecks ?? [],
  };

  let editQa;
  try {
    editQa = await evaluateQualityGate({
      tenantId,
      brandId: campaign.brandId,
      businessId: campaign.businessId,
      objectType: 'CAMPAIGN',
      objectId: campaign.id,
      objectVersion: targetVersion,
      payload: { name: name ?? campaign.name, ...merged },
    });
  } catch {
    editQa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED' };
  }

  let withdrawnApprovalIds = [];
  const updated = await prisma.$transaction(async (tx) => {
    if (needsNewVersion) {
      await tx.campaignVersion.create({
        data: {
          tenantId,
          campaignId: campaign.id,
          version: targetVersion,
          ...merged,
          qualityGateStatus: editQa.qualityGateStatus,
          status: 'BRIEF_DRAFT',
          createdById: userId,
        },
      });
      // Z99: Withdraw stale PENDING approvals for older campaign versions when saving a newer brief version
      const staleApprovals = await tx.approval.findMany({
        where: {
          tenantId,
          objectType: 'CAMPAIGN',
          objectId: campaign.id,
          status: 'PENDING',
          objectVersion: { lt: targetVersion },
        },
        select: { id: true },
      });
      withdrawnApprovalIds = staleApprovals.map((a) => a.id);
      if (withdrawnApprovalIds.length > 0) {
        await tx.approval.updateMany({
          where: { id: { in: withdrawnApprovalIds }, tenantId },
          data: { status: 'WITHDRAWN', policy: `SUPERSEDED_BY_V${targetVersion}` },
        });
      }
    } else if (latest) {
      await tx.campaignVersion.update({
        where: { id: latest.id },
        data: { ...merged, qualityGateStatus: editQa.qualityGateStatus, status: 'BRIEF_DRAFT' },
      });
    }

    return tx.campaign.update({
      where: { id: campaign.id },
      data: {
        name: name ?? campaign.name,
        currentVersion: targetVersion,
        status: 'BRIEF_DRAFT',
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
        strategy: { select: { id: true, title: true, status: true } },
      },
    });
  });

  if (withdrawnApprovalIds.length > 0) {
    await resolveApprovalNotifications({
      tenantId,
      brandId: campaign.brandId,
      approvalIds: withdrawnApprovalIds,
      title: `Campaign: ${updated.name}`,
    }).catch(() => {});
  }

  if (needsNewVersion) {
    await propagateUpstreamNeedsReview({
      tenantId,
      businessId: campaign.businessId,
      brandId: campaign.brandId,
      sourceType: 'CAMPAIGN',
      sourceId: campaign.id,
      newVersion: targetVersion,
      reason: `Campaign brief "${updated.name}" was edited to v${targetVersion}. Downstream content plans and posts require review.`,
      userId,
      correlationId,
    });
  }

  return updated;
}

export async function submitCampaignForApproval({ tenantId, campaignId, userId, correlationId }) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, tenantId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  if (!campaign) throw new NotFoundError('Campaign not found.');
  if (['CANCELLED', 'COMPLETED'].includes(campaign.status)) {
    throw new ValidationError(`Campaign is ${campaign.status} and cannot be submitted for approval.`);
  }

  const latest = campaign.versions[0];
  const qa = await enforceQualityGateBeforeApproval({
    tenantId,
    brandId: campaign.brandId,
    businessId: campaign.businessId,
    objectType: 'CAMPAIGN',
    objectId: campaign.id,
    objectVersion: campaign.currentVersion,
    payload: { name: campaign.name, ...(latest || {}) },
  });

  await prisma.$transaction([
    prisma.campaign.update({ where: { id: campaign.id }, data: { status: 'IN_REVIEW' } }),
    prisma.campaignVersion.updateMany({
      where: { campaignId: campaign.id, version: campaign.currentVersion },
      data: { status: 'IN_REVIEW', qualityGateStatus: qa.qualityGateStatus },
    }),
  ]);

  const safeSubmitCampTitle = `Campaign: ${String(campaign.name || '').replace(/\bundefined\b/gi, '').replace(/^\s*[-—:]+\s*/, '').trim() || 'Brand Campaign'}`;
  const approval = await createApprovalRequest({
    tenantId,
    businessId: campaign.businessId,
    brandId: campaign.brandId,
    objectType: 'CAMPAIGN',
    objectId: campaign.id,
    objectVersion: campaign.currentVersion,
    title: safeSubmitCampTitle,
    summary: campaign.versions[0]?.objective || 'Campaign brief ready for human review.',
    workflowId: campaign.sourceWorkflowId,
    requestedById: userId,
    correlationId,
  });

  return { campaignId: campaign.id, version: campaign.currentVersion, approval };
}
