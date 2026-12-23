import { prisma } from '../config/db.js';
import { createNotification, recordAudit } from './auditService.js';
import { enqueueNextStageInTransaction, kickDispatchedWorkflow } from './marketingDeliveryService.js';
import { extractAssetQaWarnings } from './qualityGateService.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';

export async function resolveApprovalNotifications({ tenantId, brandId = null, approvalIds = [], title = null }) {
  try {
    const idSet = new Set((approvalIds || []).filter(Boolean));
    const candidates = await prisma.notification.findMany({
      where: {
        tenantId,
        ...(brandId ? { brandId } : {}),
        isRead: false,
        type: { in: ['APPROVAL_REQUIRED', 'DELIVERABLE_READY'] },
      },
      select: { id: true, title: true, metadata: true },
    });
    const toMarkIds = candidates
      .filter((n) => {
        const metaId = n.metadata && typeof n.metadata === 'object' ? n.metadata.approvalId : null;
        if (metaId && idSet.has(metaId)) return true;
        if (title && n.title === `Approval needed: ${title}`) return true;
        return false;
      })
      .map((n) => n.id);
    if (toMarkIds.length > 0) {
      await prisma.notification.updateMany({
        where: { id: { in: toMarkIds } },
        data: { isRead: true },
      });
    }
  } catch {
    // Non-critical notification read sync
  }
}

export async function createApprovalRequest({
  tenantId,
  businessId,
  brandId,
  objectType,
  objectId,
  objectVersion,
  title,
  summary,
  workflowId = null,
  requestedById = null,
  policy = 'HUMAN_APPROVAL_REQUIRED',
  correlationId = null,
}) {
  // Automatically withdraw stale PENDING approvals for older versions of the same object
  const stalePending = await prisma.approval.findMany({
    where: {
      tenantId,
      objectType,
      objectId,
      status: 'PENDING',
      objectVersion: { not: objectVersion },
    },
    select: { id: true, title: true },
  });
  if (stalePending.length > 0) {
    await prisma.approval.updateMany({
      where: { id: { in: stalePending.map((a) => a.id) } },
      data: { status: 'WITHDRAWN' },
    });
    await resolveApprovalNotifications({
      tenantId,
      brandId,
      approvalIds: stalePending.map((a) => a.id),
    });
  }

  // Avoid duplicate pending approvals for the exact same version
  const existing = await prisma.approval.findFirst({
    where: {
      tenantId,
      objectType,
      objectId,
      objectVersion,
      status: 'PENDING',
    },
  });
  if (existing) return existing;

  const safeTitle =
    String(title || '')
      .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
      .replace(/\bundefined\b/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim() || `${objectType.replace(/_/g, ' ')} Review`;

  const approval = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType,
      objectId,
      objectVersion,
      title: safeTitle,
      summary,
      workflowId,
      requestedById,
      status: 'PENDING',
      policy,
    },
  });

  await createNotification({
    tenantId,
    businessId,
    brandId,
    type: 'APPROVAL_REQUIRED',
    title: `Approval needed: ${safeTitle}`,
    message: `${objectType} v${objectVersion} is awaiting your review and decision.`,
    linkPath: '/activities?tab=approvals',
    dedupeKey: `appobj::${objectType}::${objectId}::v${objectVersion}`,
    metadata: { approvalId: approval.id, objectType, objectId, objectVersion },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: requestedById,
    actorType: requestedById ? 'USER' : 'SYSTEM',
    action: 'APPROVAL_REQUESTED',
    objectType,
    objectId,
    objectVersion,
    details: { approvalId: approval.id },
    correlationId,
  });

  return approval;
}

// Z193: Revert an IN_REVIEW deliverable back to DRAFT whenever its approval is withdrawn/dismissed so it can be edited or resubmitted.
export async function revertWithdrawnObjectToDraft({ tx, approval, tenantId }) {
  if (!approval || !tenantId) return null;
  if (approval.objectType === 'STRATEGY') {
    const strategy = await tx.marketingStrategy.findFirst({
      where: { id: approval.objectId, tenantId },
    });
    if (strategy && strategy.status === 'IN_REVIEW' && strategy.currentVersion === approval.objectVersion) {
      await tx.strategyVersion.updateMany({
        where: { strategyId: strategy.id, version: approval.objectVersion, status: 'IN_REVIEW' },
        data: { status: 'DRAFT' },
      });
      return tx.marketingStrategy.update({
        where: { id: strategy.id },
        data: { status: 'DRAFT' },
      });
    }
  } else if (approval.objectType === 'CAMPAIGN') {
    const campaign = await tx.campaign.findFirst({
      where: { id: approval.objectId, tenantId },
    });
    if (campaign && campaign.status === 'IN_REVIEW' && campaign.currentVersion === approval.objectVersion) {
      await tx.campaignVersion.updateMany({
        where: { campaignId: campaign.id, version: approval.objectVersion, status: 'IN_REVIEW' },
        data: { status: 'DRAFT' },
      });
      return tx.campaign.update({
        where: { id: campaign.id },
        data: { status: 'DRAFT' },
      });
    }
  } else if (approval.objectType === 'CONTENT_PLAN') {
    const plan = await tx.contentPlan.findFirst({
      where: { id: approval.objectId, tenantId },
    });
    if (plan && plan.status === 'IN_REVIEW' && plan.version === approval.objectVersion) {
      return tx.contentPlan.update({
        where: { id: plan.id },
        data: { status: 'DRAFT' },
      });
    }
  } else if (approval.objectType === 'CONTENT') {
    const content = await tx.contentItem.findFirst({
      where: { id: approval.objectId, tenantId },
    });
    if (content && content.status === 'IN_REVIEW' && content.currentVersion === approval.objectVersion) {
      await tx.contentVersion.updateMany({
        where: { contentItemId: content.id, version: approval.objectVersion, status: 'IN_REVIEW' },
        data: { status: 'DRAFT' },
      });
      return tx.contentItem.update({
        where: { id: content.id },
        data: { status: 'DRAFT' },
      });
    }
  }
  return null;
}

export async function decideApproval({
  tenantId,
  approvalId,
  userId,
  userRole,
  decision,
  comments = '',
  activateStrategy = true,
  advanceChain = true,
  acknowledgeVisualWarnings = false,
  correlationId = null,
}) {
  if (!['OWNER', 'ADMIN', 'APPROVER'].includes(userRole)) {
    throw new ForbiddenError('Only Owner, Admin, or Approver roles can decide approvals.');
  }

  const approval = await prisma.approval.findFirst({
    where: { id: approvalId, tenantId },
  });
  if (!approval) throw new NotFoundError('Approval request not found.');
  if (approval.status !== 'PENDING') {
    throw new ConflictError(`Approval is already ${approval.status} and cannot be decided again.`);
  }
  if (['REJECTED', 'CHANGES_REQUESTED'].includes(decision) && !comments?.trim()) {
    throw new ValidationError('Comments are required when rejecting or requesting changes.');
  }

  const { nextApproval, dispatched, supersededApprovalIds } = await prisma.$transaction(async (tx) => {
    const claimed = await tx.approval.updateMany({
      where: { id: approval.id, tenantId, status: 'PENDING' },
      data: {
        status: decision,
        // Z129 / Z135: Persist opt-out so background reconciliation never silently re-spawns skipped stages.
        ...(decision === 'APPROVED' && advanceChain === false
          ? { policy: 'CHAIN_ADVANCE_OPT_OUT' }
          : {}),
      },
    });
    if (claimed.count === 0) {
      throw new ConflictError('Approval was already decided concurrently.');
    }

    await tx.approvalDecision.create({
      data: {
        tenantId,
        approvalId: approval.id,
        decidedById: userId,
        decision,
        comments: comments || null,
      },
    });

    const nextApproval = await tx.approval.findUnique({
      where: { id: approval.id },
      include: { decisions: true },
    });

    // Z93: When a newer version is APPROVED, supersede any stale PENDING approvals for older versions of the same object
    let supersededApprovalIds = [];
    if (decision === 'APPROVED' && ['STRATEGY', 'CAMPAIGN', 'CONTENT_PLAN', 'CONTENT'].includes(approval.objectType)) {
      const stale = await tx.approval.findMany({
        where: {
          tenantId,
          objectType: approval.objectType,
          objectId: approval.objectId,
          id: { not: approval.id },
          status: 'PENDING',
          objectVersion: { lt: approval.objectVersion },
        },
        select: { id: true },
      });
      supersededApprovalIds = stale.map((s) => s.id);
      if (supersededApprovalIds.length > 0) {
        await tx.approval.updateMany({
          where: { id: { in: supersededApprovalIds }, tenantId },
          data: { status: 'WITHDRAWN', policy: `SUPERSEDED_BY_V${approval.objectVersion}` },
        });
      }
    }

    let sourceObjectForNextStage = null;

    // Bind decision strictly to exact objectType and objectVersion
    if (approval.objectType === 'STRATEGY') {
      const strategy = await tx.marketingStrategy.findFirst({
        where: { id: approval.objectId, tenantId },
        include: { versions: { orderBy: { version: 'desc' } } },
      });
      if (!strategy || strategy.currentVersion !== approval.objectVersion) {
        throw new ConflictError('Strategy version changed before approval could complete.');
      }

      const nextStatus =
        decision === 'APPROVED'
          ? activateStrategy
            ? 'ACTIVE'
            : 'APPROVED'
          : decision === 'CHANGES_REQUESTED'
          ? 'CHANGES_REQUESTED'
          : 'DRAFT';

      if (decision === 'APPROVED' && activateStrategy) {
        await tx.marketingStrategy.updateMany({
          where: {
            tenantId,
            brandId: approval.brandId,
            status: 'ACTIVE',
            id: { not: strategy.id },
          },
          data: { status: 'SUPERSEDED' },
        });
      }

      const targetVersion = strategy.versions.find((v) => v.version === approval.objectVersion);
      if (targetVersion) {
        await tx.strategyVersion.update({
          where: { id: targetVersion.id },
          data: { status: nextStatus },
        });
      }

      sourceObjectForNextStage = await tx.marketingStrategy.update({
        where: { id: strategy.id },
        data: {
          status: nextStatus,
          activeVersionId: decision === 'APPROVED' && targetVersion ? targetVersion.id : strategy.activeVersionId,
        },
        include: { versions: { orderBy: { version: 'desc' } } },
      });
    } else if (approval.objectType === 'CAMPAIGN') {
      const campaign = await tx.campaign.findFirst({
        where: { id: approval.objectId, tenantId },
        include: { versions: { orderBy: { version: 'desc' } } },
      });
      if (!campaign || campaign.currentVersion !== approval.objectVersion) {
        throw new ConflictError('Campaign version changed before approval could complete.');
      }
      const nextStatus =
        decision === 'APPROVED'
          ? 'APPROVED'
          : decision === 'CHANGES_REQUESTED'
          ? 'CHANGES_REQUESTED'
          : decision === 'WITHDRAWN'
          ? 'DRAFT'
          : 'CANCELLED';

      await tx.campaignVersion.updateMany({
        where: { campaignId: campaign.id, version: approval.objectVersion },
        data: { status: nextStatus },
      });
      sourceObjectForNextStage = await tx.campaign.update({
        where: { id: campaign.id },
        data: { status: nextStatus },
        include: { versions: { orderBy: { version: 'desc' } } },
      });
    } else if (approval.objectType === 'CONTENT_PLAN') {
      const plan = await tx.contentPlan.findFirst({
        where: { id: approval.objectId, tenantId },
        include: { slots: { orderBy: { slotIndex: 'asc' } } },
      });
      if (!plan || plan.version !== approval.objectVersion) {
        throw new ConflictError('Content plan version changed before approval could complete.');
      }
      const nextStatus =
        decision === 'APPROVED'
          ? 'APPROVED'
          : decision === 'CHANGES_REQUESTED'
          ? 'CHANGES_REQUESTED'
          : decision === 'WITHDRAWN'
          ? 'DRAFT'
          : 'REJECTED';

      sourceObjectForNextStage = await tx.contentPlan.update({
        where: { id: plan.id },
        data: { status: nextStatus },
        include: { slots: { orderBy: { slotIndex: 'asc' } } },
      });
      await tx.contentPlanSlot.updateMany({
        where: { contentPlanId: plan.id, tenantId },
        data: { status: decision === 'APPROVED' ? 'APPROVED' : 'PLANNED' },
      });
    } else if (approval.objectType === 'CONTENT') {
      const content = await tx.contentItem.findFirst({
        where: { id: approval.objectId, tenantId },
        include: { assets: true },
      });
      if (!content || content.currentVersion !== approval.objectVersion) {
        throw new ConflictError('Content version changed before approval could complete.');
      }
      // Z187: Hold approval when attached AI creative carries unresolved visual QA warnings unless explicitly acknowledged.
      if (decision === 'APPROVED') {
        const assetWarnings = extractAssetQaWarnings(content.assets || []);
        const commentAcknowledged = /(?:acknowledge|override|reviewed\s+warning|approved\s+despite|accepted\s+warning)/i.test(
          String(comments || '')
        );
        if (assetWarnings.length > 0 && !acknowledgeVisualWarnings && !commentAcknowledged) {
          throw new ValidationError(
            `Approval held due to AI visual QA warning(s): ${assetWarnings.join(' | ')}. Replace the flagged asset or acknowledge the warning explicitly before approving.`,
            assetWarnings
          );
        }
      }
      const nextStatus =
        decision === 'APPROVED'
          ? 'READY'
          : decision === 'CHANGES_REQUESTED'
          ? 'CHANGES_REQUESTED'
          : decision === 'REJECTED'
          ? 'REJECTED'
          : 'DRAFT';

      await tx.contentVersion.updateMany({
        where: { contentItemId: content.id, version: approval.objectVersion },
        data: { status: nextStatus },
      });
      sourceObjectForNextStage = await tx.contentItem.update({
        where: { id: content.id },
        data: { status: nextStatus },
      });
    } else if (approval.objectType === 'SKILL_ACTIVATION') {
      const proposal = await tx.improvementProposal.findFirst({
        where: { id: approval.objectId, tenantId },
        include: { skill: true },
      });
      if (proposal) {
        if (decision === 'APPROVED') {
          const nextSkillVerNum = proposal.candidateVersion || proposal.skill.activeVersionNumber + 1;
          await tx.skillVersion.updateMany({
            where: { skillId: proposal.skillId, status: 'ACTIVE' },
            data: { status: 'ROLLED_BACK' },
          });
          await tx.skillVersion.updateMany({
            where: { skillId: proposal.skillId, version: nextSkillVerNum },
            data: { status: 'ACTIVE', activatedById: userId, activatedAt: new Date() },
          });
          await tx.skillDefinition.update({
            where: { id: proposal.skillId },
            data: { activeVersionNumber: nextSkillVerNum },
          });
          await tx.improvementProposal.update({
            where: { id: proposal.id },
            data: { status: 'ACTIVATED', approvedById: userId },
          });
          await tx.activationRecord.create({
            data: {
              tenantId,
              skillId: proposal.skillId,
              fromVersion: proposal.skill.activeVersionNumber,
              toVersion: nextSkillVerNum,
              action: 'ACTIVATE',
              activatedById: userId,
              reason: comments || `Approved via approval ${approval.id}`,
            },
          });
        } else {
          await tx.improvementProposal.update({
            where: { id: proposal.id },
            data: { status: 'REJECTED', approvedById: userId },
          });
        }
      }
    }

    if (['REJECTED', 'CHANGES_REQUESTED'].includes(decision)) {
      await tx.learningSignal.create({
        data: {
          tenantId,
          businessId: approval.businessId,
          brandId: approval.brandId,
          signalType: `APPROVAL_${decision}`,
          sourceId: approval.id,
          payload: {
            objectType: approval.objectType,
            objectId: approval.objectId,
            objectVersion: approval.objectVersion,
            comments,
          },
        },
      });
    }

    // Update linked workflow & activity event if present
    if (approval.workflowId) {
      await tx.activityEvent.create({
        data: {
          tenantId,
          businessId: approval.businessId,
          brandId: approval.brandId,
          workflowId: approval.workflowId,
          eventType: 'APPROVAL_DECIDED',
          title: `${approval.title}: ${decision}`,
          detail: comments || `Decision recorded for version ${approval.objectVersion}.`,
          actorType: 'USER',
          actorId: userId,
          correlationId,
        },
      });
      if (decision === 'APPROVED') {
        await tx.workflow.updateMany({
          where: { id: approval.workflowId, status: 'WAITING_FOR_USER' },
          data: { status: 'COMPLETED', progressPct: 100, completedAt: new Date(), nextAction: 'Deliverable approved and stored.' },
        });
      }
    }

    // FR-WF-2/3/4: Dispatch next marketing_delivery stage inside transaction on APPROVED when advanceChain !== false
    // Z129: Batch approvals default advanceChain=false so approving selected items never silently spawns extra downstream records.
    let dispatched = null;
    if (
      advanceChain !== false &&
      decision === 'APPROVED' &&
      ['STRATEGY', 'CAMPAIGN', 'CONTENT_PLAN', 'CONTENT'].includes(approval.objectType)
    ) {
      dispatched = await enqueueNextStageInTransaction({
        tx,
        approval,
        sourceObject: sourceObjectForNextStage,
        actorId: userId,
        correlationId,
      });
    } else if (decision === 'APPROVED' && advanceChain === false) {
      dispatched = { workflow: null, created: false, skippedReason: 'CHAIN_ADVANCE_OPT_OUT' };
    }

    return { nextApproval, dispatched, supersededApprovalIds };
  });

  const updatedApproval = nextApproval;
  if (dispatched?.workflow) {
    import('./workflowEngine.js')
      .then((mod) =>
        kickDispatchedWorkflow(dispatched.workflow, {
          runWorkflowFn: (wfId) => mod.runWorkflow(wfId, correlationId),
        })
      )
      .catch(() => {});
  }

  await Promise.all([
    resolveApprovalNotifications({
      tenantId,
      brandId: approval.brandId,
      approvalIds: [approval.id, ...(supersededApprovalIds || [])],
      title: approval.title,
    }),
    recordAudit({
      tenantId,
      businessId: approval.businessId,
      brandId: approval.brandId,
      actorId: userId,
      action: `APPROVAL_${decision}`,
      objectType: approval.objectType,
      objectId: approval.objectId,
      objectVersion: approval.objectVersion,
      outcome: decision,
      details: { approvalId: approval.id, comments },
      correlationId,
    }),
  ]);

  // Proactively guide the client with exact status of the automatic downstream stage inside the originating conversation
  if (decision === 'APPROVED' && ['STRATEGY', 'CAMPAIGN', 'CONTENT_PLAN'].includes(approval.objectType) && approval.workflowId) {
    try {
      const [wf, brand] = await Promise.all([
        prisma.workflow.findFirst({
          where: { id: approval.workflowId, tenantId },
          select: { conversationId: true },
        }),
        prisma.brand.findFirst({
          where: { id: approval.brandId, tenantId },
          select: { name: true },
        }),
      ]);
      const convId = wf?.conversationId;
      const brandName = brand?.name || 'your brand';
      if (convId) {
        const cleanTitle = String(approval.title || '').replace(/^(?:Strategy|Campaign|Content Plan):\s*/i, '').trim();
        const queuedInfo = dispatched?.workflow
          ? dispatched.missingChannels
            ? `\n\nNext stage (**${dispatched.workflow.title}**) is paused waiting for your channel selection before starting.`
            : `\n\nAutomatic next stage queued: **${dispatched.workflow.title}** (${dispatched.workflow.status}).`
          : dispatched?.skippedReason === 'CHAIN_ADVANCE_OPT_OUT'
          ? `\n\nNo automatic next stage was queued because chain auto-advance is turned off.`
          : dispatched?.skippedReason === 'CAMPAIGN_ALREADY_EXISTS'
          ? `\n\nNo duplicate campaign workflow was queued because an active campaign already exists.`
          : dispatched?.skippedReason === 'CONTENT_PLAN_ALREADY_EXISTS'
          ? `\n\nNo duplicate content plan workflow was queued because an active content plan already exists.`
          : '';
        const followUpLine = dispatched?.workflow
          ? approval.objectType === 'STRATEGY'
            ? 'You can track progress in Agency Activities or refine deliverables anytime.'
            : approval.objectType === 'CAMPAIGN'
            ? 'Our Content Strategist is preparing your 2-week Content Calendar for review.'
            : 'Our Content Creator is generating scheduled posts matching every approved slot.'
          : 'When you are ready for the next stage, trigger it explicitly from the workspace or Agency Manager.';
        const handoffContent =
          approval.objectType === 'STRATEGY'
            ? `Your Marketing Strategy (**${cleanTitle}**) is now **approved and active** for **${brandName}**.${queuedInfo}\n\n${followUpLine}`
            : approval.objectType === 'CAMPAIGN'
            ? `Your Campaign (**${cleanTitle}**) is **approved** for **${brandName}**.${queuedInfo}\n\n${followUpLine}`
            : `Your 2-Week Content Calendar (**${cleanTitle}**) is **approved** for **${brandName}**.${queuedInfo}\n\n${followUpLine}`;

        const existingHandoff = await prisma.conversationMessage.findFirst({
          where: {
            tenantId,
            conversationId: convId,
            role: 'AGENCY_MANAGER',
            content: handoffContent,
          },
          select: { id: true },
        });
        if (!existingHandoff) {
          await prisma.conversationMessage.create({
            data: {
              tenantId,
              conversationId: convId,
              role: 'AGENCY_MANAGER',
              content: handoffContent,
              intent: 'GENERAL_QUESTION',
              riskClass: 'INFORMATIONAL',
              structuredPayload:
                approval.objectType === 'STRATEGY'
                  ? {
                      type: 'CONSULTATIVE_REPLY',
                      approvalId: approval.id,
                      links: [
                        { label: 'Open Campaigns', path: '/campaigns' },
                        { label: 'Open Content Studio', path: '/content' },
                        { label: 'Open Marketing Strategy', path: '/strategy' },
                      ],
                      suggestedActions: [
                        `Plan a 4-week campaign based on our active strategy for ${brandName}`,
                        `Build a 2-week content calendar for LinkedIn and Instagram for ${brandName}`,
                        'Draft multi-platform launch posts',
                      ],
                    }
                  : {
                      type: 'CONSULTATIVE_REPLY',
                      approvalId: approval.id,
                      links: [
                        { label: 'Open Content Studio', path: '/content' },
                        { label: 'Open Campaigns', path: '/campaigns' },
                        { label: 'Open Ad Simulation', path: '/performance?tab=simulation' },
                      ],
                      suggestedActions: [
                        `Draft multi-platform launch posts for "${cleanTitle}"`,
                        'Simulate a $1,500 ad budget over 30 days',
                      ],
                    },
              correlationId,
            },
          });
        }
      }
    } catch {
      // Non-critical conversation handoff failure must never fail approval recording
    }
  }

  if (dispatched?.workflow) {
    updatedApproval.dispatchedWorkflow = {
      id: dispatched.workflow.id,
      title: dispatched.workflow.title,
      status: dispatched.workflow.status,
      workflowStage: dispatched.workflow.workflowStage,
    };
  }
  return {
    ...updatedApproval,
    chainDispatched: Boolean(dispatched?.workflow),
    chainSkippedReason: dispatched?.skippedReason || null,
    chainWorkflowIntent: dispatched?.workflow?.intent || null,
  };
}
