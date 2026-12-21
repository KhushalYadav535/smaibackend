import { prisma } from '../config/db.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';
import { recordAudit } from './auditService.js';

/**
 * Versioned end-to-end agency workflow definition (Addendum A, FR-WF-1).
 * Data-driven stage table separating workflow structure from specialist generation.
 */
export const MARKETING_DELIVERY_WORKFLOW_SPEC = {
  code: 'marketing_delivery',
  version: '1.0.0',
  description:
    'Human-gated end-to-end marketing delivery: Strategy -> Campaign -> Content Calendar -> Content -> Export Package',
  stages: [
    {
      key: 'strategy',
      label: 'Marketing Strategy',
      objectType: 'STRATEGY',
      nextStage: 'campaign',
      approvalRequired: true,
    },
    {
      key: 'campaign',
      label: 'Campaign Plan & Brief',
      objectType: 'CAMPAIGN',
      nextStage: 'content_calendar',
      approvalRequired: true,
    },
    {
      key: 'content_calendar',
      label: '2-Week Content Calendar',
      objectType: 'CONTENT_PLAN',
      nextStage: 'content',
      approvalRequired: true,
    },
    {
      key: 'content',
      label: 'Content Creation & Copy',
      objectType: 'CONTENT',
      nextStage: 'export_package',
      approvalRequired: true,
    },
    {
      key: 'export_package',
      label: 'Export Ready Package',
      objectType: 'EXPORT_PACKAGE',
      nextStage: null,
      approvalRequired: false,
    },
  ],
};

export const APPROVAL_SUCCESSOR_STAGE = {
  STRATEGY: 'campaign',
  CAMPAIGN: 'content_calendar',
  CONTENT_PLAN: 'content',
  CONTENT: 'export_package',
};

const SOCIAL_CHANNEL_NORMALIZE_MAP = {
  LINKEDIN: 'LINKEDIN',
  INSTAGRAM: 'INSTAGRAM',
  FACEBOOK: 'FACEBOOK',
  META: 'FACEBOOK',
  X: 'X',
  TWITTER: 'X',
};

export function normalizeChannelList(rawChannels = []) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(rawChannels) ? rawChannels : []) {
    const label = typeof raw === 'string' ? raw : raw?.channel || raw?.platform || raw?.name || '';
    const key = String(label).trim().toUpperCase().replace(/\s+/g, '_');
    const canonical =
      SOCIAL_CHANNEL_NORMALIZE_MAP[key] ||
      Object.entries(SOCIAL_CHANNEL_NORMALIZE_MAP).find(([alias]) => key.includes(alias))?.[1];
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * Resolves channels from approved campaign -> approved/active strategy -> brand profile.
 * NEVER fabricates or guesses default channels (FR-WF-12).
 */
export async function resolveDeliveryChannels({ tx = prisma, tenantId, brandId, objectType, sourceObject = null }) {
  const candidates = [];
  if (sourceObject?.channels && Array.isArray(sourceObject.channels)) {
    candidates.push(...sourceObject.channels);
  }
  if (Array.isArray(sourceObject?.versions?.[0]?.channels)) {
    candidates.push(...sourceObject.versions[0].channels);
  }
  if (Array.isArray(sourceObject?.platforms)) {
    candidates.push(...sourceObject.platforms);
  }

  let normalized = normalizeChannelList(candidates);
  if (normalized.length > 0) {
    return { channels: normalized, source: objectType };
  }

  // Fallback 1: check approved/active strategy channelRecommendations
  let strategy = null;
  if (objectType === 'STRATEGY' && sourceObject) {
    strategy = sourceObject;
  } else {
    const strategyId = sourceObject?.strategyId || null;
    strategy = await tx.marketingStrategy.findFirst({
      where: strategyId
        ? { id: strategyId, tenantId }
        : { tenantId, brandId, status: { in: ['ACTIVE', 'APPROVED'] } },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      orderBy: { updatedAt: 'desc' },
    });
  }

  const stratRecs = strategy?.versions?.[0]?.channelRecommendations || [];
  normalized = normalizeChannelList(stratRecs);
  if (normalized.length > 0) {
    return { channels: normalized, source: 'APPROVED_STRATEGY' };
  }

  // Fallback 2: check Brand.preferredChannels
  const brand = await tx.brand.findFirst({
    where: { id: brandId, tenantId },
    select: { preferredChannels: true },
  });
  normalized = normalizeChannelList(brand?.preferredChannels || []);
  if (normalized.length > 0) {
    return { channels: normalized, source: 'BRAND_PROFILE' };
  }

  // Missing everywhere -> NEVER guess LINKEDIN/INSTAGRAM; pause cleanly for user choice
  return { channels: [], source: null };
}

export function buildWorkflowIdempotencyKey(objectType, objectId, objectVersion) {
  return `${String(objectType).toUpperCase()}:${objectId}:v${Number(objectVersion) || 1}`;
}

async function resolveRootWorkflowRef(tx, approval) {
  if (!approval.workflowId) {
    return {
      parentWorkflowId: null,
      rootObjectType: approval.objectType,
      rootObjectId: approval.objectId,
      conversationId: null,
      isPaused: false,
      chainCancelled: false,
    };
  }
  const parentWf = await tx.workflow.findFirst({
    where: { id: approval.workflowId, tenantId: approval.tenantId },
    select: {
      id: true,
      conversationId: true,
      rootObjectType: true,
      rootObjectId: true,
      isPaused: true,
      chainCancelledAt: true,
    },
  });
  return {
    parentWorkflowId: parentWf?.id || approval.workflowId,
    rootObjectType: parentWf?.rootObjectType || approval.objectType,
    rootObjectId: parentWf?.rootObjectId || approval.objectId,
    conversationId: parentWf?.conversationId || null,
    isPaused: Boolean(parentWf?.isPaused),
    chainCancelled: Boolean(parentWf?.chainCancelledAt),
  };
}

function buildNextStageTasks({ nextStage, approval, sourceObject, channels, brandName }) {
  if (nextStage === 'campaign') {
    const strategyVersion = approval.objectVersion;
    const rawStratTitle = String(sourceObject?.title || approval.title || 'Marketing Strategy')
      .replace(/^Strategy:\s*/i, '')
      .replace(/\bundefined\b/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    const cleanStratTitle = rawStratTitle || `${brandName} Strategy`;
    const cutTitle =
      cleanStratTitle.length <= 64
        ? cleanStratTitle
        : cleanStratTitle.slice(0, 64).replace(/\s+\S*$/, '').replace(/[\s—–:,;/-]+$/, '').trim() || cleanStratTitle.slice(0, 64);
    return {
      intent: 'CAMPAIGN_PLAN',
      title: `Campaign Plan: ${cutTitle}`,
      objective: `Create structured Campaign Plan & Brief for ${brandName} based on approved Strategy v${strategyVersion} ("${cleanStratTitle}") across channels: ${channels.join(', ')}.`,
      taskDefinitions: [
        {
          assignedCapability: 'campaign_planner',
          skillCode: 'campaign_planning_brief',
          weight: 100,
          objective: `Develop campaign brief, milestones, and messaging anchored to approved Strategy v${strategyVersion} (${cleanStratTitle}) for channels ${channels.join(', ')}.`,
          contextPackage: {
            strategyId: approval.objectId,
            strategyTitle: cleanStratTitle,
            sourceStrategyVersion: strategyVersion,
            channels,
            workflowStage: 'campaign',
          },
        },
      ],
    };
  }

  if (nextStage === 'content_calendar') {
    const campaignName = sourceObject?.name || approval.title || 'Approved Campaign';
    const campaignObj = sourceObject?.versions?.[0]?.objective || `Build 2-week editorial calendar for ${campaignName}`;
    return {
      intent: 'CONTENT_PLAN',
      title: `2-Week Content Calendar: ${campaignName.slice(0, 56)}`,
      objective: `Build 2-week Content Calendar for ${brandName} anchored to approved Campaign "${campaignName}" v${approval.objectVersion} across ${channels.join(', ')}.`,
      taskDefinitions: [
        {
          // A1.3: Run Content Strategist first to create the structured calendar & slots requiring approval
          assignedCapability: 'content_strategist',
          skillCode: 'content_plan_creation',
          weight: 100,
          objective: `${campaignObj} (2-week schedule, channels: ${channels.join(', ')}). Submit plan for approval.`,
          contextPackage: {
            campaignId: approval.objectId,
            strategyId: sourceObject?.strategyId || null,
            sourceCampaignVersion: approval.objectVersion,
            channels,
            horizonWeeks: 2,
            cadencePerWeek: 3,
            submitForApproval: true,
            workflowStage: 'content_calendar',
          },
        },
      ],
    };
  }

  if (nextStage === 'content') {
    const planTitle = sourceObject?.title || approval.title || 'Approved Content Plan';
    return {
      intent: 'CONTENT_CREATION',
      title: `Content Creation (2 Weeks): ${planTitle.slice(0, 52)}`,
      objective: `Draft ready-to-review posts and platform variants for all slots in approved 2-week Content Plan "${planTitle}" v${approval.objectVersion}.`,
      taskDefinitions: [
        {
          assignedCapability: 'content_creator',
          skillCode: 'content_creation_copy',
          weight: 100,
          objective: `Generate complete posts for approved Content Plan "${planTitle}" across ${channels.join(', ')}.`,
          contextPackage: {
            contentPlanId: approval.objectId,
            campaignId: sourceObject?.campaignId || null,
            strategyId: sourceObject?.strategyId || null,
            sourceContentPlanVersion: approval.objectVersion,
            channels,
            workflowStage: 'content',
          },
        },
      ],
    };
  }

  if (nextStage === 'export_package') {
    const topicTitle = sourceObject?.topic || approval.title || 'Approved Content';
    return {
      intent: 'PUBLISH_PREP',
      title: `Export Ready Package: ${topicTitle.slice(0, 54)}`,
      objective: `Prepare approved content "${topicTitle}" v${approval.objectVersion} for manual export (automated publishing disabled in Assist Mode).`,
      taskDefinitions: [
        {
          assignedCapability: 'publishing_assistant',
          skillCode: null,
          weight: 100,
          objective: `Compile manual export readiness package for approved content "${topicTitle}".`,
          contextPackage: {
            contentItemId: approval.objectId,
            contentVersion: approval.objectVersion,
            channels,
            workflowStage: 'export_package',
          },
        },
      ],
    };
  }

  return null;
}

/**
 * Atomically creates the next stage workflow inside the approval transaction (FR-WF-2 / FR-WF-4).
 * Guaranteed idempotent per (objectType, objectId, objectVersion) and respects chain pause/cancel.
 */
export async function enqueueNextStageInTransaction({
  tx,
  approval,
  sourceObject = null,
  actorId = null,
  correlationId = null,
}) {
  const nextStage = APPROVAL_SUCCESSOR_STAGE[approval.objectType];
  if (!nextStage) {
    return { workflow: null, created: false, skippedReason: 'NO_SUCCESSOR_STAGE' };
  }

  // Z126 / Z128: Do not auto-spawn a duplicate campaign workflow or campaign approval on strategy approval
  // when ANY non-cancelled campaign (manual OR automated, linked or brand-level) already exists for the brand/strategy.
  if (nextStage === 'campaign') {
    const existingCampaign = await tx.campaign.findFirst({
      where: {
        tenantId: approval.tenantId,
        brandId: approval.brandId,
        status: { notIn: ['CANCELLED'] },
        OR: [
          { strategyId: approval.objectId },
          { strategyId: null },
        ],
      },
      select: { id: true, name: true, status: true, origin: true },
      orderBy: { createdAt: 'desc' },
    });
    if (existingCampaign) {
      return {
        workflow: null,
        created: false,
        skippedReason: 'CAMPAIGN_ALREADY_EXISTS',
        existingCampaignId: existingCampaign.id,
        existingCampaignName: existingCampaign.name,
      };
    }
  }

  // Z75 / Z82 policy: Enforce at most ONE active non-rejected ContentPlan per (brandId, sourceStrategyVersion)
  // on automated campaign-approval dispatch so approving a second campaign never silently spawns extra plans.
  if (nextStage === 'content_calendar') {
    const stratVersion = sourceObject?.sourceStrategyVersion ?? null;
    const existingPlan = await tx.contentPlan.findFirst({
      where: {
        tenantId: approval.tenantId,
        brandId: approval.brandId,
        status: { notIn: ['REJECTED'] },
        ...(stratVersion !== null
          ? { sourceStrategyVersion: stratVersion }
          : { campaignId: approval.objectId }),
      },
      select: { id: true, title: true, version: true },
    });
    if (existingPlan) {
      return {
        workflow: null,
        created: false,
        skippedReason: 'CONTENT_PLAN_ALREADY_EXISTS',
        existingPlanId: existingPlan.id,
      };
    }
  }

  const idempotencyKey = buildWorkflowIdempotencyKey(
    approval.objectType,
    approval.objectId,
    approval.objectVersion
  );

  const existing = await tx.workflow.findUnique({
    where: { idempotencyKey },
    include: { tasks: { orderBy: { stepOrder: 'asc' } } },
  });
  if (existing) {
    return { workflow: existing, created: false, idempotentReplay: true };
  }

  const rootRef = await resolveRootWorkflowRef(tx, approval);
  if (rootRef.chainCancelled) {
    return { workflow: null, created: false, skippedReason: 'CHAIN_CANCELLED' };
  }

  // Also check if another paused workflow exists for the same root chain
  const pausedRoot = await tx.workflow.findFirst({
    where: {
      tenantId: approval.tenantId,
      rootObjectId: rootRef.rootObjectId,
      isPaused: true,
    },
    select: { id: true, pauseReason: true },
  });

  const brand = await tx.brand.findFirst({
    where: { id: approval.brandId, tenantId: approval.tenantId },
    select: { id: true, name: true },
  });
  const brandName = brand?.name || 'Brand';

  const channelResolution = await resolveDeliveryChannels({
    tx,
    tenantId: approval.tenantId,
    brandId: approval.brandId,
    objectType: approval.objectType,
    sourceObject,
  });

  const missingChannels = nextStage !== 'export_package' && channelResolution.channels.length === 0;
  const isPausedChain = Boolean(rootRef.isPaused || pausedRoot);

  const stageSpec = buildNextStageTasks({
    nextStage,
    approval,
    sourceObject,
    channels: channelResolution.channels,
    brandName,
  });
  if (!stageSpec) {
    return { workflow: null, created: false, skippedReason: 'UNMAPPED_STAGE' };
  }

  const waitingDecision = missingChannels
    ? {
        reason: 'MISSING_CHANNELS',
        missingFields: ['channels'],
        nextStage,
        prompt: `Which social channels should ${brandName} target for ${stageSpec.title} (e.g., LinkedIn, Instagram, Facebook, X)?`,
      }
    : null;

  const initialStatus = missingChannels || isPausedChain ? 'WAITING_FOR_USER' : 'READY';
  const currentStep = missingChannels
    ? 'Waiting for client channel selection'
    : isPausedChain
      ? 'Chain paused — waiting for resume'
      : stageSpec.taskDefinitions[0]?.objective || 'Queued';

  let wf;
  try {
    wf = await tx.workflow.create({
      data: {
        tenantId: approval.tenantId,
        businessId: approval.businessId,
        brandId: approval.brandId,
        conversationId: rootRef.conversationId,
        title: stageSpec.title,
        objective: stageSpec.objective,
        intent: stageSpec.intent,
        status: initialStatus,
        progressPct: 0,
        currentStep,
        nextAction: missingChannels
          ? 'Select channels to resume workflow'
          : isPausedChain
            ? 'Resume chain in Agency Activities'
            : `Running ${nextStage} step`,
        workflowDefinitionCode: MARKETING_DELIVERY_WORKFLOW_SPEC.code,
        workflowDefinitionVersion: MARKETING_DELIVERY_WORKFLOW_SPEC.version,
        workflowStage: nextStage,
        parentWorkflowId: rootRef.parentWorkflowId,
        rootObjectType: rootRef.rootObjectType,
        rootObjectId: rootRef.rootObjectId,
        isPaused: isPausedChain,
        pausedAt: isPausedChain ? new Date() : null,
        pauseReason: isPausedChain ? pausedRoot?.pauseReason || 'Workflow chain paused by user.' : null,
        waitingDecision,
        correlationId,
        idempotencyKey,
        createdById: actorId,
      },
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const winner = await tx.workflow.findUnique({
        where: { idempotencyKey },
        include: { tasks: { orderBy: { stepOrder: 'asc' } } },
      });
      if (winner) return { workflow: winner, created: false, idempotentReplay: true };
    }
    throw err;
  }

  const taskRecords = [];
  for (let i = 0; i < stageSpec.taskDefinitions.length; i++) {
    const def = stageSpec.taskDefinitions[i];
    const t = await tx.workflowTask.create({
      data: {
        tenantId: approval.tenantId,
        workflowId: wf.id,
        stepOrder: i + 1,
        weight: def.weight || 100,
        assignedCapability: def.assignedCapability,
        skillCode: def.skillCode || null,
        objective: def.objective,
        contextPackage: {
          ...(def.contextPackage || {}),
          parentApprovalId: approval.id,
          parentObjectType: approval.objectType,
          parentObjectId: approval.objectId,
          parentObjectVersion: approval.objectVersion,
        },
        dependencies: [],
        expectedOutputSchema: 'OutputEnvelopeV1',
        validationRules: ['valid_schema', 'brand_isolated'],
        approvalPolicy: 'ASSIST_MODE',
        status: missingChannels ? 'NEEDS_INPUT' : 'PENDING',
        idempotencyKey: `${idempotencyKey}_step_${i + 1}`,
      },
    });
    taskRecords.push(t);
  }

  await tx.workflowStep.createMany({
    data: stageSpec.taskDefinitions.map((def, i) => ({
      tenantId: approval.tenantId,
      workflowId: wf.id,
      stepNumber: i + 1,
      name: `${def.assignedCapability}: ${String(def.objective || '').slice(0, 96)}`,
      status: missingChannels ? 'NEEDS_INPUT' : 'PENDING',
    })),
  });

  await tx.activityEvent.create({
    data: {
      tenantId: approval.tenantId,
      businessId: approval.businessId,
      brandId: approval.brandId,
      workflowId: wf.id,
      conversationId: rootRef.conversationId,
      eventType: missingChannels ? 'WORKFLOW_WAITING_INPUT' : 'WORKFLOW_CHAIN_ADVANCED',
      title: missingChannels
        ? `Paused before ${stageSpec.title}: select channels`
        : `Advanced workflow chain -> ${stageSpec.title}`,
      detail: missingChannels
        ? waitingDecision.prompt
        : `Approval of ${approval.objectType} v${approval.objectVersion} queued ${nextStage} (${MARKETING_DELIVERY_WORKFLOW_SPEC.code} v${MARKETING_DELIVERY_WORKFLOW_SPEC.version}).`,
      actorType: 'AGENCY_MANAGER',
      actorId,
      metadata: {
        stage: nextStage,
        workflowDefinitionCode: MARKETING_DELIVERY_WORKFLOW_SPEC.code,
        workflowDefinitionVersion: MARKETING_DELIVERY_WORKFLOW_SPEC.version,
        channels: channelResolution.channels,
        channelSource: channelResolution.source,
      },
      correlationId,
    },
  });

  if (missingChannels) {
    await tx.notification.create({
      data: {
        tenantId: approval.tenantId,
        businessId: approval.businessId,
        brandId: approval.brandId,
        type: 'CLARIFICATION_REQUIRED',
        title: `Channels needed to start ${stageSpec.title}`,
        message: waitingDecision.prompt,
        reasonWhySent: `Triggered because ${approval.objectType} was approved but neither the strategy nor brand profile defines target social channels.`,
        linkPath: `/activities?workflowId=${wf.id}`,
        metadata: { workflowId: wf.id, missingFields: ['channels'] },
      },
    });
  }

  return { workflow: { ...wf, tasks: taskRecords }, created: true, missingChannels, isPausedChain };
}

/**
 * Safely kicks immediate background execution after commit and ensures any failure is visible in DB (FR-WF-6).
 */
export async function kickDispatchedWorkflow(workflow, { runWorkflowFn }) {
  if (!workflow || workflow.status !== 'READY' || workflow.isPaused) return;
  setImmediate(async () => {
    try {
      await runWorkflowFn(workflow.id, workflow.tenantId);
    } catch (err) {
      await prisma.workflow
        .updateMany({
          where: { id: workflow.id, status: { in: ['READY', 'RUNNING'] } },
          data: {
            status: 'FAILED',
            currentStep: `Failed to execute ${workflow.workflowStage || 'next step'}`,
            nextAction: err.message || 'Retry workflow in Agency Activities',
          },
        })
        .catch(() => {});
      await prisma.activityEvent
        .create({
          data: {
            tenantId: workflow.tenantId,
            businessId: workflow.businessId,
            brandId: workflow.brandId,
            workflowId: workflow.id,
            eventType: 'WORKFLOW_DISPATCH_FAILED',
            title: `Next stage failed: ${workflow.title}`,
            detail: err.message || 'Dispatch execution error.',
            actorType: 'SYSTEM',
          },
        })
        .catch(() => {});
      await prisma.notification
        .create({
          data: {
            tenantId: workflow.tenantId,
            businessId: workflow.businessId,
            brandId: workflow.brandId,
            type: 'FAILURE',
            title: `Workflow step failed: ${workflow.title}`,
            message: err.message || 'Automatic execution hit an error. Review in Agency Activities.',
            reasonWhySent: 'Reported visible execution failure for dispatched marketing_delivery workflow stage.',
            linkPath: '/activities',
            metadata: { workflowId: workflow.id },
          },
        })
        .catch(() => {});
    }
  });
}

/**
 * Periodic reconciliation job checking approved Strategy / Campaign / ContentPlan objects
 * missing their deterministic successor workflow (FR-WF-5 / FR-SC-5).
 */
export async function reconcileApprovedObjectSuccessors({
  tenantId = null,
  triggerSource = 'TIMER',
  runWorkflowFn = null,
} = {}) {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const approvals = await prisma.approval.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      status: 'APPROVED',
      objectType: { in: ['STRATEGY', 'CAMPAIGN', 'CONTENT_PLAN'] },
      updatedAt: { gte: since },
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });

  let checkedCount = 0;
  const recoveredWorkflows = [];

  for (const app of approvals) {
    checkedCount++;
    // Z129 / Z135: Never override an explicit advanceChain=false opt-out recorded at approval time.
    if (app.policy === 'CHAIN_ADVANCE_OPT_OUT') continue;
    const idemKey = buildWorkflowIdempotencyKey(app.objectType, app.objectId, app.objectVersion);
    const existingWf = await prisma.workflow.findUnique({ where: { idempotencyKey: idemKey } });
    if (existingWf) continue;

    // Confirm parent object still exists and wasn't cancelled/rejected/superseded
    let sourceObject = null;
    let isEligible = false;
    if (app.objectType === 'STRATEGY') {
      sourceObject = await prisma.marketingStrategy.findFirst({
        where: { id: app.objectId, tenantId: app.tenantId },
        include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      });
      isEligible = Boolean(sourceObject && ['APPROVED', 'ACTIVE'].includes(sourceObject.status));
    } else if (app.objectType === 'CAMPAIGN') {
      sourceObject = await prisma.campaign.findFirst({
        where: { id: app.objectId, tenantId: app.tenantId },
        include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      });
      isEligible = Boolean(
        sourceObject && ['APPROVED', 'IN_PREPARATION', 'READY'].includes(sourceObject.status)
      );
    } else if (app.objectType === 'CONTENT_PLAN') {
      sourceObject = await prisma.contentPlan.findFirst({
        where: { id: app.objectId, tenantId: app.tenantId },
      });
      isEligible = Boolean(sourceObject && sourceObject.status === 'APPROVED');
    }

    if (!isEligible) continue;

    const dispatched = await prisma.$transaction(async (tx) => {
      return enqueueNextStageInTransaction({
        tx,
        approval: app,
        sourceObject,
        actorId: app.requestedById || null,
        correlationId: `reconcile_${app.id}`,
      });
    });

    if (dispatched?.created && dispatched.workflow) {
      recoveredWorkflows.push(dispatched.workflow);
      if (runWorkflowFn) {
        await kickDispatchedWorkflow(dispatched.workflow, { runWorkflowFn });
      }
    }
  }

  await prisma.scheduledJobRun.create({
    data: {
      tenantId,
      jobCode: 'RECONCILE_APPROVED_WORKFLOWS',
      status: 'COMPLETED',
      triggerSource,
      checkedCount,
      actionedCount: recoveredWorkflows.length,
      whyRan: 'Periodic reconciliation checking approved strategies, campaigns, and content plans for missing successor workflows.',
      detail: { recoveredWorkflowIds: recoveredWorkflows.map((w) => w.id) },
      completedAt: new Date(),
    },
  });

  return {
    checkedCount,
    recoveredCount: recoveredWorkflows.length,
    recoveredWorkflowIds: recoveredWorkflows.map((w) => w.id),
  };
}

/**
 * Flags dependent downstream deliverables as NEEDS_REVIEW when an approved upstream item is edited or superseded (FR-WF-8).
 * Never auto-deletes existing downstream deliverables.
 */
export async function propagateUpstreamNeedsReview({
  tenantId,
  businessId,
  brandId,
  sourceType,
  sourceId,
  newVersion,
  reason = null,
  userId = null,
  correlationId = null,
}) {
  const note =
    reason ||
    `Upstream ${sourceType} was updated to v${newVersion}. Please review and confirm alignment.`;
  const impacted = { campaigns: 0, contentPlans: 0, contentItems: 0 };

  if (sourceType === 'STRATEGY') {
    const campRes = await prisma.campaign.updateMany({
      where: {
        tenantId,
        strategyId: sourceId,
        status: { notIn: ['CANCELLED', 'COMPLETED'] },
      },
      data: { status: 'NEEDS_REVIEW' },
    });
    impacted.campaigns = campRes.count;

    const depCampaigns = await prisma.campaign.findMany({
      where: { tenantId, strategyId: sourceId },
      select: { id: true },
    });
    const campIds = depCampaigns.map((c) => c.id);
    if (campIds.length > 0) {
      await prisma.campaignVersion.updateMany({
        where: { tenantId, campaignId: { in: campIds }, status: { notIn: ['CANCELLED', 'COMPLETED'] } },
        data: { status: 'NEEDS_REVIEW', needsReviewReason: note },
      });
    }

    const planRes = await prisma.contentPlan.updateMany({
      where: {
        tenantId,
        OR: [{ strategyId: sourceId }, ...(campIds.length > 0 ? [{ campaignId: { in: campIds } }] : [])],
        status: { notIn: ['REJECTED'] },
      },
      data: { status: 'NEEDS_REVIEW', needsReviewReason: note },
    });
    impacted.contentPlans = planRes.count;

    const depPlans = await prisma.contentPlan.findMany({
      where: {
        tenantId,
        OR: [{ strategyId: sourceId }, ...(campIds.length > 0 ? [{ campaignId: { in: campIds } }] : [])],
      },
      select: { id: true },
    });
    const planIds = depPlans.map((p) => p.id);

    if (campIds.length > 0 || planIds.length > 0) {
      const ciRes = await prisma.contentItem.updateMany({
        where: {
          tenantId,
          status: { notIn: ['ARCHIVED', 'REJECTED'] },
          OR: [
            ...(campIds.length > 0 ? [{ campaignId: { in: campIds } }] : []),
            ...(planIds.length > 0 ? [{ contentPlanId: { in: planIds } }] : []),
          ],
        },
        data: { status: 'NEEDS_REVIEW', needsReviewReason: note },
      });
      impacted.contentItems = ciRes.count;
    }
  } else if (sourceType === 'CAMPAIGN') {
    const planRes = await prisma.contentPlan.updateMany({
      where: { tenantId, campaignId: sourceId, status: { notIn: ['REJECTED'] } },
      data: { status: 'NEEDS_REVIEW', needsReviewReason: note },
    });
    impacted.contentPlans = planRes.count;

    const depPlans = await prisma.contentPlan.findMany({
      where: { tenantId, campaignId: sourceId },
      select: { id: true },
    });
    const planIds = depPlans.map((p) => p.id);

    const ciRes = await prisma.contentItem.updateMany({
      where: {
        tenantId,
        status: { notIn: ['ARCHIVED', 'REJECTED'] },
        OR: [{ campaignId: sourceId }, ...(planIds.length > 0 ? [{ contentPlanId: { in: planIds } }] : [])],
      },
      data: { status: 'NEEDS_REVIEW', needsReviewReason: note },
    });
    impacted.contentItems = ciRes.count;
  } else if (sourceType === 'CONTENT_PLAN') {
    const ciRes = await prisma.contentItem.updateMany({
      where: {
        tenantId,
        contentPlanId: sourceId,
        status: { notIn: ['ARCHIVED', 'REJECTED'] },
      },
      data: { status: 'NEEDS_REVIEW', needsReviewReason: note },
    });
    impacted.contentItems = ciRes.count;
  }

  const totalImpacted = impacted.campaigns + impacted.contentPlans + impacted.contentItems;
  if (totalImpacted > 0 && brandId) {
    await prisma.activityEvent.create({
      data: {
        tenantId,
        businessId,
        brandId,
        eventType: 'DOWNSTREAM_NEEDS_REVIEW',
        title: `${totalImpacted} downstream item(s) flagged NEEDS_REVIEW`,
        detail: note,
        actorType: userId ? 'USER' : 'SYSTEM',
        actorId: userId,
        metadata: { sourceType, sourceId, newVersion, impacted },
        correlationId,
      },
    });
    await prisma.notification.create({
      data: {
        tenantId,
        businessId,
        brandId,
        type: 'WORKFLOW_BLOCKED',
        title: `Review needed: upstream ${sourceType.toLowerCase()} changed`,
        message: note,
        reasonWhySent: `Triggered automatically when ${sourceType} was edited so existing downstream work is reviewed rather than overwritten or deleted.`,
        linkPath: '/content',
        metadata: { sourceType, sourceId, newVersion, impacted },
      },
    });
  }

  return impacted;
}

/**
 * Pause, Resume, or Cancel a workflow or its entire delivery chain (FR-WF-9).
 */
export async function pauseWorkflowChain({ tenantId, workflowId, reason = 'Paused by client.', userId = null, correlationId = null }) {
  const wf = await prisma.workflow.findFirst({ where: { id: workflowId, tenantId } });
  if (!wf) throw new NotFoundError('Workflow not found.');
  if (['COMPLETED', 'CANCELLED'].includes(wf.status)) {
    throw new ConflictError(`Cannot pause a ${wf.status} workflow.`);
  }

  const updated = await prisma.workflow.update({
    where: { id: wf.id },
    data: {
      isPaused: true,
      pausedAt: new Date(),
      pauseReason: reason,
      status: wf.status === 'RUNNING' ? 'RUNNING' : 'WAITING_FOR_USER',
      nextAction: 'Paused by client — click Resume in Agency Activities to continue',
    },
  });

  await prisma.activityEvent.create({
    data: {
      tenantId,
      businessId: wf.businessId,
      brandId: wf.brandId,
      workflowId: wf.id,
      eventType: 'WORKFLOW_PAUSED',
      title: `Workflow paused: ${wf.title}`,
      detail: reason,
      actorType: 'USER',
      actorId: userId,
      correlationId,
    },
  });
  await recordAudit({
    tenantId,
    businessId: wf.businessId,
    brandId: wf.brandId,
    actorId: userId,
    action: 'WORKFLOW_PAUSED',
    objectType: 'WORKFLOW',
    objectId: wf.id,
    correlationId,
  });

  return updated;
}

export async function resumeWorkflowChain({
  tenantId,
  workflowId,
  channels = null,
  resolutionNote = null,
  userId = null,
  correlationId = null,
  runWorkflowFn = null,
}) {
  const wf = await prisma.workflow.findFirst({
    where: { id: workflowId, tenantId },
    include: { tasks: { orderBy: { stepOrder: 'asc' } } },
  });
  if (!wf) throw new NotFoundError('Workflow not found.');
  if (wf.status === 'CANCELLED' || wf.chainCancelledAt) {
    throw new ConflictError('Cancelled workflows cannot be resumed.');
  }

  const resolvedChannels = channels ? normalizeChannelList(channels) : [];
  if (resolvedChannels.length > 0) {
    // Also persist onto brand preferredChannels if currently empty so downstream stages inherit them
    const brand = await prisma.brand.findFirst({ where: { id: wf.brandId, tenantId } });
    if (brand && (!Array.isArray(brand.preferredChannels) || brand.preferredChannels.length === 0)) {
      await prisma.brand.update({
        where: { id: brand.id },
        data: { preferredChannels: resolvedChannels },
      });
    }
    for (const task of wf.tasks) {
      if (task.status === 'NEEDS_INPUT' || task.status === 'PENDING') {
        const ctxPkg = (task.contextPackage && typeof task.contextPackage === 'object' ? task.contextPackage : {});
        await prisma.workflowTask.update({
          where: { id: task.id },
          data: {
            status: 'PENDING',
            contextPackage: {
              ...ctxPkg,
              channels: resolvedChannels,
              platforms: resolvedChannels,
              channelsExplicitlyEmpty: false,
            },
          },
        });
      }
    }
  } else if (wf.waitingDecision?.reason === 'MISSING_CHANNELS') {
    throw new ValidationError('Provide channels (e.g., ["LINKEDIN"]) to resolve missing channel input before resuming.');
  }

  // Re-open any NEEDS_INPUT tasks when user provides resolution input
  await prisma.workflowTask.updateMany({
    where: { workflowId: wf.id, tenantId, status: 'NEEDS_INPUT' },
    data: { status: 'PENDING' },
  });
  await prisma.workflowStep.updateMany({
    where: { workflowId: wf.id, tenantId, status: 'NEEDS_INPUT' },
    data: { status: 'PENDING' },
  });

  const updated = await prisma.workflow.update({
    where: { id: wf.id },
    data: {
      isPaused: false,
      pausedAt: null,
      pauseReason: null,
      waitingDecision: null,
      status: 'READY',
      currentStep: resolutionNote || 'Resumed — queued for execution',
      nextAction: 'Executing queued specialist tasks',
    },
    include: { tasks: { orderBy: { stepOrder: 'asc' } } },
  });

  await prisma.activityEvent.create({
    data: {
      tenantId,
      businessId: wf.businessId,
      brandId: wf.brandId,
      workflowId: wf.id,
      eventType: 'WORKFLOW_RESUMED',
      title: `Workflow resumed: ${wf.title}`,
      detail: resolutionNote || (resolvedChannels.length ? `Resolved channels: ${resolvedChannels.join(', ')}` : 'Resumed by client'),
      actorType: 'USER',
      actorId: userId,
      correlationId,
    },
  });
  await recordAudit({
    tenantId,
    businessId: wf.businessId,
    brandId: wf.brandId,
    actorId: userId,
    action: 'WORKFLOW_RESUMED',
    objectType: 'WORKFLOW',
    objectId: wf.id,
    correlationId,
  });

  if (runWorkflowFn) {
    await kickDispatchedWorkflow(updated, { runWorkflowFn });
  }
  return updated;
}

export async function cancelWorkflowChain({
  tenantId,
  workflowId,
  reason = 'Cancelled by client.',
  userId = null,
  correlationId = null,
}) {
  const wf = await prisma.workflow.findFirst({ where: { id: workflowId, tenantId } });
  if (!wf) throw new NotFoundError('Workflow not found.');

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const relatedIds = [wf.id];
    if (wf.rootObjectId) {
      const chainWfs = await tx.workflow.findMany({
        where: {
          tenantId,
          rootObjectId: wf.rootObjectId,
          status: { in: ['CREATED', 'READY', 'RUNNING', 'WAITING_FOR_USER', 'BLOCKED'] },
        },
        select: { id: true },
      });
      for (const cw of chainWfs) {
        if (!relatedIds.includes(cw.id)) relatedIds.push(cw.id);
      }
    }

    await tx.workflow.updateMany({
      where: { id: { in: relatedIds }, tenantId, status: { notIn: ['COMPLETED'] } },
      data: {
        status: 'CANCELLED',
        isPaused: false,
        chainCancelledAt: now,
        pauseReason: reason,
        nextAction: null,
        currentStep: 'Cancelled by user',
      },
    });
    await tx.workflowTask.updateMany({
      where: { workflowId: { in: relatedIds }, tenantId, status: { notIn: ['SUCCEEDED', 'FAILED'] } },
      data: { status: 'CANCELLED' },
    });
    await tx.activityEvent.create({
      data: {
        tenantId,
        businessId: wf.businessId,
        brandId: wf.brandId,
        workflowId: wf.id,
        eventType: 'WORKFLOW_CANCELLED',
        title: `Workflow chain cancelled: ${wf.title}`,
        detail: reason,
        actorType: 'USER',
        actorId: userId,
        metadata: { cancelledWorkflowIds: relatedIds },
        correlationId,
      },
    });
  });

  return prisma.workflow.findFirst({ where: { id: wf.id, tenantId } });
}
