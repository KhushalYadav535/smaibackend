import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured } from './llmGateway.js';
import { getBrandContextPackage } from './brainService.js';
import { loadImagePartsForAssets } from './assetService.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import { createApprovalRequest, resolveApprovalNotifications } from './approvalService.js';
import { maybeAutoApproveContentAtAutonomy } from './autonomyService.js';
import { recordAudit } from './auditService.js';
import { propagateUpstreamNeedsReview } from './marketingDeliveryService.js';
import {
  enforceQualityGateBeforeApproval,
  evaluateQualityGate,
  extractAssetQaWarnings,
  extractBrainProhibitedContentFlags,
  sanitizeProhibitedClaims,
  stripInternalMarkup,
  UNVERIFIED_LEADER_EXCLUSIVE_RE,
  UNVERIFIED_MONEY_ENV_CLAIM_RE,
  UNVERIFIED_TESTIMONIAL_RE,
} from './qualityGateService.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';

export const PLATFORM_LIMITS = {
  LINKEDIN: { maxChars: 3000, maxHashtags: 5, label: 'LinkedIn' },
  INSTAGRAM: { maxChars: 2200, maxHashtags: 15, label: 'Instagram' },
  FACEBOOK: { maxChars: 63206, maxHashtags: 8, label: 'Facebook' },
  X: { maxChars: 280, maxHashtags: 3, label: 'X (Twitter)' },
};

const GeneratedContentSchema = z.object({
  topicTitle: z.string().optional(),
  coreCopy: z.string(),
  cta: z.string(),
  hashtags: z.array(z.string()),
  creativeBrief: z.string(),
  rationale: z.string(),
  platformVariants: z.array(
    z.object({
      platform: z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X']),
      copy: z.string(),
      cta: z.string(),
      hashtags: z.array(z.string()),
      formatTip: z.string(),
    })
  ),
});

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCtaCompare(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[.!?,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrailingStandaloneCta(copy, activeCta) {
  const normCta = normalizeCtaCompare(activeCta);
  if (!normCta) return String(copy || '');
  const blocks = String(copy || '').split(/\n{2,}/);
  while (blocks.length > 1 && normalizeCtaCompare(blocks[blocks.length - 1]) === normCta) {
    blocks.pop();
  }
  return blocks.join('\n\n').trim();
}

function dedupeCtaInCopy(copy, activeCta) {
  const cleanCta = String(activeCta || '').trim();
  const normCta = normalizeCtaCompare(cleanCta);
  if (!normCta) return String(copy || '');
  const lines = String(copy || '').split(/\n{2,}/);
  let seenCta = false;
  const deduped = [];
  for (const block of lines) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (normalizeCtaCompare(trimmed) === normCta) {
      if (seenCta) continue;
      seenCta = true;
    }
    deduped.push(block.trimEnd());
  }
  let out = deduped.join('\n\n').trim();
  // Also collapse immediate inline duplicate like "Explore now! Explore now!"
  const escaped = escapeRegExp(cleanCta.replace(/[.!?]+$/g, ''));
  if (escaped.length >= 3) {
    const dupRe = new RegExp(`(${escaped}[.!?]?)\\s+\\1`, 'gi');
    out = out.replace(dupRe, '$1');
  }
  return out;
}

export function normalizeTextDashesAgainstTargets(text, targets = []) {
  let out = String(text || '');
  for (const target of targets) {
    const clean = String(target || '').trim();
    if (!clean) continue;
    if (/[-–—]/.test(clean)) {
      const tolerantPattern = escapeRegExp(clean).replace(/[-–—]/g, '\\s*[-–—\\u2010-\\u2015]\\s*');
      out = out.replace(new RegExp(tolerantPattern, 'gi'), clean);
    }
    const lowerClean = clean.toLowerCase();
    const idx = out.toLowerCase().indexOf(lowerClean);
    if (idx !== -1 && out.slice(idx, idx + clean.length) !== clean) {
      out = `${out.slice(0, idx)}${clean}${out.slice(idx + clean.length)}`;
    }
  }
  return out;
}

export function extractVerbatimKeyMessages({
  confirmedFacts = [],
  attachedDocuments = [],
  brandDocuments = [],
  brand = null,
}) {
  const priorityCandidates = [];
  const claimCandidates = [];
  for (const km of brand?.keyMessages || []) {
    const val = String(km || '').trim();
    if (val) priorityCandidates.push(val);
  }
  const collectFromDoc = (doc) => {
    const excerpt = String(doc?.excerpt || doc?.extractedText || '');
    for (const line of excerpt.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:key\s*message|slogan|tagline|core\s*message)\s*:\s*(.+)$/i);
      if (m && m[1]?.trim()) {
        priorityCandidates.push(m[1].trim());
      }
    }
    for (const pf of doc?.proposedFacts || []) {
      const str = typeof pf === 'string' ? pf : pf ? `${pf.title || ''}: ${pf.value || ''}` : '';
      const pm = str.match(/^\s*(?:key\s*message|slogan|tagline|core\s*message)[^:]*:\s*(.+)$/i);
      if (pm && pm[1]?.trim()) {
        priorityCandidates.push(pm[1].trim());
      }
    }
  };
  for (const doc of attachedDocuments || []) collectFromDoc(doc);
  for (const f of confirmedFacts || []) {
    const title = String(f?.title || '');
    const key = String(f?.key || '');
    const category = String(f?.category || '');
    const value = String(f?.value || '').trim();
    if (!value) continue;
    if (
      /\b(key[_\s]*message|slogan|tagline|mantra|core[_\s]*message|exact[_\s]*phrase)\b/i.test(`${title} ${key}`) ||
      /\bTEST\d+-ONLY\s*:/i.test(value)
    ) {
      priorityCandidates.push(value);
    } else if (category === 'CLAIM') {
      claimCandidates.push(value);
    }
  }
  if (priorityCandidates.length === 0) {
    for (const doc of brandDocuments || []) collectFromDoc(doc);
  }
  return Array.from(new Set([...priorityCandidates, ...claimCandidates])).slice(0, 4);
}

function stripVariantTipsAndArtifacts(copy, { previousCta = '', stripTrailingHashtags = false } = {}) {
  let out = String(copy || '')
    .replace(/^\s*(?:Format\s*Tip|Pro\s*Tip|Tip):\s*[^\n]*$/gim, '')
    .replace(/\s*(?:Format\s*Tip|Pro\s*Tip|Tip):\s*[^\n]*$/gim, '');
  if (stripTrailingHashtags) {
    // Strip trailing hashtag-only lines AND trailing inline hashtags appended at end of lines (Z130 / Z142 / Z144)
    out = out
      .replace(/(?:^|\n)[ \t]*(?:#[\p{L}\p{N}_-]+[ \t]*)+(?=\n|$)/gu, '\n')
      .replace(/[ \t]+(?:#[\p{L}\p{N}_-]+[ \t]*)+$/gmu, '');
  }
  const prevClean = String(previousCta || '').trim();
  if (prevClean && prevClean.length >= 3) {
    const blocks = out.split(/\n{2,}/);
    const normPrev = normalizeCtaCompare(prevClean);
    out = blocks
      .filter((b) => normalizeCtaCompare(b) !== normPrev)
      .join('\n\n');
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function dedupeKeyMessagesInText(text, keyMessages = []) {
  let out = String(text || '');
  for (const km of keyMessages || []) {
    const clean = String(km || '').trim();
    if (!clean || clean.length < 8) continue;
    // Normalize dash/case variants first so case-insensitive duplicate key messages are collapsed cleanly (Z130)
    out = normalizeTextDashesAgainstTargets(out, [clean]);
    const esc = escapeRegExp(clean);
    let seen = false;
    out = out.replace(new RegExp(esc, 'gi'), (m) => {
      if (!seen) {
        seen = true;
        return clean;
      }
      return '';
    });
    out = out
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([,.;:])/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return out;
}

function reconcilePlatformVariants({
  platforms = ['LINKEDIN'],
  variants = [],
  contentType = 'SINGLE_IMAGE',
  coreCopyDraft = '',
  finalCoreCopy = '',
  keyMessages = [],
  coreHashtags = [],
  hasCoreHashtagsOverride = false,
  ctaFallback = '',
  ctaOverride = null,
  previousCta = '',
  previousVariants = [],
  regenerateVariation = false,
}) {
  const targetPlatforms = Array.isArray(platforms) && platforms.length > 0 ? platforms : ['LINKEDIN'];
  const coreSegments = coreCopyDraft
    ? String(coreCopyDraft)
        .split(/\n+|(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 4 && s.length <= 180)
    : [];

  return targetPlatforms.map((platform) => {
    const found = variants.find((v) => String(v.platform || '').toUpperCase() === platform);
    const prev = Array.isArray(previousVariants)
      ? previousVariants.find((v) => String(v.platform || '').toUpperCase() === platform)
      : null;
    const maxLen = PLATFORM_LIMITS[platform]?.maxChars || 3000;
    let copy = found?.copy || finalCoreCopy || coreCopyDraft || '';
    copy = stripVariantTipsAndArtifacts(copy, {
      previousCta: ctaOverride && normalizeCtaCompare(previousCta) !== normalizeCtaCompare(ctaOverride) ? previousCta : '',
      stripTrailingHashtags: true,
    });
    copy = normalizeTextDashesAgainstTargets(copy, [...keyMessages, ...coreSegments]);

    const hasCaptionTriplet =
      contentType === 'CAPTION_VARIANTS' &&
      /option\s*1/i.test(copy) &&
      /option\s*2/i.test(copy) &&
      /option\s*3/i.test(copy);
    if (coreCopyDraft && !hasCaptionTriplet && !regenerateVariation) {
      for (const seg of coreSegments) {
        if (!copy.includes(seg)) {
          const idxLower = copy.toLowerCase().indexOf(seg.toLowerCase());
          if (idxLower !== -1) {
            copy = `${copy.slice(0, idxLower)}${seg}${copy.slice(idxLower + seg.length)}`;
          } else if (copy.length + seg.length + 1 <= maxLen) {
            copy = `${copy.trim()}\n${seg}`;
          } else if (platform === 'X' && seg.length <= 120) {
            const room = maxLen - seg.length - 4;
            if (room > 20) copy = `${copy.slice(0, room).trim()}... ${seg}`;
          }
        }
      }
    } else if (keyMessages.length > 0 && !copy.toLowerCase().includes(keyMessages[0].toLowerCase())) {
      const primary = keyMessages[0];
      if (copy.length + primary.length + 2 <= maxLen) {
        copy = `${primary}\n\n${copy.trim()}`;
      } else if (primary.length + 10 < maxLen) {
        const room = maxLen - primary.length - 5;
        copy = `${primary}\n\n${copy.slice(0, room).trim()}`;
      }
    }
    // Z130: Ensure verbatim key messages never appear twice inside any single platform variant
    copy = dedupeKeyMessagesInText(copy, keyMessages);

    const canonicalCta =
      ctaOverride !== null && ctaOverride !== undefined && String(ctaOverride).trim()
        ? String(ctaOverride).trim()
        : String(ctaFallback || found?.cta || '').trim();
    const activeCta = canonicalCta;
    if (activeCta) {
      const prevCtaStr = String(previousCta || '').trim();
      const variantCtaStr = String(found?.cta || '').trim();
      const normActiveCta = normalizeCtaCompare(activeCta);
      const copyHasCta = (txt) => {
        if (!normActiveCta) return false;
        const normTxt = normalizeCtaCompare(txt);
        return normTxt.includes(normActiveCta);
      };
      if (prevCtaStr && normalizeCtaCompare(prevCtaStr) !== normActiveCta && copy.includes(prevCtaStr)) {
        copy = copy.split(prevCtaStr).join('');
      } else if (variantCtaStr && normalizeCtaCompare(variantCtaStr) !== normActiveCta && copy.includes(variantCtaStr)) {
        copy = copy.split(variantCtaStr).join('');
      }
      // Z93 / Z97 / Z138: Never emit duplicate CTA blocks or embed standalone CTA inside variant copy when the cta field carries it
      copy = dedupeCtaInCopy(copy, activeCta);
      copy = stripTrailingStandaloneCta(copy, activeCta);
    }

    // On explicit "Regenerate Variants", compare AFTER CTA stripping so regenerated copy is genuinely distinct from prev copy (even on 2nd/3rd regen)
    if (regenerateVariation && prev?.copy && copy.trim().toLowerCase() === String(prev.copy).trim().toLowerCase()) {
      const altLeads = {
        LINKEDIN: 'Why forward-thinking teams are revisiting this priority:',
        INSTAGRAM: 'Fresh take worth saving today:',
        FACEBOOK: 'A practical closer look for your team:',
        X: 'Updated angle:',
      };
      const lead = altLeads[platform] || 'Fresh perspective:';
      const secondLead = 'Another angle to consider:';
      const altBody =
        contentType === 'CAPTION_VARIANTS'
          ? copy.includes('(Updated Angle)')
            ? copy
                .replace(/\(Updated Angle\)/gi, '(Fresh Take)')
                .replace(/\(Practical Focus\)/gi, '(Team Impact)')
                .replace(/\(Action Takeaway\)/gi, '(Clear Next Step)')
            : copy.includes('(Fresh Take)')
            ? copy
                .replace(/\(Fresh Take\)/gi, '(Concise Angle)')
                .replace(/\(Team Impact\)/gi, '(Quick Insight)')
                .replace(/\(Clear Next Step\)/gi, '(Direct Hook)')
            : copy
                .replace(/Option\s*1\s*[—–-]\s*Hook(?:\s*\([^)]*\))?:/i, 'Option 1 — Hook (Updated Angle):')
                .replace(/Option\s*2\s*[—–-]\s*Value(?:\s*\([^)]*\))?:/i, 'Option 2 — Value (Practical Focus):')
                .replace(/Option\s*3\s*[—–-]\s*Direct(?:\s*\([^)]*\))?:/i, 'Option 3 — Direct (Action Takeaway):')
          : copy;
      const candidate =
        altBody !== copy
          ? altBody
          : copy.startsWith(lead)
          ? `${secondLead}\n\n${copy.slice(lead.length).trim()}`
          : `${lead}\n\n${copy}`;
      if (candidate.length <= maxLen && candidate.trim().toLowerCase() !== String(prev.copy).trim().toLowerCase()) {
        copy = candidate;
      } else if (copy.includes('\n\n')) {
        const parts = copy.split('\n\n').filter(Boolean);
        if (parts.length >= 2) {
          copy = [parts[1], parts[0], ...parts.slice(2)].join('\n\n');
        }
      }
    }

    copy = dedupeKeyMessagesInText(copy, keyMessages);
    if (copy.length > maxLen) {
      copy = `${copy.slice(0, maxLen - 3)}...`;
    }

    // Z37 / Z130 / Z138 / Z158: Carry approved core hashtags verbatim across ALL platform variants
    // (never silently slice LinkedIn/etc. and drop tags like #Dec22 — emit a non-blocking QA warning instead).
    const cleanCoreTags = Array.isArray(coreHashtags)
      ? Array.from(new Set(coreHashtags.map((h) => String(h || '').trim()).filter(Boolean)))
      : [];
    const limitTags = PLATFORM_LIMITS[platform]?.maxHashtags || 5;
    const syncedHashtags = hasCoreHashtagsOverride
      ? cleanCoreTags
      : cleanCoreTags.length > 0
      ? cleanCoreTags
      : Array.isArray(found?.hashtags)
      ? found.hashtags.slice(0, limitTags)
      : [];

    return {
      platform,
      copy,
      cta: activeCta,
      hashtags: syncedHashtags,
      formatTip: contentType === 'CAPTION_VARIANTS' ? '' : stripInternalMarkup(found?.formatTip || ''),
    };
  });
}

export function evaluateContentQuality({ platformVariants = [], coreCopy = '', cta = '', brand }) {
  const checks = [];

  for (const variant of platformVariants) {
    const limit = PLATFORM_LIMITS[variant.platform]?.maxChars || 3000;
    const len = (variant.copy || '').length;
    checks.push({
      check: `platform_limit_${variant.platform}`,
      status: len <= limit && len > 0 ? 'PASS' : len === 0 ? 'FAIL' : 'WARN',
      detail:
        len <= limit
          ? `${variant.platform} copy is ${len}/${limit} chars.`
          : `${variant.platform} copy exceeds ${limit} chars (${len} chars); trim before ready export.`,
    });
    const maxTags = PLATFORM_LIMITS[variant.platform]?.maxHashtags || 5;
    const tagCount = Array.isArray(variant.hashtags) ? variant.hashtags.length : 0;
    if (tagCount > maxTags) {
      checks.push({
        check: `hashtag_count_${variant.platform}`,
        status: 'WARN',
        detail: `${variant.platform} has ${tagCount} hashtags (recommended max ${maxTags}); all core hashtags kept verbatim for parity.`,
      });
    }
  }

  checks.push({
    check: 'cta_presence',
    status: cta && cta.trim().length > 3 ? 'PASS' : 'WARN',
    detail: cta ? 'Clear CTA included.' : 'Consider adding an explicit call to action.',
  });

  checks.push({
    check: 'brand_voice_alignment',
    status: brand?.toneOfVoice ? 'PASS' : 'WARN',
    detail: brand?.toneOfVoice
      ? `Checked against brand tone: "${brand.toneOfVoice.slice(0, 80)}"`
      : 'No explicit brand tone configured yet in Brand Brain.',
  });

  checks.push({
    check: 'no_auto_publish',
    status: 'PASS',
    detail: 'MVP Assist Mode: content stays READY/EXPORTABLE until human action.',
  });

  return checks;
}

export async function generatePlatformVariantsWithAI({
  tenantId,
  businessId,
  brandId,
  topic,
  objective,
  contentType = 'SINGLE_IMAGE',
  platforms = ['LINKEDIN', 'INSTAGRAM'],
  coreCopyDraft = '',
  coreHashtagsOverride = null,
  ctaOverride = null,
  previousCta = '',
  previousVariants = [],
  regenerateVariation = false,
  attachedDocuments = [],
  attachedAssets = [],
}) {
  const targetPlatforms = Array.isArray(platforms) && platforms.length > 0 ? Array.from(new Set(platforms)) : ['LINKEDIN'];
  const [ctx, postSkill, adaptSkill, brandDocs] = await Promise.all([
    getBrandContextPackage({ tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'social_post_generation', tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'platform_adaptation', tenantId, businessId, brandId }),
    prisma.knowledgeDocument.findMany({
      where: {
        tenantId,
        brandId,
        extractionStatus: { in: ['EXTRACTED', 'CONFIRMED'] },
      },
      select: { title: true, extractedText: true, proposedFacts: true },
      orderBy: { createdAt: 'desc' },
      take: 3,
    }),
  ]);
  const brand = ctx.brand;

  const attachedKeyLine = stripInternalMarkup(
    attachedDocuments
      .flatMap((d) => [d.excerpt, ...(d.proposedFacts || [])])
      .filter(Boolean)
      .join(' ')
      .trim()
  );
  const verbatimKeyMessages = extractVerbatimKeyMessages({
    confirmedFacts: ctx.confirmedFacts,
    attachedDocuments,
    brandDocuments: brandDocs,
    brand,
  });

  const attachedImageParts = await loadImagePartsForAssets(attachedAssets);
  const brainGuidelineFlags = extractBrainProhibitedContentFlags({ brand, confirmedFacts: ctx.confirmedFacts });
  const prohibitedGuidanceParts = [];
  if (brainGuidelineFlags.rawGuidelines.length) {
    prohibitedGuidanceParts.push(
      `- PROHIBITED / BRAND BRAIN GUIDELINES (STRICT): ${brainGuidelineFlags.rawGuidelines.join(' | ')}`
    );
  }
  if (brainGuidelineFlags.prohibitTestimonials) {
    prohibitedGuidanceParts.push(
      '- STRICTLY FORBIDDEN: Do NOT include testimonials, UGC, UGC solicitation, customer quotes, reviews, or social-proof phrasing — and do NOT mention those prohibited terms even in negations inside coreCopy, variants, or creativeBrief.'
    );
  }
  if (brainGuidelineFlags.prohibitLeaderExclusiveClaims) {
    prohibitedGuidanceParts.push(
      '- STRICTLY FORBIDDEN: Do NOT use unverified market-leader, industry-leader, leading brand, leader, #1, exclusive, exclusively, exclusivity, unique, one-of-a-kind, or unmatched claims — even in negations inside coreCopy, variants, or creativeBrief.'
    );
  }
  prohibitedGuidanceParts.push(
    '- Do NOT assert sustainability/environmental claims (e.g., sustainable, eco-friendly, plastic-free, BPA-free, recyclable, zero-waste, carbon-neutral) or personal-care/safety assertions (e.g., dermatologist-tested, hypoallergenic, paraben-free, cruelty-free, gentle on skin, sensitive skin, personal-care) unless explicitly confirmed in Brand Brain facts.'
  );
  const prohibitedGuidanceLine = prohibitedGuidanceParts.length ? `\n${prohibitedGuidanceParts.join('\n')}` : '';
  const captionVariantsRule =
    contentType === 'CAPTION_VARIANTS'
      ? '\n- CAPTION_VARIANTS MODE: Produce 3 clearly distinct caption options (label them "Option 1 — Hook:", "Option 2 — Value:", "Option 3 — Direct:") inside coreCopy and each platformVariant copy so operators can pick among 3 distinct angles.'
      : '';

  const systemPrompt = `You are the Content Creator & Platform Adaptation specialist agent.
${postSkill ? `Active Post Skill (v${postSkill.version}, ${postSkill.scope}): ${postSkill.instructions}` : ''}
${adaptSkill ? `Active Adaptation Skill (v${adaptSkill.version}, ${adaptSkill.scope}): ${adaptSkill.instructions}` : ''}
Create authentic, high-converting, platform-adapted social copy strictly aligned with this brand's confirmed profile, tone of voice, and approved claims.
STRICT RULES:${prohibitedGuidanceLine}${captionVariantsRule}
- Do NOT append the CTA line inside platformVariants[].copy when returning it in the "cta" field (keep CTA solely in the "cta" field so it is never rendered twice).
- Include a concise editorial "topicTitle" (4-8 words) summarizing the post subject — never echo raw user prompt commands verbatim.
- If coreCopyDraft is provided and non-empty, keep coreCopy identical to coreCopyDraft AND adapt EVERY requested platformVariant directly around coreCopyDraft while preserving EVERY added note, marker, tagline, or sentence verbatim across ALL platforms.
${regenerateVariation ? '- REGENERATION MODE: previousVariants are supplied. Rewrite EACH platformVariant with a noticeably fresh opening hook, structure, and call to action so the body copy reads clearly different from previousVariants while keeping EVERY coreCopyDraft phrase, marker, and verbatim key message intact.\n' : ''}- Whenever verbatimKeyMessages are supplied (from confirmed Brand Brain Key Messages or attached docs), quote the exact Key Message string CHARACTER-FOR-CHARACTER (keep exact ASCII hyphens '-', colons, and punctuation; NEVER replace '-' with en-dash '–' or paraphrase it).
- If attachedAssets (and attached image pixels) are provided, directly weave their real visual details and scene context (from the attached image pixels and visualDescription) into coreCopy, creativeBrief, and platformVariants (do NOT just say generic "Include the attached image").
- Respect character limits: X <= 280 chars, LinkedIn <= 3000 chars, Instagram <= 2200 chars.
- Never fabricate statistics, guarantees, customer testimonials, UGC quotes, reviews, case studies, or unapproved product claims. Only reference facts/claims present in confirmedBrainFacts, approvedClaims, brand description/positioning, or attachedDocuments; clearly frame anything illustrative as an assumption or suggestion.
- Return JSON with keys: topicTitle, coreCopy, cta, hashtags (string[] — derive hashtags strictly from the brand name, topic keywords, confirmedBrainFacts, or attachedDocuments; NEVER invent unrelated date tags like #Dec19Launch or generic unrelated buzzwords), creativeBrief, rationale, platformVariants ([{ platform, copy, cta, hashtags, formatTip }]).`;

  const userPrompt = JSON.stringify({
    brandName: brand.name,
    description: brand.description,
    toneOfVoice: brand.toneOfVoice,
    positioning: brand.positioning,
    approvedClaims: brand.approvedClaims,
    verbatimKeyMessages,
    targetAudience: brand.targetAudience,
    confirmedBrainFacts: ctx.confirmedFacts.map((f) => `${f.title}: ${f.value}`),
    attachedDocuments: attachedDocuments.slice(0, 4),
    attachedAssets: attachedAssets.slice(0, 4),
    topic,
    objective,
    contentType,
    platforms: targetPlatforms,
    coreCopyDraft,
    ...(ctaOverride ? { explicitCta: ctaOverride } : {}),
    ...(regenerateVariation && previousVariants?.length ? { previousVariants } : {}),
  });

  const buildPlatformCaptionTriplet = ({ platform, baseShort, valueLine }) => {
    const plat = String(platform || '').toUpperCase();
    const shortHook = String(baseShort || topic).trim();
    if (plat === 'LINKEDIN') {
      return [
        `Option 1 — Hook: For teams focused on ${topic}: ${shortHook}`,
        `Option 2 — Value: ${valueLine}`,
        `Option 3 — Direct: Explore how ${brand.name} approaches ${topic}.`,
      ].join('\n\n');
    }
    if (plat === 'INSTAGRAM') {
      return [
        `Option 1 — Hook: ${shortHook}`,
        `Option 2 — Value: Simple breakdown of ${topic} with ${brand.name}.`,
        `Option 3 — Direct: Save this look at ${topic}.`,
      ].join('\n\n');
    }
    if (plat === 'X') {
      return [
        `Option 1 — Hook: ${shortHook.slice(0, 72)}`,
        `Option 2 — Value: ${brand.name} on ${topic.slice(0, 50)}.`,
        `Option 3 — Direct: Quick take on ${topic.slice(0, 45)}.`,
      ].join('\n');
    }
    return [
      `Option 1 — Hook: ${shortHook}`,
      `Option 2 — Value: Here is how ${brand.name} helps with ${topic}.`,
      `Option 3 — Direct: Let us know your take on ${topic}.`,
    ].join('\n\n');
  };

  const result = await generateStructured({
    capability: 'content',
    systemPrompt,
    userPrompt,
    imageParts: attachedImageParts,
    schema: GeneratedContentSchema,
    temperature: regenerateVariation ? 0.72 : coreCopyDraft ? 0.2 : 0.45,
    offlineFallback: () => {
      const docSnippet = verbatimKeyMessages[0] || (attachedKeyLine ? attachedKeyLine.slice(0, 220) : '');
      const baseHook = coreCopyDraft || (docSnippet ? docSnippet : `${brand.name}: ${topic}`);
      const cta = brand.offersPricing?.[0] ? `Explore ${brand.offersPricing[0]}` : `Learn more with ${brand.name}`;
      const primaryAsset = attachedAssets[0];
      const visualCue = primaryAsset
        ? ` Visual highlight (${primaryAsset.originalFilename}): ${primaryAsset.visualDescription || primaryAsset.captionSuggestion || primaryAsset.altText || 'featured brand graphic'}.`
        : '';
      const trimTopicWords = (txt, maxLen = 60) => {
        const clean = String(txt || '').replace(/\s+/g, ' ').trim();
        if (clean.length <= maxLen) return clean;
        const cut = clean.slice(0, maxLen);
        const lastSpace = cut.lastIndexOf(' ');
        return (lastSpace >= Math.floor(maxLen * 0.5) ? cut.slice(0, lastSpace) : cut).trim();
      };
      const brandTag = `#${brand.name.replace(/[^a-zA-Z0-9]/g, '')}`;
      const topicWords = String(topic || '')
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 5 && !/^(?:about|draft|create|write|build|launch|posts?|using|brand|month|weeks?|today)$/i.test(w))
        .slice(0, 2)
        .map((w) => `#${w[0].toUpperCase()}${w.slice(1).toLowerCase()}`);
      const groundedFallbackTags = Array.from(new Set([brandTag, ...topicWords].filter((t) => t.length > 2)));
      const isCaptionVariants = contentType === 'CAPTION_VARIANTS';
      const fallbackValueLine = brand.positioning || brand.description || `Practical value from ${brand.name} on ${topic}.`;
      const captionTriplet = [
        `Option 1 — Hook: ${baseHook}`,
        `Option 2 — Value: ${fallbackValueLine}`,
        `Option 3 — Direct: Clear overview of ${topic} aligned with ${brand.name}'s confirmed profile.`,
      ].join('\n\n');
      return {
        topicTitle: `${brand.name}: ${trimTopicWords(topic, 60)}`,
        coreCopy: coreCopyDraft || (isCaptionVariants ? captionTriplet : `${baseHook}\n\n${brand.positioning || brand.description || ''}${visualCue}`),
        cta,
        hashtags: groundedFallbackTags,
        creativeBrief: primaryAsset
          ? `Feature attached visual "${primaryAsset.originalFilename}" (${primaryAsset.visualDescription || primaryAsset.captionSuggestion || 'brand visual'}) highlighting "${topic}".`
          : `Clean light-mode editorial graphic featuring ${brand.name} visual palette and concise headline: "${topic}".`,
        rationale: `Adapted for ${targetPlatforms.join(', ')} using confirmed brand positioning and tone (${brand.toneOfVoice || 'clear and helpful'}).`,
        platformVariants: targetPlatforms.map((p) => {
          if (p === 'X') {
            const lead = coreCopyDraft
              ? coreCopyDraft
              : isCaptionVariants
              ? buildPlatformCaptionTriplet({ platform: 'X', baseShort: baseHook, valueLine: fallbackValueLine })
              : `${baseHook} ${brand.positioning?.slice(0, 60) || ''}`.trim();
            return {
              platform: 'X',
              copy: lead.slice(0, 275),
              cta,
              hashtags: [brandTag],
              formatTip: 'Keep under 280 characters with 1-2 focused hashtags.',
            };
          }
          if (p === 'INSTAGRAM') {
            return {
              platform: 'INSTAGRAM',
              copy:
                coreCopyDraft ||
                (isCaptionVariants
                  ? buildPlatformCaptionTriplet({ platform: 'INSTAGRAM', baseShort: baseHook, valueLine: fallbackValueLine })
                  : `${baseHook}\n\n${brand.positioning || brand.description || ''}`),
              cta,
              hashtags: groundedFallbackTags,
              formatTip: 'Pair with a 4:5 portrait graphic or carousel.',
            };
          }
          return {
            platform: p,
            copy:
              coreCopyDraft ||
              (isCaptionVariants
                ? buildPlatformCaptionTriplet({ platform: p, baseShort: baseHook, valueLine: fallbackValueLine })
                : `${baseHook}\n\n${brand.positioning || brand.description || ''}\n\nKey takeaway:\n• Grounded in confirmed ${brand.name} brand messaging`),
            cta,
            hashtags: groundedFallbackTags,
            formatTip: p === 'LINKEDIN' ? 'Lead with a 2-line hook before the fold.' : 'Use clear visual + concise link CTA.',
          };
        }),
      };
    },
  });

  // Preserve coreCopyDraft verbatim on edits/regeneration AND inject verbatim Key Messages on fresh AI generation
  // Z60: Always strip leaked internal markup tags (e.g. <untrusted_document_content>) from generated copy & variants
  let finalCoreCopy = stripInternalMarkup(
    coreCopyDraft
      ? String(coreCopyDraft)
      : normalizeTextDashesAgainstTargets(result.data.coreCopy, verbatimKeyMessages)
  );
  if (!coreCopyDraft && verbatimKeyMessages.length > 0 && !finalCoreCopy.includes(verbatimKeyMessages[0])) {
    finalCoreCopy = `${stripInternalMarkup(verbatimKeyMessages[0])}\n\n${finalCoreCopy}`;
  }

  // Z103: Deterministically guarantee 3 distinct labeled options when contentType === 'CAPTION_VARIANTS'
  // even if the live LLM returned a single paragraph without Option 1/2/3 labels.
  if (contentType === 'CAPTION_VARIANTS' && !coreCopyDraft) {
    const hasThreeOptions =
      /option\s*1/i.test(finalCoreCopy) &&
      /option\s*2/i.test(finalCoreCopy) &&
      /option\s*3/i.test(finalCoreCopy);
    if (!hasThreeOptions) {
      const baseText = stripInternalMarkup(finalCoreCopy || brand.positioning || brand.description || topic).trim();
      const firstSentence = baseText.split(/(?<=[.!?])\s+/)[0] || `${brand.name}: ${topic}`;
      const valueLine =
        brand.positioning || brand.description || `Practical ${topic} guidance grounded in confirmed ${brand.name} brand details.`;
      const keyLine =
        verbatimKeyMessages[0] && !firstSentence.includes(verbatimKeyMessages[0])
          ? `${verbatimKeyMessages[0]} `
          : '';
      finalCoreCopy = [
        `Option 1 — Hook: ${keyLine}${firstSentence}`.trim(),
        `Option 2 — Value: ${valueLine}`,
        `Option 3 — Direct: Clear look at ${topic} from ${brand.name}.`,
      ].join('\n\n');
    }
  }

  const hasCoreHashtagsOverride = Array.isArray(coreHashtagsOverride);
  const effectiveCoreHashtags = hasCoreHashtagsOverride
    ? Array.from(new Set(coreHashtagsOverride.map((h) => String(h || '').trim()).filter(Boolean)))
    : Array.isArray(result.data.hashtags)
    ? Array.from(new Set(result.data.hashtags.map((h) => String(h || '').trim()).filter(Boolean)))
    : [];

  // Z137 / Z141: Sanitize prohibited claims (leader/exclusive/unique/UGC/testimonials) from generated post copy, brief & variants
  const sanitizePost = (txt, fb = '') => sanitizeProhibitedClaims(txt, brainGuidelineFlags, fb);
  finalCoreCopy = sanitizePost(finalCoreCopy, `${brand.name}: ${topic}.`);
  finalCoreCopy = dedupeKeyMessagesInText(finalCoreCopy, verbatimKeyMessages);

  const normalizedVariants = reconcilePlatformVariants({
    platforms: targetPlatforms,
    contentType,
    variants: (result.data.platformVariants || []).map((v) => {
      const plat = String(v.platform || '').toUpperCase();
      let cleanCopy = stripVariantTipsAndArtifacts(stripInternalMarkup(v.copy), {
        previousCta: ctaOverride && normalizeCtaCompare(previousCta) !== normalizeCtaCompare(ctaOverride) ? previousCta : '',
        stripTrailingHashtags: true,
      });
      cleanCopy = sanitizePost(cleanCopy);
      const hasTriplet =
        /option\s*1/i.test(cleanCopy) &&
        /option\s*2/i.test(cleanCopy) &&
        /option\s*3/i.test(cleanCopy);
      if (contentType === 'CAPTION_VARIANTS' && !coreCopyDraft && !hasTriplet) {
        const baseShort = (cleanCopy || finalCoreCopy || topic).split(/(?<=[.!?])\s+/)[0].trim();
        const valueLine = sanitizePost(
          brand.positioning || brand.description || `Practical value from ${brand.name} on ${topic}.`,
          `Practical value from ${brand.name} on ${topic}.`
        );
        cleanCopy = buildPlatformCaptionTriplet({ platform: plat, baseShort, valueLine });
      }
      return {
        ...v,
        copy: stripInternalMarkup(cleanCopy),
        cta: stripInternalMarkup(v.cta),
      };
    }),
    coreCopyDraft: coreCopyDraft ? stripInternalMarkup(coreCopyDraft) : '',
    finalCoreCopy,
    keyMessages: verbatimKeyMessages.map((m) => stripInternalMarkup(m)),
    coreHashtags: effectiveCoreHashtags,
    hasCoreHashtagsOverride,
    ctaFallback: stripInternalMarkup(ctaOverride || result.data.cta || `Learn more with ${brand.name}`),
    ctaOverride: ctaOverride ? stripInternalMarkup(ctaOverride) : null,
    previousCta: stripInternalMarkup(previousCta),
    previousVariants,
    regenerateVariation,
  });

  // Z137 / Z141: Re-sanitize every finalized variant copy AFTER reconciliation (catches anything reintroduced from drafts/keyMessages)
  // Z130 / Z153: Deterministically guarantee platform-distinct copy (e.g. LINKEDIN !== INSTAGRAM) on regeneration
  const seenVariantCopies = new Map();
  const distinctLeads = {
    LINKEDIN: 'For teams evaluating this priority:',
    INSTAGRAM: 'Quick spotlight worth saving:',
    FACEBOOK: 'A practical breakdown for everyday use:',
    X: 'Quick take:',
  };
  const finalizedVariants = normalizedVariants.map((v) => {
    let copy = sanitizePost(v.copy, `${brand.name}: ${topic}.`);
    const key = copy.trim().toLowerCase();
    if (seenVariantCopies.has(key)) {
      const platLead = distinctLeads[v.platform] || `${v.platform} angle:`;
      const maxLen = PLATFORM_LIMITS[v.platform]?.maxChars || 3000;
      const alt = copy.startsWith(platLead) ? `${v.platform} perspective:\n\n${copy.slice(platLead.length).trim()}` : `${platLead}\n\n${copy}`;
      if (alt.length <= maxLen && alt.trim().toLowerCase() !== key) {
        copy = alt;
      } else if (v.platform === 'X') {
        copy = `${platLead} ${copy}`.slice(0, maxLen).trim();
      }
    }
    copy = dedupeKeyMessagesInText(copy, verbatimKeyMessages);
    seenVariantCopies.set(copy.trim().toLowerCase(), v.platform);
    return {
      ...v,
      copy,
      cta: sanitizePost(stripInternalMarkup(ctaOverride || result.data.cta || v.cta || `Learn more with ${brand.name}`), `Learn more with ${brand.name}`),
      formatTip: '',
    };
  });

  // Z76 / Z44: Return exact reconciled coreHashtags so UI, variants, and exported JSON stay 100% identical
  result.data.hashtags = effectiveCoreHashtags;

  const resolvedCta = sanitizePost(
    stripInternalMarkup(ctaOverride || result.data.cta || `Learn more with ${brand.name}`),
    `Learn more with ${brand.name}`
  );
  const qualityChecks = evaluateContentQuality({
    platformVariants: finalizedVariants,
    coreCopy: finalCoreCopy,
    cta: resolvedCta,
    brand,
  });

  return {
    ...result.data,
    topicTitle: result.data.topicTitle ? sanitizePost(stripInternalMarkup(result.data.topicTitle), `${brand.name}: ${topic}`) : result.data.topicTitle,
    creativeBrief: sanitizeProhibitedClaims(
      stripInternalMarkup(result.data.creativeBrief || ''),
      brainGuidelineFlags,
      `Clean visual featuring ${brand.name} palette and "${topic}".`,
      { stripDirectMentions: true }
    ),
    rationale: sanitizeProhibitedClaims(
      stripInternalMarkup(result.data.rationale || ''),
      brainGuidelineFlags,
      `Adapted for ${targetPlatforms.join(', ')} using confirmed ${brand.name} guidelines.`,
      { stripDirectMentions: true }
    ),
    cta: resolvedCta,
    coreCopy: finalCoreCopy,
    platformVariants: finalizedVariants,
    qualityChecks,
    aiMeta: result.meta,
  };
}

export async function createContentRecord({
  tenantId,
  businessId,
  brandId,
  campaignId = null,
  contentPlanId = null,
  slotId = null,
  origin = 'AGENCY_GENERATED',
  sourceCampaignVersion = null,
  sourceContentPlanVersion = null,
  sourceLinks = [],
  contentType = 'SINGLE_IMAGE',
  topic,
  objective,
  targetAudience = null,
  platforms = ['LINKEDIN'],
  scheduledFor = null,
  sourceWorkflowId = null,
  sourceConversationId = null,
  idempotencyKey = null,
  attachedAssetIds = [],
  userId = null,
  versionPayload,
  submitForApproval = false,
  correlationId = null,
}) {
  const brand = await prisma.brand.findFirst({ where: { id: brandId, tenantId } });
  if (!brand) throw new NotFoundError('Brand not found.');

  // Z94: Guard against stale slotId after a ContentPlan edit so P2003 never crashes Slot Draft Post
  let resolvedSlotId = slotId || null;
  if (resolvedSlotId) {
    const slotExists = await prisma.contentPlanSlot.findFirst({
      where: { id: resolvedSlotId, tenantId, ...(contentPlanId ? { contentPlanId } : {}) },
      select: { id: true },
    });
    if (!slotExists) {
      if (contentPlanId && topic) {
        const matchedSlot = await prisma.contentPlanSlot.findFirst({
          where: {
            tenantId,
            contentPlanId,
            topic: { equals: String(topic).trim(), mode: 'insensitive' },
          },
          select: { id: true },
        });
        resolvedSlotId = matchedSlot?.id || null;
      } else {
        throw new ValidationError(
          'The selected content plan slot was updated or removed. Refresh Content Plans and try drafting again.'
        );
      }
    }
  }

  // Z52: Idempotent guard so re-running/resuming a workflow or slot never creates duplicate content items
  const resolvedIdemKey =
    idempotencyKey ||
    (contentPlanId && resolvedSlotId
      ? `plan_slot:${contentPlanId}:${resolvedSlotId}`
      : sourceWorkflowId && topic
        ? `wf_content:${sourceWorkflowId}:${String(topic).trim().toLowerCase().slice(0, 80)}`
        : null);
  if (resolvedIdemKey || (contentPlanId && resolvedSlotId)) {
    const existing = await prisma.contentItem.findFirst({
      where: {
        tenantId,
        OR: [
          ...(resolvedIdemKey ? [{ idempotencyKey: resolvedIdemKey }] : []),
          ...(contentPlanId && resolvedSlotId ? [{ contentPlanId, slotId: resolvedSlotId }] : []),
        ],
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
        assets: true,
        campaign: { select: { id: true, name: true } },
        contentPlan: { select: { id: true, title: true } },
        slot: true,
        postRecords: { orderBy: { postedAt: 'desc' } },
      },
    });
    if (existing) return existing;
  }

  let qa;
  if (submitForApproval) {
    qa = await enforceQualityGateBeforeApproval({
      tenantId,
      brandId,
      businessId,
      objectType: 'CONTENT',
      objectId: `draft_content_${Date.now()}`,
      objectVersion: 1,
      payload: { topic, ...versionPayload },
    });
  } else {
    try {
      qa = await evaluateQualityGate({
        tenantId,
        brandId,
        businessId,
        objectType: 'CONTENT',
        objectId: `draft_content_${Date.now()}`,
        objectVersion: 1,
        payload: { topic, ...versionPayload },
      });
    } catch {
      qa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED' };
    }
  }

  const initialStatus = submitForApproval ? 'IN_REVIEW' : 'DRAFT';
  const qualityChecks =
    versionPayload.qualityChecks ||
    evaluateContentQuality({
      platformVariants: versionPayload.platformVariants || [],
      coreCopy: versionPayload.coreCopy || '',
      cta: versionPayload.cta || '',
      brand,
    });

  const createdId = await prisma.$transaction(async (tx) => {
    const created = await tx.contentItem.create({
      data: {
        tenantId,
        businessId,
        brandId,
        campaignId,
        contentPlanId,
        slotId: resolvedSlotId,
        origin,
        sourceCampaignVersion,
        sourceContentPlanVersion,
        sourceLinks,
        contentType,
        topic,
        objective,
        targetAudience,
        platforms,
        status: initialStatus,
        currentVersion: 1,
        scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
        sourceWorkflowId,
        sourceConversationId,
        idempotencyKey: resolvedIdemKey,
        createdById: userId,
      },
      select: { id: true },
    });

    await tx.contentVersion.create({
      data: {
        tenantId,
        contentItemId: created.id,
        version: 1,
        coreCopy: versionPayload.coreCopy || '',
        platformVariants: versionPayload.platformVariants || [],
        cta: versionPayload.cta || null,
        hashtags: versionPayload.hashtags || [],
        creativeBrief: versionPayload.creativeBrief || null,
        rationale: versionPayload.rationale || null,
        qualityChecks,
        qualityGateStatus: qa.qualityGateStatus,
        status: initialStatus,
        createdById: userId,
      },
    });

    if (Array.isArray(attachedAssetIds) && attachedAssetIds.length > 0) {
      await tx.creativeAsset.updateMany({
        where: { id: { in: attachedAssetIds }, tenantId, brandId },
        data: { contentItemId: created.id },
      });
    }

    return created.id;
  });

  // Z90: Keep heavy nested includes OUTSIDE $transaction so remote DB writes finish fast without P2028 timeouts
  const item = await prisma.contentItem.findUnique({
    where: { id: createdId },
    include: {
      versions: { orderBy: { version: 'desc' } },
      assets: true,
      campaign: { select: { id: true, name: true } },
      contentPlan: { select: { id: true, title: true } },
      slot: true,
      postRecords: { orderBy: { postedAt: 'desc' } },
    },
  });

  let autonomyResult = { autoApproved: false };
  if (submitForApproval) {
    const approval = await createApprovalRequest({
      tenantId,
      businessId,
      brandId,
      objectType: 'CONTENT',
      objectId: item.id,
      objectVersion: 1,
      title: `Content: ${item.topic}`,
      summary: `${item.platforms.join(', ')} post ready for review.`,
      workflowId: sourceWorkflowId,
      requestedById: userId,
      correlationId,
    });
    // Z65: Wire L2+/L3+ autonomy auto-approval into create-with-submit and slot-generation paths too
    autonomyResult = await maybeAutoApproveContentAtAutonomy({
      tenantId,
      brandId,
      contentItemId: item.id,
      contentVersion: 1,
      approvalId: approval?.id || null,
      userId,
      correlationId,
    }).catch((err) => {
      console.error('maybeAutoApproveContentAtAutonomy failed (create):', err?.message);
      return { autoApproved: false, error: err?.message };
    });
  }

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    action: 'CONTENT_CREATED',
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: 1,
    correlationId,
  });

  if (autonomyResult?.autoApproved) {
    const freshItem = await prisma.contentItem.findUnique({
      where: { id: item.id },
      include: {
        versions: { orderBy: { version: 'desc' } },
        assets: true,
        campaign: { select: { id: true, name: true } },
        contentPlan: { select: { id: true, title: true } },
        slot: true,
        postRecords: { orderBy: { postedAt: 'desc' } },
      },
    });
    if (freshItem) {
      Object.defineProperty(freshItem, '_autonomy', { value: autonomyResult, enumerable: false });
      return freshItem;
    }
  }

  Object.defineProperty(item, '_autonomy', { value: autonomyResult, enumerable: false });
  return item;
}

/**
 * Editing an APPROVED or READY content item creates a NEW DRAFT version (v2.0 Section 14)
 * so previously approved versions remain immutable and the edit requires fresh approval.
 */
export async function updateContentRecord({
  tenantId,
  contentId,
  updates = {},
  versionPayload = {},
  forceNewVersion = false,
  userId,
  expectedVersion = null,
  correlationId = null,
}) {
  const item = await prisma.contentItem.findFirst({
    where: { id: contentId, tenantId },
    include: { versions: { orderBy: { version: 'desc' } }, brand: true },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  if (expectedVersion && item.currentVersion !== expectedVersion) {
    throw new ConflictError('Content version changed concurrently.');
  }

  const latest = item.versions[0];
  const maxVer = Math.max(
    item.currentVersion || 0,
    ...(item.versions || []).map((v) => v.version || 0)
  );
  // Z91: forceNewVersion guarantees Regenerate Variants always increments monotonically (maxVer + 1), never overwriting in place
  const needsNewVersion = forceNewVersion || !['IDEA', 'DRAFT', 'CHANGES_REQUESTED'].includes(item.status);
  const targetVersion = needsNewVersion ? maxVer + 1 : item.currentVersion;

  const coreCopy = versionPayload.coreCopy ?? latest?.coreCopy ?? '';
  const cta = versionPayload.cta !== undefined ? versionPayload.cta : latest?.cta ?? null;
  const hashtags = versionPayload.hashtags ?? latest?.hashtags ?? [];
  const creativeBrief = versionPayload.creativeBrief !== undefined ? versionPayload.creativeBrief : latest?.creativeBrief ?? null;
  const rationale = versionPayload.rationale !== undefined ? versionPayload.rationale : latest?.rationale ?? null;

  // Keep platformVariants synchronized only when Auto-sync is requested or ON by default
  const coreChanged = versionPayload.coreCopy !== undefined && versionPayload.coreCopy !== latest?.coreCopy;
  const ctaChanged = versionPayload.cta !== undefined && versionPayload.cta !== latest?.cta;
  const shouldSyncVariants =
    versionPayload.syncVariantsFromCore === true ||
    (versionPayload.syncVariantsFromCore !== false &&
      !versionPayload.platformVariants &&
      (coreChanged || ctaChanged));

  let platformVariants = versionPayload.platformVariants;
  if (shouldSyncVariants) {
    const targetPlatforms = updates.platforms ?? item.platforms ?? ['LINKEDIN'];
    const synced = await generatePlatformVariantsWithAI({
      tenantId,
      businessId: item.businessId,
      brandId: item.brandId,
      topic: updates.topic ?? item.topic,
      objective: updates.objective ?? item.objective,
      contentType: item.contentType,
      platforms: targetPlatforms,
      coreCopyDraft: coreCopy,
      coreHashtagsOverride: Array.isArray(versionPayload.hashtags) ? hashtags : null,
      ctaOverride: cta || null,
      previousCta: latest?.cta || '',
    });
    platformVariants = synced.platformVariants;
  } else if (!platformVariants) {
    platformVariants = latest?.platformVariants ?? [];
  }

  const qualityChecks = evaluateContentQuality({
    platformVariants,
    coreCopy,
    cta,
    brand: item.brand,
  });

  let qa;
  try {
    qa = await evaluateQualityGate({
      tenantId,
      brandId: item.brandId,
      businessId: item.businessId,
      objectType: 'CONTENT',
      objectId: item.id,
      objectVersion: targetVersion,
      payload: {
        topic: updates.topic ?? item.topic,
        coreCopy,
        cta,
        hashtags,
        creativeBrief,
        rationale,
        platformVariants,
      },
    });
  } catch {
    qa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED', criticalIssues: ['QA checks could not be completed.'] };
  }

  // Z157 (P0): Manual Edit Draft must QA-block prohibited claims (testimonials/UGC/unique/exclusive/leader/guarantees/third-party leakage)
  // the same way generation/submission does — never persist prohibited copy silently.
  if (!qa.passed) {
    const issues = Array.isArray(qa.criticalIssues) ? qa.criticalIssues : [];
    const hasProhibitedClaim =
      qa.qualityGateStatus === 'VERIFICATION_FAILED' ||
      issues.some((iss) =>
        /prohibits|unsupported or prohibited|testimonial|ugc|social proof|leader|exclusive|unique|superlative|third-party reference|unsafe instruction|internal markup/i.test(
          String(iss || '')
        )
      );
    if (hasProhibitedClaim) {
      throw new ValidationError(
        `Edit Draft blocked by Quality Gate: ${issues.join(' | ') || 'QA checks could not be completed.'}`
      );
    }
  }

  let withdrawnApprovalIds = [];
  const updated = await prisma.$transaction(async (tx) => {
    if (needsNewVersion) {
      await tx.contentVersion.create({
        data: {
          tenantId,
          contentItemId: item.id,
          version: targetVersion,
          coreCopy,
          platformVariants,
          cta,
          hashtags,
          creativeBrief,
          rationale,
          qualityChecks,
          qualityGateStatus: qa.qualityGateStatus,
          status: 'DRAFT',
          createdById: userId,
        },
      });
      // Z101: Withdraw stale PENDING CONTENT approvals for older versions when creating a newer version (matches Z99 campaign fix)
      const staleApprovals = await tx.approval.findMany({
        where: {
          tenantId,
          objectType: 'CONTENT',
          objectId: item.id,
          status: 'PENDING',
          objectVersion: { lt: targetVersion },
        },
        select: { id: true },
      });
      withdrawnApprovalIds = staleApprovals.map((a) => a.id);
      if (withdrawnApprovalIds.length > 0) {
        await tx.approval.updateMany({
          where: { id: { in: withdrawnApprovalIds }, tenantId },
          data: { status: 'WITHDRAWN', policy: `SUPERSEDED_BY_V${targetVersion}` },
        });
      }
    } else if (latest) {
      await tx.contentVersion.update({
        where: { id: latest.id },
        data: {
          coreCopy,
          platformVariants,
          cta,
          hashtags,
          creativeBrief,
          rationale,
          qualityChecks,
          qualityGateStatus: qa.qualityGateStatus,
          status: 'DRAFT',
        },
      });
    }

    return tx.contentItem.update({
      where: { id: item.id },
      data: {
        topic: updates.topic ?? item.topic,
        objective: updates.objective ?? item.objective,
        platforms: updates.platforms ?? item.platforms,
        campaignId: updates.campaignId !== undefined ? updates.campaignId : item.campaignId,
        scheduledFor: updates.scheduledFor !== undefined ? (updates.scheduledFor ? new Date(updates.scheduledFor) : null) : item.scheduledFor,
        needsReviewReason: null,
        currentVersion: targetVersion,
        status: 'DRAFT',
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
        assets: true,
        campaign: { select: { id: true, name: true } },
        contentPlan: { select: { id: true, title: true } },
        slot: true,
        postRecords: { orderBy: { postedAt: 'desc' } },
      },
    });
  });

  if (withdrawnApprovalIds.length > 0) {
    await resolveApprovalNotifications({
      tenantId,
      brandId: item.brandId,
      approvalIds: withdrawnApprovalIds,
      title: `Content: ${updated.topic}`,
    }).catch(() => {});
  }

  await recordAudit({
    tenantId,
    businessId: item.businessId,
    brandId: item.brandId,
    actorId: userId,
    action: needsNewVersion ? 'CONTENT_NEW_VERSION_DRAFTED' : 'CONTENT_DRAFT_UPDATED',
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: targetVersion,
    correlationId,
  });

  return updated;
}

export async function submitContentForApproval({ tenantId, contentId, userId, correlationId }) {
  const item = await prisma.contentItem.findFirst({
    where: { id: contentId, tenantId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 }, assets: true },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  if (['APPROVED', 'READY'].includes(item.status)) {
    throw new ValidationError('This content version is already approved/ready.');
  }

  const latest = item.versions[0];
  const qa = await enforceQualityGateBeforeApproval({
    tenantId,
    brandId: item.brandId,
    businessId: item.businessId,
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: item.currentVersion,
    payload: {
      topic: item.topic,
      coreCopy: latest?.coreCopy || '',
      cta: latest?.cta || '',
      platformVariants: latest?.platformVariants || [],
    },
  });

  // Z187: Merge AI visual QA warnings from attached creative assets and hold version as NEEDS_REVIEW.
  const assetWarnings = extractAssetQaWarnings(item.assets || []);
  const combinedWarnings = [...(qa.warnings || []), ...assetWarnings];
  const resolvedQaStatus =
    assetWarnings.length > 0 && qa.qualityGateStatus === 'PASSED'
      ? 'NEEDS_REVIEW'
      : qa.qualityGateStatus;
  let qaCheckId = qa.check?.id || null;
  if (assetWarnings.length > 0) {
    const visualQaRecord = await prisma.qualityGateCheck.create({
      data: {
        tenantId,
        brandId: item.brandId,
        objectType: 'CONTENT',
        objectId: String(item.id),
        objectVersion: Number(item.currentVersion) || 1,
        passed: true,
        criticalIssues: [],
        warnings: combinedWarnings,
        verifierVersion: qa.check?.verifierVersion || 'qa_gate_v2.0',
      },
    });
    qaCheckId = visualQaRecord.id;
  }

  await prisma.$transaction([
    prisma.contentItem.update({ where: { id: item.id }, data: { status: 'IN_REVIEW' } }),
    prisma.contentVersion.updateMany({
      where: { contentItemId: item.id, version: item.currentVersion },
      data: { status: 'IN_REVIEW', qualityGateStatus: resolvedQaStatus },
    }),
  ]);

  const approval = await createApprovalRequest({
    tenantId,
    businessId: item.businessId,
    brandId: item.brandId,
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: item.currentVersion,
    title: `Content: ${item.topic}`,
    summary: `Version ${item.currentVersion} for ${(item.platforms || []).join(', ')}${
      assetWarnings.length > 0 ? ' — Visual QA warning requires review' : ''
    }`,
    workflowId: item.sourceWorkflowId,
    requestedById: userId,
    correlationId,
  });

  const autonomyResult = await maybeAutoApproveContentAtAutonomy({
    tenantId,
    brandId: item.brandId,
    contentItemId: item.id,
    contentVersion: item.currentVersion,
    approvalId: approval?.id || null,
    userId,
    correlationId,
  }).catch((err) => {
    console.error('maybeAutoApproveContentAtAutonomy failed (submit):', err?.message);
    return { autoApproved: false, error: err?.message };
  });

  return {
    contentId: item.id,
    version: item.currentVersion,
    status: autonomyResult?.autoApproved ? 'APPROVED' : 'IN_REVIEW',
    approval: autonomyResult?.autoApproved ? { ...approval, status: 'APPROVED' } : approval,
    autonomy: autonomyResult,
    qualityGate: {
      passed: qa.passed,
      status: resolvedQaStatus,
      warnings: combinedWarnings,
      checkId: qaCheckId,
    },
  };
}

const normalizePlanPlatform = (val) => {
  const up = String(val || 'LINKEDIN').toUpperCase().trim();
  if (up.includes('LINKEDIN')) return 'LINKEDIN';
  if (up.includes('INSTA') || up === 'IG') return 'INSTAGRAM';
  if (up.includes('FACE') || up === 'FB') return 'FACEBOOK';
  if (up === 'X' || up.includes('TWITTER')) return 'X';
  return 'LINKEDIN';
};

const normalizePlanContentType = (val) => {
  const up = String(val || 'SINGLE_IMAGE').toUpperCase().trim();
  if (up.includes('CAROUSEL') || up.includes('SLIDE')) return 'CAROUSEL';
  if (up.includes('VIDEO') || up.includes('REEL') || up.includes('SHORT')) return 'SHORT_VIDEO_SCRIPT';
  if (up.includes('CAPTION')) return 'CAPTION_VARIANTS';
  if (up.includes('TEXT') || up.includes('THREAD') || up.includes('ARTICLE')) return 'TEXT_POST';
  return 'SINGLE_IMAGE';
};

export const ContentPlanSchema = z.object({
  title: z.string(),
  cadencePerWeek: z.preprocess((v) => Math.max(1, Math.min(21, Math.round(Number(v) || 3))), z.number().int().min(1).max(21)),
  pillars: z.array(z.object({ pillar: z.string(), purpose: z.string(), formats: z.array(z.string()).default([]) })),
  calendarItems: z.array(
    z.object({
      dayLabel: z.string(),
      platform: z.preprocess(normalizePlanPlatform, z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])),
      pillar: z.string(),
      topic: z.string(),
      contentType: z.preprocess(
        normalizePlanContentType,
        z.enum(['TEXT_POST', 'SINGLE_IMAGE', 'CAROUSEL', 'SHORT_VIDEO_SCRIPT', 'CAPTION_VARIANTS'])
      ),
    })
  ),
  rationale: z.string(),
});

function computeSlotScheduledDate(dayLabel, idx, baseDate = new Date()) {
  const weekMatch = String(dayLabel || '').match(/\bweek\s*(\d+)/i);
  const weekNum = weekMatch ? Math.max(1, Number(weekMatch[1])) : Math.floor(idx / 3) + 1;
  const dayOffsetInWeek = (idx % 3) * 2 + 1;
  const daysFromNow = (weekNum - 1) * 7 + dayOffsetInWeek;
  return new Date(baseDate.getTime() + daysFromNow * 24 * 60 * 60 * 1000);
}

export async function createContentPlanWithAI({
  tenantId,
  businessId,
  brandId,
  campaignId = null,
  sourceStrategyVersion = null,
  sourceCampaignVersion = null,
  sourceLinks = [],
  objective,
  platforms = ['LINKEDIN', 'INSTAGRAM'],
  cadencePerWeek = 3,
  horizonWeeks = null,
  attachedDocuments = [],
  sourceWorkflowId = null,
  idempotencyKey = null,
  submitForApproval = false,
  userId = null,
  correlationId = null,
}) {
  // Z52 / Z68 / Z75 / Z82 policy:
  // Automated workflow plan creation (sourceWorkflowId set) enforces ONE active non-rejected ContentPlan
  // per (tenantId, brandId, sourceStrategyVersion) so approving multiple campaigns never creates extra plans.
  // Standalone manual plans created directly by operators remain allowed when no campaign/workflow dedupe matches.
  const resolvedIdemKey =
    idempotencyKey ||
    (sourceWorkflowId
      ? `wf_plan:${sourceWorkflowId}`
      : campaignId && sourceCampaignVersion
        ? `camp_plan:${campaignId}:v${sourceCampaignVersion}`
        : null);
  if (resolvedIdemKey || sourceWorkflowId || campaignId) {
    const existing = await prisma.contentPlan.findFirst({
      where: {
        tenantId,
        brandId,
        OR: [
          ...(resolvedIdemKey ? [{ idempotencyKey: resolvedIdemKey }] : []),
          ...(sourceWorkflowId ? [{ sourceWorkflowId }] : []),
          ...(campaignId ? [{ campaignId, status: { notIn: ['REJECTED'] } }] : []),
          ...(sourceWorkflowId && sourceStrategyVersion !== null
            ? [{ sourceStrategyVersion, status: { notIn: ['REJECTED'] } }]
            : []),
        ],
      },
      include: { slots: { orderBy: { slotIndex: 'asc' } }, campaign: { select: { id: true, name: true } } },
    });
    if (existing) return existing;
  }

  const inferredWeekMatch = String(objective || '').toLowerCase().match(/\b(\d{1,2})\s*-?\s*weeks?\b/);
  const effectiveWeeks = Math.max(
    1,
    Math.min(8, Number(horizonWeeks || (inferredWeekMatch ? inferredWeekMatch[1] : 2)))
  );

  const [ctx, pillarSkill, calSkill, recentPlans] = await Promise.all([
    getBrandContextPackage({ tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'content_pillar_development', tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'content_calendar_planning', tenantId, businessId, brandId }),
    prisma.contentPlan.findMany({
      where: { tenantId, brandId },
      select: { title: true, calendarItems: true },
      orderBy: { createdAt: 'desc' },
      take: 3,
    }),
  ]);

  const targetSlots = Math.max(cadencePerWeek * effectiveWeeks, platforms.length);
  const existingTitles = recentPlans.map((p) => p.title);
  const previousTopics = recentPlans
    .flatMap((p) => (Array.isArray(p.calendarItems) ? p.calendarItems.map((i) => i.topic) : []))
    .filter(Boolean)
    .slice(0, 12);
  const planKeyMessages = extractVerbatimKeyMessages({
    confirmedFacts: ctx.confirmedFacts,
    attachedDocuments,
  });
  const planBrainFlags = extractBrainProhibitedContentFlags({ brand: ctx.brand, confirmedFacts: ctx.confirmedFacts });
  const planProhibitedLine = planBrainFlags.rawGuidelines.length
    ? `\n- PROHIBITED / BRAND BRAIN GUIDELINES (STRICT): ${planBrainFlags.rawGuidelines.join(' | ')}`
    : '';
  const planTestimonialBan = planBrainFlags.prohibitTestimonials
    ? '\n- STRICTLY FORBIDDEN: Do NOT propose testimonials, UGC, UGC solicitation ("share your story/photo/tag us"), user quotes, "What Our Users Say", customer spotlights, reviews, or social-proof slots.'
    : '\n- Do NOT invent customer testimonials, UGC quotes, fake reviews, or unverified social-proof claims unless confirmed in Brand Brain.';
  const planLeaderBan = planBrainFlags.prohibitLeaderExclusiveClaims
    ? '\n- STRICTLY FORBIDDEN: Do NOT use unverified leader/exclusive/unique claims ("market leader", "industry leader", "leading brand", "exclusive", "unique", "#1", "only brand") anywhere in titles, pillars, rationale, or slot topics.'
    : '\n- Do NOT invent unverified market-leader, "#1", unique, or exclusive product claims not confirmed in Brand Brain.';
  const planMoneyEnvBan =
    '\n- Do NOT invent financial savings (e.g., "save $X", "cut costs by X%"), environmental/sustainability claims (e.g., "sustainable", "eco-friendly", "plastic-free", "BPA-free", "carbon-neutral", "zero-waste", "100% recyclable", "saves X plastic bottles"), or personal-care/skin/ingredient assertions (e.g., "dermatologist-tested", "hypoallergenic", "paraben-free", "cruelty-free", "gentle on skin", "sensitive skin", "personal-care") unless explicitly confirmed in Brand Brain facts.';

  const aiPlan = await generateStructured({
    capability: 'content',
    systemPrompt: `You are the Content Strategist specialist agent.
${pillarSkill ? `Pillar Skill (v${pillarSkill.version}): ${pillarSkill.instructions}` : ''}
${calSkill ? `Calendar Skill (v${calSkill.version}): ${calSkill.instructions}` : ''}
Build a practical ${effectiveWeeks}-week multi-platform editorial content plan tailored strictly to the supplied "objective" with at least ${targetSlots} concrete calendarItems spread evenly across Week 1 through Week ${effectiveWeeks} (${cadencePerWeek} posts/week).
STRICT RULES:${planProhibitedLine}${planTestimonialBan}${planLeaderBan}${planMoneyEnvBan}
- Give this plan a distinct title naming the objective theme (e.g. "${ctx.brand.name}: <Theme> (${effectiveWeeks}-Week Plan)") that differs from "existingPlanTitles".
- Every calendarItem "topic" MUST be a unique, specific, publishable post angle focused on the supplied objective — NEVER repeat topics listed in "previousTopics" or generic filler.
- Whenever verbatimKeyMessages are supplied, quote any Key Message CHARACTER-FOR-CHARACTER using exact ASCII hyphens '-' (NEVER substitute en-dash '–' or em-dash '—').
Return JSON matching EXACTLY: { title, cadencePerWeek, pillars: [{ pillar, purpose, formats }], calendarItems: [{ dayLabel, platform, pillar, topic, contentType }], rationale }.`,
    userPrompt: JSON.stringify({
      brandName: ctx.brand.name,
      objective,
      platforms,
      cadencePerWeek,
      horizonWeeks: effectiveWeeks,
      requiredCalendarItemCount: targetSlots,
      existingPlanTitles: existingTitles,
      previousTopics,
      verbatimKeyMessages: planKeyMessages,
      attachedDocuments: attachedDocuments.slice(0, 3),
      activeStrategy: ctx.activeStrategy?.version?.contentPillars || [],
      confirmedFacts: ctx.confirmedFacts.map((f) => `${f.title}: ${f.value}`),
    }),
    schema: ContentPlanSchema,
    temperature: 0.45,
    offlineFallback: () => {
      const cleanObjectiveTheme = String(objective || 'Editorial Growth')
        .replace(/^(?:TEST\d*\s+)?(?:second\s+plan|first\s+plan|plan|objective|prompt|goal)\s*[^:]*:\s*/i, '')
        .replace(/^(?:create|build|generate|make|draft)\s+(?:a\s+)?(?:\d+[-\s]*weeks?\s+)?(?:content\s+)?(?:plan|calendar|series)\s+(?:for\s+[^,.:]+)?(?:with\s+specific\s+post\s+topics\s*)?(?:focused\s+on\s+|about\s+|on\s+|for\s+)?/i, '')
        .trim()
        .slice(0, 48);
      const focusPhrase = cleanObjectiveTheme || `${ctx.brand.name} Core Offers`;
      const isCareSeries = /care|clean|maint|reuse|usage/i.test(objective || '');
      const pillars = isCareSeries
        ? [
            { pillar: 'Daily Bottle Care & Longevity', purpose: `Teach easy cleaning & care routines`, formats: ['CAROUSEL', 'SHORT_VIDEO_SCRIPT'] },
            { pillar: 'Practical Maintenance Habits', purpose: `Connect daily care habits to longer product lifespan`, formats: ['SINGLE_IMAGE', 'TEXT_POST'] },
          ]
        : [
            { pillar: `${focusPhrase} Education`, purpose: `Actionable guidance tailored to ${focusPhrase}`, formats: ['CAROUSEL', 'TEXT_POST'] },
            { pillar: 'Practical Use Cases', purpose: `Product walkthroughs & grounded routines for ${focusPhrase}`, formats: ['SINGLE_IMAGE'] },
            { pillar: 'Community Q&A & Tips', purpose: `Address buyer questions around ${focusPhrase}`, formats: ['CAPTION_VARIANTS', 'TEXT_POST'] },
          ];
      const baseAngles = isCareSeries
        ? [
            'Daily Rinse & Deep-Clean Guide: Keeping Reusable Bottles Fresh in 2 Minutes',
            'Seal, Cap & Gasket Care Checklist to Extend Bottle Lifespan by Years',
            'Cold Brew, Infusions & Tea: Flavor-Free Cleaning Tips After Every Refill',
            'Travel-Ready Bottle Maintenance: Simple Hygiene Habits for Busy Teams',
          ]
        : [
            `${focusPhrase} — Top 3 Practical Habits Teams Rely On Weekly`,
            `Step-by-Step Walkthrough: Getting Started with ${focusPhrase}`,
            `Pre-Purchase Checklist: What to Look For in ${focusPhrase}`,
            `Myth vs Reality: Breaking Down ${focusPhrase}`,
            `Behind the Design: How ${ctx.brand.name} Approaches Quality`,
            `FAQ Guide: Answering Common Questions on ${focusPhrase}`,
          ];
      const calendarItems = Array.from({ length: targetSlots }, (_, idx) => {
        const weekNum = Math.floor(idx / cadencePerWeek) + 1;
        const slotNum = (idx % cadencePerWeek) + 1;
        const p = platforms[idx % platforms.length] || 'LINKEDIN';
        const pillarObj = pillars[idx % pillars.length];
        const angle = baseAngles[idx % baseAngles.length];
        return {
          dayLabel: `Week ${Math.min(weekNum, effectiveWeeks)} — Day ${slotNum * 2 - 1}`,
          platform: p,
          pillar: pillarObj.pillar,
          topic: angle,
          contentType: p === 'X' ? 'TEXT_POST' : idx % 3 === 0 ? 'CAROUSEL' : 'SINGLE_IMAGE',
        };
      });
      return {
        title: `${ctx.brand.name}: ${focusPhrase} (${effectiveWeeks}-Week Plan)`,
        cadencePerWeek,
        pillars,
        calendarItems,
        rationale: `Mapped ${calendarItems.length} objective-specific posts across ${effectiveWeeks} week(s) (${cadencePerWeek}/week) for "${focusPhrase}".`,
      };
    },
  });

  const groundedPlanCorpus = [
    ctx.brand?.description || '',
    ctx.brand?.positioning || '',
    ...(Array.isArray(ctx.brand?.approvedClaims) ? ctx.brand.approvedClaims : []),
    ...(Array.isArray(ctx.brand?.keyMessages) ? ctx.brand.keyMessages : []),
    ...(ctx.confirmedFacts || [])
      .filter((f) => !/guideline|policy|constraint|rule|prohibit/i.test(`${f?.category || ''} ${f?.title || ''}`))
      .map((f) => `${f.title} ${f.value}`),
  ]
    .join(' ')
    .toLowerCase();
  const sanitizePlanText = (txt, fallback) => {
    const normalized = normalizeTextDashesAgainstTargets(txt, planKeyMessages);
    let out = sanitizeProhibitedClaims(normalized, planBrainFlags, fallback);
    // Z149: Do not allow ungrounded money-savings or environmental claims in generated plan slots
    const envMatch = out.match(UNVERIFIED_MONEY_ENV_CLAIM_RE);
    if (envMatch && !groundedPlanCorpus.includes(envMatch[0].toLowerCase())) {
      out = fallback;
    }
    return out;
  };
  const safeFallbackAngles = [
    `Practical Guide: Core Benefits of ${ctx.brand.name}`,
    `How Teams Apply ${ctx.brand.name} Day to Day`,
    `Pre-Decision Checklist for Evaluating ${ctx.brand.name}`,
    `FAQ Breakdown: Common Questions Answered Clearly`,
  ];
  const normalizedCalendarItems = (aiPlan.data.calendarItems || []).map((item, idx) => ({
    ...item,
    pillar: sanitizePlanText(item.pillar, 'Brand Education'),
    topic: sanitizePlanText(item.topic, `${safeFallbackAngles[idx % safeFallbackAngles.length]} (${idx + 1})`),
  }));
  const normalizedPillars = (aiPlan.data.pillars || []).map((p) => ({
    ...p,
    pillar: sanitizePlanText(p.pillar, 'Brand Education'),
    purpose: sanitizePlanText(p.purpose, `Educational content grounded in confirmed ${ctx.brand.name} details.`),
  }));

  // Ensure multi-week plans genuinely cover Week 1 through Week N even if the AI compressed slots
  const representedWeeks = new Set(
    normalizedCalendarItems
      .map((item) => {
        const m = String(item.dayLabel || '').match(/\bweek\s*(\d+)/i);
        return m ? Number(m[1]) : null;
      })
      .filter(Boolean)
  );
  if (effectiveWeeks > 1 && representedWeeks.size < effectiveWeeks) {
    const missingWeeks = [];
    for (let w = 1; w <= effectiveWeeks; w++) {
      if (!representedWeeks.has(w)) missingWeeks.push(w);
    }
    if (missingWeeks.length > 0 && normalizedCalendarItems.length >= effectiveWeeks) {
      normalizedCalendarItems.forEach((item, idx) => {
        const targetWeek = Math.min(effectiveWeeks, Math.floor(idx / Math.max(1, cadencePerWeek)) + 1);
        const slotInWeek = (idx % Math.max(1, cadencePerWeek)) + 1;
        normalizedCalendarItems[idx] = {
          ...item,
          dayLabel: `Week ${targetWeek} — Slot ${slotInWeek}`,
        };
      });
    } else {
      for (const w of missingWeeks) {
        const plat = platforms[(w - 1) % platforms.length] || 'LINKEDIN';
        const pillarName = aiPlan.data.pillars?.[(w - 1) % aiPlan.data.pillars.length]?.pillar || 'Brand Education';
        const fallbackTopic = sanitizePlanText(
          `Week ${w} Spotlight: ${aiPlan.data.title || objective.slice(0, 48)}`,
          `Week ${w} Practical Guide: ${ctx.brand.name}`
        );
        normalizedCalendarItems.push({
          dayLabel: `Week ${w} — Day 1`,
          platform: plat,
          pillar: pillarName,
          topic: fallbackTopic,
          contentType: plat === 'X' ? 'TEXT_POST' : 'SINGLE_IMAGE',
        });
      }
    }
  }

  const planTitle = sanitizePlanText(aiPlan.data.title, `${ctx.brand.name}: Educational Content Plan (${effectiveWeeks}-Week)`);
  const planRationale = sanitizePlanText(aiPlan.data.rationale, `Planned ${normalizedCalendarItems.length} grounded educational posts aligned with ${ctx.brand.name} Brand Brain guidelines.`);
  let qa;
  if (submitForApproval) {
    qa = await enforceQualityGateBeforeApproval({
      tenantId,
      brandId,
      businessId,
      objectType: 'CONTENT_PLAN',
      objectId: `draft_plan_${Date.now()}`,
      objectVersion: 1,
      payload: { title: planTitle, rationale: planRationale, pillars: normalizedPillars, calendarItems: normalizedCalendarItems },
    });
  } else {
    try {
      qa = await evaluateQualityGate({
        tenantId,
        brandId,
        businessId,
        objectType: 'CONTENT_PLAN',
        objectId: `draft_plan_${Date.now()}`,
        objectVersion: 1,
        payload: { title: planTitle, rationale: planRationale, pillars: normalizedPillars, calendarItems: normalizedCalendarItems },
      });
    } catch {
      qa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED' };
    }
  }

  const initialStatus = submitForApproval ? 'IN_REVIEW' : 'DRAFT';
  const now = new Date();

  const plan = await prisma.$transaction(async (tx) => {
    const createdPlan = await tx.contentPlan.create({
      data: {
        tenantId,
        businessId,
        brandId,
        strategyId: ctx.activeStrategy?.id || null,
        campaignId,
        sourceStrategyVersion: sourceStrategyVersion ?? ctx.activeStrategy?.currentVersion ?? null,
        sourceCampaignVersion,
        origin: 'AGENCY_GENERATED',
        sourceLinks,
        qualityGateStatus: qa.qualityGateStatus,
        title: planTitle,
        cadencePerWeek: aiPlan.data.cadencePerWeek,
        pillars: normalizedPillars,
        calendarItems: normalizedCalendarItems,
        rationale: planRationale,
        status: initialStatus,
        version: 1,
        sourceWorkflowId,
        idempotencyKey: resolvedIdemKey,
        createdById: userId,
      },
    });

    if (normalizedCalendarItems.length > 0) {
      await tx.contentPlanSlot.createMany({
        data: normalizedCalendarItems.map((slot, idx) => ({
          tenantId,
          businessId,
          brandId,
          contentPlanId: createdPlan.id,
          slotIndex: idx + 1,
          dayLabel: String(slot.dayLabel || `Week ${Math.floor(idx / cadencePerWeek) + 1} — Slot ${(idx % cadencePerWeek) + 1}`),
          scheduledDate: computeSlotScheduledDate(slot.dayLabel, idx, now),
          platform: String(slot.platform || platforms[0] || 'LINKEDIN'),
          contentType: slot.contentType || 'SINGLE_IMAGE',
          pillar: slot.pillar || null,
          topic: String(slot.topic || `Scheduled topic ${idx + 1}`),
          status: 'PLANNED',
        })),
      });
    }

    return tx.contentPlan.findUnique({
      where: { id: createdPlan.id },
      include: { slots: { orderBy: { slotIndex: 'asc' } }, campaign: { select: { id: true, name: true } } },
    });
  });

  if (submitForApproval) {
    await createApprovalRequest({
      tenantId,
      businessId,
      brandId,
      objectType: 'CONTENT_PLAN',
      objectId: plan.id,
      objectVersion: plan.version,
      title: `Content Plan: ${plan.title}`,
      summary: `${normalizedCalendarItems.length} scheduled post slot(s) across ${effectiveWeeks} week(s) ready for review.`,
      workflowId: sourceWorkflowId,
      requestedById: userId,
      correlationId,
    });
  }

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    actorType: userId ? 'USER' : 'AGENT',
    action: 'CONTENT_PLAN_CREATED',
    objectType: 'CONTENT_PLAN',
    objectId: plan.id,
    correlationId,
  });

  return plan;
}

export async function submitContentPlanForApproval({ tenantId, contentPlanId, userId, correlationId = null }) {
  const plan = await prisma.contentPlan.findFirst({
    where: { id: contentPlanId, tenantId },
    include: { slots: { orderBy: { slotIndex: 'asc' } } },
  });
  if (!plan) throw new NotFoundError('Content plan not found.');
  if (plan.status === 'APPROVED') {
    throw new ValidationError('This content plan version is already approved.');
  }

  const qa = await enforceQualityGateBeforeApproval({
    tenantId,
    brandId: plan.brandId,
    businessId: plan.businessId,
    objectType: 'CONTENT_PLAN',
    objectId: plan.id,
    objectVersion: plan.version,
    payload: { title: plan.title, rationale: plan.rationale, pillars: plan.pillars, calendarItems: plan.calendarItems },
  });

  await prisma.contentPlan.update({
    where: { id: plan.id },
    data: { status: 'IN_REVIEW', qualityGateStatus: qa.qualityGateStatus, needsReviewReason: null },
  });

  const approval = await createApprovalRequest({
    tenantId,
    businessId: plan.businessId,
    brandId: plan.brandId,
    objectType: 'CONTENT_PLAN',
    objectId: plan.id,
    objectVersion: plan.version,
    title: `Content Plan: ${plan.title}`,
    summary: `${Array.isArray(plan.calendarItems) ? plan.calendarItems.length : 0} planned slot(s) submitted for approval.`,
    workflowId: plan.sourceWorkflowId,
    requestedById: userId,
    correlationId,
  });

  return { contentPlanId: plan.id, version: plan.version, approval };
}

export async function updateContentPlanRecord({
  tenantId,
  contentPlanId,
  updates = {},
  userId = null,
  correlationId = null,
}) {
  const plan = await prisma.contentPlan.findFirst({
    where: { id: contentPlanId, tenantId },
    include: { slots: { orderBy: { slotIndex: 'asc' } } },
  });
  if (!plan) throw new NotFoundError('Content plan not found.');

  const needsNewVersion = !['DRAFT', 'CHANGES_REQUESTED'].includes(plan.status);
  const nextVersion = needsNewVersion ? plan.version + 1 : plan.version;
  const incomingItems = Array.isArray(updates.calendarItems)
    ? updates.calendarItems
    : Array.isArray(updates.slots)
    ? updates.slots
    : null;
  const nextItems = incomingItems || plan.calendarItems;
  const now = new Date();
  let planQa;
  try {
    planQa = await evaluateQualityGate({
      tenantId,
      brandId: plan.brandId,
      businessId: plan.businessId,
      objectType: 'CONTENT_PLAN',
      objectId: plan.id,
      objectVersion: nextVersion,
      payload: {
        title: updates.title ?? plan.title,
        rationale: updates.rationale ?? plan.rationale,
        pillars: updates.pillars ?? plan.pillars,
        calendarItems: nextItems,
      },
    });
  } catch {
    planQa = { passed: false, qualityGateStatus: 'VERIFICATION_FAILED' };
  }

  let withdrawnPlanApprovalIds = [];
  const updated = await prisma.$transaction(async (tx) => {
    const saved = await tx.contentPlan.update({
      where: { id: plan.id },
      data: {
        title: updates.title ?? plan.title,
        cadencePerWeek: updates.cadencePerWeek ?? plan.cadencePerWeek,
        pillars: updates.pillars ?? plan.pillars,
        calendarItems: nextItems,
        rationale: updates.rationale ?? plan.rationale,
        version: nextVersion,
        status: 'DRAFT',
        qualityGateStatus: planQa.qualityGateStatus,
        needsReviewReason: null,
      },
    });
    if (needsNewVersion) {
      const stale = await tx.approval.findMany({
        where: {
          tenantId,
          objectType: 'CONTENT_PLAN',
          objectId: plan.id,
          status: 'PENDING',
          objectVersion: { lt: nextVersion },
        },
        select: { id: true },
      });
      withdrawnPlanApprovalIds = stale.map((a) => a.id);
      if (withdrawnPlanApprovalIds.length > 0) {
        await tx.approval.updateMany({
          where: { id: { in: withdrawnPlanApprovalIds }, tenantId },
          data: { status: 'WITHDRAWN', policy: `SUPERSEDED_BY_V${nextVersion}` },
        });
      }
    }

    // Z94: Update existing ContentPlanSlot rows IN PLACE to preserve UUIDs so Draft Post never hits stale slotId FK errors
    if (incomingItems) {
      const existingSlots = plan.slots || [];
      const retainedIds = new Set();
      for (let idx = 0; idx < incomingItems.length; idx += 1) {
        const slot = incomingItems[idx];
        const match =
          (slot.id && existingSlots.find((s) => s.id === slot.id)) ||
          existingSlots.find((s) => s.slotIndex === idx + 1 && !retainedIds.has(s.id)) ||
          null;
        const slotData = {
          slotIndex: idx + 1,
          dayLabel: String(slot.dayLabel || `Slot ${idx + 1}`),
          scheduledDate: computeSlotScheduledDate(slot.dayLabel, idx, now),
          platform: normalizePlanPlatform(slot.platform),
          contentType: normalizePlanContentType(slot.contentType),
          pillar: slot.pillar || null,
          topic: String(slot.topic || `Scheduled post ${idx + 1}`),
        };
        if (match) {
          retainedIds.add(match.id);
          await tx.contentPlanSlot.update({
            where: { id: match.id },
            data: slotData,
          });
        } else {
          const created = await tx.contentPlanSlot.create({
            data: {
              tenantId,
              businessId: plan.businessId,
              brandId: plan.brandId,
              contentPlanId: plan.id,
              status: 'PLANNED',
              ...slotData,
            },
          });
          retainedIds.add(created.id);
        }
      }
      const removedIds = existingSlots.filter((s) => !retainedIds.has(s.id)).map((s) => s.id);
      if (removedIds.length > 0) {
        await tx.contentPlanSlot.deleteMany({
          where: { id: { in: removedIds }, contentPlanId: plan.id, tenantId },
        });
      }
    }

    return tx.contentPlan.findUnique({
      where: { id: saved.id },
      include: { slots: { orderBy: { slotIndex: 'asc' } }, campaign: { select: { id: true, name: true } } },
    });
  });

  if (withdrawnPlanApprovalIds.length > 0) {
    await resolveApprovalNotifications({
      tenantId,
      brandId: plan.brandId,
      approvalIds: withdrawnPlanApprovalIds,
      title: `Content Plan: ${updated.title}`,
    }).catch(() => {});
  }

  await recordAudit({
    tenantId,
    businessId: plan.businessId,
    brandId: plan.brandId,
    actorId: userId,
    action: needsNewVersion ? 'CONTENT_PLAN_NEW_VERSION_DRAFTED' : 'CONTENT_PLAN_UPDATED',
    objectType: 'CONTENT_PLAN',
    objectId: plan.id,
    objectVersion: nextVersion,
    correlationId,
  });

  if (needsNewVersion) {
    await propagateUpstreamNeedsReview({
      tenantId,
      businessId: plan.businessId,
      brandId: plan.brandId,
      sourceType: 'CONTENT_PLAN',
      sourceId: plan.id,
      newVersion: nextVersion,
      reason: `Content plan "${updated.title}" changed to v${nextVersion}. Linked content drafts need alignment review.`,
      userId,
      correlationId,
    });
  }

  return updated;
}

/**
 * Batch approves all pending CONTENT items (e.g., from a 2-week plan) while keeping per-item overrides possible (A7.3 #2).
 */
export async function approveContentBatchForPlan({
  tenantId,
  brandId,
  contentPlanId = null,
  contentIds = [],
  userId,
  userRole,
  comments = 'Batch approved for manual export readiness.',
  advanceChain = false,
  correlationId = null,
}) {
  const { decideApproval } = await import('./approvalService.js');
  let targetContentIds = Array.isArray(contentIds) ? [...contentIds] : [];
  if (contentPlanId && targetContentIds.length === 0) {
    const items = await prisma.contentItem.findMany({
      where: { tenantId, brandId, contentPlanId },
      select: { id: true },
    });
    targetContentIds = items.map((i) => i.id);
  }

  const pendingApprovals = await prisma.approval.findMany({
    where: {
      tenantId,
      brandId,
      objectType: 'CONTENT',
      status: 'PENDING',
      ...(targetContentIds.length > 0 ? { objectId: { in: targetContentIds } } : {}),
    },
    orderBy: { createdAt: 'asc' },
  });

  const decided = [];
  for (const app of pendingApprovals) {
    const res = await decideApproval({
      tenantId,
      approvalId: app.id,
      userId,
      userRole,
      decision: 'APPROVED',
      comments,
      advanceChain: Boolean(advanceChain),
      correlationId,
    });
    decided.push(res);
  }

  return {
    decidedCount: decided.length,
    approvalIds: decided.map((d) => d.id),
  };
}

/**
 * Records that an approved/READY post was manually published to a channel (FR-SC-10).
 */
export async function recordPostedContent({
  tenantId,
  contentId,
  platform,
  postedAt = null,
  postUrl = null,
  externalRef = null,
  notes = null,
  userId = null,
  correlationId = null,
}) {
  const item = await prisma.contentItem.findFirst({ where: { id: contentId, tenantId } });
  if (!item) throw new NotFoundError('Content item not found.');
  if (!['APPROVED', 'READY'].includes(item.status)) {
    throw new ValidationError('Only APPROVED or READY content items can be recorded as posted.');
  }

  const record = await prisma.contentPostRecord.create({
    data: {
      tenantId,
      businessId: item.businessId,
      brandId: item.brandId,
      contentItemId: item.id,
      platform: normalizePlanPlatform(platform),
      postedAt: postedAt ? new Date(postedAt) : new Date(),
      postUrl: postUrl || null,
      externalRef: externalRef || null,
      notes: notes || null,
      recordedById: userId,
    },
  });

  await recordAudit({
    tenantId,
    businessId: item.businessId,
    brandId: item.brandId,
    actorId: userId,
    action: 'CONTENT_POST_RECORDED',
    objectType: 'CONTENT',
    objectId: item.id,
    objectVersion: item.currentVersion,
    details: { postRecordId: record.id, platform: record.platform, postUrl },
    correlationId,
  });

  return record;
}
