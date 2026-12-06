import { prisma } from '../config/db.js';

/**
 * Resolves the active SkillVersion instructions for a given skill code,
 * respecting strict tenant/business/brand isolation precedence:
 * BRAND -> BUSINESS -> AGENT -> PLATFORM
 */
export async function resolveActiveSkillInstructions({
  code,
  tenantId = null,
  businessId = null,
  brandId = null,
}) {
  if (!code) return null;

  const candidates = await prisma.skillDefinition.findMany({
    where: {
      code,
      OR: [
        ...(brandId && tenantId ? [{ scope: 'BRAND', tenantId, brandId }] : []),
        ...(businessId && tenantId ? [{ scope: 'BUSINESS', tenantId, businessId, brandId: null }] : []),
        ...(tenantId ? [{ scope: 'AGENT', tenantId, brandId: null }] : []),
        { scope: 'PLATFORM', tenantId: null, brandId: null },
      ],
    },
    include: {
      versions: {
        where: { status: 'ACTIVE' },
        orderBy: { version: 'desc' },
      },
    },
  });

  if (candidates.length === 0) return null;

  const priority = { BRAND: 4, BUSINESS: 3, AGENT: 2, PLATFORM: 1 };
  candidates.sort((a, b) => (priority[b.scope] || 0) - (priority[a.scope] || 0));

  const chosen = candidates[0];
  const activeVersion =
    chosen.versions.find((v) => v.version === chosen.activeVersionNumber) || chosen.versions[0];

  if (!activeVersion) return null;

  return {
    skillId: chosen.id,
    code: chosen.code,
    name: chosen.name,
    scope: chosen.scope,
    version: activeVersion.version,
    instructions: activeVersion.instructions,
    qualityCriteria: activeVersion.qualityCriteria,
  };
}
