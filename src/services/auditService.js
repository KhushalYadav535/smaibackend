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
  try {
    // Deduplicate identical unread alerts so approval/workflow steps never produce duplicate bell items
    const existing = await prisma.notification.findFirst({
      where: {
        tenantId,
        brandId,
        type,
        title,
        isRead: false,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      return await prisma.notification.update({
        where: { id: existing.id },
        data: { message, linkPath, metadata },
      });
    }

    return await prisma.notification.create({
      data: {
        tenantId,
        userId,
        businessId,
        brandId,
        type,
        title,
        message,
        linkPath,
        metadata,
      },
    });
  } catch (err) {
    console.error('Failed to create notification:', err?.message);
    return null;
  }
}

export async function syncAndCleanupNotifications(tenantId) {
  try {
    const [activeBrands, pendingApprovals, unreadNotifications] = await Promise.all([
      prisma.brand.findMany({ where: { tenantId }, select: { id: true } }),
      prisma.approval.findMany({ where: { tenantId, status: 'PENDING' }, select: { id: true } }),
      prisma.notification.findMany({
        where: { tenantId, isRead: false },
        orderBy: { createdAt: 'desc' },
        select: { id: true, brandId: true, type: true, title: true, metadata: true },
      }),
    ]);

    const validBrands = new Set(activeBrands.map((b) => b.id));
    const pendingApprovalIds = new Set(pendingApprovals.map((a) => a.id));

    const orphanBrandIds = Array.from(
      new Set(
        unreadNotifications
          .map((n) => n.brandId)
          .filter((bId) => bId && !validBrands.has(bId))
      )
    );
    if (orphanBrandIds.length > 0) {
      await prisma.notification.deleteMany({
        where: { tenantId, brandId: { in: orphanBrandIds } },
      });
    }

    const decidedNotificationIds = [];
    const seenUnreadKeys = new Set();
    const duplicateUnreadIds = [];

    for (const n of unreadNotifications) {
      if (n.brandId && !validBrands.has(n.brandId)) continue;

      const approvalId = n.metadata && typeof n.metadata === 'object' ? n.metadata.approvalId : null;
      if (n.type === 'APPROVAL_REQUIRED' && (!approvalId || !pendingApprovalIds.has(approvalId))) {
        decidedNotificationIds.push(n.id);
        continue;
      }

      const dedupeKey = `${n.type}::${n.brandId || ''}::${n.title}`;
      if (seenUnreadKeys.has(dedupeKey)) {
        duplicateUnreadIds.push(n.id);
      } else {
        seenUnreadKeys.add(dedupeKey);
      }
    }

    if (decidedNotificationIds.length > 0) {
      await prisma.notification.updateMany({
        where: { id: { in: decidedNotificationIds }, tenantId },
        data: { isRead: true },
      });
    }
    if (duplicateUnreadIds.length > 0) {
      await prisma.notification.deleteMany({
        where: { id: { in: duplicateUnreadIds }, tenantId },
      });
    }
  } catch {
    // Best-effort notification sync
  }
}
