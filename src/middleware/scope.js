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

export async function assertBrandScope(tenantId, brandId, userId = null, userRole = null) {
  const brand = await prisma.brand.findFirst({
    where: { id: brandId, tenantId },
    include: {
      business: true,
      ...(userId ? { brandMemberships: { select: { userId: true } } } : {}),
    },
  });
  if (!brand) {
    throw new NotFoundError('Brand not found in active tenant scope.');
  }

  // Enforce explicit BrandMembership restrictions for non-admin roles while preventing OWNER/ADMIN self-lockout
  if (userId && Array.isArray(brand.brandMemberships) && brand.brandMemberships.length > 0) {
    const isBrandMember = brand.brandMemberships.some((m) => m.userId === userId);
    if (!isBrandMember) {
      let resolvedRole = userRole;
      if (!resolvedRole) {
        const tenantMembership = await prisma.tenantMembership.findUnique({
          where: { tenantId_userId: { tenantId, userId } },
          select: { role: true },
        });
        resolvedRole = tenantMembership?.role || null;
      }
      if (!['OWNER', 'ADMIN'].includes(resolvedRole)) {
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
