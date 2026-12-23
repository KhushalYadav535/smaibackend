import { prisma } from '../config/db.js';
import { NotFoundError } from '../utils/errors.js';

function hasNonEmptyArray(val) {
  return Array.isArray(val) && val.some((item) => (typeof item === 'string' ? item.trim().length > 0 : Boolean(item)));
}

function hasNonEmptyText(val, minLen = 4) {
  return typeof val === 'string' && val.trim().length >= minLen;
}

/**
 * Computes per-brand onboarding readiness across all Addendum A gates (A2 / FR-ON-1).
 */
export async function computeBrandReadiness({ tenantId, brandId }) {
  const brand = await prisma.brand.findFirst({
    where: { id: brandId, tenantId },
    include: {
      business: true,
      researchPermissions: true,
    },
  });
  if (!brand) {
    throw new NotFoundError('Brand not found in active tenant scope.');
  }

  const [facts, assets] = await Promise.all([
    prisma.brainFact.findMany({
      where: {
        tenantId,
        businessId: brand.businessId,
        isArchived: false,
        origin: { not: 'THIRD_PARTY_REFERENCE' },
        OR: [{ brandId }, { brandId: null, scopeType: 'BUSINESS' }],
      },
      select: {
        id: true,
        category: true,
        key: true,
        title: true,
        value: true,
        provenance: true,
        origin: true,
      },
    }),
    prisma.creativeAsset.findMany({
      where: {
        tenantId,
        brandId,
        erasedAt: null,
        origin: 'CLIENT_SUPPLIED',
      },
      select: { id: true, originalFilename: true, mimeType: true },
      take: 10,
    }),
  ]);

  const confirmedFacts = facts.filter((f) => f.provenance === 'USER_CONFIRMED');
  const pendingConfirmationCount = facts.filter((f) => f.provenance === 'PENDING_CONFIRMATION').length;

  // Gate 1 (Strategy minimum 3 items): business/products, target customers/markets, marketing goal + timeframe
  const hasBusinessProducts =
    hasNonEmptyText(brand.description, 4) ||
    hasNonEmptyText(brand.business?.description, 4) ||
    hasNonEmptyText(brand.business?.industry, 2) ||
    confirmedFacts.some((f) => ['PRODUCT', 'PROFILE', 'OFFER'].includes(f.category));

  const hasTargetCustomersMarkets =
    hasNonEmptyArray(brand.targetAudience) ||
    hasNonEmptyText(brand.business?.geography, 2) ||
    confirmedFacts.some((f) => f.category === 'AUDIENCE');

  const hasMarketingGoalTimeframe =
    hasNonEmptyText(brand.marketingGoal, 4) ||
    hasNonEmptyArray(brand.business?.objectives) ||
    confirmedFacts.some(
      (f) =>
        f.category === 'OBJECTIVE' ||
        /goal|objective|kpi|timeframe|target|leads?\b|growth|conversion|revenue|launch/i.test(`${f.key} ${f.title}`)
    );

  const strategyMissing = [];
  if (!hasBusinessProducts) {
    strategyMissing.push({
      key: 'businessAndProducts',
      label: 'Business & products/services',
      question: 'What does your business sell or offer (products/services and core value)?',
    });
  }
  if (!hasTargetCustomersMarkets) {
    strategyMissing.push({
      key: 'targetCustomersAndMarkets',
      label: 'Target customers & markets',
      question: 'Who are your ideal target customers and which regions/markets do you serve?',
    });
  }
  if (!hasMarketingGoalTimeframe) {
    strategyMissing.push({
      key: 'marketingGoalAndTimeframe',
      label: 'Marketing goal & timeframe',
      question: 'What is your primary marketing goal and timeframe (for example, 50 leads over Q2)?',
    });
  }

  // Gate 2 (Creative / Visual): logo or visual guidelines
  const hasLogoOrGuidelines =
    hasNonEmptyText(brand.logoUrl, 3) ||
    assets.some((a) => String(a.mimeType || '').startsWith('image/')) ||
    (brand.visualGuidelines &&
      typeof brand.visualGuidelines === 'object' &&
      Object.values(brand.visualGuidelines).some((v) => String(v || '').trim().length > 0)) ||
    confirmedFacts.some((f) => /logo|visual|brand_color|font/i.test(`${f.key} ${f.title}`));

  // Gate 3 (Paid ads / Simulation): budget confirmed
  const hasPaidBudget =
    (Array.isArray(brand.offersPricing) &&
      brand.offersPricing.some((p) => /budget|\$|usd|inr|spend/i.test(String(p)))) ||
    confirmedFacts.some((f) => /budget|ad_spend|monthly_spend/i.test(`${f.key} ${f.title} ${f.value}`));

  // Gate 4 (Content): approved claims, offers, or proof
  const hasClaimsOrProof =
    hasNonEmptyArray(brand.approvedClaims) ||
    hasNonEmptyArray(brand.offersPricing) ||
    hasNonEmptyArray(brand.keyMessages) ||
    confirmedFacts.some((f) => ['PROOF', 'CLAIM', 'OFFER', 'MESSAGING'].includes(f.category));

  // Gate 5 (Channels)
  const hasPreferredChannels = hasNonEmptyArray(brand.preferredChannels);

  // Gate 6 (Research permissions — Z220: brand.researchPermissions is a Prisma array relation; normalize to single record)
  const perm = Array.isArray(brand.researchPermissions)
    ? brand.researchPermissions[0] || null
    : brand.researchPermissions || null;
  const researchAllowed = perm
    ? Boolean(
        perm.generalWeb ||
          perm.marketIndustry ||
          perm.competitorResearch ||
          perm.audienceTrends ||
          (perm.specifiedWebsitesOnly && Array.isArray(perm.allowedDomains) && perm.allowedDomains.length > 0) ||
          perm.connectedSocialData
      )
    : true;

  const gates = {
    strategy: {
      ready: strategyMissing.length === 0,
      requiredFor: 'Marketing Strategy',
      missing: strategyMissing,
    },
    channels: {
      ready: hasPreferredChannels,
      requiredFor: 'Campaigns & Content Plans',
      missing: hasPreferredChannels
        ? []
        : [
            {
              key: 'preferredChannels',
              label: 'Preferred social/marketing channels',
              question: 'Which social channels should this brand use (e.g., LinkedIn, Instagram, Facebook, X)?',
            },
          ],
    },
    creative: {
      ready: Boolean(hasLogoOrGuidelines),
      requiredFor: 'Visual & Creative Production',
      missing: hasLogoOrGuidelines
        ? []
        : [
            {
              key: 'logoOrVisualGuidelines',
              label: 'Logo or visual brand guidelines',
              question: 'Please upload your logo or share brand visual guidelines (colours, fonts, or style).',
            },
          ],
    },
    paid: {
      ready: Boolean(hasPaidBudget),
      requiredFor: 'Paid Ad Campaigns & Budget Simulation',
      missing: hasPaidBudget
        ? []
        : [
            {
              key: 'budget',
              label: 'Monthly or campaign ad budget',
              question: 'What budget range should we model for paid advertising?',
            },
          ],
    },
    content: {
      ready: Boolean(hasClaimsOrProof),
      requiredFor: 'Grounded Content Claims & Proof',
      missing: hasClaimsOrProof
        ? []
        : [
            {
              key: 'approvedClaimsOrProof',
              label: 'Approved claims, key messages, or offers',
              question: 'Share your approved product claims, proof points, or core offers so content never invents claims.',
            },
          ],
    },
    research: {
      ready: researchAllowed,
      requiredFor: 'External Web Research',
      missing: researchAllowed
        ? []
        : [
            {
              key: 'researchPermissions',
              label: 'External research permission',
              question: 'Enable external research permissions in Business & Brands if you want live market research.',
            },
          ],
    },
  };

  return {
    brandId: brand.id,
    brandName: brand.name,
    businessId: brand.businessId,
    businessName: brand.business?.name || '',
    pendingConfirmationCount,
    confirmedFactCount: confirmedFacts.length,
    overallReadyForStrategy: gates.strategy.ready,
    gates,
    nextQuestions: [
      ...gates.strategy.missing,
      ...gates.channels.missing,
      ...gates.creative.missing,
      ...gates.content.missing,
    ].map((m) => m.question),
  };
}

/**
 * Checks whether a given workflow stage can run immediately or must pause with WAITING_FOR_USER (FR-ON-2).
 * Note: respects explicit inline details supplied by the user (e.g., objective/goal or channels already given in request)
 * while still enforcing core Brand Brain readiness on brand-wide strategy work.
 */
export async function checkStageOnboardingGate({
  tenantId,
  brandId,
  stage,
  explicitChannels = [],
  explicitBudget = null,
  explicitObjective = '',
}) {
  const readiness = await computeBrandReadiness({ tenantId, brandId });
  const stageUpper = String(stage || '').toUpperCase();

  if (stageUpper === 'STRATEGY' && !readiness.gates.strategy.ready) {
    // Z122: If the prompt itself supplies a substantive marketing objective/goal, treat marketingGoalAndTimeframe as satisfied.
    const cleanObj = String(explicitObjective || '').trim();
    const isGenericObj = /^develop\s+comprehensive\s+marketing\s+strategy\s+for\b/i.test(cleanObj);
    const hasExplicitGoalInPrompt =
      cleanObj.length >= 12 &&
      !isGenericObj &&
      /\b(?:goal|objective|grow|increase|launch|leads?|awareness|engagement|sales|traffic|conversion|sign[- ]?ups?|bookings?|revenue|followers?|reach|q[1-4]|month|week|year|days?|\d+%)\b/i.test(
        cleanObj
      );
    const remainingMissing = hasExplicitGoalInPrompt
      ? readiness.gates.strategy.missing.filter((m) => m.key !== 'marketingGoalAndTimeframe')
      : readiness.gates.strategy.missing;
    if (remainingMissing.length === 0) {
      return { allowed: true, gateKey: 'strategy', readiness };
    }
    return {
      allowed: false,
      gateKey: 'strategy',
      reason: 'MISSING_STRATEGY_ONBOARDING_INPUTS',
      missing: remainingMissing,
      prompt: `Before I draft your Marketing Strategy for ${readiness.brandName}, please provide these missing fact(s):\n${remainingMissing.map((m, i) => `${i + 1}. ${m.question}`).join('\n')}`,
      readiness,
    };
  }

  if (stageUpper === 'CREATIVE' && !readiness.gates.creative.ready) {
    return {
      allowed: false,
      gateKey: 'creative',
      reason: 'MISSING_CREATIVE_GUIDELINES',
      missing: readiness.gates.creative.missing,
      prompt: `Before creating final brand visuals for ${readiness.brandName}, ${readiness.gates.creative.missing[0].question}`,
      readiness,
    };
  }

  if (stageUpper === 'PAID_CAMPAIGN' && !readiness.gates.paid.ready && !explicitBudget) {
    return {
      allowed: false,
      gateKey: 'paid',
      reason: 'MISSING_PAID_BUDGET',
      missing: readiness.gates.paid.missing,
      prompt: `Before running a paid plan for ${readiness.brandName}, ${readiness.gates.paid.missing[0].question}`,
      readiness,
    };
  }

  if ((stageUpper === 'CAMPAIGN' || stageUpper === 'CONTENT_PLAN') && (!Array.isArray(explicitChannels) || explicitChannels.length === 0) && !readiness.gates.channels.ready) {
    return {
      allowed: false,
      gateKey: 'channels',
      reason: 'MISSING_CHANNELS',
      missing: readiness.gates.channels.missing,
      prompt: `Before preparing your ${stageUpper === 'CAMPAIGN' ? 'Campaign Plan' : 'Content Calendar'} for ${readiness.brandName}, ${readiness.gates.channels.missing[0].question}`,
      readiness,
    };
  }

  if (stageUpper === 'RESEARCH' && !readiness.gates.research.ready) {
    return {
      allowed: false,
      gateKey: 'research',
      reason: 'RESEARCH_PERMISSIONS_DISABLED',
      missing: readiness.gates.research.missing,
      prompt: `External research is currently disabled for ${readiness.brandName}. ${readiness.gates.research.missing[0].question}`,
      readiness,
    };
  }

  return {
    allowed: true,
    readiness,
  };
}
