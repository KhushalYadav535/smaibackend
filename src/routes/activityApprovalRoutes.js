import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope } from '../middleware/scope.js';
import { decideApproval, resolveApprovalNotifications } from '../services/approvalService.js';
import { syncAndCleanupNotifications } from '../services/auditService.js';
import { emitActivityEvent, runWorkflow } from '../services/workflowEngine.js';
import { NotFoundError, ValidationError, ForbiddenError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);

router.get('/activities', async (req, res) => {
  const { brandId, status } = req.query;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId);
  }

  const workflows = await prisma.workflow.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(brandId ? { brandId: String(brandId) } : {}),
      ...(status ? { status: String(status) } : {}),
    },
    include: {
      brand: { select: { id: true, name: true } },
      tasks: { orderBy: { stepOrder: 'asc' } },
      events: { orderBy: { createdAt: 'desc' }, take: 5 },
    },
    orderBy: { updatedAt: 'desc' },
  });

  res.json({ activities: workflows });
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

  const updated = await prisma.workflow.update({
    where: { id: workflow.id },
    data: { status: 'CANCELLED', nextAction: 'Cancelled by user' },
    include: { tasks: { orderBy: { stepOrder: 'asc' } } },
  });

  await prisma.workflowTask.updateMany({
    where: { workflowId: workflow.id, status: { in: ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'] } },
    data: { status: 'CANCELLED' },
  });

  await emitActivityEvent({
    tenantId: req.auth.tenantId,
    businessId: workflow.businessId,
    brandId: workflow.brandId,
    workflowId: workflow.id,
    eventType: 'WORKFLOW_CANCELLED',
    title: `Cancelled: ${workflow.title}`,
    actorType: 'USER',
    actorId: req.auth.userId,
    correlationId: req.correlationId,
  });

  res.json({ activity: updated });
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
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId);
  }
  const approvals = await prisma.approval.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(brandId ? { brandId: String(brandId) } : {}),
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

router.post('/approvals/:approvalId/decision', async (req, res) => {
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
  const updated = await prisma.approval.update({
    where: { id: existing.id },
    data: { status: 'WITHDRAWN' },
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
  const [rawNotifications, activeBrands] = await Promise.all([
    prisma.notification.findMany({
      where: { tenantId: req.auth.tenantId },
      orderBy: { createdAt: 'desc' },
      take: 40,
    }),
    prisma.brand.findMany({
      where: { tenantId: req.auth.tenantId },
      select: { id: true },
    }),
  ]);

  const validBrands = new Set(activeBrands.map((b) => b.id));
  const seenKeys = new Set();
  const notifications = [];

  for (const n of rawNotifications) {
    if (n.brandId && !validBrands.has(n.brandId)) continue;
    const wfId = n.metadata && typeof n.metadata === 'object' ? n.metadata.workflowId : null;
    const dedupeKey = wfId ? `wf::${n.type}::${wfId}` : `${n.type}::${n.brandId || ''}::${n.title}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    notifications.push(n);
  }

  res.json({ notifications });
});

router.post('/notifications/:id/read', async (req, res) => {
  const updated = await prisma.notification.updateMany({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    data: { isRead: true },
  });
  res.json({ updated: updated.count });
});

router.post('/notifications/read-all', async (req, res) => {
  const updated = await prisma.notification.updateMany({
    where: { tenantId: req.auth.tenantId, isRead: false },
    data: { isRead: true },
  });
  res.json({ updated: updated.count });
});

router.get('/audit-logs', async (req, res) => {
  const { brandId, scope } = req.query;
  let whereClause = { tenantId: req.auth.tenantId };

  if (scope === 'tenant' || !brandId) {
    if (!['OWNER', 'ADMIN'].includes(req.auth.role)) {
      throw new ForbiddenError('Only Workspace Owners or Admins can view full tenant-wide audit logs.');
    }
  } else {
    const brand = await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId, req.auth.role);
    whereClause = {
      tenantId: req.auth.tenantId,
      OR: [
        { brandId: brand.id },
        { businessId: brand.businessId, brandId: null },
        { businessId: null, brandId: null },
      ],
    };
  }

  const logs = await prisma.auditLog.findMany({
    where: whereClause,
    orderBy: { createdAt: 'desc' },
    take: scope === 'tenant' || !brandId ? 200 : 100,
  });
  res.json({ auditLogs: logs });
});

export default router;
