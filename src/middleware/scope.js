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

/**
 * Resolves the exact list of brand IDs accessible to a user within a tenant (Z124 / Z117).
 * Returns `null` for unrestricted workspace admins (OWNER / ADMIN).
 * Semantics for non-admin roles:
 * - If the user has ANY BrandMembership anywhere in the tenant, they are RESTRICTED
 *   and may access ONLY their explicitly assigned brands (even if other brands have 0 memberships).
 * - If the user has ZERO BrandMemberships anywhere in the tenant, they may access only
 *   unrestricted brands (brands with 0 BrandMemberships).
 */
export async function getAccessibleBrandIds({ tenantId, userId = null, userRole = null }) {
  if (!userId) return null;
  let resolvedRole = userRole;
  if (!resolvedRole) {
    const tenantMembership = await prisma.tenantMembership.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
      select: { role: true },
    });
    resolvedRole = tenantMembership?.role || null;
  }
  if (['OWNER', 'ADMIN'].includes(resolvedRole)) {
    return null;
  }

  const brands = await prisma.brand.findMany({
    where: { tenantId },
    select: {
      id: true,
      brandMemberships: { select: { userId: true } },
    },
  });
  const hasAnyAssignment = brands.some((b) => b.brandMemberships.some((m) => m.userId === userId));
  if (hasAnyAssignment) {
    return brands
      .filter((b) => b.brandMemberships.some((m) => m.userId === userId))
      .map((b) => b.id);
  }
  return brands.filter((b) => b.brandMemberships.length === 0).map((b) => b.id);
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

  if (userId) {
    const accessibleIds = await getAccessibleBrandIds({ tenantId, userId, userRole });
    if (Array.isArray(accessibleIds) && !accessibleIds.includes(brand.id)) {
      throw new ForbiddenError('You do not have access to this brand.');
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
