import { prisma } from '../config/db.js';

export async function recordAudit({
  tenantId,
  businessId = null,
  brandId = null,
  actorId = null,
  actorType = 'USER',
  action,
  objectType,
  objectId = null,
  objectVersion = null,
  outcome = 'SUCCESS',
  details = {},
  correlationId = null,
}) {
  try {
    return await prisma.auditLog.create({
      data: {
        tenantId,
        businessId,
        brandId,
        actorId,
        actorType,
        action,
        objectType,
        objectId,
        objectVersion,
        outcome,
        details,
        correlationId,
      },
    });
  } catch (err) {
    console.error('Failed to persist audit log:', err?.message);
    return null;
  }
}

const pendingNotificationWrites = new Map();

export async function createNotification({
  tenantId,
  userId = null,
  businessId = null,
  brandId = null,
  type,
  title,
  message,
  linkPath = null,
  metadata = {},
}) {
  const safeTitle = String(title || '')
    .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
    .replace(/\bundefined\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim() || 'Agency Update';
  const safeMessage = String(message || '')
    .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
    .replace(/\bundefined\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const lockKey = `${tenantId}:${brandId || ''}:${type}:${safeTitle}`;
  const previous = pendingNotificationWrites.get(lockKey) || Promise.resolve();
  const run = previous.then(async () => {
    try {
      const wfId = metadata && typeof metadata === 'object' ? metadata.workflowId : null;
      const candidates = await prisma.notification.findMany({
        where: { tenantId, type, title: safeTitle },
        orderBy: { createdAt: 'desc' },
        take: 25,
      });
      const existing = candidates.find(
        (n) =>
          (wfId && n.metadata && typeof n.metadata === 'object' && n.metadata.workflowId === wfId) ||
          (n.brandId === brandId && !n.isRead)
      );
      if (existing) {
        return await prisma.notification.update({
          where: { id: existing.id },
          data: { message: safeMessage, linkPath, metadata },
        });
      }

      const created = await prisma.notification.create({
        data: {
          tenantId,
          userId,
          businessId,
          brandId,
          type,
          title: safeTitle,
          message: safeMessage,
          linkPath,
          metadata,
        },
      });

      // Cross-process post-insert dedupe: keep earliest winner when concurrent workers race
      const afterInsert = await prisma.notification.findMany({
        where: { tenantId, type, title: safeTitle },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 25,
      });
      const sameGroup = afterInsert.filter((n) =>
        wfId
          ? n.metadata && typeof n.metadata === 'object' && n.metadata.workflowId === wfId
          : n.brandId === brandId && !n.isRead
      );
      if (sameGroup.length > 1) {
        const winner = sameGroup[0];
        const extraIds = sameGroup.slice(1).map((m) => m.id);
        await prisma.notification.deleteMany({ where: { id: { in: extraIds } } });
        if (winner.id !== created.id) {
          return await prisma.notification.update({
            where: { id: winner.id },
            data: { message, linkPath, metadata },
          });
        }
        return winner;
      }

      return created;
    } catch (err) {
      console.error('Failed to create notification:', err?.message);
      return null;
    }
  });
  pendingNotificationWrites.set(
    lockKey,
    run.finally(() => {
      if (pendingNotificationWrites.get(lockKey) === run) {
        pendingNotificationWrites.delete(lockKey);
      }
    })
  );
  return run;
}

export async function syncAndCleanupNotifications(tenantId) {
  try {
    const [activeBrands, pendingApprovals, allNotifications] = await Promise.all([
      prisma.brand.findMany({ where: { tenantId }, select: { id: true } }),
      prisma.approval.findMany({ where: { tenantId, status: 'PENDING' }, select: { id: true } }),
      prisma.notification.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        select: { id: true, brandId: true, type: true, title: true, isRead: true, metadata: true },
        take: 250,
      }),
    ]);

    const validBrands = new Set(activeBrands.map((b) => b.id));
    const pendingApprovalIds = new Set(pendingApprovals.map((a) => a.id));

    const deleteIds = [];
    const seenKeys = new Set();

    for (const n of allNotifications) {
      if (n.brandId && !validBrands.has(n.brandId)) {
        deleteIds.push(n.id);
        continue;
      }

      const approvalId = n.metadata && typeof n.metadata === 'object' ? n.metadata.approvalId : null;
      const isApprovalPrompt =
        n.type === 'APPROVAL_REQUIRED' ||
        String(n.title || '').startsWith('Approval needed:');
      if (isApprovalPrompt && (!approvalId || !pendingApprovalIds.has(approvalId))) {
        deleteIds.push(n.id);
        continue;
      }

      const wfId = n.metadata && typeof n.metadata === 'object' ? n.metadata.workflowId : null;
      const approvalKey = isApprovalPrompt && approvalId ? `app::${approvalId}` : null;
      const normTitle = String(n.title || '')
        .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .toLowerCase();
      const dedupeKey = approvalKey || (wfId ? `wf::${n.type}::${wfId}` : `${n.type}::${n.brandId || ''}::${normTitle}`);
      if (seenKeys.has(dedupeKey)) {
        deleteIds.push(n.id);
      } else {
        seenKeys.add(dedupeKey);
      }
    }

    if (deleteIds.length > 0) {
      await prisma.notification.deleteMany({
        where: { id: { in: deleteIds }, tenantId },
      });
    }
  } catch {
    // Best-effort notification sync
  }
}
