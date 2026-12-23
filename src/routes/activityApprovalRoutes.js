import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope, getAccessibleBrandIds } from '../middleware/scope.js';
import { decideApproval, resolveApprovalNotifications, revertWithdrawnObjectToDraft } from '../services/approvalService.js';
import { syncAndCleanupNotifications } from '../services/auditService.js';
import { cancelWorkflowChain, pauseWorkflowChain, resumeWorkflowChain } from '../services/marketingDeliveryService.js';
import { runAllScheduledChecks } from '../services/schedulerService.js';
import { emitActivityEvent, runWorkflow } from '../services/workflowEngine.js';
import { NotFoundError, ValidationError, ForbiddenError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);

router.get('/activities', async (req, res) => {
  const { brandId, status, limit, offset } = req.query;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId);
  }
  const parsedLimit = Number.parseInt(String(limit ?? ''), 10);
  const effectiveLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 50;
  const parsedOffset = Number.parseInt(String(offset ?? ''), 10);
  const effectiveOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

  const whereClause = {
    tenantId: req.auth.tenantId,
    ...(brandId ? { brandId: String(brandId) } : {}),
    ...(status ? { status: String(status) } : {}),
  };

  const [workflows, totalActivities, standaloneEvents] = await Promise.all([
    prisma.workflow.findMany({
      where: whereClause,
      include: {
        brand: { select: { id: true, name: true } },
        tasks: { orderBy: { stepOrder: 'asc' } },
        events: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
      orderBy: { updatedAt: 'desc' },
      take: effectiveLimit,
      skip: effectiveOffset,
    }),
    prisma.workflow.count({ where: whereClause }),
    prisma.activityEvent.findMany({
      where: {
        tenantId: req.auth.tenantId,
        ...(brandId ? { brandId: String(brandId) } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 40,
    }),
  ]);

  res.json({
    activities: workflows,
    activityEvents: standaloneEvents,
    meta: {
      total: totalActivities,
      limit: effectiveLimit,
      offset: effectiveOffset,
      hasMore: effectiveOffset + workflows.length < totalActivities,
    },
  });
});

router.get('/activities/:activityId', async (req, res) => {
  const workflow = await prisma.workflow.findFirst({
    where: { id: req.params.activityId, tenantId: req.auth.tenantId },
    include: {
      brand: { select: { id: true, name: true } },
      tasks: { orderBy: { stepOrder: 'asc' }, include: { attempts: { orderBy: { attemptNo: 'asc' } } } },
      steps: { orderBy: { stepNumber: 'asc' } },
      events: { orderBy: { createdAt: 'desc' } },
    },
  });
  if (!workflow) throw new NotFoundError('Activity workflow not found.');
  await assertBrandScope(req.auth.tenantId, workflow.brandId, req.auth.userId);
  res.json({ activity: workflow });
});

router.post('/activities/:activityId/cancel', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const workflow = await prisma.workflow.findFirst({
    where: { id: req.params.activityId, tenantId: req.auth.tenantId },
  });
  if (!workflow) throw new NotFoundError('Activity workflow not found.');
  await assertBrandScope(req.auth.tenantId, workflow.brandId, req.auth.userId);
  if (['COMPLETED', 'CANCELLED'].includes(workflow.status)) {
    throw new ValidationError(`Workflow is already ${workflow.status}.`);
  }

  const updated = await cancelWorkflowChain({
    tenantId: req.auth.tenantId,
    workflowId: workflow.id,
    reason: req.body?.reason || 'Cancelled by user.',
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.json({ activity: updated });
});

router.post('/activities/:activityId/pause', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const workflow = await prisma.workflow.findFirst({
    where: { id: req.params.activityId, tenantId: req.auth.tenantId },
  });
  if (!workflow) throw new NotFoundError('Activity workflow not found.');
  await assertBrandScope(req.auth.tenantId, workflow.brandId, req.auth.userId);
  const activity = await pauseWorkflowChain({
    tenantId: req.auth.tenantId,
    workflowId: workflow.id,
    reason: req.body?.reason || 'Paused by client.',
    userId: req.auth.userId,
    correlationId: req.correlationId,
  });
  res.json({ activity });
});

router.post('/activities/:activityId/resume', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const workflow = await prisma.workflow.findFirst({
    where: { id: req.params.activityId, tenantId: req.auth.tenantId },
  });
  if (!workflow) throw new NotFoundError('Activity workflow not found.');
  await assertBrandScope(req.auth.tenantId, workflow.brandId, req.auth.userId);
  const input = z
    .object({
      channels: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).optional(),
      resolutionNote: z.string().optional(),
    })
    .parse(req.body || {});
  const activity = await resumeWorkflowChain({
    tenantId: req.auth.tenantId,
    workflowId: workflow.id,
    channels: input.channels || null,
    resolutionNote: input.resolutionNote || null,
    userId: req.auth.userId,
    correlationId: req.correlationId,
    runWorkflowFn: (wfId) => runWorkflow(wfId, req.correlationId),
  });
  res.json({ activity });
});

router.post('/activities/:activityId/retry', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const workflow = await prisma.workflow.findFirst({
    where: { id: req.params.activityId, tenantId: req.auth.tenantId },
  });
  if (!workflow) throw new NotFoundError('Activity workflow not found.');
  await assertBrandScope(req.auth.tenantId, workflow.brandId, req.auth.userId);
  if (!['FAILED', 'BLOCKED', 'RUNNING'].includes(workflow.status)) {
    throw new ValidationError('Only FAILED, BLOCKED, or stalled RUNNING workflows can be retried.');
  }

  await prisma.workflowTask.updateMany({
    where: { workflowId: workflow.id, status: { in: ['FAILED', 'RUNNING', 'RETRYING', 'SKIPPED'] } },
    data: { status: 'PENDING', retryCount: 0, errorMessage: null },
  });

  await prisma.workflowStep.updateMany({
    where: { workflowId: workflow.id, status: { in: ['FAILED', 'RUNNING', 'RETRYING', 'SKIPPED'] } },
    data: { status: 'PENDING' },
  });

  await prisma.workflow.update({
    where: { id: workflow.id },
    data: { status: 'READY', nextAction: 'Retrying unfinished workflow tasks' },
  });

  setImmediate(() => {
    runWorkflow(workflow.id, req.correlationId).catch(console.error);
  });

  res.json({ message: 'Workflow retry scheduled.', activityId: workflow.id });
});

router.get('/approvals', async (req, res) => {
  const { brandId, status } = req.query;
  let accessibleBrandIds = null;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId, req.auth.role);
  } else {
    accessibleBrandIds = await getAccessibleBrandIds({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      userRole: req.auth.role,
    });
  }
  const approvals = await prisma.approval.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(brandId
        ? { brandId: String(brandId) }
        : Array.isArray(accessibleBrandIds)
        ? { brandId: { in: accessibleBrandIds } }
        : {}),
      ...(status ? { status: String(status) } : {}),
    },
    include: {
      brand: { select: { id: true, name: true } },
      decisions: { orderBy: { createdAt: 'desc' } },
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ approvals });
});

router.post('/approvals/batch-decision', requireRole('OWNER', 'ADMIN', 'APPROVER', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      approvalIds: z.array(z.string().uuid()).min(1).max(50),
      decision: z.enum(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'WITHDRAWN']),
      comments: z.string().optional(),
      activateStrategy: z.boolean().optional(),
      advanceChain: z.boolean().optional(),
      acknowledgeVisualWarnings: z.boolean().optional(),
    })
    .parse(req.body || {});

  // Z129: Default advanceChain to false on batch approvals so downstream workflows only spawn when explicitly opted in.
  const shouldAdvanceChain = Boolean(input.advanceChain);
  const results = [];
  for (const approvalId of Array.from(new Set(input.approvalIds))) {
    const existingApproval = await prisma.approval.findFirst({
      where: { id: approvalId, tenantId: req.auth.tenantId },
    });
    if (!existingApproval) {
      results.push({ approvalId, title: approvalId, status: 'ERROR', error: 'Approval request not found.' });
      continue;
    }
    try {
      await assertBrandScope(req.auth.tenantId, existingApproval.brandId, req.auth.userId, req.auth.role);
      if (input.decision === 'WITHDRAWN') {
        if (!['OWNER', 'ADMIN', 'APPROVER', 'OPERATOR'].includes(req.auth.role)) {
          throw new Error('Insufficient permissions to dismiss approval.');
        }
        await prisma.$transaction(async (tx) => {
          await tx.approval.update({
            where: { id: existingApproval.id },
            data: { status: 'WITHDRAWN' },
          });
          await revertWithdrawnObjectToDraft({ tx, approval: existingApproval, tenantId: req.auth.tenantId });
        });
        await resolveApprovalNotifications({
          tenantId: req.auth.tenantId,
          brandId: existingApproval.brandId,
          approvalIds: [existingApproval.id],
          title: existingApproval.title,
        });
        results.push({
          approvalId: existingApproval.id,
          title: existingApproval.title,
          status: 'OK',
          decision: input.decision,
          chainDispatched: false,
          chainSkippedReason: 'WITHDRAWN',
        });
      } else {
        const decided = await decideApproval({
          tenantId: req.auth.tenantId,
          approvalId: existingApproval.id,
          userId: req.auth.userId,
          userRole: req.auth.role,
          decision: input.decision,
          comments: input.comments || `Batch ${input.decision.toLowerCase()} decision.`,
          activateStrategy: input.activateStrategy ?? true,
          advanceChain: shouldAdvanceChain,
          acknowledgeVisualWarnings: input.acknowledgeVisualWarnings ?? false,
          correlationId: req.correlationId,
        });
        results.push({
          approvalId: existingApproval.id,
          title: existingApproval.title,
          status: 'OK',
          decision: input.decision,
          chainDispatched: Boolean(decided?.chainDispatched),
          chainSkippedReason: decided?.chainSkippedReason || null,
          chainWorkflowIntent: decided?.chainWorkflowIntent || null,
        });
      }
    } catch (err) {
      results.push({
        approvalId: existingApproval.id,
        title: existingApproval.title,
        status: 'ERROR',
        error: err?.message || 'Failed to apply decision.',
      });
    }
  }

  const succeededCount = results.filter((r) => r.status === 'OK').length;
  const failedCount = results.length - succeededCount;
  const dispatchedCount = results.filter((r) => r.chainDispatched).length;
  res.json({ results, succeededCount, failedCount, dispatchedCount, advanceChain: shouldAdvanceChain });
});

router.post('/approvals/:approvalId/decision', requireRole('OWNER', 'ADMIN', 'APPROVER'), async (req, res) => {
  const existingApproval = await prisma.approval.findFirst({
    where: { id: req.params.approvalId, tenantId: req.auth.tenantId },
  });
  if (!existingApproval) throw new NotFoundError('Approval request not found.');
  await assertBrandScope(req.auth.tenantId, existingApproval.brandId, req.auth.userId);

  const input = z
    .object({
      decision: z.enum(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'WITHDRAWN']),
      comments: z.string().optional(),
      activateStrategy: z.boolean().optional(),
      advanceChain: z.boolean().optional(),
      acknowledgeVisualWarnings: z.boolean().optional(),
    })
    .parse(req.body);

  const approval = await decideApproval({
    tenantId: req.auth.tenantId,
    approvalId: req.params.approvalId,
    userId: req.auth.userId,
    userRole: req.auth.role,
    decision: input.decision,
    comments: input.comments || '',
    activateStrategy: input.activateStrategy ?? true,
    advanceChain: input.advanceChain ?? true,
    acknowledgeVisualWarnings: input.acknowledgeVisualWarnings ?? false,
    correlationId: req.correlationId,
  });

  res.json({ approval });
});

router.delete('/approvals/:approvalId', requireRole('OWNER', 'ADMIN', 'APPROVER', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.approval.findFirst({
    where: { id: req.params.approvalId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Approval request not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId, req.auth.role);
  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.approval.update({
      where: { id: existing.id },
      data: { status: 'WITHDRAWN' },
    });
    await revertWithdrawnObjectToDraft({ tx, approval: existing, tenantId: req.auth.tenantId });
    return next;
  });
  await resolveApprovalNotifications({
    tenantId: req.auth.tenantId,
    brandId: existing.brandId,
    approvalIds: [existing.id],
    title: existing.title,
  });
  res.json({ approval: updated, withdrawn: true });
});

router.get('/notifications', async (req, res) => {
  await syncAndCleanupNotifications(req.auth.tenantId);
  const requestedBrandId = req.query.brandId ? String(req.query.brandId).trim() : null;
  const scopeAll = String(req.query.scope || '').toLowerCase() === 'all';
  let accessibleBrandIds = null;
  if (requestedBrandId && !scopeAll) {
    await assertBrandScope(req.auth.tenantId, requestedBrandId, req.auth.userId, req.auth.role);
  } else {
    accessibleBrandIds = await getAccessibleBrandIds({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      userRole: req.auth.role,
    });
  }
  const [rawNotifications, activeBrands, pendingApprovalsList] = await Promise.all([
    prisma.notification.findMany({
      where: {
        tenantId: req.auth.tenantId,
        ...(requestedBrandId && !scopeAll
          ? { brandId: requestedBrandId }
          : Array.isArray(accessibleBrandIds)
          ? { brandId: { in: accessibleBrandIds } }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    }),
    prisma.brand.findMany({
      where: { tenantId: req.auth.tenantId },
      select: { id: true },
    }),
    prisma.approval.findMany({
      where: { tenantId: req.auth.tenantId, status: 'PENDING' },
      select: { id: true },
    }),
  ]);

  const validBrands = new Set(activeBrands.map((b) => b.id));
  const pendingApprovalIds = new Set(pendingApprovalsList.map((a) => a.id));
  const seenKeys = new Set();
  const notifications = [];

  const sanitizeNotifText = (txt, fallback = '') =>
    String(txt || '')
      .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
      .replace(/\bundefined\b/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim() || fallback;

  let unreadCount = 0;
  for (const n of rawNotifications) {
    if (n.brandId && !validBrands.has(n.brandId)) continue;
    const cleanTitle = sanitizeNotifText(n.title, 'Agency Update');
    const cleanMessage = sanitizeNotifText(n.message, '');
    const meta = n.metadata && typeof n.metadata === 'object' ? n.metadata : null;
    const wfId = meta ? meta.workflowId : null;
    const appId = meta ? meta.approvalId : null;
    const isApproval =
      n.type === 'APPROVAL_REQUIRED' || String(cleanTitle).startsWith('Approval needed:');
    // Z74: Filter stale non-pending approval notifications identically to GET /me so badge === panel count
    if (isApproval && (!appId || !pendingApprovalIds.has(appId))) continue;
    const dedupeKey =
      isApproval && appId
        ? `app::${appId}`
        : wfId
        ? `wf::${n.type}::${wfId}`
        : `${n.type}::${n.brandId || ''}::${cleanTitle.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    if (!n.isRead) unreadCount += 1;
    notifications.push({ ...n, title: cleanTitle, message: cleanMessage });
  }

  const parsedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
  const effectiveLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 50;
  const parsedOffset = Number.parseInt(String(req.query.offset ?? ''), 10);
  const effectiveOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

  const paged = notifications.slice(effectiveOffset, effectiveOffset + effectiveLimit);
  res.json({
    notifications: paged,
    unreadCount,
    totalCount: notifications.length,
    scope: requestedBrandId && !scopeAll ? 'brand' : 'all',
    meta: {
      total: notifications.length,
      limit: effectiveLimit,
      offset: effectiveOffset,
      hasMore: effectiveOffset + paged.length < notifications.length,
    },
  });
});

router.post('/notifications/:id/read', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const updated = await prisma.notification.updateMany({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    data: { isRead: true },
  });
  res.json({ updated: updated.count });
});

router.post('/notifications/read-all', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const brandId = (req.body?.brandId || req.query?.brandId || '').toString().trim() || null;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, brandId, req.auth.userId, req.auth.role);
  }
  const updated = await prisma.notification.updateMany({
    where: {
      tenantId: req.auth.tenantId,
      isRead: false,
      ...(brandId ? { brandId } : {}),
    },
    data: { isRead: true },
  });
  res.json({ updated: updated.count });
});

router.get('/audit-logs', async (req, res) => {
  const { brandId, scope, limit, offset } = req.query;
  const isTenantScope = scope === 'tenant' || !brandId;
  const isWorkspaceAdmin = ['OWNER', 'ADMIN'].includes(req.auth.role);
  const parsedLimit = Number.parseInt(String(limit ?? ''), 10);
  const defaultLimit = 200;
  const effectiveLimit =
    Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : defaultLimit;
  const parsedOffset = Number.parseInt(String(offset ?? ''), 10);
  const effectiveOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

  let whereClause = { tenantId: req.auth.tenantId };
  let activeBrandId = null;

  if (isTenantScope) {
    if (!isWorkspaceAdmin) {
      throw new ForbiddenError('Only Workspace Owners or Admins can view full tenant-wide audit logs.');
    }
    if (brandId) {
      const brand = await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId, req.auth.role);
      activeBrandId = brand.id;
    }
  } else {
    const brand = await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId, req.auth.role);
    activeBrandId = brand.id;
    // Z106: Strictly filter to the active brand's own audit records so other brands' or workspace-wide historical events never leak
    whereClause = {
      tenantId: req.auth.tenantId,
      brandId: brand.id,
    };
  }

  const [logs, totalInScope, activeBrandCount, workspaceCount] = await Promise.all([
    prisma.auditLog.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      take: effectiveLimit,
      skip: effectiveOffset,
    }),
    prisma.auditLog.count({ where: whereClause }),
    activeBrandId
      ? prisma.auditLog.count({ where: { tenantId: req.auth.tenantId, brandId: activeBrandId } })
      : Promise.resolve(null),
    isWorkspaceAdmin
      ? prisma.auditLog.count({ where: { tenantId: req.auth.tenantId } })
      : Promise.resolve(null),
  ]);

  res.json({
    auditLogs: logs,
    meta: {
      scope: isTenantScope ? 'tenant' : 'brand',
      limit: effectiveLimit,
      offset: effectiveOffset,
      returnedCount: logs.length,
      totalInScope,
      hasMore: effectiveOffset + logs.length < totalInScope,
      activeBrandCount,
      workspaceCount,
    },
  });
});

router.get('/tenant/scheduler/runs', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER', 'VIEWER'), async (req, res) => {
  const runs = await prisma.scheduledJobRun.findMany({
    where: {
      OR: [{ tenantId: req.auth.tenantId }, { tenantId: null }],
    },
    orderBy: { startedAt: 'desc' },
    take: 40,
  });
  res.json({ runs });
});

router.post('/tenant/scheduler/run', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      respectQuietHours: z.boolean().optional(),
      overrideApprovalHours: z.number().int().min(0).max(720).nullable().optional(),
      overrideMetricsDays: z.number().int().min(0).max(365).nullable().optional(),
    })
    .parse(req.body || {});
  // Z125: Dispatch recovered workflows asynchronously & cap HTTP wait so Run Scheduled Checks never hangs >3.5m.
  const dispatchedWorkflowIds = [];
  const checkPromise = runAllScheduledChecks({
    tenantId: req.auth.tenantId,
    triggerSource: 'MANUAL_ADMIN',
    respectQuietHours: input.respectQuietHours ?? true,
    overrideApprovalHours: input.overrideApprovalHours ?? null,
    overrideMetricsDays: input.overrideMetricsDays ?? null,
    runWorkflowFn: (wfId) => {
      dispatchedWorkflowIds.push(wfId);
      setImmediate(() => {
        runWorkflow(wfId, req.correlationId).catch(() => {});
      });
    },
  });
  let timeoutHandle = null;
  const timeoutPromise = new Promise((resolve) => {
    timeoutHandle = setTimeout(() => resolve({ __timedOut: true }), 8_000);
  });
  try {
    const result = await Promise.race([checkPromise, timeoutPromise]);
    if (result?.__timedOut) {
      return res.json({
        timedOut: true,
        dispatchedWorkflowCount: dispatchedWorkflowIds.length,
        reconciliation: { recoveredCount: dispatchedWorkflowIds.length },
        message: `Scheduled checks are continuing in the background (${dispatchedWorkflowIds.length} workflow(s) dispatched so far). Refresh shortly for new activity.`,
      });
    }
    const recoveredCount = result?.reconciliation?.recoveredCount ?? dispatchedWorkflowIds.length;
    return res.json({
      ...result,
      dispatchedWorkflowCount: dispatchedWorkflowIds.length,
      message: `Scheduled checks completed (${recoveredCount} missing stage(s) recovered, ${dispatchedWorkflowIds.length} background workflow(s) dispatched).`,
    });
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
});

export default router;
