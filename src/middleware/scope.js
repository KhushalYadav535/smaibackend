import { prisma } from '../config/db.js';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';

export async function assertBusinessScope(tenantId, businessId) {
  const business = await prisma.business.findFirst({
    where: { id: businessId, tenantId },
  });
  if (!business) {
    throw new NotFoundError('Business not found in active tenant scope.');
  }
  return business;
}

export async function assertBrandScope(tenantId, brandId, userId = null) {
  const brand = await prisma.brand.findFirst({
    where: { id: brandId, tenantId },
    include: { business: true },
  });
  if (!brand) {
    throw new NotFoundError('Brand not found in active tenant scope.');
  }

  // If explicit BrandMembership restrictions exist on this brand, enforce them
  if (userId) {
    const restrictedCount = await prisma.brandMembership.count({
      where: { tenantId, brandId },
    });
    if (restrictedCount > 0) {
      const member = await prisma.brandMembership.findFirst({
        where: { tenantId, brandId, userId },
      });
      if (!member) {
        throw new ForbiddenError('You do not have access to this brand.');
      }
    }
  }

  return brand;
}

/**
 * Enforces tenant isolation AND optional BrandMembership access on direct-ID resources.
 */
export async function assertDirectRecordScope({ tenantId, userId, businessId = null, brandId = null }) {
  if (brandId) {
    return assertBrandScope(tenantId, brandId, userId);
  }
  if (businessId) {
    return assertBusinessScope(tenantId, businessId);
  }
  return null;
}
