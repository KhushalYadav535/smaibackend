import { prisma } from '../config/db.js';
import { createNotification, recordAudit } from './auditService.js';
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

  const approval = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType,
      objectId,
      objectVersion,
      title,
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
    title: `Approval needed: ${title}`,
    message: `${objectType} v${objectVersion} is awaiting your review and decision.`,
    linkPath: '/activities?tab=approvals',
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

export async function decideApproval({
  tenantId,
  approvalId,
  userId,
  userRole,
  decision,
  comments = '',
  activateStrategy = true,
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

  const updatedApproval = await prisma.$transaction(async (tx) => {
    await tx.approvalDecision.create({
      data: {
        tenantId,
        approvalId: approval.id,
        decidedById: userId,
        decision,
        comments: comments || null,
      },
    });

    const nextApproval = await tx.approval.update({
      where: { id: approval.id },
      data: { status: decision },
      include: { decisions: true },
    });

    // Bind decision strictly to exact objectType and objectVersion
    if (approval.objectType === 'STRATEGY') {
      const strategy = await tx.marketingStrategy.findFirst({
        where: { id: approval.objectId, tenantId },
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
        // Supersede any previously active strategy for this brand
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

      const targetVersion = await tx.strategyVersion.findFirst({
        where: { strategyId: strategy.id, version: approval.objectVersion },
      });

      if (targetVersion) {
        await tx.strategyVersion.update({
          where: { id: targetVersion.id },
          data: { status: nextStatus },
        });
      }

      await tx.marketingStrategy.update({
        where: { id: strategy.id },
        data: {
          status: nextStatus,
          activeVersionId: decision === 'APPROVED' && targetVersion ? targetVersion.id : strategy.activeVersionId,
        },
      });
    } else if (approval.objectType === 'CAMPAIGN') {
      const campaign = await tx.campaign.findFirst({
        where: { id: approval.objectId, tenantId },
      });
      if (!campaign || campaign.currentVersion !== approval.objectVersion) {
        throw new ConflictError('Campaign version changed before approval could complete.');
      }
      const nextStatus =
        decision === 'APPROVED'
          ? 'APPROVED'
          : decision === 'CHANGES_REQUESTED'
          ? 'CHANGES_REQUESTED'
          : 'CANCELLED';

      await tx.campaignVersion.updateMany({
        where: { campaignId: campaign.id, version: approval.objectVersion },
        data: { status: nextStatus },
      });
      await tx.campaign.update({
        where: { id: campaign.id },
        data: { status: nextStatus },
      });
    } else if (approval.objectType === 'CONTENT') {
      const content = await tx.contentItem.findFirst({
        where: { id: approval.objectId, tenantId },
      });
      if (!content || content.currentVersion !== approval.objectVersion) {
        throw new ConflictError('Content version changed before approval could complete.');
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
      await tx.contentItem.update({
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

    return nextApproval;
  });

  await Promise.all([
    resolveApprovalNotifications({
      tenantId,
      brandId: approval.brandId,
      approvalIds: [approval.id],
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

  // Proactively guide the client to logical next steps inside the originating conversation when Strategy or Campaign is approved
  if (decision === 'APPROVED' && ['STRATEGY', 'CAMPAIGN'].includes(approval.objectType) && approval.workflowId) {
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
        const cleanTitle = String(approval.title || '').replace(/^(?:Strategy|Campaign):\s*/i, '').trim();
        const handoffContent =
          approval.objectType === 'STRATEGY'
            ? `Your Marketing Strategy (**${cleanTitle}**) is now **approved and active** for **${brandName}**.\n\nRecommended next steps:\n1. **Launch a Campaign Brief** — turn your strategy pillars into channels, milestones, and launch copy.\n2. **Build a Content Calendar** — map a 2-week multi-platform publishing cadence.\n\nChoose a step below or tell me how you'd like to proceed.`
            : `Your Campaign (**${cleanTitle}**) is **approved** for **${brandName}**.\n\nRecommended next steps:\n1. **Prepare Launch Posts** — generate and finalize multi-platform post variants in Content Studio.\n2. **Model an Ad Budget** — run an illustrative pre-spend forecast before committing media budget.`;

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

  return updatedApproval;
}
