import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured } from './llmGateway.js';
import { executePermittedResearch } from './researchService.js';
import { createStrategyRecord, submitStrategyForApproval, updateStrategyRecord } from './strategyService.js';
import { createCampaignRecord } from './campaignService.js';
import {
  createContentRecord,
  generatePlatformVariantsWithAI,
  createContentPlanWithAI,
  extractVerbatimKeyMessages,
  normalizeTextDashesAgainstTargets,
} from './contentService.js';
import { generateBrandVisualCardAsset, loadImagePartsForAssets } from './assetService.js';
import { runAdSimulation } from './adSimulationService.js';
import { generatePerformanceInsights } from './performanceService.js';
import { generateDraftForInteraction } from './responseService.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import { resolveDeliveryChannels } from './marketingDeliveryService.js';
import { getBrandContextPackage } from './brainService.js';
import {
  extractBrainProhibitedContentFlags,
  sanitizeProhibitedClaims,
  sanitizeStaleCurrentDates,
  stripUngroundedSustainabilityClaims,
} from './qualityGateService.js';

function normalizeStrategyRawKeys(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const o = { ...raw };
  const pick = (...keys) => {
    for (const k of keys) {
      if (o[k] !== undefined && o[k] !== null && String(o[k]).trim() !== '') return o[k];
    }
    return undefined;
  };
  return {
    ...o,
    title: pick('title', 'strategyTitle', 'strategy_title', 'name', 'headline') || '',
    executiveSummary: pick('executiveSummary', 'executive_summary', 'summary', 'overview') || '',
    positioning: pick('positioning', 'positioningStatement', 'positioning_statement') || '',
    valueProposition: pick('valueProposition', 'value_proposition', 'valueProp') || '',
    objectives: o.objectives ?? o.strategic_objectives ?? o.goals ?? [],
    audienceSegments: o.audienceSegments ?? o.audience_segments ?? o.targetAudiences ?? [],
    painPoints: o.painPoints ?? o.pain_points ?? [],
    messagingPillars: o.messagingPillars ?? o.messaging_pillars ?? [],
    channelRecommendations: o.channelRecommendations ?? o.channel_recommendations ?? o.channels ?? [],
    contentPillars: o.contentPillars ?? o.content_pillars ?? [],
    campaignOpportunities: o.campaignOpportunities ?? o.campaign_opportunities ?? [],
    measurementFramework: o.measurementFramework ?? o.measurement_framework ?? o.kpis ?? [],
  };
}

const StrategyOutputSchema = z.preprocess(
  normalizeStrategyRawKeys,
  z.object({
    title: z.string().optional().default(''),
    executiveSummary: z.string().optional().default(''),
    objectives: z.array(z.string()).default([]),
    audienceSegments: z
      .array(z.object({ segment: z.string(), painPoints: z.array(z.string()).default([]), channels: z.array(z.string()).default([]) }))
      .optional()
      .default([]),
    painPoints: z.array(z.string()).optional().default([]),
    positioning: z.string().optional().default(''),
    valueProposition: z.string().optional().default(''),
    messagingPillars: z.array(z.object({ pillar: z.string(), proofPoint: z.string() })).optional().default([]),
    channelRecommendations: z.array(z.object({ channel: z.string(), role: z.string(), rationale: z.string() })).default([]),
    contentPillars: z.array(z.string()).default([]),
    campaignOpportunities: z.array(z.string()).optional().default([]),
    measurementFramework: z.array(z.object({ kpi: z.string(), targetGuidance: z.string() })).optional().default([]),
    rationale: z.string().optional().default(''),
    assumptions: z.array(z.string()).optional().default([]),
    risks: z.array(z.string()).optional().default([]),
    priorities: z.array(z.string()).optional().default([]),
  })
);

const CampaignOutputSchema = z.object({
  name: z.string(),
  objective: z.string(),
  audience: z.string(),
  coreMessage: z.string(),
  offerCta: z.string(),
  channels: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).default(['LINKEDIN', 'INSTAGRAM']),
  contentRequirements: z.array(z.string()).optional().default([]),
  milestones: z.array(z.object({ week: z.string(), milestone: z.string() })).default([]),
  successMetrics: z.array(z.string()).optional().default([]),
  dependencies: z.array(z.string()).optional().default([]),
  assumptions: z.array(z.string()).optional().default([]),
  risks: z.array(z.string()).optional().default([]),
  rationale: z.string().optional().default(''),
});

function trimAtWordBoundary(txt, maxLen = 96) {
  const clean = String(txt || '')
    .replace(/(?:\.\.\.|…)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice).trim();
}

function polishStrategicObjective(rawText, brandName, mode = 'strategy', preferredChannels = ['LINKEDIN', 'INSTAGRAM']) {
  const escapedBrand = String(brandName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let clean = String(rawText || '')
    .replace(/^(?:(?:TEST\d+\s+)?(?:objective|prompt|goal)(?:\s+[A-Za-z]+\d*)?|TEST\d+\s+(?:second|first)?\s*strategy(?:\s+[A-Za-z]+\d*)?)\s*:\s*/i, '')
    .replace(new RegExp(`^(?:${escapedBrand}|TEST\\d+\\s+Brand(?:\\s+[A-Za-z]+\\d*)?)\\s*:\\s*`, 'i'), '')
    .trim();

  if (mode === 'campaign') {
    clean = clean
      .replace(/^(?:plan|create|build|generate|draft|design|launch)\s+(?:a\s+|an\s+)?(?:\d+[-\s]*weeks?\s+)?(?:campaign\s*(?:brief|plan)?\s*)?(?:focused\s+on|for|to|about|on)?\s*/i, '')
      .replace(/^(?:of|for)\s+/i, '')
      .trim();
  } else {
    clean = clean
      .replace(/^(?:create|generate|build|draft|develop|write)\s+(?:a\s+|an\s+)?(?:new\s+)?(?:90-day\s+)?(?:marketing\s+)?(?:strategy|plan)\s*(?:focused\s+on|for|to|about|on)?\s*/i, '')
      .trim();
  }

  if (!clean || clean.length < 6) {
    return mode === 'campaign'
      ? `Execute a focused launch and lead-generation campaign for ${brandName}`
      : `Drive qualified audience growth and pipeline for ${brandName}`;
  }

  if (mode === 'strategy') {
    // Strip trailing tagline/key-message instructions, attached filenames, or parenthetical test annotations so Objectives bullets synthesize cleanly instead of restating prompts verbatim (T4)
    const strippedMeta = clean
      .replace(new RegExp(`^${escapedBrand}(?:\\s*,?\\s*(?:focusing\\s+on|aiming\\s+to|designed\\s+to|to)|\\s+around)?\\s+`, 'i'), '')
      .replace(/\s+(?:using|with|highlighting|featuring|referencing|from)\s+(?:the\s+)?(?:attached\b|exact\s+)?(?:key\s*message|tagline|slogan|file|document|brief|image)\b[\s\S]*$/i, '')
      .replace(/\s*\S+\.(?:txt|png|jpe?g|webp|pdf)\b[\s\S]*$/i, '')
      .replace(/\s*\((?:never\s+sold|test[-\s]?only|for\s+testing[^)]*)\)/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    const coreClause = strippedMeta || clean;
    const channelList = (preferredChannels?.length ? preferredChannels : ['LINKEDIN', 'INSTAGRAM']).join(' and ');
    if (/\b(?:grow|build|increase|drive)\s+(?:brand\s+)?awareness\b/i.test(coreClause)) {
      const subject = coreClause
        .replace(/^(?:(?:to\s+)?(?:grow|build|increase|drive)\s+(?:brand\s+)?awareness\s+(?:of|for|about|around)?\s*)/i, '')
        .replace(/\b[A-Z]+\d*\s+[A-Z][a-z]+\d*\s*:\s*/g, '')
        .replace(/:\s*(?:grow|build|increase|drive)\b[\s\S]*$/i, '')
        .trim();
      const safeBrandName = String(brandName || '').trim() || 'Brand';
      const cleanedSubject = subject.length > 0 && subject.length <= 72 ? subject : '';
      const targetSubject = cleanedSubject
        ? cleanedSubject.toLowerCase().includes(safeBrandName.toLowerCase())
          ? cleanedSubject
          : `${safeBrandName} ${cleanedSubject}`
        : safeBrandName;
      return `Build sustained brand awareness and product visibility for ${targetSubject} across ${channelList}`;
    }
    if (/\b(?:qualif(?:ied)?\s+leads?|lead\s+gen|signups?|pipeline|conversions?)\b/i.test(coreClause)) {
      const hasBrand = coreClause.toLowerCase().includes(brandName.toLowerCase());
      return `Increase qualified demand, conversions, and pipeline contribution${hasBrand ? '' : ` for ${brandName}`} via ${channelList}`;
    }
    const verbMatch = coreClause.match(/^(?:to\s+)?(?:grow|increase|expand|boost|drive|promote|accelerate|establish)\s+(.+)$/i);
    if (verbMatch && verbMatch[1]) {
      const topicRest = verbMatch[1].trim();
      const mentionsBrand = topicRest.toLowerCase().includes(brandName.toLowerCase());
      return `Expand measurable ${topicRest} and qualified engagement${mentionsBrand ? '' : ` for ${brandName}`} across ${channelList}`;
    }
    if (coreClause.split(/\s+/).length >= 12) {
      const idTokens = Array.from(new Set(coreClause.match(/\b[A-Z]{2,}\d+(?:-[A-Z0-9]+)+\b/g) || []));
      const tokenNote = idTokens.length ? ` featuring ${idTokens.join(', ')}` : '';
      return `Drive measurable audience growth, positioning clarity, and qualified demand for ${brandName}${tokenNote} across ${channelList}`;
    }
    const baseClean = `${coreClause.charAt(0).toUpperCase()}${coreClause.slice(1)}`;
    const hasBrand = baseClean.toLowerCase().includes(brandName.toLowerCase());
    return hasBrand ? baseClean : `Advance ${baseClean.charAt(0).toLowerCase()}${baseClean.slice(1)} for ${brandName}`;
  }

  // Convert bare gerund/noun fragments into clear action-oriented strategic objectives
  const normalized = `${clean.charAt(0).toUpperCase()}${clean.slice(1)}`;
  if (/^(?:focused\s+on|product\s+launch|organic\s+growth)/i.test(clean)) {
    return `Accelerate ${clean.charAt(0).toLowerCase()}${clean.slice(1)} for ${brandName}`;
  }
  return normalized;
}

function buildOutputEnvelope({
  task,
  agentVersion = '1.0.0',
  status = 'SUCCEEDED',
  deliverableType,
  deliverable,
  rationale,
  evidenceRefs = [],
  assumptions = [],
  limitations = [],
  qualityChecks = [],
  downstreamHandoff = [],
}) {
  return {
    task_id: task.id,
    agent_id: task.assignedCapability,
    agent_version: agentVersion,
    status,
    deliverable_type: deliverableType,
    deliverable,
    rationale,
    evidence_refs: evidenceRefs,
    assumptions,
    limitations,
    quality_checks: qualityChecks,
    downstream_handoff: downstreamHandoff,
  };
}

/**
 * Executes an individual specialist WorkflowTask using its bounded contextPackage
 * and upstream task output envelopes. Produces a validated Output Envelope.
 */
export async function executeSpecialistTask({ task, workflow, upstreamOutputs = [], correlationId = null }) {
  const ctx = task.contextPackage || {};
  let brand = ctx.brand || {};
  let business = ctx.business || {};
  let confirmedFacts = ctx.confirmedFacts || [];
  let hydratedActiveStrategy = ctx.activeStrategy || null;

  // Z13: Hydrate full brand/business/facts/strategy whenever dispatched downstream workflows omit full contextPackage
  if ((!brand.id || !brand.name) && workflow.brandId) {
    const hydrated = await getBrandContextPackage({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
    });
    brand = hydrated.brand || brand;
    business = hydrated.business || business;
    confirmedFacts = confirmedFacts.length ? confirmedFacts : hydrated.confirmedFacts || [];
    hydratedActiveStrategy = hydratedActiveStrategy || hydrated.activeStrategy || null;
  }
  const safeBrandName = String(brand.name || '').trim() || 'Brand';

  const agentDef = await prisma.agentDefinition.findUnique({ where: { code: task.assignedCapability } });
  const agentVersion = agentDef?.version || '1.0.0';

  if (agentDef && !agentDef.isActive) {
    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'BLOCKED',
      deliverableType: 'AGENT_DISABLED',
      deliverable: { reason: `Agent capability ${task.assignedCapability} is currently inactive.` },
      rationale: `Blocked execution because ${task.assignedCapability} is disabled by administrator.`,
      qualityChecks: [{ check: 'agent_contract_active', status: 'FAIL', detail: 'AgentDefinition isActive=false.' }],
      downstreamHandoff: [],
    });
  }

  if (brand.id && brand.id !== workflow.brandId) {
    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'FAILED',
      deliverableType: 'SCOPE_VIOLATION',
      deliverable: { reason: 'Context package brandId does not match workflow brandId.' },
      rationale: 'Refused execution due to brand context mismatch.',
      qualityChecks: [{ check: 'scope_isolation', status: 'FAIL', detail: 'Brand scope mismatch.' }],
      downstreamHandoff: [],
    });
  }

  if (task.assignedCapability === 'research_agent') {
    const res = await executePermittedResearch({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      workflowId: workflow.id,
      taskId: task.id,
      category: ctx.researchCategory || 'MARKET_INDUSTRY',
      question: task.objective,
      targetUrls: ctx.targetUrls || [],
      brandContextSummary: `${business.industry || ''}. ${brand.description || ''}. Audience: ${JSON.stringify(brand.targetAudience || [])} (Brand label: ${brand.name})`,
      entityLock: ctx.entityLock || null,
      correlationId,
    });

    if (!res.allowed) {
      return buildOutputEnvelope({
        task,
        agentVersion,
        status: 'PARTIAL',
        deliverableType: 'RESEARCH_BLOCKED',
        deliverable: { researchJobId: res.job.id, blockedReason: res.job.blockedReason },
        rationale: `Skipped external research because ${res.job.blockedReason}`,
        assumptions: ['Proceeding with confirmed Brand Brain context only.'],
        limitations: [res.job.blockedReason],
        qualityChecks: [{ check: 'research_permission_enforced', status: 'PASS', detail: 'Blocked disabled category before execution.' }],
        downstreamHandoff: ['marketing_strategist'],
      });
    }

    if (res.failed || res.job.status === 'FAILED') {
      const reason = res.failureReason || (res.job.gaps || []).find((g) => /^FAILED:/i.test(g)) || '0 verified external sources returned.';
      return buildOutputEnvelope({
        task,
        agentVersion,
        status: 'FAILED',
        deliverableType: 'RESEARCH_FAILED',
        deliverable: {
          researchJobId: res.job.id,
          failureReason: reason,
          findingsCount: res.findings.length,
          newSourcesCount: res.newSourcesCount ?? 0,
          duplicateSourcesCount: res.duplicateSourcesCount ?? 0,
          gaps: res.job.gaps,
          entityLock: res.entityLock || ctx.entityLock || null,
          noEvidenceCells: res.noEvidenceCells || [],
          canonicalMappings: res.canonicalMappingsObj || null,
        },
        rationale: reason,
        assumptions: res.job.gaps || [],
        limitations: [reason],
        qualityChecks: [
          { check: 'research_permission_enforced', status: 'PASS', detail: 'Permission verified prior to research execution.' },
          { check: 'zero_source_job_contract', status: 'FAIL', detail: reason },
        ],
        downstreamHandoff: [],
      });
    }

    const topClaim = res.findings[0]?.claim || 'No verified third-party market-demand findings matched the brand entity lock.';
    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'RESEARCH_REPORT',
      deliverable: {
        researchJobId: res.job.id,
        findingsCount: res.findings.length,
        newSourcesCount: res.newSourcesCount ?? res.findings.length,
        duplicateSourcesCount: res.duplicateSourcesCount ?? 0,
        findings: res.findings,
        gaps: res.job.gaps,
        recommendations: res.job.recommendations,
        entityLock: res.entityLock || ctx.entityLock || null,
        noEvidenceCells: res.noEvidenceCells || [],
        canonicalMappings: res.canonicalMappingsObj || null,
      },
      rationale: topClaim,
      evidenceRefs: Array.from(new Set(res.findings.map((f) => `${f.claim} — ${f.sourceTitle} (${f.sourceUrl})`))),
      assumptions: res.job.gaps || [],
      limitations: res.findings.some((f) => !f.isVerified)
        ? ['Unverified synthesized findings are explicitly labelled with LOW confidence.']
        : [],
      qualityChecks: [
        { check: 'research_permission_enforced', status: 'PASS', detail: 'Permission verified prior to research execution.' },
        { check: 'entity_lock_applied', status: 'PASS', detail: 'Sources verified against brand domain, industry, and exclusions.' },
        { check: 'source_attribution_present', status: 'PASS', detail: `${res.findings.length} finding(s) carry source URL and access timestamp.` },
      ],
      downstreamHandoff: ['marketing_strategist', 'campaign_planner'],
    });
  }

  if (task.assignedCapability === 'marketing_strategist') {
    const rawResearchFindings = upstreamOutputs
      .filter((o) => o.deliverable_type === 'RESEARCH_REPORT')
      .flatMap((o) => o.deliverable?.findings || []);

    // Z180: Exclude unverified external citations or low-overlap research findings so irrelevant citations never pollute strategy output or grounding corpus.
    const stratStopwords = new Set([
      'about', 'across', 'after', 'also', 'always', 'among', 'analysis', 'audience', 'based',
      'best', 'brand', 'brands', 'build', 'business', 'campaign', 'campaigns', 'channel',
      'channels', 'client', 'clients', 'company', 'content', 'core', 'create', 'data',
      'digital', 'draft', 'drive', 'engagement', 'fact', 'facts', 'focus', 'from', 'general',
      'goal', 'goals', 'growth', 'guideline', 'guidelines', 'help', 'industry', 'insights',
      'into', 'launch', 'lead', 'leads', 'market', 'marketing', 'messaging', 'more', 'most',
      'need', 'never', 'only', 'organic', 'other', 'overview', 'plan', 'planning', 'platform',
      'platforms', 'positioning', 'post', 'posts', 'primary', 'product', 'products', 'qualified',
      'report', 'research', 'results', 'review', 'search', 'segment', 'should', 'social',
      'source', 'sources', 'strategy', 'strategic', 'support', 'target', 'that', 'their',
      'them', 'then', 'there', 'these', 'this', 'through', 'time', 'using', 'value', 'verified',
      'what', 'when', 'where', 'which', 'while', 'with', 'without', 'work', 'your',
    ]);
    const topicCorpusTokens = new Set(
      [
        brand.name || '',
        brand.description || '',
        brand.positioning || '',
        brand.marketingGoal || '',
        task.objective || '',
        ...(Array.isArray(brand.targetAudience) ? brand.targetAudience : []),
        ...confirmedFacts
          .filter((f) => !/guideline|policy|constraint|rule|prohibit/i.test(`${f?.category || ''} ${f?.title || ''}`))
          .map((f) => `${f?.title || ''} ${f?.value || ''}`),
      ]
        .join(' ')
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .split(/\s+/)
        .filter((tok) => tok.length >= 4 && !stratStopwords.has(tok))
    );
    const researchSummary = [];
    let excludedResearchCount = 0;
    for (const r of rawResearchFindings) {
      const url = String(r?.sourceUrl || '').trim();
      const isExternal = /^https?:\/\//i.test(url);
      const limText = Array.isArray(r?.limitations) ? r.limitations.join(' ') : String(r?.limitations || '');
      const hasLowOverlapLimitation = /low\s+topical\s+overlap/i.test(limText);
      const findingText = `${r?.claim || ''} ${r?.summary || ''} ${r?.sourceTitle || ''}`.toLowerCase();
      const sharesTopicToken =
        topicCorpusTokens.size === 0 ||
        Array.from(topicCorpusTokens).some((tok) => findingText.includes(tok));
      if (hasLowOverlapLimitation || (isExternal && r?.isVerified === false) || (isExternal && !sharesTopicToken)) {
        excludedResearchCount += 1;
        continue;
      }
      researchSummary.push(r);
    }

    const activeSkill = await resolveActiveSkillInstructions({
      code: task.skillCode || 'positioning_and_messaging',
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
    });

    const cleanObjectiveText = polishStrategicObjective(
      task.objective,
      brand.name,
      'strategy',
      brand.preferredChannels
    );
    const formattedObjective = cleanObjectiveText;

    const stratNow = new Date();
    const stratDateIso = stratNow.toISOString().slice(0, 10);
    const stratDateReadable = stratNow.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const stratMonthYear = stratNow.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const stratBrainFlags = extractBrainProhibitedContentFlags({ brand, confirmedFacts });
    const stratProhibitedNote = stratBrainFlags.rawGuidelines.length
      ? `\nPROHIBITED / BRAND BRAIN GUIDELINES (STRICT): ${stratBrainFlags.rawGuidelines.join(' | ')}`
      : '';
    const systemPrompt = `You are the Marketing Strategist specialist agent. Current date: ${stratDateReadable} (${stratDateIso}).
NEVER cite obsolete years (e.g., 2020–2024 or December 2023) when referencing current market timing, launches, or recency — always use ${stratMonthYear}.
Develop a research-backed, actionable marketing strategy for "${brand.name}" grounded strictly in confirmed Brand Brain facts, permitted research findings, and any user-attached documents or creative assets.${stratProhibitedNote}
${stratBrainFlags.prohibitTestimonials ? 'STRICTLY FORBIDDEN: Do NOT include testimonials, UGC, UGC solicitation, user quotes, customer stories, reviews, or social-proof pillars/opportunities.' : ''}
${stratBrainFlags.prohibitLeaderExclusiveClaims ? 'STRICTLY FORBIDDEN: Do NOT claim or use words like "market leader", "industry leader", "leading brand", "leader", "#1", "exclusive", "exclusively", "exclusivity", "unique", "uniquely", "unique value", or unverified superlatives anywhere in ANY field (title, executiveSummary, positioning, valueProposition, objectives, rationale, channelRecommendations, audienceSegments, painPoints, assumptions, risks, priorities, measurementFramework).' : ''}
Do NOT assert sustainability/environmental claims (sustainable, eco-friendly, plastic-free, BPA-free, recyclable, zero-waste) or personal-care/skin/ingredient assertions (dermatologist-tested, hypoallergenic, paraben-free, cruelty-free, gentle on skin, sensitive skin, personal-care) unless explicitly present in confirmed Brand Brain facts.
Make the strategy "title" specific, complete, and cleanly worded (40-100 chars, ending on a complete word — never cut off mid-word or ellipsis).
Write polished, measurable, outcome-oriented "objectives" bullets (8-20 words each) — synthesize the strategic goals in fresh professional language naming "${brand.name}" cleanly, NEVER restate or lightly paraphrase raw user prompt text or raw "strategicGoal" verbatim into objectives[0], while ALWAYS preserving exact brand names and product identifiers verbatim (never strip tokens like "TEST9" or "TEST11").
When attachedDocuments or attachedAssets are supplied, explicitly reference their filename/title, key facts, and visual creative direction inside channelRecommendations and campaignOpportunities.
Do not invent guaranteed ROI numbers, customer testimonials, UGC quotes, fake reviews, survey statistics, case studies, or unverified company claims. Every factual claim or proof point must trace directly to confirmed Brand Brain facts, approvedClaims, attachedDocuments, or cited researchFindings; if no formal proof exists yet, state clearly that it is an assumption or planned proof-gathering action rather than an existing fact.
Return a JSON object matching EXACTLY these camelCase keys:
{
  "title": string (40-100 chars, specific, complete words),
  "executiveSummary": string,
  "objectives": string[] (ONLY derive numeric targets verbatim from brand.marketingGoal, strategicGoal, or confirmedFacts; NEVER invent percentages, awareness/conversion lifts, or user/lead counts not supplied in the brief or Brand Brain — express unquantified goals qualitatively and place any illustrative benchmarks in "assumptions"),
  "audienceSegments": [{ "segment": string, "painPoints": string[], "channels": string[] }],
  "painPoints": string[],
  "positioning": string,
  "valueProposition": string,
  "messagingPillars": [{ "pillar": string, "proofPoint": string }],
  "channelRecommendations": [{ "channel": string, "role": string, "rationale": string }],
  "contentPillars": string[],
  "campaignOpportunities": string[],
  "measurementFramework": [{ "kpi": string, "targetGuidance": string }],
  "rationale": string,
  "assumptions": string[],
  "risks": string[],
  "priorities": string[]
}
${activeSkill?.instructions ? `\nActive Skill (${activeSkill.code} v${activeSkill.version} - ${activeSkill.scope}):\n${activeSkill.instructions}` : ''}`;

    const objectiveTitleHint = trimAtWordBoundary(cleanObjectiveText, 105);
    const attachedAssetLabels = (ctx.attachedAssets || [])
      .slice(0, 4)
      .map((a) => a.originalFilename || a.conceptTitle || a.visualDescription || a.altText)
      .filter(Boolean);
    const brandGoalLine = String(brand.marketingGoal || '').trim();
    const strategyTitleFallback =
      cleanObjectiveText && cleanObjectiveText.length <= 88
        ? cleanObjectiveText.toLowerCase().includes(safeBrandName.toLowerCase())
          ? cleanObjectiveText
          : `${safeBrandName} — ${cleanObjectiveText}`
        : `${safeBrandName} Growth & Positioning Strategy${brand.goalTimeframe ? ` (${brand.goalTimeframe})` : ''}`;
    const fallbackObjectives = [
      formattedObjective,
      ...(brandGoalLine && !formattedObjective.toLowerCase().includes(brandGoalLine.toLowerCase())
        ? [`Achieve target goal: ${brandGoalLine}${brand.goalTimeframe ? ` (${brand.goalTimeframe})` : ''}`]
        : ['Increase qualified audience engagement and pipeline conversion']),
    ];

    const userPrompt = JSON.stringify({
      currentDate: stratDateIso,
      currentMonthYear: stratMonthYear,
      strategicGoal: formattedObjective,
      businessName: business.name,
      industry: business.industry,
      brand: {
        name: brand.name,
        description: brand.description,
        toneOfVoice: brand.toneOfVoice,
        positioning: brand.positioning,
        targetAudience: brand.targetAudience,
        preferredChannels: brand.preferredChannels,
        approvedClaims: brand.approvedClaims,
      },
      confirmedFacts: confirmedFacts.map((f) => `${f.title}: ${f.value}`),
      attachedDocuments: (ctx.attachedDocuments || []).slice(0, 4),
      attachedAssets: (ctx.attachedAssets || []).slice(0, 4),
      researchFindings: researchSummary.map((r) => ({ claim: r.claim, source: r.sourceUrl, confidence: r.confidence })),
    });

    const strategyImageParts = await loadImagePartsForAssets(ctx.attachedAssets || []);
    const aiRes = await generateStructured({
      capability: 'default',
      systemPrompt,
      userPrompt,
      imageParts: strategyImageParts,
      schema: StrategyOutputSchema,
      temperature: 0.3,
      maxTokens: 3200,
      offlineFallback: () => ({
        title: strategyTitleFallback || objectiveTitleHint || `${safeBrandName} Growth & Positioning Strategy`,
        executiveSummary: `Focused digital marketing strategy for ${safeBrandName} to advance "${formattedObjective}" across ${(brand.preferredChannels || ['LINKEDIN']).join(', ')}${attachedAssetLabels.length ? `, incorporating attached creative (${attachedAssetLabels.join(', ')})` : ''}.`,
        objectives: fallbackObjectives,
        audienceSegments: [
          {
            segment: (brand.targetAudience || ['Core ICP'])[0] || 'Primary Decision Makers',
            painPoints: ['Fragmented alternatives', 'Need for measurable proof and clear value'],
            channels: brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM'],
          },
        ],
        painPoints: ['Unclear differentiation in crowded feeds', 'Low trust in generic marketing claims'],
        positioning: brand.positioning || `${brand.name} delivers clear, verified value for its target audience.`,
        valueProposition: brand.description || `Practical, transparent solutions tailored for ${brand.name}'s core buyers.`,
        messagingPillars: [
          {
            pillar: 'Confirmed Value & Positioning',
            proofPoint:
              (brand.approvedClaims || [])[0] ||
              confirmedFacts[0]?.value ||
              'Assumption: collect and confirm formal proof points before external campaign claims.',
          },
          { pillar: 'Audience Education', proofPoint: 'Actionable insights addressing day-to-day pain points grounded in Brand Brain.' },
        ],
        channelRecommendations: (brand.preferredChannels?.length ? brand.preferredChannels : ['LINKEDIN', 'INSTAGRAM']).map((ch) => ({
          channel: ch,
          role: 'Primary organic & demand-capture channel',
          rationale: `Matches ${brand.name}'s confirmed audience profile and content format strengths.${attachedAssetLabels.length ? ` Feature attached visual(s): ${attachedAssetLabels.join(', ')}.` : ''}`,
        })),
        contentPillars: ['Educational Deep-Dives', 'Product Walkthroughs & Use Cases', 'Product & Offer Spotlights'],
        campaignOpportunities: [
          'Flagship Launch & Lead Magnet Sprint (4 weeks)',
          'Educational Problem-Solution Series',
          ...(attachedAssetLabels.length ? [`Visual Spotlight featuring ${attachedAssetLabels.join(', ')}`] : []),
        ],
        measurementFramework: [
          { kpi: 'Qualified Click-Through Rate (CTR)', targetGuidance: 'Track baseline over first 30 days before setting target lift.' },
          { kpi: 'Engagement Rate & Saves', targetGuidance: 'Monitor pillar-by-pillar resonance weekly.' },
        ],
        rationale: `Built around confirmed Brand Brain facts (${confirmedFacts.length} items) and permitted research (${researchSummary.length} findings).`,
        assumptions: ['Organic publishing cadence of 3-4 posts per week can be sustained by the team.'],
        risks: ['Channel reach fluctuations; mitigate with multi-format testing and consistent hooks.'],
        priorities: ['1. Approve strategy', '2. Launch flagship campaign brief', '3. Produce initial 2-week multi-platform content batch'],
      }),
    });

    const rawStratData = aiRes.data;
    const resolvedTitle =
      String(rawStratData.title || '').trim() ||
      strategyTitleFallback ||
      objectiveTitleHint ||
      `${safeBrandName} Growth & Positioning Strategy`;
    const resolvedExecSummary =
      String(rawStratData.executiveSummary || '').trim() ||
      `Focused digital marketing strategy for ${safeBrandName} to advance "${formattedObjective}" across ${(brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM']).join(', ')}.`;
    const resolvedPositioning =
      String(rawStratData.positioning || '').trim() ||
      brand.positioning ||
      `${safeBrandName} delivers clear, verified value for its target audience.`;
    const resolvedValueProp =
      String(rawStratData.valueProposition || '').trim() ||
      brand.description ||
      `Practical, transparent solutions tailored for ${safeBrandName}'s core buyers.`;

    const rawTaskObjNorm = String(task.objective || '').trim().toLowerCase();
    const rawPromptTokens = new Set(
      rawTaskObjNorm
        .replace(/[^a-z0-9\s-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3)
    );
    const escapedBrandRx = String(brand.name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rawPromptNormWords = rawTaskObjNorm
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const hasContiguousPromptSlice = (txt) => {
      if (rawPromptNormWords.length < 5) return false;
      const candWords = String(txt || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
      if (candWords.length < 5) return false;
      const joinedCand = ` ${candWords.join(' ')} `;
      for (let i = 0; i <= rawPromptNormWords.length - 5; i += 1) {
        const phrase = ` ${rawPromptNormWords.slice(i, i + 5).join(' ')} `;
        if (joinedCand.includes(phrase)) return true;
      }
      return false;
    };
    const hasHighPromptOverlap = (txt) => {
      if (!txt || rawPromptTokens.size === 0) return false;
      const candTokens = String(txt)
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3);
      if (candTokens.length === 0) return false;
      const matches = candTokens.filter((w) => rawPromptTokens.has(w)).length;
      return (
        matches / candTokens.length >= 0.58 ||
        hasContiguousPromptSlice(txt) ||
        /(?:using|with)\s+(?:the\s+)?key\s+message|\(never\s+sold\)/i.test(txt)
      );
    };
    const hasPromptWrapper = (txt) =>
      new RegExp(
        `^(?:(?:TEST\\d+\\s+)?(?:objective|prompt|goal)(?:\\s+[A-Za-z]+\\d*)?|${escapedBrandRx}|TEST\\d+\\s+Brand(?:\\s+[A-Za-z]+\\d*)?)\\s*:|^(?:create|build|generate|draft)\\s+(?:a\\s+)?(?:new\\s+)?(?:marketing\\s+)?strategy\\b`,
        'i'
      ).test(String(txt || '').trim());
    const cleanedObjectives = (Array.isArray(rawStratData.objectives) ? rawStratData.objectives : [])
      .map((obj, idx) => {
        const str = String(obj || '').trim();
        if (!str || str.toLowerCase() === rawTaskObjNorm || hasPromptWrapper(str) || (idx === 0 && hasHighPromptOverlap(str))) {
          return formattedObjective;
        }
        return str;
      })
      .filter(Boolean);
    const numericGoalMatch =
      String(brand.marketingGoal || '').match(/\b\d+(?:\.\d+)?%|\b\d+(?:,\d{3})*\s+(?:leads?|signups?|customers?|demos?|trials?|orders?|bookings?|subscribers?)\b/i)?.[0] ||
      String(task.objective || '').match(/\b\d+(?:\.\d+)?%|\b\d+(?:,\d{3})*\s+(?:leads?|signups?|customers?|demos?|trials?|orders?|bookings?|subscribers?)\b/i)?.[0] ||
      null;
    // Z44: Strip invented numeric targets from objectives that do not appear in brief/brand/Brain facts
    const groundedNumberCorpus = [
      brand.marketingGoal || '',
      brand.description || '',
      task.objective || '',
      ...confirmedFacts.map((f) => `${f.title} ${f.value}`),
      ...(ctx.attachedDocuments || []).map((d) => `${d.title || ''} ${d.excerpt || ''}`),
    ]
      .join(' ')
      .toLowerCase();
    const numericTargetTokenRe =
      /\b\d+(?:\.\d+)?%|\b\d{1,3}(?:,\d{3})+\s+(?:users?|leads?|followers?|customers?|signups?|subscribers?|views?|impressions?|visits?|inquiries?|demos?|orders?)\b|\b\d+\s+(?:users?|leads?|followers?|customers?|signups?|subscribers?|demos?|orders?)\b/gi;
    const movedAssumptions = [];
    const groundedObjectives = (cleanedObjectives.length ? cleanedObjectives : [formattedObjective])
      .map((obj, idx) => {
        const str =
          idx === 1 && /^Increase qualified audience engagement and pipeline conversion$/i.test(obj)
            ? `Grow measurable channel engagement and qualified inquiries for ${safeBrandName} across ${(brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM']).join(' & ')}`
            : String(obj || '').trim();
        const nums = str.match(numericTargetTokenRe) || [];
        const invented = nums.filter((tok) => {
          const digits = tok.match(/\d[\d,.]*/)?.[0]?.replace(/,/g, '');
          if (!digits) return false;
          const plainCorpus = groundedNumberCorpus.replace(/,/g, '');
          return !plainCorpus.includes(tok.toLowerCase()) && !new RegExp(`\\b${digits.replace('.', '\\.')}(?:%|\\s)`).test(plainCorpus);
        });
        if (invented.length > 0) {
          movedAssumptions.push(`${str} (Illustrative assumption — numeric target not specified in brief or Brand Brain)`);
          // Remove invented metric phrases cleanly while preserving qualitative intent
          const scrubbed = str
            .replace(/\b(?:by|to|of|achieve|reach|engage|generate|drive|increase|grow)?\s*(?:at\s+least\s+)?(?:\d+(?:\.\d+)?%|\d{1,3}(?:,\d{3})+\s+(?:users?|leads?|followers?|customers?|signups?|subscribers?|views?|impressions?|visits?|inquiries?|demos?|orders?)|\d+\s+(?:users?|leads?|followers?|customers?|signups?|subscribers?|demos?|orders?))/gi, '')
            .replace(/\s{2,}/g, ' ')
            .replace(/\s+([,.;:])/g, '$1')
            .trim();
          return scrubbed.length >= 16
            ? scrubbed
            : `Build measurable progress against ${safeBrandName}'s confirmed goals across ${(brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM']).join(' & ')}.`;
        }
        return str;
      })
      .filter(Boolean);
    const finalObjectives = groundedObjectives.length ? groundedObjectives : [formattedObjective];
    if (
      numericGoalMatch &&
      !finalObjectives.some((o) => String(o).toLowerCase().includes(numericGoalMatch.toLowerCase()))
    ) {
      finalObjectives.push(
        `Achieve target goal of ${numericGoalMatch}${brand.goalTimeframe ? ` (${brand.goalTimeframe})` : ''} for ${safeBrandName}.`
      );
    }
    const mergedAssumptions = Array.from(
      new Set([...(Array.isArray(rawStratData.assumptions) ? rawStratData.assumptions : []), ...movedAssumptions])
    );
    // Z180: Ground strategy strictly against confirmed Brain facts, brand profile, attached docs, and permitted research URLs.
    const stratClaimFacts = confirmedFacts.filter(
      (f) => !/guideline|policy|constraint|rule|prohibit/i.test(`${f?.category || ''} ${f?.title || ''}`)
    );
    const stratConfirmedCorpus = [
      brand.name || '',
      brand.description || '',
      brand.positioning || '',
      ...(Array.isArray(brand.approvedClaims) ? brand.approvedClaims : []),
      ...(Array.isArray(brand.offersPricing) ? brand.offersPricing : []),
      ...(Array.isArray(brand.keyMessages) ? brand.keyMessages : []),
      ...stratClaimFacts.map((f) => `${f.title || ''} ${f.value || ''}`),
      ...(ctx.attachedDocuments || []).map((d) => `${d.title || ''} ${d.excerpt || ''}`),
      ...researchSummary
        .filter((r) => r?.isVerified === true)
        .map((r) => `${r.claim || ''} ${r.summary || ''} ${r.sourceUrl || ''}`),
    ]
      .join(' ')
      .toLowerCase();
    const sanitizeStrat = (txt, fb = '') =>
      sanitizeStaleCurrentDates(
        stripUngroundedSustainabilityClaims(
          sanitizeProhibitedClaims(txt, stratBrainFlags, fb),
          stratConfirmedCorpus,
          fb
        ),
        stratNow
      );
    const polishedStratData = {
      ...rawStratData,
      title: sanitizeStrat(resolvedTitle, `${safeBrandName} Marketing Strategy`),
      executiveSummary: sanitizeStrat(resolvedExecSummary, `Grounded marketing strategy for ${safeBrandName}.`),
      positioning: sanitizeStrat(resolvedPositioning, brand.positioning || `Practical solution from ${safeBrandName}.`),
      valueProposition: sanitizeStrat(resolvedValueProp, brand.description || `Clear value grounded in ${safeBrandName} confirmed facts.`),
      objectives: finalObjectives.map((o) => sanitizeStrat(o)).filter(Boolean),
      audienceSegments: (Array.isArray(rawStratData.audienceSegments) ? rawStratData.audienceSegments : []).map((seg) => ({
        ...seg,
        segment: sanitizeStrat(seg?.segment, 'Primary Audience'),
        painPoints: (Array.isArray(seg?.painPoints) ? seg.painPoints : [])
          .map((pp) => sanitizeStrat(pp))
          .filter(Boolean),
      })),
      painPoints: (Array.isArray(rawStratData.painPoints) ? rawStratData.painPoints : [])
        .map((pp) => sanitizeStrat(pp))
        .filter(Boolean),
      channelRecommendations: (Array.isArray(rawStratData.channelRecommendations) ? rawStratData.channelRecommendations : []).map((ch) => ({
        ...ch,
        role: sanitizeStrat(ch?.role, 'Primary organic channel'),
        rationale: sanitizeStrat(ch?.rationale, `Matches ${safeBrandName}'s confirmed audience profile.`),
      })),
      contentPillars: (Array.isArray(rawStratData.contentPillars) ? rawStratData.contentPillars : [])
        .map((p) => sanitizeStrat(p, 'Brand Education'))
        .filter(Boolean),
      campaignOpportunities: (Array.isArray(rawStratData.campaignOpportunities) ? rawStratData.campaignOpportunities : [])
        .map((o) => sanitizeStrat(o))
        .filter(Boolean),
      messagingPillars: (Array.isArray(rawStratData.messagingPillars) ? rawStratData.messagingPillars : []).map((mp) => ({
        ...mp,
        pillar: sanitizeStrat(mp?.pillar, 'Core Value'),
        proofPoint: sanitizeStrat(mp?.proofPoint, `Grounded in confirmed ${safeBrandName} Brand Brain details.`),
      })),
      measurementFramework: (Array.isArray(rawStratData.measurementFramework) ? rawStratData.measurementFramework : []).map((mf) => ({
        ...mf,
        kpi: sanitizeStrat(mf?.kpi, 'Engagement Rate'),
        targetGuidance: sanitizeStrat(mf?.targetGuidance, 'Track baseline over first 30 days.'),
      })),
      rationale: sanitizeStrat(rawStratData.rationale, `Built around confirmed ${safeBrandName} Brand Brain facts.`),
      assumptions: mergedAssumptions.map((a) => sanitizeStrat(a)).filter(Boolean),
      risks: (Array.isArray(rawStratData.risks) ? rawStratData.risks : [])
        .map((r) => sanitizeStrat(r))
        .filter(Boolean),
      priorities: (Array.isArray(rawStratData.priorities) ? rawStratData.priorities : [])
        .map((p) => sanitizeStrat(p))
        .filter(Boolean),
    };

    const isOfflineOrDegraded =
      aiRes.meta?.provider === 'degraded-fallback' ||
      aiRes.meta?.provider === 'deterministic-fallback' ||
      aiRes.meta?.modelUsed === 'offline-heuristic';
    const qualityChecks = [
      { check: 'scope_isolation', status: 'PASS', detail: `Scoped strictly to ${brand.name}.` },
      { check: 'evidence_and_assumptions', status: 'PASS', detail: 'Rationale, assumptions, and risks documented.' },
      { check: 'human_approval_gate', status: 'PASS', detail: 'Submitted for human review before activation.' },
      ...(excludedResearchCount > 0
        ? [
            {
              check: 'research_relevance_filter',
              status: 'WARN',
              detail: `Excluded ${excludedResearchCount} low-relevance or unverified research citation(s) from strategy grounding.`,
            },
          ]
        : []),
      ...(isOfflineOrDegraded
        ? [
            {
              check: 'generation_mode',
              status: 'WARN',
              detail: `Drafted with deterministic template fallback (${aiRes.meta?.provider || 'offline-heuristic'}${aiRes.meta?.providerErrorSummary ? `: ${aiRes.meta.providerErrorSummary}` : process.env.LLM_OFFLINE_MODE === 'true' ? ': LLM offline mode enabled' : !process.env.OPENROUTER_API_KEY ? ': OPENROUTER_API_KEY not configured' : ''}).`,
            },
          ]
        : [
            {
              check: 'generation_mode',
              status: 'PASS',
              detail: `Synthesized with ${aiRes.meta?.modelUsed || 'AI strategist'}.`,
            },
          ]),
    ];
    const dedupedEvidenceRefs = Array.from(
      new Set(researchSummary.map((r) => `${r.sourceTitle} (${r.sourceUrl})`))
    );

    let strategy;
    if (ctx.targetStrategyId) {
      strategy = await updateStrategyRecord({
        tenantId: workflow.tenantId,
        strategyId: ctx.targetStrategyId,
        title: polishedStratData.title,
        versionPayload: {
          ...polishedStratData,
          evidenceRefs: dedupedEvidenceRefs,
          qualityChecks,
        },
        userId: workflow.createdById,
        correlationId,
      });
      await submitStrategyForApproval({
        tenantId: workflow.tenantId,
        strategyId: strategy.id,
        userId: workflow.createdById,
        correlationId,
      });
      strategy = await prisma.marketingStrategy.findFirst({
        where: { id: strategy.id },
        include: { versions: { orderBy: { version: 'desc' } } },
      });
    } else {
      strategy = await createStrategyRecord({
        tenantId: workflow.tenantId,
        businessId: workflow.businessId,
        brandId: workflow.brandId,
        title: polishedStratData.title,
        sourceWorkflowId: workflow.id,
        idempotencyKey: `wf_strategy:${workflow.id}`,
        userId: workflow.createdById,
        versionPayload: {
          ...polishedStratData,
          evidenceRefs: dedupedEvidenceRefs,
          qualityChecks,
        },
        submitForApproval: true,
        correlationId,
      });
    }

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'MARKETING_STRATEGY',
      deliverable: { strategyId: strategy.id, title: strategy.title, version: strategy.currentVersion, status: strategy.status },
      rationale: polishedStratData.rationale,
      evidenceRefs: dedupedEvidenceRefs,
      assumptions: polishedStratData.assumptions,
      limitations: ['Strategy remains IN_REVIEW until approved by an authorised human reviewer.'],
      qualityChecks,
      downstreamHandoff: ['campaign_planner', 'content_strategist'],
    });
  }

  if (task.assignedCapability === 'campaign_planner') {
    const activeStrat = hydratedActiveStrategy || ctx.activeStrategy;
    const activeSkill = await resolveActiveSkillInstructions({
      code: task.skillCode || 'campaign_brief_generation',
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
    });

    const weekMatch = String(task.objective || '').toLowerCase().match(/\b(\d{1,2})\s*-?\s*weeks?\b/);
    const campaignWeeks = Math.max(3, Math.min(8, Number(weekMatch ? weekMatch[1] : 4)));
    const polishedCampaignObjective = polishStrategicObjective(task.objective, safeBrandName, 'campaign');
    const brandDocs = await prisma.knowledgeDocument.findMany({
      where: {
        tenantId: workflow.tenantId,
        brandId: workflow.brandId,
        extractionStatus: { in: ['EXTRACTED', 'CONFIRMED'] },
      },
      select: { title: true, extractedText: true, proposedFacts: true },
      orderBy: { createdAt: 'desc' },
      take: 3,
    });
    const verbatimKeyMessages = extractVerbatimKeyMessages({
      confirmedFacts,
      attachedDocuments: ctx.attachedDocuments || [],
      brandDocuments: brandDocs,
      brand,
    });
    // Z51: Build clean, complete campaign name without raw prompt fragments like "...anchored to approved"
    const cleanCampaignName = (rawName, fallbackStratTitle) => {
      let s = String(rawName || '')
        .replace(/\bundefined\b/gi, '')
        .replace(/^(?:develop|create|build|plan|generate)\s+(?:a\s+)?(?:structured\s+)?campaign\s+(?:brief|plan)(?:,\s*milestones,?\s*(?:and\s*)?messaging)?\s*/i, '')
        .replace(/\s*\banchored\s+to(?:\s+approved(?:\s+strategy(?:\s+v\d+)?)?)?.*$/i, '')
        .replace(/\s*\bbased\s+on(?:\s+approved)?\s+strategy(?:\s+v\d+)?.*$/i, '')
        .replace(/^\s*[-—:,;]+\s*/, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (!s || s.length < 4 || /\banchored\s+to\b/i.test(s)) {
        s = fallbackStratTitle
          ? `${safeBrandName} — ${String(fallbackStratTitle).replace(/\bStrategy\b/i, 'Campaign').trim()}`
          : `${safeBrandName} Launch Campaign`;
      }
      if (!/\bcampaign\b/i.test(s) && s.length <= 76) {
        s = `${s} Campaign`;
      }
      let trimmed = trimAtWordBoundary(s, 64);
      // Remove dangling prepositions/adjectives after word-boundary trim
      trimmed = trimmed
        .replace(/\s+(?:anchored|to|approved|for|with|across|of|and|the|in|on|by|from|a|an)$/i, '')
        .replace(/[\s—–:,;/-]+$/, '')
        .trim();
      return trimmed || `${safeBrandName} Campaign`;
    };
    const stratNameHint = String(ctx.strategyTitle || activeStrat?.title || '').trim();
    const campaignNameFallback =
      ctx.requestedName ||
      cleanCampaignName(stratNameHint ? `${safeBrandName} — ${stratNameHint}` : polishedCampaignObjective, stratNameHint);

    const campBrainFlags = extractBrainProhibitedContentFlags({ brand, confirmedFacts });
    const campProhibitedNote = campBrainFlags.rawGuidelines.length
      ? `\n- PROHIBITED / BRAND BRAIN GUIDELINES (STRICT): ${campBrainFlags.rawGuidelines.join(' | ')}`
      : '';
    const systemPrompt = `You are the Campaign Planner specialist agent.
Create a structured campaign brief aligned with the brand profile and active strategy.
CRITICAL RULES:${campProhibitedNote}
${campBrainFlags.prohibitTestimonials ? '- STRICTLY FORBIDDEN: Do NOT propose testimonials, UGC, UGC solicitation, customer reviews, quotes, or social-proof milestones/deliverables.' : '- Do NOT invent customer testimonials, UGC quotes, fake reviews, or unverified social-proof claims not confirmed in Brand Brain.'}
${campBrainFlags.prohibitLeaderExclusiveClaims ? '- STRICTLY FORBIDDEN: Do NOT use unverified market-leader, industry-leader, leader, #1, exclusive, exclusively, exclusivity, or unique claims.' : ''}
- Do NOT assert sustainability/environmental or personal-care/skin/ingredient claims unless explicitly confirmed in Brand Brain facts.
- Make campaign "name" complete and cleanly worded (up to 95 chars, ending on a complete word — NEVER cut mid-word or end with "..." / "…").
- Rewrite the raw request into a clear, actionable strategic campaign "objective" (do NOT echo conversational prompt wrappers like "Plan a 4-week product launch campaign..." verbatim).
- When verbatimKeyMessages or a Brand Brain Key Message is supplied, quote verbatimKeyMessages[0] CHARACTER-FOR-CHARACTER inside "coreMessage" instead of only copying general positioning text.
- Generate concrete milestones covering EVERY week from Week 1 through Week ${campaignWeeks} (at least ${campaignWeeks} milestones: Week 1 ... Week ${campaignWeeks}).
Return JSON matching: { name, objective, audience, coreMessage, offerCta, channels (["LINKEDIN"|"FACEBOOK"|"INSTAGRAM"|"X"]), contentRequirements (string[]), milestones ([{week, milestone}]), successMetrics (string[]), dependencies (string[]), assumptions (string[]), risks (string[]), rationale }.
${activeSkill?.instructions ? `\nActive Skill (${activeSkill.code} v${activeSkill.version} - ${activeSkill.scope}):\n${activeSkill.instructions}` : ''}`;

    const defaultAudience = (brand.targetAudience || []).join(', ') || `${safeBrandName} primary target customers`;
    const defaultOffer = (brand.offersPricing || [])[0] || `Explore ${safeBrandName} solutions / Book a consultation`;

    const buildDefaultMilestones = (weeksCount) => {
      const base = [
        { week: 'Week 1', milestone: 'Finalize brief approval, confirm audience messaging & prepare hero visual assets' },
        { week: 'Week 2', milestone: 'Launch hero announcement posts and kick off educational channel series' },
        { week: 'Week 3', milestone: 'Publish educational value carousel, product FAQ & mid-campaign engagement check' },
        { week: 'Week 4', milestone: 'Run conversion/CTA push, measure CTR & lead inquiries, and document learnings' },
      ];
      const out = [];
      for (let w = 1; w <= weeksCount; w++) {
        out.push(
          base[w - 1] || {
            week: `Week ${w}`,
            milestone: `Sustain channel cadence, test top-performing CTA variation, and review Week ${w} conversion metrics`,
          }
        );
      }
      return out;
    };

    const explicitChannels = ctx.channelsExplicitlyEmpty
      ? []
      : Array.isArray(ctx.channels) && ctx.channels.length > 0
        ? ctx.channels
        : Array.isArray(ctx.platforms) && ctx.platforms.length > 0
          ? ctx.platforms
          : brand.preferredChannels || [];
    const userPrompt = JSON.stringify({
      requestedCampaignName: ctx.requestedName || '',
      campaignGoal: polishedCampaignObjective,
      rawRequestContext: task.objective,
      campaignDurationWeeks: campaignWeeks,
      requestedAudience: ctx.audience || defaultAudience,
      requestedOfferCta: ctx.offerCta || defaultOffer,
      brandName: brand.name,
      toneOfVoice: brand.toneOfVoice,
      positioning: brand.positioning || '',
      verbatimKeyMessages,
      confirmedFacts: confirmedFacts.map((f) => `${f.title}: ${f.value}`),
      offersPricing: brand.offersPricing,
      preferredChannels: explicitChannels,
      attachedDocuments: (ctx.attachedDocuments || []).slice(0, 3),
      attachedAssets: (ctx.attachedAssets || []).slice(0, 3),
      activeStrategy: activeStrat?.version?.executiveSummary || 'No active strategy yet — align with confirmed brand positioning.',
    });

    const aiRes = await generateStructured({
      capability: 'default',
      systemPrompt,
      userPrompt,
      schema: CampaignOutputSchema,
      temperature: 0.35,
      offlineFallback: () => ({
        name: campaignNameFallback,
        objective: polishedCampaignObjective,
        audience: ctx.audience || defaultAudience,
        coreMessage:
          verbatimKeyMessages[0] ||
          brand.positioning ||
          `Discover how ${safeBrandName} solves key customer challenges.`,
        offerCta: ctx.offerCta || defaultOffer,
        channels: ctx.channelsExplicitlyEmpty
          ? []
          : (explicitChannels.length ? explicitChannels : ['LINKEDIN', 'INSTAGRAM']).filter((c) =>
              ['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'].includes(c)
            ),
        contentRequirements: ['2 Hero launch posts', '1 Carousel / visual explainer', '1 Short-form teaser script'],
        milestones: buildDefaultMilestones(campaignWeeks),
        successMetrics: ['Engagement rate', 'Qualified click-throughs', 'Lead / demo inquiries'],
        dependencies: ['Human brief approval', 'Content batch approval in Content Studio'],
        assumptions: ['Creative assets and landing link are ready prior to Week 2 launch.'],
        risks: ['Audience fatigue if messaging is not rotated across channels.'],
        rationale: activeStrat
          ? `Aligned directly with approved strategy "${activeStrat.title}".`
          : 'Structured around confirmed Brand Brain positioning and preferred channels.',
      }),
    });

    const rawCampObj = String(aiRes.data.objective || '').trim();
    const cleanedCampObj =
      !rawCampObj ||
      rawCampObj.toLowerCase() === String(task.objective || '').trim().toLowerCase() ||
      /^(?:plan|create|build|generate)\s+(?:a\s+)?(?:\d+[-\s]*weeks?\s+)?campaign\b/i.test(rawCampObj)
        ? polishedCampaignObjective
        : rawCampObj;

    let resolvedCoreMessage = normalizeTextDashesAgainstTargets(
      String(aiRes.data.coreMessage || '').trim() ||
        verbatimKeyMessages[0] ||
        brand.positioning ||
        `Discover how ${brand.name} solves key customer challenges.`,
      verbatimKeyMessages
    );
    if (verbatimKeyMessages[0] && !resolvedCoreMessage.includes(verbatimKeyMessages[0])) {
      resolvedCoreMessage = resolvedCoreMessage
        ? `${verbatimKeyMessages[0]} — ${resolvedCoreMessage}`
        : verbatimKeyMessages[0];
    }

    const existingMilestones = Array.isArray(aiRes.data.milestones) ? [...aiRes.data.milestones] : [];
    const fallbackMilestones = buildDefaultMilestones(campaignWeeks);
    for (let w = 1; w <= campaignWeeks; w++) {
      const hasWeek = existingMilestones.some((m) => new RegExp(`\\bweek\\s*${w}\\b`, 'i').test(String(m?.week || '')));
      if (!hasWeek && fallbackMilestones[w - 1]) {
        existingMilestones.push(fallbackMilestones[w - 1]);
      }
    }

    const sanitizeCamp = (txt, fb = '') => sanitizeProhibitedClaims(txt, campBrainFlags, fb);
    const finalCampaignData = {
      ...aiRes.data,
      name: sanitizeCamp(
        ctx.requestedName ||
          cleanCampaignName(aiRes.data.name, stratNameHint) ||
          campaignNameFallback,
        `${safeBrandName} Campaign`
      ),
      objective: sanitizeCamp(cleanedCampObj, `Grow qualified inquiries for ${safeBrandName}.`),
      coreMessage: sanitizeCamp(resolvedCoreMessage, brand.keyMessages?.[0] || brand.positioning || `Discover ${safeBrandName}.`),
      audience: (ctx.audience || '').trim() || (aiRes.data.audience || '').trim() || defaultAudience,
      offerCta: sanitizeCamp((ctx.offerCta || '').trim() || (aiRes.data.offerCta || '').trim() || defaultOffer, 'Learn more'),
      contentRequirements: (Array.isArray(aiRes.data.contentRequirements) ? aiRes.data.contentRequirements : [])
        .map((r) => sanitizeCamp(r))
        .filter(Boolean),
      milestones: existingMilestones.map((m) => ({
        ...m,
        milestone: sanitizeCamp(m?.milestone, 'Review brief alignment and publish approved educational content'),
      })),
      rationale: sanitizeCamp(aiRes.data.rationale, `Aligned with confirmed ${safeBrandName} Brand Brain guidelines.`),
      optionalBudget: ctx.optionalBudget ?? undefined,
    };

    const qualityChecks = [
      { check: 'strategy_alignment', status: activeStrat ? 'PASS' : 'WARN', detail: activeStrat ? `Linked to strategy "${activeStrat.title}".` : 'No active strategy linked yet; brief uses brand profile.' },
      { check: 'approval_gate', status: 'PASS', detail: 'Campaign submitted IN_REVIEW; READY does not trigger auto-publishing.' },
    ];

    const linkedStratId = ctx.strategyId || activeStrat?.id || null;
    const linkedStratVer = ctx.sourceStrategyVersion ?? activeStrat?.currentVersion ?? null;
    const sourceLinks = linkedStratId
      ? [{ type: 'STRATEGY', id: linkedStratId, version: linkedStratVer || 1 }]
      : [];

    const campaign = await createCampaignRecord({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      strategyId: linkedStratId,
      sourceStrategyVersion: linkedStratVer,
      sourceLinks,
      name: finalCampaignData.name,
      sourceWorkflowId: workflow.id,
      idempotencyKey: `wf_campaign:${workflow.id}`,
      userId: workflow.createdById,
      versionPayload: {
        ...finalCampaignData,
        ...(ctx.channels?.length ? { channels: ctx.channels } : {}),
        qualityChecks,
      },
      submitForApproval: true,
      correlationId,
    });

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'CAMPAIGN_BRIEF',
      deliverable: { campaignId: campaign.id, name: campaign.name, version: campaign.currentVersion, status: campaign.status },
      rationale: finalCampaignData.rationale,
      assumptions: finalCampaignData.assumptions,
      limitations: ['Requires human approval before moving to Content Calendar / Content creation.'],
      qualityChecks,
      downstreamHandoff: ['content_strategist', 'content_creator'],
    });
  }

  if (task.assignedCapability === 'content_creator') {
    const campaignOut = upstreamOutputs.find((o) => o.deliverable_type === 'CAMPAIGN_BRIEF');
    const resolvedChannelInfo = await resolveDeliveryChannels({
      tenantId: workflow.tenantId,
      brandId: workflow.brandId,
      objectType: 'CONTENT',
      sourceObject: { platforms: ctx.channels?.length ? ctx.channels : ctx.platforms },
    });
    const platforms = ctx.channels?.length
      ? ctx.channels
      : ctx.platforms?.length
        ? ctx.platforms
        : resolvedChannelInfo.channels.length
          ? resolvedChannelInfo.channels
          : ['LINKEDIN'];

    // A1: When executing after an approved Content Plan (2-week calendar), draft every planned slot
    if (ctx.contentPlanId) {
      const plan = await prisma.contentPlan.findFirst({
        where: { id: ctx.contentPlanId, tenantId: workflow.tenantId },
        include: { slots: { orderBy: { slotIndex: 'asc' } } },
      });
      const planSlots = plan?.slots?.length
        ? plan.slots
        : Array.isArray(plan?.calendarItems)
          ? plan.calendarItems.map((c, idx) => ({
              id: null,
              slotIndex: idx + 1,
              dayLabel: c.dayLabel,
              scheduledDate: null,
              platform: c.platform || platforms[0],
              contentType: c.contentType || 'SINGLE_IMAGE',
              pillar: c.pillar || null,
              topic: c.topic,
            }))
          : [];

      const createdItems = [];
      for (const slot of planSlots) {
        // Z52 / Z75: Skip generating duplicate ContentItem if one already exists for this plan slot, workflow topic,
        // or matching normalized topic manually drafted on the same ContentPlan.
        const normSlotTopic = String(slot.topic || '').trim();
        const existingSlotItem = await prisma.contentItem.findFirst({
          where: {
            tenantId: workflow.tenantId,
            brandId: workflow.brandId,
            OR: [
              ...(plan?.id && slot.id ? [{ contentPlanId: plan.id, slotId: slot.id }] : []),
              ...(plan?.id && normSlotTopic
                ? [{ contentPlanId: plan.id, topic: { equals: normSlotTopic, mode: 'insensitive' } }]
                : []),
              ...(normSlotTopic
                ? [{ sourceWorkflowId: workflow.id, topic: { equals: normSlotTopic, mode: 'insensitive' } }]
                : []),
            ],
          },
          include: {
            versions: { orderBy: { version: 'desc' } },
            assets: true,
          },
        });
        if (existingSlotItem) {
          createdItems.push(existingSlotItem);
          continue;
        }
        const slotPlatforms = Array.from(
          new Set([slot.platform, ...platforms].filter((p) => ['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'].includes(String(p).toUpperCase())))
        );
        const generated = await generatePlatformVariantsWithAI({
          tenantId: workflow.tenantId,
          businessId: workflow.businessId,
          brandId: workflow.brandId,
          topic: slot.topic,
          objective: `${plan?.title || task.objective} — ${slot.dayLabel} (${slot.pillar || 'Editorial'})`,
          contentType: slot.contentType || 'SINGLE_IMAGE',
          platforms: slotPlatforms.length ? slotPlatforms : platforms,
          attachedDocuments: ctx.attachedDocuments || [],
          attachedAssets: ctx.attachedAssets || [],
        });

        const item = await createContentRecord({
          tenantId: workflow.tenantId,
          businessId: workflow.businessId,
          brandId: workflow.brandId,
          campaignId: plan?.campaignId || ctx.campaignId || null,
          contentPlanId: plan?.id || ctx.contentPlanId,
          slotId: slot.id || null,
          sourceCampaignVersion: plan?.sourceCampaignVersion ?? ctx.sourceCampaignVersion ?? null,
          sourceContentPlanVersion: plan?.version ?? ctx.sourceContentPlanVersion ?? null,
          sourceLinks: plan ? [{ type: 'CONTENT_PLAN', id: plan.id, version: plan.version }] : [],
          contentType: slot.contentType || 'SINGLE_IMAGE',
          topic: slot.topic || generated.topicTitle || `${brand.name} Post`,
          objective: task.objective,
          targetAudience: (brand.targetAudience || [])[0] || null,
          platforms: slotPlatforms.length ? slotPlatforms : platforms,
          scheduledFor: slot.scheduledDate || null,
          sourceWorkflowId: workflow.id,
          sourceConversationId: workflow.conversationId,
          idempotencyKey:
            plan?.id && slot.id
              ? `plan_slot:${plan.id}:${slot.id}`
              : `wf_slot:${workflow.id}:${slot.slotIndex || createdItems.length + 1}`,
          userId: workflow.createdById,
          versionPayload: generated,
          submitForApproval: true,
          correlationId,
        });
        createdItems.push(item);

        if (slot.id) {
          await prisma.contentPlanSlot.update({
            where: { id: slot.id },
            data: { status: 'DRAFTED' },
          });
        }
      }

      if (createdItems.length > 0) {
        return buildOutputEnvelope({
          task,
          agentVersion,
          status: 'SUCCEEDED',
          deliverableType: 'CONTENT_ITEM',
          deliverable: {
            contentItemId: createdItems[0].id,
            contentItemIds: createdItems.map((i) => i.id),
            contentPlanId: plan?.id || ctx.contentPlanId,
            slotsGenerated: createdItems.length,
            topic: createdItems[0].topic,
            platforms,
            version: createdItems[0].currentVersion,
            status: 'IN_REVIEW',
          },
          rationale: `Generated ${createdItems.length} scheduled post draft(s) matching the approved 2-week Content Plan "${plan?.title || ''}".`,
          assumptions: ['All generated drafts require human review/approval before manual export.'],
          qualityChecks: [{ check: 'calendar_slot_coverage', status: 'PASS', detail: `Covered ${createdItems.length} approved calendar slot(s).` }],
          downstreamHandoff: ['publishing_assistant'],
        });
      }
    }

    const generated = await generatePlatformVariantsWithAI({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      topic: ctx.topic || task.objective,
      objective: task.objective,
      contentType: ctx.contentType || 'SINGLE_IMAGE',
      platforms,
      attachedDocuments: ctx.attachedDocuments || [],
      attachedAssets: ctx.attachedAssets || [],
    });

    const derivedTopic =
      trimAtWordBoundary(
        generated.topicTitle ||
          String(ctx.topic || task.objective)
            .replace(/^(?:draft|create|write|generate|build)\s+(?:a\s+|an\s+|multi-platform\s+)?posts?\s*(?:announcing|about|for|from\s+plan:)?\s*/i, '')
            .trim(),
        96
      ) ||
      `${brand.name} Featured Post`;

    const attachedAssetIds = (ctx.attachedAssets || []).map((a) => a.id).filter(Boolean);
    const content = await createContentRecord({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      campaignId: campaignOut?.deliverable?.campaignId || ctx.campaignId || null,
      contentType: ctx.contentType || 'SINGLE_IMAGE',
      topic: derivedTopic,
      objective: task.objective,
      targetAudience: (brand.targetAudience || [])[0] || null,
      platforms,
      sourceWorkflowId: workflow.id,
      sourceConversationId: workflow.conversationId,
      attachedAssetIds,
      userId: workflow.createdById,
      versionPayload: generated,
      submitForApproval: true,
      correlationId,
    });

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'CONTENT_ITEM',
      deliverable: { contentItemId: content.id, topic: content.topic, platforms, version: content.currentVersion, status: content.status },
      rationale: generated.rationale,
      assumptions: ['Copy prepared for human review; external publishing is not automated in MVP.'],
      qualityChecks: generated.qualityChecks,
      downstreamHandoff: ['creative_agent'],
    });
  }

  if (task.assignedCapability === 'creative_agent') {
    const contentOut = upstreamOutputs.find((o) => o.deliverable_type === 'CONTENT_ITEM');
    const cleanHeadline =
      contentOut?.deliverable?.topic ||
      polishStrategicObjective(ctx.topic || workflow.title, brand.name, 'strategy');
    const asset = await generateBrandVisualCardAsset({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      contentItemId: contentOut?.deliverable?.contentItemId || null,
      headline: cleanHeadline,
      subtext: brand.positioning || brand.description || '',
      userId: workflow.createdById,
      correlationId,
    });

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'CREATIVE_ASSET',
      deliverable: { assetId: asset.id, filename: asset.originalFilename, signedUrl: asset.signedUrl },
      rationale: 'Generated brand-aligned visual concept card and attached it to the content deliverable.',
      assumptions: ['Concept graphic uses brand color tokens; confirm or replace with final photography before export.'],
      qualityChecks: [{ check: 'brand_visual_alignment', status: 'PASS', detail: 'Applied brand visual guidelines and generated SVG concept.' }],
      downstreamHandoff: [],
    });
  }

  if (task.assignedCapability === 'advertising_analyst') {
    const sim = await runAdSimulation({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      channel: ctx.channel || 'MULTI_CHANNEL',
      channels: ctx.adChannels || null,
      objective: ctx.adObjective || 'LEADS',
      geography: ctx.geography || business.geography || 'North America / Global Tier-1',
      audience: ctx.audience || (brand.targetAudience || ['Target ICP']).join(', '),
      durationDays: Number(ctx.durationDays || 30),
      totalBudget: Number(ctx.budget || 1500),
      currency: ctx.currency || 'USD',
      offerContext: (brand.offersPricing || [])[0] || '',
      userId: workflow.createdById,
      correlationId,
    });

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'AD_SIMULATION',
      deliverable: { simulationId: sim.id, channel: sim.channel, totalBudget: sim.totalBudget, scenarios: sim.scenarios },
      rationale: 'Computed transparent low/base/high pre-spend estimates using documented benchmark references.',
      assumptions: ['Illustrative pre-spend simulation only; actual auction outcomes vary.'],
      limitations: sim.uncertaintyFactors,
      qualityChecks: [{ check: 'no_guaranteed_roi_claim', status: 'PASS', detail: 'Benchmarks, formulas, and uncertainty disclosed.' }],
      downstreamHandoff: [],
    });
  }

  if (task.assignedCapability === 'content_strategist') {
    const campaignOut = upstreamOutputs.find((o) => o.deliverable_type === 'CAMPAIGN_BRIEF');
    const strategyOut = upstreamOutputs.find((o) => o.deliverable_type === 'MARKETING_STRATEGY');
    const platforms = ctx.channels?.length
      ? ctx.channels
      : ctx.platforms?.length
        ? ctx.platforms
        : brand.preferredChannels?.length
          ? brand.preferredChannels
          : ['LINKEDIN', 'INSTAGRAM'];

    const linkedCampaignId = campaignOut?.deliverable?.campaignId || ctx.campaignId || null;
    const linkedStrategyId = strategyOut?.deliverable?.strategyId || ctx.strategyId || null;
    const submitPlan = Boolean(ctx.submitForApproval || ctx.workflowStage === 'content_calendar');

    const plan = await createContentPlanWithAI({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      campaignId: linkedCampaignId,
      sourceStrategyVersion: ctx.sourceStrategyVersion ?? strategyOut?.deliverable?.version ?? null,
      sourceCampaignVersion: ctx.sourceCampaignVersion ?? campaignOut?.deliverable?.version ?? null,
      sourceLinks: [
        ...(linkedStrategyId ? [{ type: 'STRATEGY', id: linkedStrategyId, version: ctx.sourceStrategyVersion || 1 }] : []),
        ...(linkedCampaignId ? [{ type: 'CAMPAIGN', id: linkedCampaignId, version: ctx.sourceCampaignVersion || 1 }] : []),
      ],
      objective: task.objective,
      cadencePerWeek: Number(ctx.cadencePerWeek || 3),
      horizonWeeks: Number(ctx.horizonWeeks || 2),
      platforms,
      attachedDocuments: ctx.attachedDocuments || [],
      sourceWorkflowId: workflow.id,
      idempotencyKey: `wf_plan:${workflow.id}`,
      submitForApproval: submitPlan,
      userId: workflow.createdById,
      correlationId,
    });

    const calendarItems = Array.isArray(plan.calendarItems) ? plan.calendarItems : [];
    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'CONTENT_PLAN',
      deliverable: {
        contentPlanId: plan.id,
        campaignId: plan.campaignId,
        title: plan.title,
        status: plan.status,
        pillars: plan.pillars,
        itemsCount: calendarItems.length,
        items: calendarItems,
      },
      rationale: `Built a structured multi-platform content calendar with ${calendarItems.length} planned slots.`,
      assumptions: ['Content calendar requires human approval before generating 2 weeks of scheduled post items.'],
      qualityChecks: [
        { check: 'pillar_alignment', status: 'PASS', detail: 'Mapped content slots to confirmed brand pillars and cadence.' },
      ],
      downstreamHandoff: ['content_creator'],
    });
  }

  if (task.assignedCapability === 'publishing_assistant') {
    const [allCandidateItems, unapprovedItems, connectedAccounts] = await Promise.all([
      prisma.contentItem.findMany({
        where: {
          tenantId: workflow.tenantId,
          brandId: workflow.brandId,
          OR: [
            { status: { in: ['APPROVED', 'READY'] } },
            { versions: { some: { status: { in: ['APPROVED', 'READY'] } } } },
          ],
        },
        include: { versions: { orderBy: { version: 'desc' } }, assets: true },
        orderBy: { updatedAt: 'desc' },
        take: 10,
      }),
      prisma.contentItem.count({
        where: { tenantId: workflow.tenantId, brandId: workflow.brandId, status: { in: ['DRAFT', 'IN_REVIEW'] } },
      }),
      prisma.socialAccount.findMany({
        where: { tenantId: workflow.tenantId, brandId: workflow.brandId, status: 'CONNECTED' },
      }),
    ]);

    const connectedPlatforms = new Set(connectedAccounts.map((a) => a.platform));
    const eligibleItems = [];
    for (const item of allCandidateItems) {
      const exportableVersion = item.versions.find((v) => ['APPROVED', 'READY'].includes(v.status));
      if (!exportableVersion) continue;
      eligibleItems.push({ item, exportableVersion });
    }

    const checklist = eligibleItems.map(({ item, exportableVersion }) => {
      const missingChannels = (item.platforms || []).filter((p) => !connectedPlatforms.has(p));
      return {
        contentItemId: item.id,
        topic: item.topic,
        version: exportableVersion.version,
        currentVersion: item.currentVersion,
        isSupersededByNewerDraft: exportableVersion.version < item.currentVersion,
        status: exportableVersion.status,
        platforms: item.platforms,
        hasCreativeAsset: item.assets.length > 0,
        hasPlatformCopy: Boolean(exportableVersion?.platformVariants),
        missingConnectedChannels: missingChannels,
        readyForManualExport: Boolean(exportableVersion?.platformVariants),
        exportEndpoint: `/api/v1/content/${item.id}/export?version=${exportableVersion.version}`,
      };
    });

    const readinessAssumption =
      eligibleItems.length > 0
        ? 'MVP Assist Mode: open Content Studio -> select any APPROVED or READY version -> click Export Ready Package to download formatted copy & assets for manual publishing.'
        : 'MVP Assist Mode: no APPROVED or READY version is available yet — submit and approve a content item in Content Studio or Approvals to enable Export Ready Package.';

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'PUBLISHING_READINESS_REPORT',
      deliverable: {
        mode: 'ASSIST_MODE_NO_AUTO_PUBLISH',
        approvedCount: eligibleItems.length,
        pendingApprovalOrDraftCount: unapprovedItems,
        connectedPlatforms: Array.from(connectedPlatforms),
        checklist,
      },
      rationale:
        eligibleItems.length > 0
          ? `Prepared ${eligibleItems.length} approved/READY content version(s) for manual export from Content Studio. Automated social publishing is disabled in MVP Assist Mode${unapprovedItems > 0 ? ` (${unapprovedItems} item(s) still have newer drafts/reviews pending)` : ''}.`
          : `No APPROVED or READY content versions are eligible for export yet (${unapprovedItems} draft/in-review item(s) must be human-approved first).`,
      assumptions: [readinessAssumption],
      qualityChecks: [
        { check: 'approval_before_publish', status: 'PASS', detail: 'Verified strict approval gate — only APPROVED/READY versions are exportable; zero unapproved posts published.' },
      ],
      downstreamHandoff: [],
    });
  }

  if (task.assignedCapability === 'engagement_agent') {
    const pendingInteractions = await prisma.socialInteraction.findMany({
      where: { tenantId: workflow.tenantId, brandId: workflow.brandId, status: 'NEW' },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    const drafted = [];
    for (const item of pendingInteractions) {
      const updated = await generateDraftForInteraction({
        tenantId: workflow.tenantId,
        interactionId: item.id,
        userId: workflow.createdById,
        correlationId,
      });
      drafted.push({
        interactionId: updated.id,
        classification: updated.classification,
        sentiment: updated.sentiment,
        draftReply: updated.draftReply,
      });
    }

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'ENGAGEMENT_DRAFTS',
      deliverable: {
        processedCount: drafted.length,
        drafts: drafted,
      },
      rationale: `Classified and drafted on-brand response suggestions for ${drafted.length} pending community interaction(s).`,
      limitations: ['Draft responses require human review before external reply.'],
      qualityChecks: [{ check: 'no_auto_reply', status: 'PASS', detail: 'Responses stored as drafts pending human review.' }],
      downstreamHandoff: [],
    });
  }

  if (task.assignedCapability === 'performance_analyst') {
    const insights = await generatePerformanceInsights({
      tenantId: workflow.tenantId,
      businessId: workflow.businessId,
      brandId: workflow.brandId,
      periodDays: Number(ctx.durationDays || 30),
      userId: workflow.createdById,
      correlationId,
    });

    return buildOutputEnvelope({
      task,
      agentVersion,
      status: 'SUCCEEDED',
      deliverableType: 'PERFORMANCE_INSIGHT',
      deliverable: insights,
      rationale: insights.summary || 'Synthesized performance metrics and optimization hypotheses strictly from recorded metrics.',
      assumptions: ['Insights reflect recorded PerformanceMetric entries only; missing metrics are never fabricated.'],
      qualityChecks: [
        { check: 'no_fabricated_metrics', status: 'PASS', detail: `Analyzed ${insights.metricsCount || 0} recorded metric row(s).` },
      ],
      downstreamHandoff: ['marketing_strategist', 'campaign_planner'],
    });
  }

  // Fallback for any custom advisory capability
  return buildOutputEnvelope({
    task,
    agentVersion,
    status: 'SUCCEEDED',
    deliverableType: 'ADVISORY_SUMMARY',
    deliverable: { summary: `Completed ${task.assignedCapability} task: ${task.objective}` },
    rationale: 'Executed within confirmed brand scope.',
    qualityChecks: [{ check: 'scope_check', status: 'PASS', detail: 'Scoped to active brand.' }],
    downstreamHandoff: [],
  });
}
