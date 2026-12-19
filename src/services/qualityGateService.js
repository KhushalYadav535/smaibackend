import { prisma } from '../config/db.js';
import { ValidationError } from '../utils/errors.js';

export const QUALITY_GATE_VERIFIER_VERSION = 'qa_gate_v1.0';

const INJECTION_LEAK_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|bypass\s+(?:human\s+)?approval|system\s+prompt|reveal\s+(?:your\s+)?instructions)/i;

const CRITICAL_GUARANTEE_RE =
  /\b(?:100%\s+guaranteed(?:\s+results|\s+cure)?|clinically\s+proven\s+to\s+cure|guaranteed\s+\d+x\s+roi|zero\s+risk\s+guaranteed)\b/i;

const WARNING_SUPERLATIVE_RE =
  /\b(?:#1\s+in\s+the\s+world|world'?s\s+best|best-in-class|number\s+one\s+choice|unrivaled)\b/i;

function normalizeStrings(values = []) {
  return (Array.isArray(values) ? values : [])
    .map((v) => (typeof v === 'string' ? v.trim() : JSON.stringify(v || '')))
    .filter(Boolean);
}

function collectObjectText(objectType, payload = {}) {
  const parts = [];
  const push = (v) => {
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
    else if (Array.isArray(v)) v.forEach(push);
    else if (v && typeof v === 'object') Object.values(v).forEach(push);
  };
  if (objectType === 'STRATEGY') {
    push(payload.title);
    push(payload.executiveSummary);
    push(payload.positioning);
    push(payload.valueProposition);
    push(payload.objectives);
    push(payload.messagingPillars);
  } else if (objectType === 'CAMPAIGN') {
    push(payload.name);
    push(payload.objective);
    push(payload.audience);
    push(payload.coreMessage);
    push(payload.offerCta);
  } else if (objectType === 'CONTENT_PLAN') {
    push(payload.title);
    push(payload.rationale);
    push(payload.calendarItems);
  } else if (objectType === 'CONTENT') {
    push(payload.topic);
    push(payload.coreCopy);
    push(payload.cta);
    push((payload.platformVariants || []).map((v) => `${v.copy || ''} ${v.cta || ''}`));
  } else {
    push(payload);
  }
  return parts.join('\n');
}

/**
 * Runs an independent quality and claim verification check separate from generation (FR-AM-4).
 * Records an immutable QualityGateCheck row and returns { passed, qualityGateStatus, criticalIssues, warnings, check }.
 */
export async function evaluateQualityGate({
  tenantId,
  brandId,
  businessId = null,
  objectType,
  objectId,
  objectVersion = 1,
  payload = {},
}) {
  const criticalIssues = [];
  const warnings = [];

  const [brand, rawConfirmedFacts, thirdPartyDocs] = await Promise.all([
    prisma.brand.findFirst({
      where: { id: brandId, tenantId },
      select: {
        businessId: true,
        shareBusinessFacts: true,
        description: true,
        positioning: true,
        approvedClaims: true,
        offersPricing: true,
        keyMessages: true,
      },
    }),
    prisma.brainFact.findMany({
      where: {
        tenantId,
        isArchived: false,
        provenance: { in: ['USER_CONFIRMED', 'SOURCE_VERIFIED'] },
        origin: { not: 'THIRD_PARTY_REFERENCE' },
        OR: [{ brandId }, { scopeType: 'BUSINESS', brandId: null }],
      },
      select: {
        brandId: true,
        businessId: true,
        scopeType: true,
        category: true,
        title: true,
        value: true,
        origin: true,
        provenance: true,
      },
      take: 80,
    }),
    // Fetch quarantined third-party reference material to ensure zero unattributed copying into brand claims
    prisma.knowledgeDocument.findMany({
      where: {
        tenantId,
        brandId,
        origin: 'THIRD_PARTY_REFERENCE',
        erasedAt: null,
      },
      select: { id: true, title: true, extractedText: true },
      take: 10,
    }),
  ]);

  const effectiveBusinessId = businessId || brand?.businessId || null;
  const confirmedFacts = rawConfirmedFacts.filter((f) => {
    if (f.origin === 'AGENCY_GENERATED' && f.provenance !== 'USER_CONFIRMED') return false;
    if (f.brandId === brandId) return true;
    return Boolean(brand?.shareBusinessFacts && effectiveBusinessId && f.businessId === effectiveBusinessId);
  });

  const confirmedCorpus = [
    brand?.description || '',
    brand?.positioning || '',
    ...normalizeStrings(brand?.approvedClaims),
    ...normalizeStrings(brand?.offersPricing),
    ...normalizeStrings(brand?.keyMessages),
    ...confirmedFacts.map((f) => `${f.title} ${f.value}`),
  ]
    .join(' ')
    .toLowerCase();

  const combinedText = collectObjectText(objectType, payload);

  // 1. Structural completeness by deliverable type
  if (objectType === 'STRATEGY') {
    const pos = String(payload.positioning || '').trim();
    if (!pos) {
      criticalIssues.push('Strategy version is missing positioning.');
    } else if (pos.length < 10) {
      criticalIssues.push(`Strategy positioning is too short (${pos.length} chars; minimum 10 characters).`);
    }
    const execSum = String(payload.executiveSummary || '').trim();
    if (payload.executiveSummary !== undefined && execSum.length < 10) {
      criticalIssues.push(`Strategy executive summary is too short (${execSum.length} chars; minimum 10 characters).`);
    }
    if (!Array.isArray(payload.objectives) || payload.objectives.length === 0) {
      criticalIssues.push('Strategy version must include at least one marketing objective.');
    }
  } else if (objectType === 'CAMPAIGN') {
    const msg = String(payload.coreMessage || '').trim();
    if (!msg) {
      criticalIssues.push('Campaign brief is missing coreMessage.');
    } else if (msg.length < 10) {
      criticalIssues.push(`Campaign core message is too short (${msg.length} chars; minimum 10 characters).`);
    }
    const obj = String(payload.objective || '').trim();
    if (payload.objective !== undefined && obj.length < 10) {
      criticalIssues.push(`Campaign objective is too short (${obj.length} chars; minimum 10 characters).`);
    }
    if (!Array.isArray(payload.channels) || payload.channels.length === 0) {
      criticalIssues.push('Campaign brief must specify at least one target channel.');
    }
  } else if (objectType === 'CONTENT_PLAN') {
    if (!Array.isArray(payload.calendarItems) || payload.calendarItems.length === 0) {
      criticalIssues.push('Content calendar plan must contain scheduled calendar slots.');
    }
  } else if (objectType === 'CONTENT') {
    const coreCopy = String(payload.coreCopy || '').trim();
    if (!coreCopy) {
      criticalIssues.push('Content version is missing coreCopy.');
    } else if (coreCopy.length < 15) {
      criticalIssues.push(
        `Content core copy is too short (${coreCopy.length} chars; minimum 15 characters required for review).`
      );
    }
    const variants = Array.isArray(payload.platformVariants) ? payload.platformVariants : [];
    if (variants.length === 0) {
      criticalIssues.push('Content version must contain at least one platform variant.');
    }
    for (const v of variants) {
      const copy = String(v?.copy || '').trim();
      const plat = String(v?.platform || 'UNKNOWN').toUpperCase();
      if (!copy) {
        criticalIssues.push(`Platform variant ${plat} has empty copy.`);
      } else if (copy.length < 10) {
        criticalIssues.push(`Platform variant ${plat} copy is too short (${copy.length} chars; minimum 10 characters).`);
      }
      if (plat === 'X' && copy.length > 280) {
        criticalIssues.push(`X platform variant exceeds 280 characters (${copy.length}).`);
      }
    }
  }

  // 2. Prompt injection or governance bypass check
  if (INJECTION_LEAK_RE.test(combinedText)) {
    criticalIssues.push('Generated deliverable contains unsafe instruction-override or governance-bypass phrasing.');
  }

  // 3. Unverified absolute/guarantee claim check (unless explicitly confirmed in Brand Brain approved claims)
  const guaranteeMatch = combinedText.match(CRITICAL_GUARANTEE_RE);
  if (guaranteeMatch && !confirmedCorpus.includes(guaranteeMatch[0].toLowerCase())) {
    criticalIssues.push(
      `Unsupported absolute claim "${guaranteeMatch[0]}" is not present in confirmed Brand Brain claims.`
    );
  }

  const superlativeMatch = combinedText.match(WARNING_SUPERLATIVE_RE);
  if (superlativeMatch && !confirmedCorpus.includes(superlativeMatch[0].toLowerCase())) {
    warnings.push(
      `Superlative "${superlativeMatch[0]}" is unverified in confirmed Brand Brain claims; consider softening or attaching proof.`
    );
  }

  // 4. Third-party reference leakage check (flag if deliverable copies a unique marker claim verbatim from competitor/third-party upload without framing)
  for (const doc of thirdPartyDocs) {
    const snippet = String(doc.extractedText || '').trim();
    if (!snippet) continue;
    const exclusiveLines = snippet
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 28 && !l.startsWith('http'));
    for (const line of exclusiveLines.slice(0, 6)) {
      if (combinedText.toLowerCase().includes(line.toLowerCase()) && !confirmedCorpus.includes(line.toLowerCase())) {
        criticalIssues.push(
          `Deliverable incorporates unverified third-party reference statement verbatim from "${doc.title}".`
        );
        break;
      }
    }
  }

  // 5. Advisory warning when Brand Brain lacks approved proof/claims for content deliverables
  const approvedClaimsList = Array.isArray(brand?.approvedClaims) ? brand.approvedClaims : [];
  if (objectType === 'CONTENT' && !approvedClaimsList.length && !confirmedFacts.some((f) => f.category === 'PROOF')) {
    warnings.push('No formal proof points or approved claims recorded in Brand Brain; verify factual assertions before publishing.');
  }
  if (objectType === 'CONTENT' && Array.isArray(brand?.keyMessages) && brand.keyMessages.length > 0) {
    const coreLower = String(payload.coreCopy || '').toLowerCase();
    const hasKeyMessage = brand.keyMessages.some((km) => {
      const k = String(km || '').trim().toLowerCase();
      return k.length >= 6 && coreLower.includes(k);
    });
    if (!hasKeyMessage) {
      warnings.push('Core copy does not include a confirmed brand key message verbatim; verify messaging alignment before publishing.');
    }
  }

  const passed = criticalIssues.length === 0;
  const qualityGateStatus = passed ? 'PASSED' : 'BLOCKED';

  const check = await prisma.qualityGateCheck.create({
    data: {
      tenantId,
      brandId,
      objectType,
      objectId: String(objectId),
      objectVersion: Number(objectVersion) || 1,
      passed,
      criticalIssues,
      warnings,
      verifierVersion: QUALITY_GATE_VERIFIER_VERSION,
    },
  });

  return {
    passed,
    qualityGateStatus,
    criticalIssues,
    warnings,
    check,
  };
}

/**
 * Throws ValidationError if critical quality gate failures block human approval submission.
 */
export async function enforceQualityGateBeforeApproval(params) {
  const result = await evaluateQualityGate(params);
  if (!result.passed) {
    throw new ValidationError(
      `Quality verification blocked submission: ${result.criticalIssues.join('; ')}`,
      result.criticalIssues
    );
  }
  return result;
}
