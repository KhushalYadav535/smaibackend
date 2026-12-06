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
