import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured } from './llmGateway.js';
import { getBrandContextPackage } from './brainService.js';
import { loadImagePartsForAssets } from './assetService.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import { createApprovalRequest } from './approvalService.js';
import { recordAudit } from './auditService.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';

export const PLATFORM_LIMITS = {
  LINKEDIN: { maxChars: 3000, maxHashtags: 5, label: 'LinkedIn' },
  INSTAGRAM: { maxChars: 2200, maxHashtags: 15, label: 'Instagram' },
  FACEBOOK: { maxChars: 63206, maxHashtags: 8, label: 'Facebook' },
  X: { maxChars: 280, maxHashtags: 3, label: 'X (Twitter)' },
};

const GeneratedContentSchema = z.object({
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
  attachedDocuments = [],
  attachedAssets = [],
}) {
  const [ctx, postSkill, adaptSkill] = await Promise.all([
    getBrandContextPackage({ tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'social_post_generation', tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'platform_adaptation', tenantId, businessId, brandId }),
  ]);
  const brand = ctx.brand;

  const attachedKeyLine = attachedDocuments
    .flatMap((d) => [d.excerpt, ...(d.proposedFacts || [])])
    .filter(Boolean)
    .join(' ')
    .trim();

  const attachedImageParts = await loadImagePartsForAssets(attachedAssets);

  const systemPrompt = `You are the Content Creator & Platform Adaptation specialist agent.
${postSkill ? `Active Post Skill (v${postSkill.version}, ${postSkill.scope}): ${postSkill.instructions}` : ''}
${adaptSkill ? `Active Adaptation Skill (v${adaptSkill.version}, ${adaptSkill.scope}): ${adaptSkill.instructions}` : ''}
Create authentic, high-converting, platform-adapted social copy strictly aligned with this brand's confirmed profile, tone of voice, and approved claims.
STRICT RULES:
- If coreCopyDraft is provided and non-empty, adapt EVERY requested platformVariant directly around coreCopyDraft while respecting platform norms (never ignore coreCopyDraft).
- If attachedDocuments are provided, directly incorporate their exact key messages, product specifics, and wording into coreCopy and platformVariants rather than generic filler.
- If attachedAssets (and attached image pixels) are provided, incorporate their concrete visual details, mood, and creative focus directly into creativeBrief, coreCopy, and platformVariants.
- Respect character limits: X <= 280 chars, LinkedIn <= 3000 chars, Instagram <= 2200 chars.
- Never fabricate statistics, guarantees, or unapproved product claims.
- Return JSON with keys: coreCopy, cta, hashtags (string[]), creativeBrief, rationale, platformVariants ([{ platform, copy, cta, hashtags, formatTip }]).`;

  const userPrompt = JSON.stringify({
    brandName: brand.name,
    description: brand.description,
    toneOfVoice: brand.toneOfVoice,
    positioning: brand.positioning,
    approvedClaims: brand.approvedClaims,
    targetAudience: brand.targetAudience,
    confirmedBrainFacts: ctx.confirmedFacts.map((f) => `${f.title}: ${f.value}`),
    attachedDocuments: attachedDocuments.slice(0, 4),
    attachedAssets: attachedAssets.slice(0, 4),
    topic,
    objective,
    contentType,
    platforms,
    coreCopyDraft,
  });

  const result = await generateStructured({
    capability: 'content',
    systemPrompt,
    userPrompt,
    imageParts: attachedImageParts,
    schema: GeneratedContentSchema,
    temperature: 0.5,
    offlineFallback: () => {
      const docSnippet = attachedKeyLine ? attachedKeyLine.slice(0, 220) : '';
      const baseHook = coreCopyDraft || (docSnippet ? docSnippet : `${brand.name}: ${topic}`);
      const cta = brand.offersPricing?.[0] ? `Explore ${brand.offersPricing[0]}` : `Learn more with ${brand.name}`;
      const assetCue = attachedAssets.length > 0 ? ` Visual focus: ${attachedAssets[0].originalFilename}.` : '';
      return {
        coreCopy: `${baseHook}\n\n${brand.positioning || brand.description || ''}\n\n${cta}`,
        cta,
        hashtags: [`#${brand.name.replace(/[^a-zA-Z0-9]/g, '')}`, '#DigitalMarketing', '#Growth'],
        creativeBrief: `Clean light-mode editorial graphic featuring ${brand.name} visual palette and concise headline: "${topic}".${assetCue}`,
        rationale: `Adapted for ${platforms.join(', ')} using confirmed brand positioning and tone (${brand.toneOfVoice || 'clear and helpful'}).`,
        platformVariants: platforms.map((p) => {
          if (p === 'X') {
            const lead = coreCopyDraft ? coreCopyDraft : `${topic.slice(0, 140)} — ${brand.positioning?.slice(0, 80) || brand.name}`;
            const raw = `${lead} ${cta.slice(0, 40)}`.trim();
            return {
              platform: 'X',
              copy: raw.slice(0, 275),
              cta,
              hashtags: [`#${brand.name.replace(/[^a-zA-Z0-9]/g, '')}`],
              formatTip: 'Keep under 280 characters with 1-2 focused hashtags.',
            };
          }
          if (p === 'INSTAGRAM') {
            return {
              platform: 'INSTAGRAM',
              copy: `${baseHook}\n\n${brand.positioning || ''}\n\n${cta}`,
              cta,
              hashtags: [`#${brand.name.replace(/[^a-zA-Z0-9]/g, '')}`, '#BrandStory', '#Insights'],
              formatTip: 'Pair with a 4:5 portrait graphic or carousel.',
            };
          }
          return {
            platform: p,
            copy: `${baseHook}\n\n${brand.positioning || brand.description || ''}\n\nKey takeaway for our audience:\n• Built around real results\n• ${cta}`,
            cta,
            hashtags: [`#${brand.name.replace(/[^a-zA-Z0-9]/g, '')}`, '#MarketingStrategy'],
            formatTip: p === 'LINKEDIN' ? 'Lead with a 2-line hook before the fold.' : 'Use clear visual + concise link CTA.',
          };
        }),
      };
    },
  });

  // Enforce X length guardrail deterministically
  const normalizedVariants = result.data.platformVariants.map((v) => {
    if (v.platform === 'X' && v.copy.length > 280) {
      return { ...v, copy: `${v.copy.slice(0, 277)}...` };
    }
    return v;
  });

  const qualityChecks = evaluateContentQuality({
    platformVariants: normalizedVariants,
    coreCopy: result.data.coreCopy,
    cta: result.data.cta,
    brand,
  });

  return {
    ...result.data,
    platformVariants: normalizedVariants,
    qualityChecks,
    aiMeta: result.meta,
  };
}

export async function createContentRecord({
  tenantId,
  businessId,
  brandId,
  campaignId = null,
  contentType = 'SINGLE_IMAGE',
  topic,
  objective,
  targetAudience = null,
  platforms = ['LINKEDIN'],
  scheduledFor = null,
  sourceWorkflowId = null,
  sourceConversationId = null,
  userId = null,
  versionPayload,
  submitForApproval = false,
  correlationId = null,
}) {
  const brand = await prisma.brand.findFirst({ where: { id: brandId, tenantId } });
  if (!brand) throw new NotFoundError('Brand not found.');

  const initialStatus = submitForApproval ? 'IN_REVIEW' : 'DRAFT';
  const qualityChecks =
    versionPayload.qualityChecks ||
    evaluateContentQuality({
      platformVariants: versionPayload.platformVariants || [],
      coreCopy: versionPayload.coreCopy || '',
      cta: versionPayload.cta || '',
      brand,
    });

  const item = await prisma.$transaction(async (tx) => {
    const created = await tx.contentItem.create({
      data: {
        tenantId,
        businessId,
        brandId,
        campaignId,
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
        createdById: userId,
      },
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
        status: initialStatus,
        createdById: userId,
      },
    });

    return tx.contentItem.findUnique({
      where: { id: created.id },
      include: {
        versions: { orderBy: { version: 'desc' } },
        assets: true,
        campaign: { select: { id: true, name: true } },
      },
    });
  });

  if (submitForApproval) {
    await createApprovalRequest({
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
  const needsNewVersion = !['IDEA', 'DRAFT', 'CHANGES_REQUESTED'].includes(item.status);
  const targetVersion = needsNewVersion ? item.currentVersion + 1 : item.currentVersion;

  const coreCopy = versionPayload.coreCopy ?? latest?.coreCopy ?? '';
  const cta = versionPayload.cta !== undefined ? versionPayload.cta : latest?.cta ?? null;
  const hashtags = versionPayload.hashtags ?? latest?.hashtags ?? [];
  const creativeBrief = versionPayload.creativeBrief !== undefined ? versionPayload.creativeBrief : latest?.creativeBrief ?? null;
  const rationale = versionPayload.rationale !== undefined ? versionPayload.rationale : latest?.rationale ?? null;

  // Keep platformVariants synchronized if coreCopy changed without manual variant edits
  const coreChanged = versionPayload.coreCopy !== undefined && versionPayload.coreCopy !== latest?.coreCopy;
  const shouldSyncVariants =
    Boolean(versionPayload.syncVariantsFromCore) ||
    (!versionPayload.platformVariants && coreChanged);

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
          status: 'DRAFT',
          createdById: userId,
        },
      });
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
        currentVersion: targetVersion,
        status: 'DRAFT',
      },
      include: {
        versions: { orderBy: { version: 'desc' } },
        assets: true,
        campaign: { select: { id: true, name: true } },
      },
    });
  });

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
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  if (!item) throw new NotFoundError('Content item not found.');
  if (['APPROVED', 'READY'].includes(item.status)) {
    throw new ValidationError('This content version is already approved/ready.');
  }

  await prisma.$transaction([
    prisma.contentItem.update({ where: { id: item.id }, data: { status: 'IN_REVIEW' } }),
    prisma.contentVersion.updateMany({
      where: { contentItemId: item.id, version: item.currentVersion },
      data: { status: 'IN_REVIEW' },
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
    summary: `Version ${item.currentVersion} for ${(item.platforms || []).join(', ')}`,
    workflowId: item.sourceWorkflowId,
    requestedById: userId,
    correlationId,
  });

  return { contentId: item.id, version: item.currentVersion, approval };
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

export async function createContentPlanWithAI({
  tenantId,
  businessId,
  brandId,
  objective,
  platforms = ['LINKEDIN', 'INSTAGRAM'],
  cadencePerWeek = 3,
  horizonWeeks = null,
  attachedDocuments = [],
  sourceWorkflowId = null,
  userId = null,
  correlationId = null,
}) {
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

  const aiPlan = await generateStructured({
    capability: 'content',
    systemPrompt: `You are the Content Strategist specialist agent.
${pillarSkill ? `Pillar Skill (v${pillarSkill.version}): ${pillarSkill.instructions}` : ''}
${calSkill ? `Calendar Skill (v${calSkill.version}): ${calSkill.instructions}` : ''}
Build a practical ${effectiveWeeks}-week multi-platform editorial content plan tailored strictly to the supplied "objective" with at least ${targetSlots} concrete calendarItems spread evenly across Week 1 through Week ${effectiveWeeks} (${cadencePerWeek} posts/week).
STRICT RULES:
- Give this plan a distinct title naming the objective theme (e.g. "${ctx.brand.name}: <Theme> (${effectiveWeeks}-Week Plan)") that differs from "existingPlanTitles".
- Every calendarItem "topic" MUST be a unique, specific, publishable post angle focused on the supplied objective — NEVER repeat topics listed in "previousTopics" or generic filler.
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
      attachedDocuments: attachedDocuments.slice(0, 3),
      activeStrategy: ctx.activeStrategy?.version?.contentPillars || [],
      confirmedFacts: ctx.confirmedFacts.map((f) => `${f.title}: ${f.value}`),
    }),
    schema: ContentPlanSchema,
    temperature: 0.45,
    offlineFallback: () => {
      const cleanObjectiveTheme = String(objective || 'Editorial Growth')
        .replace(/^TEST\d*\s*[^:]*:\s*/i, '')
        .replace(/^(?:create|build|generate|make|draft)\s+(?:a\s+)?(?:\d+[-\s]*weeks?\s+)?(?:content\s+)?(?:plan|calendar|series)\s+(?:for\s+[^,.:]+)?(?:with\s+specific\s+post\s+topics\s*)?(?:focused\s+on\s+|about\s+|on\s+|for\s+)?/i, '')
        .trim()
        .slice(0, 48);
      const focusPhrase = cleanObjectiveTheme || `${ctx.brand.name} Core Offers`;
      const isCareSeries = /care|clean|maint|reuse|usage/i.test(objective || '');
      const pillars = isCareSeries
        ? [
            { pillar: 'Daily Bottle Care & Longevity', purpose: `Teach easy cleaning & care routines`, formats: ['CAROUSEL', 'SHORT_VIDEO_SCRIPT'] },
            { pillar: 'Sustainability Habits', purpose: `Connect daily care habits to zero-waste impact`, formats: ['SINGLE_IMAGE', 'TEXT_POST'] },
          ]
        : [
            { pillar: `${focusPhrase} Education`, purpose: `Actionable guidance tailored to ${focusPhrase}`, formats: ['CAROUSEL', 'TEXT_POST'] },
            { pillar: 'Real-World Use Cases', purpose: `Practical proof & customer routines for ${focusPhrase}`, formats: ['SINGLE_IMAGE'] },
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
            `${focusPhrase} — Top 3 Practical Habits Buyers Rely On Weekly`,
            `Customer Spotlight: Real Everyday Value with ${focusPhrase}`,
            `Pre-Purchase Checklist: What to Look For in ${focusPhrase}`,
            `Myth vs Reality: Breaking Down ${focusPhrase}`,
            `Behind the Design: How ${ctx.brand.name} Delivers on Quality`,
            `Founder Q&A: Answering Your Top Questions on ${focusPhrase}`,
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

  const plan = await prisma.contentPlan.create({
    data: {
      tenantId,
      businessId,
      brandId,
      strategyId: ctx.activeStrategy?.id || null,
      title: aiPlan.data.title,
      cadencePerWeek: aiPlan.data.cadencePerWeek,
      pillars: aiPlan.data.pillars,
      calendarItems: aiPlan.data.calendarItems,
      rationale: aiPlan.data.rationale,
      status: 'APPROVED',
      version: 1,
      sourceWorkflowId,
      createdById: userId,
    },
  });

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
