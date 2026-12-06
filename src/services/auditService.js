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
