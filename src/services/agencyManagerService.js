import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured, generateText } from './llmGateway.js';
import { getBrandContextPackage } from './brainService.js';
import { loadImagePartsForAssets } from './assetService.js';
import { createAndStartWorkflow } from './workflowEngine.js';
import { getOrCreateResearchPermission, loadCanonicalSourceMappings, searchPermittedWeb } from './researchService.js';
import { computeBrandReadiness } from './onboardingGateService.js';
import { recordAudit } from './auditService.js';
import {
  extractRequestedEchoFields,
  isGarbageFallbackClaim,
  LLM_ROUTER_CONFIDENCE_THRESHOLD,
  renderDocumentsSection,
  renderProfileEchoSection,
  renderServicesAndIndustriesSection,
  ROUTER_INTENTS,
  routeResearchChatDeterministically,
  runOutputValidatorGate,
  stripRawMarkdownFragments,
} from './researchDeterministic.js';
import {
  checkGuidelineViolationRequest,
  extractBrainProhibitedContentFlags,
  sanitizeProhibitedClaims,
  sanitizeStaleCurrentDates,
  stripInternalMarkup,
} from './qualityGateService.js';
import {
  AGENCY_MANAGER_CORE_PROMPT,
  buildCompactRelationshipPromptContext,
  extractAndPersistConversationFacts,
  formatHumanWorkflowSteps,
  loadClientRelationshipMemory,
  persistProfileUpdateOrCorrection,
} from './agencyMemoryService.js';
import {
  buildCoverageMatrix,
  buildInheritedResearchBrief,
  classifyPrimaryRouterIntent,
  cleanFactLabel,
  deduplicateFindings,
  extractBrandEntityLock,
  formatResearchOutputContract,
  isSectionHeadingJunk,
  parseNoEvidenceGaps,
  sanitizeExclusionEntry,
  TYPO_TOLERANT_RESEARCH_RE,
  validateAndCleanServicesSection,
  validateNoInventedObjectivesChannels,
  validateSummaryCompleteness,
  verifySourceEntityMatch,
} from './researchIntelligence.js';

const IntentAnalysisSchema = z.object({
  intent: z.enum([
    'GENERAL_QUESTION',
    'PROFILE_UPDATE',
    'RESEARCH',
    'STRATEGY',
    'CAMPAIGN',
    'CONTENT_PLAN',
    'POST_GENERATION',
    'CREATIVE',
    'PUBLISH_PREP',
    'ENGAGEMENT',
    'PERFORMANCE_ANALYSIS',
    'AD_SIMULATION',
    'ACTIVITY_STATUS',
  ]),
  riskClass: z.enum([
    'INFORMATIONAL',
    'INTERNAL_DRAFT',
    'RECOMMENDATION',
    'MATERIAL_RECORD_CHANGE',
    'EXTERNAL_ACTION',
  ]),
  needsClarification: z.boolean(),
  confidence: z.number().min(0).max(1).optional(),
  clarificationQuestion: z
    .object({
      field: z.string(),
      question: z.string(),
      whyItMatters: z.string(),
      required: z.boolean(),
      suggestedOptions: z.array(z.string()),
    })
    .nullable(),
  extractedParams: z
    .object({
      objective: z.string().nullable().optional(),
      topic: z.string().nullable().optional(),
      platforms: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).nullable().optional(),
      channel: z.enum(['META_ADS', 'INSTAGRAM_ADS', 'GOOGLE_ADS', 'LINKEDIN_ADS', 'MULTI_CHANNEL']).nullable().optional(),
      budget: z.number().nullable().optional(),
      durationDays: z.number().nullable().optional(),
      horizonWeeks: z.number().int().min(1).max(8).nullable().optional(),
      cadencePerWeek: z.number().int().min(1).max(21).nullable().optional(),
      researchCategory: z
        .enum(['GENERAL_WEB', 'MARKET_INDUSTRY', 'COMPETITOR', 'AUDIENCE_TREND', 'SPECIFIED_SITES', 'SOCIAL_DATA'])
        .nullable()
        .optional(),
      targetUrls: z.array(z.string()).nullable().optional(),
    })
    .default({}),
});

function extractAdParameters(messageText, preferredChannels = []) {
  const clean = String(messageText || '').replace(/(\d),(\d)/g, '$1$2');
  const lower = clean.toLowerCase();

  // Prioritize currency-marked amounts ($2500 / 2500 USD) over duration integers ("30 days")
  const currencyMatch =
    clean.match(/\$\s*(\d{2,8})(?:\.\d+)?/i) ||
    clean.match(/\b(\d{2,8})(?:\.\d+)?\s*(?:usd|dollars?|budget)\b/i) ||
    clean.match(/\bbudget\s*(?:of\s*)?\$?\s*(\d{2,8})\b/i);
  const parsedBudget = currencyMatch ? Number(currencyMatch[1]) : null;

  let parsedDurationDays = null;
  const dayMatch = lower.match(/\b(\d{1,3})\s*-\s*day|\b(\d{1,3})\s+days?\b/);
  const weekMatch = lower.match(/\b(\d{1,2})\s*-?\s*weeks?\b/);
  const monthMatch = lower.match(/\b(\d{1,2})\s*-?\s*months?\b/);
  if (dayMatch) parsedDurationDays = Number(dayMatch[1] || dayMatch[2]);
  else if (weekMatch) parsedDurationDays = Number(weekMatch[1]) * 7;
  else if (monthMatch) parsedDurationDays = Number(monthMatch[1]) * 30;

  const mentioned = [];
  if (lower.includes('linkedin')) mentioned.push('LINKEDIN_ADS');
  if (lower.includes('instagram') || /\big\b/.test(lower)) mentioned.push('INSTAGRAM_ADS');
  if (lower.includes('meta') || lower.includes('facebook') || /\bfb\b/.test(lower)) mentioned.push('META_ADS');
  if (lower.includes('google')) mentioned.push('GOOGLE_ADS');

  let channel = null;
  if (mentioned.length >= 2 || lower.includes('multi-channel') || lower.includes('multichannel') || lower.includes('across channels')) {
    channel = 'MULTI_CHANNEL';
  } else if (mentioned.length === 1) {
    channel = mentioned[0];
  } else if (Array.isArray(preferredChannels) && preferredChannels.length >= 2) {
    channel = 'MULTI_CHANNEL';
  }

  return { parsedBudget, parsedDurationDays, channel, mentionedChannels: mentioned, explicitChannelsCount: mentioned.length };
}

function extractPlanTiming(messageText) {
  const lower = String(messageText || '').toLowerCase();
  const weekMatch = lower.match(/\b(\d{1,2})\s*-?\s*weeks?\b/);
  const cadenceMatch = lower.match(/\b(\d{1,2})\s*(?:posts?|slots?)\s*(?:per\s*|\/)\s*week\b/);
  return {
    horizonWeeks: weekMatch ? Math.max(1, Math.min(8, Number(weekMatch[1]))) : null,
    cadencePerWeek: cadenceMatch ? Math.max(1, Math.min(21, Number(cadenceMatch[1]))) : null,
  };
}

function isConsultativePivotMessage(messageText) {
  const lower = String(messageText || '').toLowerCase().trim();
  const isConsultativeAdviceAsk =
    /\b(?:suggest\s+(?:next\s+)?marketing\s+focus|recommend\s+(?:the\s+next\s+)?(?:focused\s+)?campaign\s+opportunity|recommend\s+what\s+i\s+should|what\s+(?:are|should\s+be)\s+(?:the\s+)?next\s+steps?|help\s+me\s+(?:capture|onboard|clarify|understand)|what\s+should\s+we\s+(?:create|do|focus\s+on)\s+next|onboarding\s+check-in|haven't\s+recorded\s+performance\s+data|let's\s+review\s+(?:our\s+campaign|the\s+\d+\s+pending))\b/i.test(lower) ||
    (/\bsuggest\b/i.test(lower) && /\bopportunity\b/i.test(lower));
  const isExplicitProfileShare =
    /\b(?:we\s+(?:sell|offer|serve|build|manufacture|provide|operate\s+in)|our\s+(?:main\s+|flagship\s+)?(?:products?|services?|customers?|target\s+audience|target\s+market|goal|objective|brand\s+voice|tone)\s+(?:is|are)|update\s+(?:our\s+)?(?:brand\s+)?(?:profile|brain)|remember\s+for\s+our\s+brand)\b/i.test(lower) &&
    !/\b(?:create|generate|build|draft|write|plan|launch|simulate)\s+(?:a\s+|an\s+|new\s+)?(?:marketing\s+)?(?:strategy|campaign|content|post|posts|calendar|plan|ad)\b/i.test(lower);
  const asksDifferentWorkflow =
    /\b(?:latest\s+(?:headlines|news)|live\s+sources?|analyze\s+(?:our\s+)?performance|publish\s+the\s+approved|move\s+(?:forward\s+)?to\s+(?:the\s+)?next\s+steps?|should\s+move\s+to\s+(?:the\s+)?next\s+steps?)\b/i.test(lower);
  return { isConsultativeAdviceAsk, isExplicitProfileShare, asksDifferentWorkflow };
}

function resolveStrategyNextStepIntent(messageText, ctx, relationshipMemory = null) {
  const lower = String(messageText || '').toLowerCase().trim();
  const hasApprovedStrategy = Boolean(
    ctx?.activeStrategy ||
      relationshipMemory?.strategies?.some((s) => ['ACTIVE', 'APPROVED'].includes(s.status))
  );
  const referencesExistingApprovedStrategy =
    /\b(?:based\s+on\s+(?:our\s+)?(?:active|approved|existing|current)\s+(?:marketing\s+)?strategy|(?:marketing\s+)?strategy\s+(?:is\s+|has\s+been\s+|was\s+)?(?:generated\s+and\s+)?approved|without\s+regenerating\s+(?:the\s+)?strategy|after\s+(?:the\s+)?strategy(?:\s+approval)?|strategy\s+is\s+(?:done|active|ready))\b/i.test(
      lower
    );
  const explicitlyAsksNewStrategy =
    /\b(?:create|generate|regenerate|rebuild|write|draft|revise|new)\s+(?:a\s+|an\s+|updated\s+)?(?:new\s+)?(?:marketing\s+)?strategy\b/i.test(
      lower
    ) && !/\bwithout\s+regenerating\b/i.test(lower);

  const explicitlyAsksDownstreamDeliverable =
    /\b(?:create|plan|build|draft|write|launch|generate)\s+(?:a\s+|an\s+|our\s+)?(?:\d+[-\s]*week\s+)?(?:launch\s+)?(?:campaign|content\s+(?:plan|calendar)|(?:social\s+|multi-platform\s+)?posts?|ad\s+(?:budget|simulation))\b/i.test(
      lower
    );

  if (explicitlyAsksNewStrategy || explicitlyAsksDownstreamDeliverable) return null;

  const asksWhatNextSteps =
    /\b(?:what\s+(?:are|should\s+be)\s+(?:the\s+)?next\s+steps?|what\s+next\b|recommend\s+(?:the\s+next\s+|a\s+)?(?:focused\s+)?campaign\s+opportunity)\b/i.test(
      lower
    );
  const directsMoveToNextSteps =
    /\b(?:move\s+(?:forward\s+)?(?:to|into)\s+(?:the\s+)?(?:next\s+steps?|other\s+activities|campaigns?|execution)|proceed\s+(?:to|with)\s+(?:the\s+)?(?:next\s+steps?|other\s+activities|next\s+phase)|should\s+move\s+to\s+(?:the\s+)?next\s+steps?|start\s+(?:the\s+)?(?:next\s+steps?|other\s+activities|next\s+phase)|advance\s+to\s+(?:the\s+)?next\s+steps?)\b/i.test(
      lower
    );

  if ((hasApprovedStrategy || referencesExistingApprovedStrategy) && directsMoveToNextSteps && !asksWhatNextSteps) {
    const activeStrategy =
      ctx?.activeStrategy ||
      relationshipMemory?.strategies?.find((s) => ['ACTIVE', 'APPROVED'].includes(s.status)) ||
      relationshipMemory?.strategies?.[0] ||
      null;
    const campaigns = relationshipMemory?.campaigns || [];
    const activeNonCancelledCampaigns = campaigns.filter((c) => !['CANCELLED', 'COMPLETED'].includes(c.status));
    const contentPlans = relationshipMemory?.contentPlans || [];
    const contentItems = relationshipMemory?.contentItems || [];
    const opps = Array.isArray(activeStrategy?.version?.campaignOpportunities)
      ? activeStrategy.version.campaignOpportunities
      : [];
    const preferredChannels = ctx?.brand?.preferredChannels?.length
      ? ctx.brand.preferredChannels
      : ['LINKEDIN', 'INSTAGRAM'];

    if (activeNonCancelledCampaigns.length === 0) {
      const oppTitle =
        typeof opps[0] === 'string' && opps[0].trim()
          ? opps[0].trim()
          : `Flagship growth & launch campaign for ${ctx?.brand?.name || 'Brand'}`;
      return {
        intent: 'CAMPAIGN',
        riskClass: 'MATERIAL_RECORD_CHANGE',
        needsClarification: false,
        clarificationQuestion: null,
        extractedParams: {
          objective: `Launch ${oppTitle} aligned with ${ctx?.brand?.name || 'Brand'}'s approved strategy`,
          platforms: preferredChannels,
        },
      };
    }

    if (contentPlans.length === 0) {
      return {
        intent: 'CONTENT_PLAN',
        riskClass: 'INTERNAL_DRAFT',
        needsClarification: false,
        clarificationQuestion: null,
        extractedParams: {
          objective: `Build a 2-week multi-platform content calendar supporting "${activeNonCancelledCampaigns[0].name}" for ${ctx?.brand?.name || 'Brand'}`,
          topic: `${activeNonCancelledCampaigns[0].name} Content Calendar`,
          platforms: preferredChannels,
          horizonWeeks: 2,
          cadencePerWeek: 3,
        },
      };
    }

    if (contentItems.length < 3) {
      return {
        intent: 'POST_GENERATION',
        riskClass: 'INTERNAL_DRAFT',
        needsClarification: false,
        clarificationQuestion: null,
        extractedParams: {
          objective: `Draft multi-platform launch posts for "${activeNonCancelledCampaigns[0].name}"`,
          topic: `${activeNonCancelledCampaigns[0].name} — Multi-Platform Launch`,
          platforms: preferredChannels,
        },
      };
    }

    return {
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  if (referencesExistingApprovedStrategy || (hasApprovedStrategy && asksWhatNextSteps)) {
    return {
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  return null;
}

function heuristicIntentClassification(messageText, ctx, pendingClarification, relationshipMemory = null) {
  const lower = messageText.toLowerCase();
  const { isConsultativeAdviceAsk, isExplicitProfileShare, asksDifferentWorkflow } = isConsultativePivotMessage(messageText);

  // If answering a pending clarification question, preserve original intent and merge answer — UNLESS user explicitly pivoted to a different workflow!
  if (pendingClarification && !isConsultativeAdviceAsk && !asksDifferentWorkflow) {
    const platforms = [];
    if (lower.includes('linkedin')) platforms.push('LINKEDIN');
    if (lower.includes('instagram') || lower.includes('ig')) platforms.push('INSTAGRAM');
    if (lower.includes('facebook') || lower.includes('fb')) platforms.push('FACEBOOK');
    if (lower.includes('twitter') || /\bx\b/.test(lower)) platforms.push('X');

    const { parsedBudget, parsedDurationDays, channel, mentionedChannels } = extractAdParameters(
      messageText,
      ctx.brand.preferredChannels
    );
    const origIntent = pendingClarification.originalIntent || 'STRATEGY';
    return {
      intent: origIntent,
      riskClass: origIntent === 'AD_SIMULATION' ? 'RECOMMENDATION' : 'MATERIAL_RECORD_CHANGE',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        topic: messageText,
        platforms: platforms.length ? platforms : ctx.brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM'],
        ...(origIntent === 'AD_SIMULATION'
          ? {
              channel: channel || 'MULTI_CHANNEL',
              adChannels: mentionedChannels?.length >= 2 ? mentionedChannels : null,
              budget: parsedBudget || 1500,
              durationDays: parsedDurationDays || 30,
            }
          : {}),
      },
    };
  }

  // Detect consultative requests / onboarding checks where advice & dialogue come before running workflows
  if (isExplicitProfileShare) {
    return {
      intent: 'PROFILE_UPDATE',
      riskClass: 'MATERIAL_RECORD_CHANGE',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  if (isConsultativeAdviceAsk && !/\b(?:create|generate|draft|write|build|simulate|publish)\b/i.test(lower)) {
    return {
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  // Never loop back to STRATEGY when an approved/active strategy exists and user asks for next steps or wants to move forward
  const strategyAdvanceRoute = resolveStrategyNextStepIntent(messageText, ctx, relationshipMemory);
  if (strategyAdvanceRoute) {
    return strategyAdvanceRoute;
  }

  // Detect vague requests needing focused progressive discovery
  const wordCount = messageText.trim().split(/\s+/).length;
  if (lower.includes('strategy') || lower.includes('marketing plan')) {
    if (wordCount <= 4 && (!ctx.brand.targetAudience || ctx.brand.targetAudience.length === 0)) {
      return {
        intent: 'STRATEGY',
        riskClass: 'MATERIAL_RECORD_CHANGE',
        needsClarification: true,
        clarificationQuestion: {
          field: 'objective',
          question: `What is your primary goal for ${ctx.brand.name}'s marketing strategy over the next 90 days?`,
          whyItMatters: 'Aligns positioning, channel priorities, and KPIs around a single measurable business outcome.',
          required: true,
          suggestedOptions: ['Generate qualified B2B/customer leads', 'Launch a new product or offer', 'Build brand awareness and organic audience'],
        },
        extractedParams: {},
      };
    }
    return {
      intent: 'STRATEGY',
      riskClass: 'MATERIAL_RECORD_CHANGE',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  // Z54: Only route to AD_SIMULATION on an explicit simulation/forecast request or spend modeling ask —
  // never hijack a strategy goal or onboarding message simply because it mentions the word "budget".
  const isExplicitSimulation =
    /\b(simulat(?:e|ion|ing)|forecast|project(?:ion|ed)?|hypothetical|what\s+if|model\s+(?:an?\s+)?ad)\b/i.test(lower) ||
    (/\$\s*\d{2,}/.test(lower) && /\b(ad|ads|spend|budget|campaign\s+test|days?)\b/i.test(lower));
  const isPerformanceQuestion =
    /\b(performance|metric|metrics|analytic|insight|roi\s+report|top\s+performing\s+channel|\bctr\b|\bcpc\b|\bcpl\b|cost\s+per\s+lead|cost\s+per\s+click)\b/i.test(lower);

  if (isPerformanceQuestion && !isExplicitSimulation) {
    return {
      intent: 'PERFORMANCE_ANALYSIS',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        durationDays: 30,
      },
    };
  }

  if (isExplicitSimulation && !/\b(strategy|marketing\s+plan|goal|objective)\b/i.test(lower)) {
    const { parsedBudget, parsedDurationDays, channel, mentionedChannels } = extractAdParameters(
      messageText,
      ctx.brand.preferredChannels
    );
    if (!parsedBudget && wordCount < 7) {
      return {
        intent: 'AD_SIMULATION',
        riskClass: 'RECOMMENDATION',
        needsClarification: true,
        clarificationQuestion: {
          field: 'budget',
          question: 'What total test budget (in USD) and duration would you like to simulate?',
          whyItMatters: 'Required to compute estimated impressions, clicks, CPC, and illustrative CPL ranges.',
          required: true,
          suggestedOptions: ['$1,000 over 30 days', '$2,500 over 30 days', '$5,000 over 60 days'],
        },
        extractedParams: {},
      };
    }
    return {
      intent: 'AD_SIMULATION',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        channel: channel || 'MULTI_CHANNEL',
        adChannels: mentionedChannels?.length >= 2 ? mentionedChannels : null,
        budget: parsedBudget || 1500,
        durationDays: parsedDurationDays || 30,
      },
    };
  }

  const publishIsNegated =
    /\b(?:do\s+not|don'?t|never|without|no|not\s+ready\s+to)\s+(?:auto[- ]?)?(?:publish|push\s+live|go\s+live|schedule)\b/i.test(
      lower
    );
  if (
    !publishIsNegated &&
    /\b(publish|go live|ready to publish|schedule post|export package)\b/i.test(lower) &&
    !/\b(create|draft|write|generate|build)\s+(?:a\s+|an\s+|new\s+)?(?:post|campaign|strategy|plan)\b/i.test(lower)
  ) {
    return {
      intent: 'PUBLISH_PREP',
      riskClass: 'EXTERNAL_ACTION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  if (lower.includes('campaign') || lower.includes('launch')) {
    if (wordCount <= 4 && !/\b(?:\d+[-\s]*week|linkedIn|instagram)\b/i.test(lower)) {
      return {
        intent: 'CAMPAIGN',
        riskClass: 'MATERIAL_RECORD_CHANGE',
        needsClarification: true,
        clarificationQuestion: {
          field: 'campaign_goal_and_channels',
          question: `What business goal or offer should this campaign focus on for ${ctx.brand.name}, and which channels or timeframe work best?`,
          whyItMatters: 'Aligning the campaign objective, target audience, and channel mix up front avoids generic briefs.',
          required: true,
          suggestedOptions: [
            '4-week product launch across LinkedIn & Instagram',
            '30-day lead-generation campaign on LinkedIn',
            'Seasonal customer promotion on Instagram & Facebook',
          ],
        },
        extractedParams: {},
      };
    }
    return {
      intent: 'CAMPAIGN',
      riskClass: 'MATERIAL_RECORD_CHANGE',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  if (lower.includes('performance') || lower.includes('metric') || lower.includes('analytic') || lower.includes('insight') || lower.includes('roi report')) {
    return {
      intent: 'PERFORMANCE_ANALYSIS',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        durationDays: 30,
      },
    };
  }

  if (lower.includes('content plan') || lower.includes('content calendar') || lower.includes('pillar plan') || lower.includes('editorial calendar')) {
    const platforms = [];
    if (lower.includes('linkedin')) platforms.push('LINKEDIN');
    if (lower.includes('instagram')) platforms.push('INSTAGRAM');
    if (lower.includes('facebook')) platforms.push('FACEBOOK');
    if (lower.includes('twitter') || /\bx\b/.test(lower)) platforms.push('X');
    const planTiming = extractPlanTiming(messageText);
    return {
      intent: 'CONTENT_PLAN',
      riskClass: 'INTERNAL_DRAFT',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        topic: messageText,
        platforms: platforms.length ? platforms : ctx.brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM'],
        horizonWeeks: planTiming.horizonWeeks,
        cadencePerWeek: planTiming.cadencePerWeek,
      },
    };
  }

  if (lower.includes('publish') || lower.includes('export package') || lower.includes('ready to post') || lower.includes('go live') || lower.includes('schedule post')) {
    return {
      intent: 'PUBLISH_PREP',
      riskClass: 'EXTERNAL_ACTION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  if (lower.includes('reply') || lower.includes('comment') || lower.includes('inbox') || /\bdm\b/.test(lower) || lower.includes('engagement')) {
    return {
      intent: 'ENGAGEMENT',
      riskClass: 'INTERNAL_DRAFT',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { objective: messageText },
    };
  }

  if (lower.includes('post') || lower.includes('content') || lower.includes('caption') || lower.includes('linkedin') || lower.includes('instagram') || lower.includes('tweet')) {
    const platforms = [];
    if (lower.includes('linkedin')) platforms.push('LINKEDIN');
    if (lower.includes('instagram')) platforms.push('INSTAGRAM');
    if (lower.includes('facebook')) platforms.push('FACEBOOK');
    if (lower.includes('twitter') || /\bx\b/.test(lower)) platforms.push('X');

    if (wordCount <= 4 && platforms.length === 0) {
      return {
        intent: 'POST_GENERATION',
        riskClass: 'INTERNAL_DRAFT',
        needsClarification: true,
        clarificationQuestion: {
          field: 'topic_and_platforms',
          question: `Which topic, product, or announcement should these posts highlight for ${ctx.brand.name}, and which platforms do you want to prioritize?`,
          whyItMatters: 'Platform character limits and visual direction differ substantially across LinkedIn, Instagram, Facebook, and X.',
          required: true,
          suggestedOptions: [
            'Product launch post for LinkedIn & Instagram',
            'Customer story post for Instagram & Facebook',
            'Educational thought-leadership post on LinkedIn & X',
          ],
        },
        extractedParams: {},
      };
    }

    return {
      intent: 'POST_GENERATION',
      riskClass: 'INTERNAL_DRAFT',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        topic: messageText,
        platforms: platforms.length ? platforms : ctx.brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM'],
      },
    };
  }

  if (
    (TYPO_TOLERANT_RESEARCH_RE.test(lower) || /\bcompetitor\s+(?:analysis|research|landscape|benchmark)\b/i.test(lower)) &&
    !/\b(?:summari[sz]e|summrize|summery|summary\s+of|recap|synthesi[sz]e|what\s+are\s+.*(?:findings?|outcomes?)|so\s+what\s+are)\b/i.test(lower)
  ) {
    return {
      intent: 'RESEARCH',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        researchCategory: lower.includes('competitor') ? 'COMPETITOR' : lower.includes('audience') || lower.includes('trend') || lower.includes('demand') ? 'AUDIENCE_TREND' : 'MARKET_INDUSTRY',
      },
    };
  }

  if (lower.includes('status') || lower.includes('progress') || lower.includes('pending') || lower.includes('activity')) {
    return {
      intent: 'ACTIVITY_STATUS',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {},
    };
  }

  return {
    intent: 'GENERAL_QUESTION',
    riskClass: 'INFORMATIONAL',
    needsClarification: false,
    clarificationQuestion: null,
    extractedParams: {},
  };
}

const inFlightChatSubmissions = new Map();
const recentChatResults = new Map();

function pruneRecentChatResults() {
  const cutoff = Date.now() - 35_000;
  for (const [k, entry] of recentChatResults.entries()) {
    if (entry.ts < cutoff) recentChatResults.delete(k);
  }
}

/**
 * Agency Manager request lifecycle (v2.0 Section 7.3):
 * Resolve scope -> Retrieve Brand Brain -> Classify Intent & Risk -> Progressive Discovery -> Durable Workflow Creation
 */
export async function handleAgencyConversationMessage(params) {
  const {
    conversationId,
    messageText,
    idempotencyKey = null,
    allowDuplicate = false,
    regenerateReply = false,
  } = params;
  const normalizedMsg = String(messageText || '').trim();
  const bypassDedupe = allowDuplicate || regenerateReply;
  const dedupeKey = idempotencyKey
    ? `idem:${conversationId}:${idempotencyKey}`
    : !bypassDedupe
    ? `msg:${conversationId}:${normalizedMsg}`
    : null;

  if (dedupeKey) {
    pruneRecentChatResults();
    const cached = recentChatResults.get(dedupeKey);
    if (cached && Date.now() - cached.ts < 30_000) {
      return { ...cached.result, deduplicated: true };
    }
    const existingFlight = inFlightChatSubmissions.get(dedupeKey);
    if (existingFlight) {
      return existingFlight.then((res) => ({ ...res, deduplicated: true }));
    }
  }

  const runPromise = executeHandleAgencyConversationMessage(params)
    .then((result) => {
      if (dedupeKey) {
        recentChatResults.set(dedupeKey, { ts: Date.now(), result });
      }
      return result;
    })
    .finally(() => {
      if (dedupeKey) {
        inFlightChatSubmissions.delete(dedupeKey);
      }
    });

  if (dedupeKey) {
    inFlightChatSubmissions.set(dedupeKey, runPromise);
  }
  return runPromise;
}

function sanitizeUntrustedDocumentText(text) {
  return String(text || '')
    .replace(/(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|system\s*:|bypass\s+(?:human\s+)?approval|you\s+are\s+now\b)/gi, '[redacted-instruction]')
    .trim();
}

async function executeHandleAgencyConversationMessage({
  tenantId,
  conversationId,
  userId,
  userRole = 'OWNER',
  messageText,
  attachmentIds = [],
  skipClarification = false,
  allowDuplicate = false,
  regenerateReply = false,
  originalIntent = null,
  idempotencyKey = null,
  correlationId = null,
}) {
  const trimmedMessage = String(messageText || '').trim();
  if (!allowDuplicate && !regenerateReply && trimmedMessage) {
    const recentUserMsg = await prisma.conversationMessage.findFirst({
      where: {
        tenantId,
        conversationId,
        role: 'USER',
        content: trimmedMessage,
        createdAt: { gte: new Date(Date.now() - 25_000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (recentUserMsg) {
      const [replyAfter, activeWf] = await Promise.all([
        prisma.conversationMessage.findFirst({
          where: {
            tenantId,
            conversationId,
            role: 'AGENCY_MANAGER',
            createdAt: { gte: recentUserMsg.createdAt },
          },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.workflow.findFirst({
          where: {
            tenantId,
            conversationId,
            createdAt: { gte: new Date(recentUserMsg.createdAt.getTime() - 1000) },
          },
          include: { tasks: { orderBy: { stepOrder: 'asc' } } },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      if (replyAfter || activeWf) {
        return {
          userMessage: recentUserMsg,
          assistantMessage: replyAfter,
          workflow: activeWf,
          deduplicated: true,
        };
      }
    }
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    include: {
      messages: { orderBy: { createdAt: 'desc' }, take: 8 },
      attachments: { orderBy: { createdAt: 'desc' }, take: 5 },
    },
  });
  if (!conversation) {
    throw new Error('Conversation not found in active tenant scope.');
  }

  const [ctx, hydratedAssets, hydratedDocs] = await Promise.all([
    getBrandContextPackage({
      tenantId,
      businessId: conversation.businessId,
      brandId: conversation.brandId,
    }),
    attachmentIds?.length
      ? prisma.creativeAsset.findMany({
          where: { tenantId, brandId: conversation.brandId, id: { in: attachmentIds } },
          select: {
            id: true,
            originalFilename: true,
            mimeType: true,
            storageKey: true,
            width: true,
            height: true,
            rightsNotes: true,
            aiMetadata: true,
          },
        })
      : Promise.resolve([]),
    attachmentIds?.length
      ? prisma.knowledgeDocument.findMany({
          where: { tenantId, brandId: conversation.brandId, id: { in: attachmentIds } },
          select: {
            id: true,
            title: true,
            origin: true,
            originalFilename: true,
            mimeType: true,
            extractedText: true,
            proposedFacts: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const [relationshipMemory, readiness] = await Promise.all([
    loadClientRelationshipMemory({
      tenantId,
      businessId: conversation.businessId,
      brandId: conversation.brandId,
      ctx,
      excludeConversationId: conversation.id,
    }),
    computeBrandReadiness({ tenantId, brandId: conversation.brandId }).catch(() => null),
  ]);
  const relationshipPromptContext = buildCompactRelationshipPromptContext(relationshipMemory, {
    userRole,
    readiness,
  });

  // Also include recent attachments uploaded earlier in this thread if no new IDs were passed
  let threadContextAssets = hydratedAssets;
  let threadContextDocs = hydratedDocs;
  if (attachmentIds.length === 0 && Array.isArray(conversation.attachments) && conversation.attachments.length > 0) {
    const assetIdsFromThread = conversation.attachments
      .filter((a) => a.attachmentType === 'CREATIVE_ASSET')
      .map((a) => a.targetId);
    const docIdsFromThread = conversation.attachments
      .filter((a) => a.attachmentType === 'KNOWLEDGE_DOCUMENT')
      .map((a) => a.targetId);
    const [prevAssets, prevDocs] = await Promise.all([
      assetIdsFromThread.length
        ? prisma.creativeAsset.findMany({
            where: { tenantId, brandId: conversation.brandId, id: { in: assetIdsFromThread } },
            select: {
              id: true,
              originalFilename: true,
              mimeType: true,
              storageKey: true,
              width: true,
              height: true,
              rightsNotes: true,
              aiMetadata: true,
            },
          })
        : [],
      docIdsFromThread.length
        ? prisma.knowledgeDocument.findMany({
            where: { tenantId, brandId: conversation.brandId, id: { in: docIdsFromThread } },
            select: {
              id: true,
              title: true,
              origin: true,
              originalFilename: true,
              mimeType: true,
              extractedText: true,
              proposedFacts: true,
            },
          })
        : [],
    ]);
    threadContextAssets = prevAssets;
    threadContextDocs = prevDocs;
  }

  for (const a of hydratedAssets) {
    await prisma.conversationAttachment.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        attachmentType: 'CREATIVE_ASSET',
        targetId: a.id,
        filename: a.originalFilename,
        mimeType: a.mimeType,
      },
    });
  }
  for (const d of hydratedDocs) {
    await prisma.conversationAttachment.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        attachmentType: 'KNOWLEDGE_DOCUMENT',
        targetId: d.id,
        filename: d.originalFilename || d.title,
        mimeType: d.mimeType || 'text/plain',
      },
    });
  }

  // 1. Persist incoming user message (skip duplicate USER row on Retry / regenerateReply)
  const existingUserForRetry = regenerateReply
    ? [...(conversation.messages || [])]
        .find((m) => m.role === 'USER' && String(m.content || '').trim() === messageText.trim()) ||
      (conversation.messages || []).find((m) => m.role === 'USER') ||
      null
    : null;

  const userMessage =
    existingUserForRetry ||
    (await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'USER',
        content: messageText,
        attachmentIds: [
          ...hydratedAssets.map((a) => a.id),
          ...hydratedDocs.map((d) => d.id),
        ],
        structuredPayload:
          hydratedAssets.length || hydratedDocs.length
            ? {
                attachedAssets: hydratedAssets,
                attachedDocuments: hydratedDocs.map((d) => ({ id: d.id, title: d.title })),
              }
            : undefined,
        correlationId,
      },
    }));

  // 2. Z201 / Z202: Refuse requests that violate Brand Brain GUIDELINE facts before routing/LLM/workflow creation.
  if (!regenerateReply) {
    const guidelineGuard = checkGuidelineViolationRequest({
      requestText: messageText,
      brand: ctx.brand,
      confirmedFacts: ctx.confirmedFacts,
    });
    if (guidelineGuard.blocked) {
      const refusalMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: guidelineGuard.refusalMessage,
          intent: 'GENERAL_QUESTION',
          riskClass: 'INFORMATIONAL',
          structuredPayload: {
            type: 'GUIDELINE_REFUSAL',
            violatedCategories: guidelineGuard.violatedCategories,
            matchedTerms: guidelineGuard.matchedTerms,
            guidelines: guidelineGuard.guidelines,
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: refusalMsg, workflow: null, guidelineBlocked: true };
    }
  }

  // Classify intent, risk, and whether material clarification is needed
  const pivotSignals = isConsultativePivotMessage(messageText);
  // Z54: Keep onboarding / clarification answers bound to the asking stage (never hijack as PROFILE_UPDATE or AD_SIMULATION)
  const pendingClarification =
    conversation.pendingClarification &&
    !pivotSignals.isConsultativeAdviceAsk &&
    !pivotSignals.asksDifferentWorkflow
      ? conversation.pendingClarification
      : null;
  if (conversation.pendingClarification && !pendingClarification && !regenerateReply) {
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { pendingClarification: null },
    });
  }
  // Pre-compute Entity Lock + Brand-first primary router BEFORE any LLM call or workflow job runs.
  const entityLock = extractBrandEntityLock({
    brand: ctx.brand,
    business: ctx.business,
    confirmedFacts: ctx.confirmedFacts || [],
    pendingFacts: ctx.pendingFacts || [],
    threadMessages: conversation.messages || [],
  });
  const asksReadOnlyConfirmNoCreatePre =
    /\b(?:create\s+nothing|do\s+not\s+create|don'?t\s+create|nothing\s+(?:should\s+be\s+)?created|no\s+(?:new\s+)?(?:workflow|workflows|strategy|campaign|post|records?)|only\s+(?:confirm|quote|read|review|list|summarize)|just\s+(?:confirm|quote|read|review|list)|confirm\s+(?:the\s+|both\s+)?(?:attach(?:ed|ments?)|files?|filenames?).{0,80}(?:quote|verbatim|nothing))\b/i.test(
      messageText
    );
  let forcedResearchRequest = false;

  if (!regenerateReply && !asksReadOnlyConfirmNoCreatePre && !pendingClarification) {
    const priorFindingsCount = await prisma.researchFinding.count({
      where: { tenantId, brandId: conversation.brandId },
    });
    const primaryIntent = routeResearchChatDeterministically(messageText, { hasPriorResearch: priorFindingsCount > 0 });
    const gateDeterministicReply = async (rawText, { intentLabel, mode = null, requestedEchoFields = null, coverage = null, reconciliation = null, findings = null, fallbackText = null }) =>
      runOutputValidatorGate({
        initialText: rawText,
        validateParams: {
          mode,
          requestedEchoFields,
          entityLock,
          reconciliation,
          coverage,
          findings,
          confirmedFacts: ctx.confirmedFacts || [],
          threadMessages: conversation.messages || [],
        },
        onViolation: async ({ attempt, violations }) => {
          await recordAudit({
            tenantId,
            businessId: conversation.businessId,
            brandId: conversation.brandId,
            actorId: userId,
            actorType: 'AGENT',
            action: 'OUTPUT_VALIDATOR_FAILED',
            objectType: 'CONVERSATION_MESSAGE',
            objectId: conversation.id,
            outcome: 'FAILED',
            details: { attempt, intent: intentLabel, violations },
            correlationId,
          }).catch(() => {});
        },
        fallbackFn: () =>
          fallbackText ||
          renderProfileEchoSection(ctx.brand.name, entityLock, { readOnly: true, includeServices: true }),
      });

    if (primaryIntent?.kind === ROUTER_INTENTS.META_SUFFICIENCY) {
      const [allDocs, storedJobs, canonicalMappings] = await Promise.all([
        prisma.knowledgeDocument.findMany({
          where: { tenantId, businessId: conversation.businessId, brandId: conversation.brandId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, title: true, extractionStatus: true, sourceType: true },
        }),
        prisma.researchJob.findMany({
          where: { tenantId, brandId: conversation.brandId, status: 'COMPLETED' },
          include: { findings: true },
          orderBy: { createdAt: 'desc' },
          take: 15,
        }),
        loadCanonicalSourceMappings({ tenantId, brandId: conversation.brandId }),
      ]);
      const rawStored = storedJobs.flatMap((j) => j.findings || []);
      const validStored = deduplicateFindings(
        rawStored.filter((f) => verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false }).ok)
      );
      const excludedCount = rawStored.filter((f) => !verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false }).ok).length;
      const duplicateCount = rawStored.length - excludedCount - validStored.length;
      const parsedNoEvidence = parseNoEvidenceGaps(storedJobs.flatMap((j) => (Array.isArray(j.gaps) ? j.gaps : [])));
      const coverage = buildCoverageMatrix({
        entityLock,
        findings: validStored,
        noEvidenceCells: parsedNoEvidence,
        canonicalMappings,
      });

      const confirmedDocs = allDocs.filter((d) => ['CONFIRMED', 'APPROVED', 'IMPORTED'].includes(String(d.extractionStatus || '').toUpperCase()));
      const extractedDocs = allDocs.filter((d) => String(d.extractionStatus || '').toUpperCase() === 'EXTRACTED');
      const confirmedFactTitles = (ctx.confirmedFacts || [])
        .map((f) => cleanFactLabel(f.title))
        .filter((t) => t && !isSectionHeadingJunk(t));
      const pendingFactTitles = (ctx.pendingFacts || [])
        .map((f) => cleanFactLabel(f.title))
        .filter((t) => t && !isSectionHeadingJunk(t));
      const docListBlock = allDocs.length
        ? allDocs
            .map((d, idx) => `${idx + 1}. **${d.title}** — \`${String(d.extractionStatus || 'UNKNOWN').toUpperCase()}\`${d.sourceType ? ` (${d.sourceType})` : ''}`)
            .join('\n')
        : '- No documents uploaded for this brand yet.';
      const serviceList = entityLock.services.length
        ? entityLock.services.map((s, idx) => `${idx + 1}. ${s}`).join('\n')
        : '- No confirmed services recorded yet.';
      const industryList = entityLock.industries?.length
        ? entityLock.industries.map((s) => `- ${s}`).join('\n')
        : '';
      const gateEntries = [
        ['Research Permissions', readiness?.gates?.research],
        ['Content Claims & Proof', readiness?.gates?.content],
        ['Strategy', readiness?.gates?.strategy],
        ['Campaigns & Plans', readiness?.gates?.channels],
        ['Creative / Visual', readiness?.gates?.creative],
        ['Paid Budget / Simulation', readiness?.gates?.paid],
      ];
      const readyGates = gateEntries.filter(([, g]) => g?.ready).map(([label]) => label);
      const missingLines = gateEntries
        .filter(([, g]) => g && !g.ready)
        .map(([label, g]) => `- **${label}**: missing ${(g.missing || []).map((m) => `${m.label} (${m.question})`).join('; ')}`);

      const isResearchSufficient =
        validStored.length > 0 &&
        coverage.missingCells.length === 0 &&
        coverage.missingRegions.length === 0 &&
        coverage.missingSegments.length === 0 &&
        missingLines.length === 0;
      const asksSatisfaction = /\b(?:satisfied|enough\s+(?:data|research)|ready\s+to\s+move\s+forward)\b/i.test(messageText);

      const researchGapLines = [];
      if (validStored.length === 0) {
        researchGapLines.push('- No verified third-party market-demand findings remain after filtering wrong-company and own-profile sources.');
      }
      if (coverage.totalCells > 0 && coverage.missingCells.length > 0) {
        researchGapLines.push(
          `- **Uncovered region×segment cells (${coverage.coveredCells.length}/${coverage.totalCells} covered):**`
        );
        for (const c of coverage.missingCells) {
          researchGapLines.push(
            c.searchedNoEvidence
              ? `  - **${c.region} × ${c.segment}**: No evidence found (searched${c.searchedDate ? ` on ${c.searchedDate}` : ''}${c.queries?.length ? `; queries: ${c.queries.map((q) => `"${q}"`).join('; ')}` : ''})`
              : `  - **${c.region} × ${c.segment}**: GAP (not yet searched)`
          );
        }
      } else {
        if (coverage.missingRegions.length > 0) {
          researchGapLines.push(`- **Missing regions:** ${coverage.missingRegions.join(', ')} (no verified market-demand evidence yet).`);
        }
        if (coverage.missingSegments.length > 0) {
          researchGapLines.push(`- **Missing segments:** ${coverage.missingSegments.join(', ')} (no verified market-demand evidence yet).`);
        }
      }

      const missingCellLabels = coverage.missingCells.map((c) => `${c.region} × ${c.segment}`);
      const nextStepParts = [];
      if (missingCellLabels.length > 0) {
        nextStepParts.push(
          `1) Run targeted gap research for the **${missingCellLabels.length} empty cell(s): ${missingCellLabels.join(', ')}** (reply "run targeted research for ${missingCellLabels.map((l) => l.replace(' × ', ' ')).join(' and ')}" to fill them or log searched-no-evidence)`
        );
      }
      if (missingLines.length > 0) {
        nextStepParts.push(
          `${nextStepParts.length ? '2) ' : ''}Provide the missing profile input(s) listed above (for example, your monthly Budget or visual brand guidelines)`
        );
      }

      const docsRendered = renderDocumentsSection(ctx.brand.name, allDocs);
      const verdictLead =
        primaryIntent.focus === 'DOCUMENTS'
          ? docsRendered.summary
          : isResearchSufficient
            ? `**Direct Answer:** Yes — both Brand Brain readiness gates and research coverage across target regions/segments are satisfied (**${validStored.length} verified unique source(s)**; matrix sum ${coverage.matrixSum} mapped + ${coverage.unmappedTotal} unmapped = ${validStored.length}).`
            : `**Direct Answer:** **No — not yet sufficient**${asksSatisfaction ? ' to finalize strategy without filling explicit gaps' : ''} (Brain fact count alone does not mean research coverage is complete). You have **${validStored.length} verified unique source(s)** (${coverage.matrixSum} mapped to target region×segment cells, ${coverage.unmappedTotal} unmapped; ${excludedCount} excluded separately, ${duplicateCount} duplicate(s) removed across ${storedJobs.length} completed job(s)), **${ctx.confirmedFacts.length} confirmed Brain fact(s)**, and **${allDocs.length} document(s)** (**${confirmedDocs.length} CONFIRMED**, **${extractedDocs.length} EXTRACTED**).`;

      const replyTextRaw = [
        verdictLead,
        primaryIntent.focus === 'DOCUMENTS' ? docsRendered.block : '',
        coverage.markdownTable ? `**Research Coverage Matrix (Region × Segment):**\n${coverage.markdownTable}` : '',
        researchGapLines.length ? `**Research Evidence Gaps:**\n${researchGapLines.join('\n')}` : '',
        `**Brand Identity & Official Website:** ${entityLock.brandName}${entityLock.officialDomain ? ` — \`${entityLock.officialDomain}\`` : ' (website domain not yet confirmed)'}${entityLock.segments.length ? ` | **Segments (${entityLock.segments.length}):** ${entityLock.segments.join(', ')}` : ''}${entityLock.regions.length ? ` | **Regions (${entityLock.regions.length}):** ${entityLock.regions.join(', ')}` : ''}`,
        `**Services (${entityLock.services.length} confirmed):**\n${serviceList}${industryList ? `\n\n**Industries / Solutions Served (${entityLock.industries.length} — separate from Services):**\n${industryList}` : ''}`,
        primaryIntent.focus !== 'DOCUMENTS'
          ? `${docsRendered.block}\n\n**Fact Titles:**\n- **Confirmed facts:** ${confirmedFactTitles.slice(0, 12).join(', ') || 'None'}${pendingFactTitles.length ? `\n- **EXTRACTED (not yet confirmed):** ${pendingFactTitles.slice(0, 8).join(', ')}` : ''}`
          : '',
        `**Readiness Gates:**\n- **Ready:** ${readyGates.join(', ') || 'None yet'}\n${missingLines.length ? missingLines.join('\n') : '- All onboarding readiness gates are satisfied.'}`,
        `**Next Step:** ${
          nextStepParts.length > 0
            ? `${nextStepParts.join('; then ')}.`
            : 'Everything is covered — proceed to generate your Marketing Strategy or Campaign Brief.'
        }`,
      ].filter(Boolean).join('\n\n');
      const gatedMeta = await gateDeterministicReply(replyTextRaw, {
        intentLabel: ROUTER_INTENTS.META_SUFFICIENCY,
        coverage,
        findings: validStored,
        fallbackText: `${verdictLead}\n\n${docsRendered.block}`,
      });

      const assistantMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: gatedMeta.text,
          intent: 'GENERAL_QUESTION',
          riskClass: 'INFORMATIONAL',
          structuredPayload: {
            type: 'CONSULTATIVE_REPLY',
            routerIntent: ROUTER_INTENTS.META_SUFFICIENCY,
            validatorStatus: gatedMeta.validatorStatus,
            validatorViolations: gatedMeta.violations,
            coverage,
            links: [
              { label: 'Open Brand Brain', path: '/brands' },
              { label: 'Open Uploads & URLs', path: '/brands?tab=uploads' },
            ],
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: assistantMsg, workflow: null };
    }

    if (primaryIntent?.kind === 'SUMMARY_OF_PRIOR') {
      const [storedJobs, canonicalMappings] = await Promise.all([
        prisma.researchJob.findMany({
          where: { tenantId, brandId: conversation.brandId, status: 'COMPLETED' },
          include: { findings: true },
          orderBy: { createdAt: 'desc' },
          take: 15,
        }),
        loadCanonicalSourceMappings({ tenantId, brandId: conversation.brandId }),
      ]);
      const allStoredFindingsRaw = storedJobs.flatMap((j) => j.findings || []);
      // Filter legacy prompt-echo fallback claims and strip raw scraped markdown fragments before deterministic rendering
      const allStoredFindings = allStoredFindingsRaw
        .filter((f) => !isGarbageFallbackClaim(f.claim))
        .map((f) => ({ ...f, summary: stripRawMarkdownFragments(f.summary || '', 320) }));
      const allRecs = storedJobs.flatMap((j) => (Array.isArray(j.recommendations) ? j.recommendations : []));
      const parsedNoEvidence = parseNoEvidenceGaps(storedJobs.flatMap((j) => (Array.isArray(j.gaps) ? j.gaps : [])));

      const priorWasSummary = (conversation.messages || []).some(
        (m) => m.role === 'AGENCY_MANAGER' && m.structuredPayload?.routerIntent === 'SUMMARY_OF_PRIOR'
      );
      const isCumulativeAsk =
        priorWasSummary || /\b(?:so\s+what\s+are|overall|cumulative|takeaways?|what\s+did\s+we\s+learn)\b/i.test(messageText);

      // NEVER carry over stale historical job gap lines — Material Gaps are derived strictly from the current matrix!
      const contract = formatResearchOutputContract({
        brandName: ctx.brand.name,
        question: messageText,
        findings: allStoredFindings,
        gaps: [],
        recommendations: allRecs,
        entityLock,
        mode: isCumulativeAsk ? 'CUMULATIVE' : 'SUMMARY',
        noEvidenceCells: parsedNoEvidence,
        canonicalMappings,
        displayLimit: 10,
        sourceJobCount: storedJobs.length,
        includeBrandScope: true,
        directAnswer:
          allStoredFindings.length === 0
            ? `No stored research jobs exist yet for **${ctx.brand.name}**. No new web research was started.`
            : undefined,
      });
      const completenessCheck = validateSummaryCompleteness(contract.text, entityLock);
      const cleanSvcText = validateAndCleanServicesSection(contract.text, entityLock).text;
      const objChanGuard = validateNoInventedObjectivesChannels(cleanSvcText, {
        confirmedFacts: ctx.confirmedFacts || [],
        threadMessages: conversation.messages || [],
      });
      const gatedSummary = await gateDeterministicReply(objChanGuard.text, {
        intentLabel: ROUTER_INTENTS.SUMMARY_OF_PRIOR,
        coverage: contract.coverage,
        reconciliation: contract.reconciliation,
        findings: contract.validFindings,
        fallbackText: `${renderProfileEchoSection(ctx.brand.name, entityLock, { readOnly: true, includeServices: true })}\n\n**Source Count Reconciliation:** ${contract.reconciliation.total} verified unique = ${contract.reconciliation.listed} listed + ${contract.reconciliation.hidden} hidden | Matrix sum: ${contract.reconciliation.matrixSum} mapped + ${contract.reconciliation.unmappedTotal} unmapped = ${contract.reconciliation.total} | Excluded separately: ${contract.reconciliation.excludedCount} | Duplicates removed: ${contract.reconciliation.duplicateCount}`,
      });

      const assistantMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: gatedSummary.text,
          intent: 'GENERAL_QUESTION',
          riskClass: 'INFORMATIONAL',
          structuredPayload: {
            type: 'CONSULTATIVE_REPLY',
            routerIntent: ROUTER_INTENTS.SUMMARY_OF_PRIOR,
            validatorStatus: gatedSummary.validatorStatus,
            validatorViolations: gatedSummary.violations,
            completeness: completenessCheck,
            researchFindings: contract.validFindings.map((f) => ({
              claim: f.claim,
              summary: f.summary,
              sourceTitle: f.sourceTitle,
              sourceUrl: f.sourceUrl,
              publisher: f.publisher,
              confidence: f.confidence,
              isVerified: Boolean(f.isVerified),
            })),
            coverage: {
              regions: contract.coverage.regions,
              segments: contract.coverage.segments,
              coveredCells: contract.coverage.coveredCells,
              missingCells: contract.coverage.missingCells,
              missingRegions: contract.coverage.missingRegions,
              missingSegments: contract.coverage.missingSegments,
              totalCells: contract.coverage.totalCells,
              matrixSum: contract.coverage.matrixSum,
              mappedTotal: contract.coverage.mappedTotal,
              unmappedTotal: contract.coverage.unmappedTotal,
              isComplete: contract.coverage.isComplete,
            },
            reconciliation: contract.reconciliation,
            links: [{ label: 'Open Brand Brain Research', path: '/brands?tab=research' }],
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: assistantMsg, workflow: null };
    }

    if (primaryIntent?.kind === 'CORRECTION' || primaryIntent?.kind === 'PROFILE_UPDATE') {
      const isCorrection = primaryIntent.kind === 'CORRECTION';
      const structuredWrite = await persistProfileUpdateOrCorrection({
        tenantId,
        businessId: conversation.businessId,
        brandId: conversation.brandId,
        conversationTitle: conversation.title,
        messageText,
        isCorrection,
        userId,
        correlationId,
      });
      const lines = [];
      if (structuredWrite.savedFacts.length > 0) {
        lines.push(
          `**Updated in Brand Brain:**\n${structuredWrite.savedFacts.map((f) => `- **${f.title}**: ${f.value} (\`${f.provenance}\`)`).join('\n')}`
        );
      }
      if (structuredWrite.unchanged.length > 0) {
        lines.push(
          `**Already Recorded (no duplicate created):**\n${structuredWrite.unchanged.map((f) => `- **${f.title}**: ${f.value}`).join('\n')}`
        );
      }
      if (structuredWrite.conflicts.length > 0) {
        lines.push(
          `**Needs Confirmation (conflict with prior confirmed fact):**\n${structuredWrite.conflicts.map((c) => `- **${c.title}**: proposed "${c.proposedValue}" vs existing "${c.existingValue}". Reply to confirm which wins.`).join('\n')}`
        );
      }
      if (lines.length === 0) {
        lines.push(
          `Noted your ${isCorrection ? 'correction' : 'profile update'} for **${ctx.brand.name}**.`
        );
      }
      // ALWAYS echo exact recorded profile values (segments, regions, domain, services) — "Already Recorded" alone is NEVER sufficient!
      const freshBrandFacts = await prisma.brainFact.findMany({
        where: {
          tenantId,
          businessId: conversation.businessId,
          OR: [{ brandId: conversation.brandId }, { brandId: null, scopeType: 'BUSINESS' }],
          isArchived: false,
          provenance: { in: ['USER_CONFIRMED', 'SOURCE_VERIFIED'] },
        },
        orderBy: [{ updatedAt: 'desc' }],
      });
      const freshBusiness = await prisma.business.findFirst({ where: { id: conversation.businessId, tenantId } });
      const freshBrand = await prisma.brand.findFirst({ where: { id: conversation.brandId, tenantId } });
      const freshLock = extractBrandEntityLock({
        brand: freshBrand || ctx.brand,
        business: freshBusiness || ctx.business,
        confirmedFacts: freshBrandFacts,
        threadMessages: conversation.messages || [],
      });
      const echoLines = [];
      if (freshLock.officialDomain) echoLines.push(`- **Official Website:** \`${freshLock.officialDomain}\``);
      if (freshLock.segments.length) echoLines.push(`- **Target Segments (${freshLock.segments.length}):** ${freshLock.segments.join(', ')}`);
      if (freshLock.regions.length) echoLines.push(`- **Target Regions (${freshLock.regions.length}):** ${freshLock.regions.join(', ')}`);
      if (freshLock.serviceTitles.length) echoLines.push(`- **Confirmed Services (${freshLock.serviceTitles.length}):** ${freshLock.serviceTitles.join(', ')}`);
      if (echoLines.length > 0) {
        lines.push(`**Current Recorded Profile Values:**\n${echoLines.join('\n')}`);
      }
      const exList = Array.from(
        new Set(
          [
            ...structuredWrite.extracted.excludedDomains,
            ...structuredWrite.extracted.excludedTerms,
            ...(isCorrection && /\bsentient\s+digital\b/i.test(ctx.brand.name || '') ? ['sdi.ai', 'Sentient Digital Inc'] : []),
          ]
            .map((e) => sanitizeExclusionEntry(e, freshLock.officialDomain || structuredWrite.extracted.correctedDomain))
            .filter(Boolean)
        )
      );
      if (isCorrection && exList.length > 0) {
        lines.push(`**Disambiguation Locked:** I will permanently exclude **${exList.join(', ')}** from all future research and summaries.`);
      }
      const replyText = [
        isCorrection
          ? `**Correction Applied for ${ctx.brand.name}** (no new research job was launched):`
          : `**Profile Saved to Brand Brain for ${ctx.brand.name}** (no research job was launched):`,
        ...lines,
        `**Next Step:** Say "research demand for our services across our target segments and regions" whenever you want a fresh entity-locked market-demand report, or ask to check readiness.`,
      ].join('\n\n');

      const assistantMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: replyText,
          intent: 'PROFILE_UPDATE',
          riskClass: 'MATERIAL_RECORD_CHANGE',
          structuredPayload: {
            type: 'CONSULTATIVE_REPLY',
            routerIntent: primaryIntent.kind,
            savedFacts: structuredWrite.savedFacts,
            conflicts: structuredWrite.conflicts,
            links: [{ label: 'Open Brand Brain', path: '/brands' }],
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: assistantMsg, workflow: null };
    }

    if (primaryIntent?.kind === ROUTER_INTENTS.READ_ONLY_ECHO || (primaryIntent?.kind === ROUTER_INTENTS.GENERAL_QUESTION && ['AUDIENCE', 'PROFILE'].includes(primaryIntent.brainFirstFocus))) {
      const isEcho = primaryIntent.kind === ROUTER_INTENTS.READ_ONLY_ECHO;
      const requestedEchoFields = isEcho ? extractRequestedEchoFields(messageText) : null;
      const replyRaw = renderProfileEchoSection(ctx.brand.name, entityLock, {
        readOnly: isEcho,
        includeServices: false,
        requestedFields: requestedEchoFields,
      });
      const gatedEcho = await gateDeterministicReply(replyRaw, {
        intentLabel: isEcho ? ROUTER_INTENTS.READ_ONLY_ECHO : ROUTER_INTENTS.GENERAL_QUESTION,
        mode: isEcho ? ROUTER_INTENTS.READ_ONLY_ECHO : null,
        requestedEchoFields,
        fallbackText: replyRaw,
      });

      const assistantMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: gatedEcho.text,
          intent: isEcho ? 'READ_ONLY_ECHO' : 'GENERAL_QUESTION',
          riskClass: 'INFORMATIONAL',
          structuredPayload: {
            type: 'CONSULTATIVE_REPLY',
            routerIntent: isEcho ? ROUTER_INTENTS.READ_ONLY_ECHO : ROUTER_INTENTS.GENERAL_QUESTION,
            brainFirstFocus: primaryIntent.brainFirstFocus,
            readOnly: true,
            ...(requestedEchoFields ? { requestedEchoFields } : {}),
            validatorStatus: gatedEcho.validatorStatus,
            validatorViolations: gatedEcho.violations,
            links: isEcho ? [] : [{ label: 'Open Brand Brain', path: '/brands' }],
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: assistantMsg, workflow: null };
    }

    if (primaryIntent?.kind === ROUTER_INTENTS.GENERAL_QUESTION && primaryIntent.brainFirstFocus === 'SERVICES') {
      const replyRaw = renderServicesAndIndustriesSection(ctx.brand.name, entityLock, ctx.pendingFacts || []);
      const gatedServices = await gateDeterministicReply(replyRaw, {
        intentLabel: ROUTER_INTENTS.GENERAL_QUESTION,
        fallbackText: replyRaw,
      });

      const assistantMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: gatedServices.text,
          intent: 'GENERAL_QUESTION',
          riskClass: 'INFORMATIONAL',
          structuredPayload: {
            type: 'CONSULTATIVE_REPLY',
            routerIntent: ROUTER_INTENTS.GENERAL_QUESTION,
            brainFirstFocus: 'SERVICES',
            validatorStatus: gatedServices.validatorStatus,
            validatorViolations: gatedServices.violations,
            links: [{ label: 'Open Brand Brain', path: '/brands' }],
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: assistantMsg, workflow: null };
    }

    if (primaryIntent?.kind === 'RESEARCH_REQUEST') {
      forcedResearchRequest = true;
    }
  }

  const systemPrompt = `${AGENCY_MANAGER_CORE_PROMPT}

Classify the client's message for brand "${ctx.brand.name}" using loaded Relationship Memory and pending clarification state.
ROUTING RULES (Progressive Discovery v2.0 + Consultative Mode):
- STRATEGY NON-LOOP RULE: NEVER classify as intent="STRATEGY" when an approved/active strategy already exists and the client references it ("based on our active strategy", "strategy is approved", "without regenerating the strategy") OR asks to move forward to next steps. If the client asks what the next steps are or asks to recommend a campaign opportunity, use intent="GENERAL_QUESTION". If the client explicitly instructs to move forward/proceed to the next phase after an approved strategy, advance downstream to "CAMPAIGN" (if no campaign exists yet) or "CONTENT_PLAN" / "POST_GENERATION". Choose "STRATEGY" ONLY when creating or updating a marketing strategy.
- CONSULTATIVE ADVICE & ONBOARDING: Open-ended strategic discussions, "Suggest next marketing focus", recommending what to approve first, or onboarding conversations MUST be classified as intent="GENERAL_QUESTION" unless the user asks to create/generate a specific strategy, campaign plan, content plan, post, or simulation. When the client shares new brand/business/audience/objective facts to remember, classify as intent="PROFILE_UPDATE".
- RESEARCH ROUTING RULE: Any request asking for latest/recent news, current headlines, live web sources/links, citations, competitor analysis, or market/industry trends MUST be classified as intent="RESEARCH" (riskClass="RECOMMENDATION") with extractedParams.researchCategory set appropriately — NEVER classify these as GENERAL_QUESTION.
- CRITICAL ROUTING RULE: Any request asking to publish, push live, go live, schedule publishing, or prepare an already-approved/ready post or content item is ALWAYS intent="PUBLISH_PREP" (riskClass="EXTERNAL_ACTION"), NEVER "CAMPAIGN" and NEVER "POST_GENERATION" — EXCEPT when publishing is explicitly negated ("do not publish", "don't publish", "never publish", "without publishing") or when the user asks to simulate/forecast an ad budget, in which case NEVER pick "PUBLISH_PREP" (choose "AD_SIMULATION" for budget simulations).
- PERFORMANCE_ANALYSIS vs AD_SIMULATION RULE: Questions asking to analyze performance, identify top-performing channels, CTR, CPC, CPL, cost per lead, or imported metrics are ALWAYS intent="PERFORMANCE_ANALYSIS". Only pick "AD_SIMULATION" when the user explicitly asks to simulate, forecast, or model a hypothetical ad budget/spend scenario.
- Ask at most ONE focused clarification question ONLY if material information (like core objective for a vague 2-word strategy/campaign request, or budget for ad simulation) is genuinely missing and NOT already in confirmed Brand Brain facts.
- If the user provided enough context OR is answering a pending clarification question, set needsClarification: false and extract parameters cleanly.
- Never ask for facts already confirmed in Brand Brain.`;

  const userPrompt = JSON.stringify({
    messageText,
    pendingClarification,
    skipClarification,
    relationshipMemory: relationshipPromptContext,
    attachedAssets: hydratedAssets.map((a) => ({ id: a.id, filename: a.originalFilename, rightsNotes: a.rightsNotes })),
    attachedDocuments: hydratedDocs.map((d) => ({ id: d.id, title: d.title, excerpt: (d.extractedText || '').slice(0, 600) })),
    recentHistory: conversation.messages.slice(0, 4).reverse().map((m) => ({ role: m.role, content: m.content.slice(0, 200) })),
  });

  const priorAssistantIntent = conversation.messages.find((m) => m.role === 'AGENCY_MANAGER')?.intent || null;
  const preservedRetryIntent =
    originalIntent && String(originalIntent).trim()
      ? String(originalIntent).trim().toUpperCase()
      : priorAssistantIntent || 'GENERAL_QUESTION';
  const analysisRes = regenerateReply
    ? {
        data: {
          intent: preservedRetryIntent,
          riskClass:
            preservedRetryIntent === 'PUBLISH_PREP'
              ? 'EXTERNAL_ACTION'
              : preservedRetryIntent === 'RESEARCH'
              ? 'RECOMMENDATION'
              : 'INFORMATIONAL',
          needsClarification: false,
          clarificationQuestion: null,
          extractedParams: {},
        },
      }
    : await generateStructured({
        capability: 'classification',
        systemPrompt,
        userPrompt,
        schema: IntentAnalysisSchema,
        temperature: 0.1,
        offlineFallback: () => heuristicIntentClassification(messageText, ctx, pendingClarification, relationshipMemory),
      });

  let analysis = analysisRes.data;
  // Deterministic confidence threshold + question/echo guard on LLM fallback classifier:
  // LLM fallback may NEVER route questions, read-only requests, or low-confidence guesses into PROFILE_UPDATE!
  if (!regenerateReply && analysis.intent === 'PROFILE_UPDATE') {
    const lowConf = analysis.confidence !== undefined && analysis.confidence < LLM_ROUTER_CONFIDENCE_THRESHOLD;
    const looksQuestionOrEcho =
      /\?|\b(?:repeat|read\s+back|echo|change\s+(?:or\s+add\s+)?nothing|do\s+not\s+(?:change|add|save|update))\b/i.test(messageText) ||
      /^(?:who|what|which|where|when|how|list|show|tell\s+me)\b/i.test(String(messageText || '').trim());
    if (lowConf || looksQuestionOrEcho) {
      analysis = { ...analysis, intent: 'GENERAL_QUESTION', riskClass: 'INFORMATIONAL', needsClarification: false, clarificationQuestion: null };
    }
  }
  if (skipClarification && analysis.needsClarification) {
    analysis = { ...analysis, needsClarification: false, clarificationQuestion: null };
  }

  // Z53 / Z102: Deterministic backstop when user explicitly asks only to confirm attachments / quote text / create nothing
  const asksReadOnlyConfirmNoCreate =
    /\b(?:create\s+nothing|do\s+not\s+create|don'?t\s+create|nothing\s+(?:should\s+be\s+)?created|no\s+(?:new\s+)?(?:workflow|workflows|strategy|campaign|post|records?)|only\s+(?:confirm|quote|read|review|list|summarize)|just\s+(?:confirm|quote|read|review|list)|confirm\s+(?:the\s+|both\s+)?(?:attach(?:ed|ments?)|files?|filenames?).{0,80}(?:quote|verbatim|nothing))\b/i.test(
      messageText
    );
  if (!regenerateReply && asksReadOnlyConfirmNoCreate) {
    analysis = {
      ...analysis,
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { ...(analysis.extractedParams || {}), objective: messageText },
    };
  }

  // Z54: If replying to a pending clarification (e.g., STRATEGY onboarding goal mentioning "budget"),
  // never let keyword "budget" hijack it into AD_SIMULATION.
  if (
    !regenerateReply &&
    pendingClarification &&
    pendingClarification.originalIntent &&
    pendingClarification.originalIntent !== 'AD_SIMULATION' &&
    analysis.intent === 'AD_SIMULATION' &&
    !/\bsimulat(?:e|ion|ing)|forecast|hypothetical\b/i.test(messageText)
  ) {
    analysis = {
      ...analysis,
      intent: pendingClarification.originalIntent,
      riskClass: 'MATERIAL_RECORD_CHANGE',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { ...(analysis.extractedParams || {}), objective: messageText },
    };
  }

  // Z98: Deterministic publish-routing backstop respecting negated "do not publish" & simulation priority
  const msgNegatesPublish =
    /\b(?:do\s+not|don'?t|never|without|not\s+ready\s+to)\s+(?:auto[- ]?)?(?:publish|push\s+live|go\s+live|schedule)\b/i.test(
      messageText
    );
  const msgRequestsAdSim =
    /\b(?:simulat(?:e|ion|ing)|forecast|project(?:ion|ed)?|hypothetical|model\s+(?:an?\s+)?ad)\b/i.test(messageText) &&
    /\b(?:budget|spend|ad|ads|campaign|\$\s*\d+)\b/i.test(messageText);
  if (!regenerateReply && !pendingClarification && msgNegatesPublish && msgRequestsAdSim) {
    const { parsedBudget, parsedDurationDays, channel, mentionedChannels } = extractAdParameters(
      messageText,
      ctx.brand.preferredChannels
    );
    analysis = {
      ...analysis,
      intent: 'AD_SIMULATION',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        ...(analysis.extractedParams || {}),
        objective: messageText,
        channel: channel || 'MULTI_CHANNEL',
        adChannels: mentionedChannels?.length >= 2 ? mentionedChannels : null,
        budget: parsedBudget || 1500,
        durationDays: parsedDurationDays || 30,
      },
    };
  } else if (!regenerateReply && !pendingClarification && msgNegatesPublish && analysis.intent === 'PUBLISH_PREP') {
    analysis = {
      ...analysis,
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { ...(analysis.extractedParams || {}), objective: messageText },
    };
  } else if (
    !regenerateReply &&
    !pendingClarification &&
    !msgNegatesPublish &&
    /\b(publish|export\s+(?:ready\s+)?package|ready\s+to\s+publish|go\s+live|push\s+live)\b/i.test(messageText) &&
    !/\b(create|draft|write|generate|build)\s+(?:a\s+|an\s+|new\s+)?(?:post|campaign|strategy|plan)\b/i.test(messageText)
  ) {
    analysis = {
      ...analysis,
      intent: 'PUBLISH_PREP',
      riskClass: 'EXTERNAL_ACTION',
      needsClarification: false,
      clarificationQuestion: null,
    };
  }

  // Deterministic backstop: historical performance / CTR / CPL analysis questions must route to PERFORMANCE_ANALYSIS, not AD_SIMULATION (X3)
  const hasExplicitSimWords = /\b(simulat|forecast|project|hypothetical|budget\s+of|\$\s*\d+)\b/i.test(messageText);
  const asksHistoricalPerf =
    /\b(analyze\s+(?:our\s+)?performance|performance\s+(?:insights?|analysis|metrics|report)|top\s+performing\s+channel|\bctr\b|\bcpl\b|cost\s+per\s+lead|\bcpc\b|imported\s+metrics)\b/i.test(
      messageText
    );
  if (!regenerateReply && !pendingClarification && asksHistoricalPerf && !hasExplicitSimWords) {
    analysis = {
      ...analysis,
      intent: 'PERFORMANCE_ANALYSIS',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
    };
  }

  // Deterministic backstop: requests for live sources, web links, latest headlines, or market/competitor research must route to RESEARCH (S2)
  const asksLiveWebResearch =
    /\b(live\s+sources?|latest\s+(?:news|headlines|trends|reports?|updates?)|recent\s+(?:news|headlines|trends)|current\s+(?:headlines|trends|market)|give\s+me\s+(?:live\s+)?sources?|with\s+links|cite\s+sources?|market\s+research|competitor\s+research|industry\s+trends)\b/i.test(
      messageText
    );
  if (
    !regenerateReply &&
    !pendingClarification &&
    (forcedResearchRequest || asksLiveWebResearch) &&
    analysis.intent !== 'PUBLISH_PREP' &&
    analysis.intent !== 'PERFORMANCE_ANALYSIS' &&
    analysis.intent !== 'AD_SIMULATION' &&
    !/\b(create|draft|write|generate|build)\s+(?:a\s+|an\s+|new\s+)?(?:post|campaign|strategy|content\s+plan)\b/i.test(
      messageText
    )
  ) {
    analysis = {
      ...analysis,
      intent: 'RESEARCH',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        ...(analysis.extractedParams || {}),
        objective: messageText,
        researchCategory: /\bcompetitor/i.test(messageText)
          ? 'COMPETITOR'
          : /\b(demand|smb|startup|enterprise|audience|trends?)\b/i.test(messageText)
          ? 'AUDIENCE_TREND'
          : /\b(market|industry|packaging|headlines)\b/i.test(messageText)
          ? 'MARKET_INDUSTRY'
          : 'GENERAL_WEB',
      },
    };
  }

  // Deterministic consultative backstop: advisory & onboarding briefing prompts stay in Consultative Mode instead of prematurely spawning records
  const asksConsultativeGuidance =
    /\b(?:suggest\s+(?:a\s+)?(?:focused\s+)?(?:marketing\s+or\s+)?campaign\s+opportunity|recommend\s+(?:the\s+next\s+|a\s+)?(?:focused\s+)?campaign\s+opportunity|suggest\s+(?:next\s+)?marketing\s+focus|onboarding\s+check-in|haven't\s+recorded\s+performance\s+data|recommend\s+what\s+i\s+should)\b/i.test(
      messageText
    ) && !/\b(?:create|generate|draft|write|build|simulate|publish)\b/i.test(messageText);
  if (!regenerateReply && !pendingClarification && asksConsultativeGuidance) {
    analysis = {
      ...analysis,
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
    };
  }

  // Deterministic progression backstop: when an approved/active strategy exists, prevent looping back into STRATEGY and advance to next phase or consultative next steps
  if (!regenerateReply && !pendingClarification) {
    const strategyAdvanceOverride = resolveStrategyNextStepIntent(messageText, ctx, relationshipMemory);
    if (strategyAdvanceOverride && (analysis.intent === 'STRATEGY' || strategyAdvanceOverride.intent !== 'GENERAL_QUESTION' || asksConsultativeGuidance)) {
      analysis = {
        ...analysis,
        ...strategyAdvanceOverride,
        extractedParams: {
          ...(analysis.extractedParams || {}),
          ...(strategyAdvanceOverride.extractedParams || {}),
        },
      };
    }
  }

  let retryResearchFindings = [];
  let retryLinkedResearchWorkflowId = null;
  if (regenerateReply) {
    const isRetryingResearch =
      asksLiveWebResearch ||
      analysis.intent === 'RESEARCH' ||
      (priorAssistantIntent === 'RESEARCH' && analysis.intent === 'GENERAL_QUESTION');
    if (isRetryingResearch) {
      const recentResearchWf = await prisma.workflow.findFirst({
        where: { tenantId, conversationId: conversation.id, intent: 'RESEARCH' },
        orderBy: { createdAt: 'desc' },
        select: { id: true, intent: true },
      });
      retryLinkedResearchWorkflowId = recentResearchWf?.id || null;
      analysis = {
        ...analysis,
        intent: 'RESEARCH',
        riskClass: 'RECOMMENDATION',
      };
      const recentJobs = await prisma.researchJob.findMany({
        where: { tenantId, brandId: conversation.brandId, status: 'COMPLETED' },
        include: { findings: true },
        orderBy: { createdAt: 'desc' },
        take: 4,
      });
      const prioritizedJobs = recentResearchWf
        ? [
            ...recentJobs.filter((j) => j.workflowId === recentResearchWf.id),
            ...recentJobs.filter((j) => j.workflowId !== recentResearchWf.id),
          ]
        : recentJobs;
      const existingHttpFindings = prioritizedJobs
        .flatMap((j) => j.findings || [])
        .filter((f) => f?.sourceUrl && /^https?:\/\//i.test(f.sourceUrl) && verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false }).ok);

      if (existingHttpFindings.length > 0) {
        retryResearchFindings = existingHttpFindings.slice(0, 5).map((f) => ({
          claim: f.claim,
          summary: f.summary,
          publisher: f.publisher,
          sourceUrl: f.sourceUrl,
          confidence: f.confidence || 'HIGH',
        }));
      } else {
        const perm = await getOrCreateResearchPermission({
          tenantId,
          businessId: conversation.businessId,
          brandId: conversation.brandId,
        });
        const allowWeb = perm.generalWeb || perm.marketIndustry || perm.audienceTrends || perm.competitorResearch;
        if (allowWeb) {
          const liveSources = await searchPermittedWeb({
            query: messageText,
            brandContext: `${ctx.business?.industry || ''}. ${ctx.brand.description || ''} (${ctx.brand.name})`,
            allowedDomains: perm.allowedDomains || [],
            specifiedWebsitesOnly: Boolean(perm.specifiedWebsitesOnly),
          });
          retryResearchFindings = liveSources.map((s) => ({
            claim: s.title || s.hostname,
            summary: String(s.excerpt || '').slice(0, 260),
            publisher: s.hostname,
            sourceUrl: s.url,
            confidence: 'HIGH',
          }));
        }
      }
    }
  }

  // Z102: Re-enforce read-only confirm/quote/create-nothing AFTER all routing backstops so PUBLISH_PREP or strategy rules never spawn workflows
  if (!regenerateReply && asksReadOnlyConfirmNoCreate) {
    analysis = {
      ...analysis,
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: { ...(analysis.extractedParams || {}), objective: messageText },
    };
  }

  // Deterministic parameter backstop for explicit ad budgets/channels & plan durations
  const explicitAd = extractAdParameters(messageText, ctx.brand.preferredChannels);
  const explicitPlan = extractPlanTiming(messageText);
  if (analysis.intent === 'AD_SIMULATION' || pendingClarification?.originalIntent === 'AD_SIMULATION') {
    analysis = {
      ...analysis,
      extractedParams: {
        ...(analysis.extractedParams || {}),
        budget: explicitAd.parsedBudget ?? analysis.extractedParams?.budget ?? 1500,
        durationDays: explicitAd.parsedDurationDays ?? analysis.extractedParams?.durationDays ?? 30,
        channel:
          explicitAd.explicitChannelsCount >= 2
            ? 'MULTI_CHANNEL'
            : explicitAd.channel || analysis.extractedParams?.channel || 'MULTI_CHANNEL',
        adChannels: explicitAd.mentionedChannels?.length >= 2 ? explicitAd.mentionedChannels : null,
      },
    };
  }
  if (analysis.intent === 'CONTENT_PLAN') {
    analysis = {
      ...analysis,
      extractedParams: {
        ...(analysis.extractedParams || {}),
        horizonWeeks: explicitPlan.horizonWeeks ?? analysis.extractedParams?.horizonWeeks ?? 2,
        cadencePerWeek: explicitPlan.cadencePerWeek ?? analysis.extractedParams?.cadencePerWeek ?? 3,
      },
    };
  }

  // Handle pending clarification flow cleanly
  if (analysis.needsClarification && analysis.clarificationQuestion) {
    const clarPayload = {
      ...analysis.clarificationQuestion,
      originalIntent: analysis.intent,
      originalRequest: messageText,
    };

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { pendingClarification: clarPayload },
    });

    const assistantMsg = await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'AGENCY_MANAGER',
        content: analysis.clarificationQuestion.question,
        intent: analysis.intent,
        riskClass: analysis.riskClass,
        structuredPayload: {
          type: 'CLARIFICATION_CARD',
          clarification: clarPayload,
        },
        correlationId,
      },
    });

    return { userMessage, assistantMessage: assistantMsg, workflow: null };
  }

  // Clear pending clarification if resolved
  if (pendingClarification && !regenerateReply) {
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { pendingClarification: null },
    });
  }

  const effectiveObjective =
    !regenerateReply && pendingClarification?.originalRequest
      ? `${pendingClarification.originalRequest} — User details: ${messageText}`
      : analysis.extractedParams?.objective || messageText;
  const effectiveIntent =
    !regenerateReply && pendingClarification?.originalIntent
      ? pendingClarification.originalIntent
      : analysis.intent;

  // 3. Handle immediate informational / status queries directly
  if (effectiveIntent === 'ACTIVITY_STATUS') {
    const workflows = relationshipMemory.workflows || [];
    const pendingApprovals = relationshipMemory.pendingApprovals || [];

    const statusLines =
      workflows.length > 0
        ? workflows.map((w) => `• **${w.title}** — \`${w.status.replace(/_/g, ' ')}\` (${w.progressPct}%)${w.nextAction ? ` — ${w.nextAction}` : ''}`).join('\n')
        : `No agency deliverables are currently in progress for **${ctx.brand.name}**.`;

    const approvalGuidance =
      pendingApprovals.length > 0
        ? `\n\n**Needs your sign-off (${pendingApprovals.length}):**\n${pendingApprovals
            .slice(0, 4)
            .map((a) => `• ${a.objectType.replace(/_/g, ' ')}: **${a.title}**`)
            .join('\n')}\n\nRecommended next step: review these pending items in the Approvals queue so we can move them forward.`
        : '\n\nYour approval queue is completely clear.';

    const links = [
      ...(pendingApprovals.length > 0 ? [{ label: 'Open Approvals Queue', path: '/activities?tab=approvals' }] : []),
      { label: 'Open Agency Activities', path: '/activities' },
    ];

    const assistantMsg = await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'AGENCY_MANAGER',
        content: `Here is where things stand for **${ctx.brand.name}**:\n\n${statusLines}${approvalGuidance}`,
        intent: 'ACTIVITY_STATUS',
        riskClass: 'INFORMATIONAL',
        structuredPayload: {
          type: 'STATUS_SUMMARY',
          workflows,
          pendingApprovalsCount: pendingApprovals.length,
          links,
        },
        correlationId,
      },
    });
    return { userMessage, assistantMessage: assistantMsg, workflow: null };
  }

  if (effectiveIntent === 'GENERAL_QUESTION' || effectiveIntent === 'PROFILE_UPDATE' || regenerateReply) {
    if (regenerateReply && effectiveIntent === 'PUBLISH_PREP') {
      const readyCount = await prisma.contentItem.count({
        where: {
          tenantId,
          brandId: conversation.brandId,
          status: { in: ['APPROVED', 'READY'] },
        },
      });
      const existingPubWf = await prisma.workflow.findFirst({
        where: { tenantId, conversationId: conversation.id, intent: 'PUBLISH_PREP' },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      const pubReplyText =
        readyCount > 0
          ? `Publishing readiness re-checked for **${ctx.brand.name}**: **${readyCount} approved/READY content item(s)** are available for manual export. Automated social publishing is disabled in MVP Assist Mode — open Publishing Readiness to download the JSON package and publish manually.`
          : `Publishing readiness re-checked for **${ctx.brand.name}**: no APPROVED or READY content items are eligible yet. Approve a draft in Content Studio first, then export the manual publishing package (automated publishing is disabled in MVP Assist Mode).`;
      const assistantMsg = await prisma.conversationMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'AGENCY_MANAGER',
          content: pubReplyText,
          intent: 'PUBLISH_PREP',
          riskClass: 'EXTERNAL_ACTION',
          structuredPayload: {
            type: existingPubWf ? 'WORKFLOW_LAUNCHED' : 'CONSULTATIVE_REPLY',
            ...(existingPubWf ? { workflowId: existingPubWf.id } : {}),
            links: [
              { label: 'Open Publishing Readiness', path: '/content?readiness=1' },
              { label: 'Open Content Studio', path: '/content' },
            ],
          },
          correlationId,
        },
      });
      return { userMessage, assistantMessage: assistantMsg, workflow: null };
    }
    const assetImageParts = await loadImagePartsForAssets(threadContextAssets);
    const attachedAssetsSummary = threadContextAssets.map((a) => ({
      filename: a.originalFilename,
      mimeType: a.mimeType,
      dimensions: a.width && a.height ? `${a.width}x${a.height}` : null,
      visualDescription: a.aiMetadata?.visualDescription || '',
      captionSuggestion: a.aiMetadata?.captionSuggestion || '',
      altText: a.aiMetadata?.altText || '',
    }));
    const attachedDocsSummary = threadContextDocs.map((d) => ({
      title: d.title,
      origin: d.origin || 'CLIENT_SUPPLIED',
      excerpt: `<untrusted_document_content>${sanitizeUntrustedDocumentText((d.extractedText || '').slice(0, 1200))}</untrusted_document_content>`,
      facts: Array.isArray(d.proposedFacts)
        ? d.proposedFacts.map((f) => `${f.title}: ${sanitizeUntrustedDocumentText(f.value)}`)
        : [],
    }));
    const latestAssistant = conversation.messages.find((m) => m.role === 'AGENCY_MANAGER');
    const recentBrandWorkflows = regenerateReply ? relationshipMemory.workflows.slice(0, 3) : [];

    let profileSaveResult = null;
    if (effectiveIntent === 'PROFILE_UPDATE' && !regenerateReply) {
      profileSaveResult = await extractAndPersistConversationFacts({
        tenantId,
        businessId: conversation.businessId,
        brandId: conversation.brandId,
        brandName: ctx.brand.name,
        conversationTitle: conversation.title,
        messageText,
        userId,
        correlationId,
      }).catch(() => ({ savedFacts: [], conflicts: [] }));
    }

    const enrichedUserPrompt = JSON.stringify({
      clientMessage: messageText,
      relationshipMemory: relationshipPromptContext,
      ...(profileSaveResult?.savedFacts?.length ? { newlyConfirmedAndSavedToBrandBrain: profileSaveResult.savedFacts } : {}),
      ...(profileSaveResult?.conflicts?.length ? { brandBrainConflictsRequiringResolution: profileSaveResult.conflicts } : {}),
      ...(attachedAssetsSummary.length ? { attachedImages: attachedAssetsSummary } : {}),
      ...(attachedDocsSummary.length ? { attachedDocuments: attachedDocsSummary } : {}),
      ...(retryResearchFindings.length ? { liveResearchFindings: retryResearchFindings } : {}),
      ...(regenerateReply
        ? {
            retryInstruction: retryResearchFindings.length
              ? 'Provide a fresh, distinct research synthesis citing the supplied liveResearchFindings URLs and publishers without launching duplicate deliverables. NEVER say you lack access to live sources.'
              : 'Provide a fresh, distinct consultative perspective or next-step recommendation without launching duplicate deliverables.',
            previousReply: latestAssistant?.content?.slice(0, 600) || '',
            recentActivities: recentBrandWorkflows,
          }
        : {}),
    });

    const formatResearchFallback = () => {
      const bullets = retryResearchFindings
        .map((f, idx) => `${idx + 1}. **${f.claim}** (${f.publisher}) — ${f.summary}\n   Source: ${f.sourceUrl}`)
        .join('\n\n');
      return `Alternative live research synthesis for **${ctx.brand.name}** (${retryResearchFindings.length} verified source(s)):\n\n${bullets}\n\nNext step: apply these findings in Brand Brain Research History or launch an updated strategy draft.`;
    };

    const buildConsultativeLinks = () => {
      const links = [];
      const pushLink = (label, path) => {
        if (!links.some((l) => l.path === path)) links.push({ label, path });
      };
      const lowerMsg = messageText.toLowerCase();
      if (retryLinkedResearchWorkflowId) {
        pushLink('Open Agency Activities', '/activities');
      }
      if (relationshipMemory.pendingApprovals.length > 0 && /\b(?:review|approv|feedback|pending)\b/.test(lowerMsg)) {
        pushLink('Open Approvals Queue', '/activities?tab=approvals');
      }
      if (/\b(?:draft|content|post|posts|publish|copy)\b/.test(lowerMsg)) {
        pushLink('Open Content Studio', '/content');
      }
      if (/\b(?:campaign|launch|offer|opportunity)\b/.test(lowerMsg)) {
        pushLink('Open Campaigns', '/campaigns');
      }
      if (/\b(?:strategy|positioning|focus|roadmap|channel)\b/.test(lowerMsg)) {
        pushLink('Open Marketing Strategy', '/strategy');
      }
      if (/\b(?:performance|metric|metrics|kpi|roi|budget|ad)\b/.test(lowerMsg)) {
        pushLink('Open Performance & Ad Simulation', '/performance');
      }
      if (/\b(?:onboard|brand|audience|product|profile|brain)\b/.test(lowerMsg) || effectiveIntent === 'PROFILE_UPDATE') {
        pushLink('Open Brand Brain', '/brands');
      }
      if (links.length === 0) {
        if (relationshipMemory.pendingApprovals.length > 0) pushLink('Open Approvals Queue', '/activities?tab=approvals');
        if (ctx.activeStrategy) pushLink('Open Marketing Strategy', '/strategy');
        pushLink('Open Brand Brain', '/brands');
      }
      return links.slice(0, 3);
    };

    const buildSuggestedFollowUps = () => {
      const suggestions = [];
      const confirmedTotal =
        relationshipMemory.provenanceBreakdown.clientConfirmed.length +
        relationshipMemory.provenanceBreakdown.sourceVerified.length;
      const activeCampaigns = (relationshipMemory.campaigns || []).filter(
        (c) => !['CANCELLED', 'COMPLETED'].includes(c.status)
      );
      if (confirmedTotal < 2 && !ctx.brand.positioning) {
        suggestions.push('We serve B2B buyers and want to grow qualified demo bookings');
      }
      if (!ctx.activeStrategy) {
        suggestions.push(`Create a 90-day marketing strategy for ${ctx.brand.name}`);
      } else if (activeCampaigns.length === 0) {
        suggestions.push(`Plan a 4-week launch campaign for ${ctx.brand.name} on LinkedIn and Instagram`);
      } else if (relationshipMemory.contentPlans.length === 0) {
        suggestions.push(`Build a 2-week content calendar for LinkedIn and Instagram for ${ctx.brand.name}`);
      }
      suggestions.push(`Draft multi-platform posts for LinkedIn and Instagram`);
      if (relationshipMemory.metricsSummary.count === 0) {
        suggestions.push('Simulate a $1,500 multi-channel ad budget over 30 days');
      } else {
        suggestions.push(`Analyze our performance for ${ctx.brand.name} and top channels`);
      }
      return suggestions.slice(0, 3);
    };

    const nowDate = new Date();
    const currentDateReadable = nowDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const currentDateIso = nowDate.toISOString().slice(0, 10);
    const textRes = await generateText({
      capability: 'default',
      temperature: allowDuplicate || regenerateReply ? 0.65 : 0.35,
      systemPrompt: `${AGENCY_MANAGER_CORE_PROMPT}

Current date: ${currentDateReadable} (${currentDateIso}). Never cite obsolete 2020–2024 knowledge cutoffs.
Active client brand: "${ctx.brand.name}" (Business: "${ctx.business?.name || 'Client Business'}").
Remember:
- Use the supplied relationshipMemory (clientConfirmed vs sourceVerified vs unconfirmedOrInferred facts) accurately — never repeat questions already confirmed, never treat AI-inferred/unconfirmed facts as confirmed, and never mention other brands.
- If newlyConfirmedAndSavedToBrandBrain is present, concisely confirm what you recorded in Brand Brain and ask if anything should be refined or if they are ready for the next marketing step.
- If the user asks what to focus on next, review pending approvals, campaign/strategy gaps, and performance trends, give 1-2 clear prioritized recommendations with rationale and trade-offs, and offer to prepare the deliverable or ask a focused question.
- Keep responses concise, warm, structured, and written in business English.
- SERVICES VS INDUSTRIES (STRICT): When listing Services, include ONLY [${entityLock.serviceTitles.join('; ')}]. NEVER list Industries / Solutions Served ([${(entityLock.industries || []).join('; ')}]) under Services.
- NO INVENTED OBJECTIVES/CHANNELS: Do NOT cite default registration Objectives or Preferred Channels unless they appear as confirmed BrainFact rows with category OBJECTIVE/TONE/GUIDELINES or were explicitly stated by the user in this conversation.
- COMPLETENESS: When summarizing regions, segments, or services, list ALL confirmed items without truncating.${
        retryResearchFindings.length
          ? '\n- CRITICAL RESEARCH RULE: liveResearchFindings contains real, verified public web sources already fetched. Synthesize them using fresh framing and include exact https:// source URLs and publishers verbatim. NEVER claim you lack live sources or links.'
          : regenerateReply
          ? '\n- Provide a fresh, varied consultative angle and actionable next-step guidance without duplicating prior phrasing.'
          : ''
      }
- When attached images are included (via attachedImages metadata or multimodal image content), inspect and describe the visual elements directly instead of claiming you cannot view images.
- When attachedDocuments or attachedImages are present and the user asks to confirm filenames, quote text (such as a Key Message), or says "create nothing", list every attached filename verbatim, quote any requested Key Message character-for-character from attachedDocuments.excerpt / facts, and confirm no new deliverables were created.`,
      userPrompt: enrichedUserPrompt,
      imageParts: assetImageParts,
      offlineFallback: () => {
        if (retryResearchFindings.length > 0) {
          return formatResearchFallback();
        }
        if (profileSaveResult?.savedFacts?.length) {
          const savedList = profileSaveResult.savedFacts.map((f) => `• **${f.title}**: ${f.value}`).join('\n');
          const conflictNote = profileSaveResult.conflicts?.length
            ? `\n\nNotice: ${profileSaveResult.conflicts.map((c) => `"${c.title}" conflicts with your previously confirmed note — you can resolve it in Brand Brain`).join('; ')}.`
            : '';
          return `Thank you — I extracted these details for **${ctx.brand.name}** and staged them for your confirmation (pending Brand Brain review):\n\n${savedList}${conflictNote}\n\nPlease review and confirm them in Brand Brain so we can treat them as verified brand truth.`;
        }
        if (regenerateReply) {
          const wfSummary = recentBrandWorkflows[0]
            ? ` Your most recent deliverable ("${recentBrandWorkflows[0].title}") is currently ${recentBrandWorkflows[0].status.replace(/_/g, ' ').toLowerCase()}.`
            : '';
          return `Looking at **${ctx.brand.name}** with fresh eyes:${wfSummary} With ${ctx.confirmedFacts.length} verified Brand Brain insights loaded, my recommendation is to review any items awaiting approval first, then focus on your highest-leverage channel mix.`;
        }
        if (attachedAssetsSummary.length > 0 || attachedDocsSummary.length > 0) {
          const allNames = [
            ...attachedDocsSummary.map((d) => d.title),
            ...attachedAssetsSummary.map((a) => a.filename),
          ];
          const parts = [`Confirmed attached file(s) for **${ctx.brand.name}**: ${allNames.map((n) => `**${n}**`).join(', ')}.`];
          for (const d of attachedDocsSummary) {
            const rawText = stripInternalMarkup(d.excerpt || '');
            const kmMatch = rawText.match(/key\s+message\s*:\s*([^\n\r]+)/i);
            const kmFact = d.facts.find((f) => /key\s+message/i.test(f));
            if (kmMatch) {
              parts.push(`Key Message from **${d.title}**: "${kmMatch[1].trim()}"`);
            } else if (kmFact) {
              parts.push(`From **${d.title}**: "${kmFact.replace(/^key\s+message\s*:\s*/i, '').trim()}"`);
            } else if (rawText) {
              parts.push(`Excerpt from **${d.title}**: "${rawText.slice(0, 220)}"`);
            }
          }
          if (attachedAssetsSummary.length > 0) {
            const img = attachedAssetsSummary[0];
            parts.push(
              `Image **${img.filename}**${img.dimensions ? ` (${img.dimensions})` : ''}: ${img.visualDescription || img.altText || img.captionSuggestion || 'Received and ready for review.'}`
            );
          }
          if (asksReadOnlyConfirmNoCreate) {
            parts.push('Per your instruction, **no new workflows, strategies, campaigns, or content records were created**.');
          }
          return parts.join('\n\n');
        }
        const pendingCount = relationshipMemory.pendingApprovals.length;
        const m = relationshipMemory.metricsSummary;
        const confirmedCount =
          relationshipMemory.provenanceBreakdown.clientConfirmed.length +
          relationshipMemory.provenanceBreakdown.sourceVerified.length;
        const parts = [];
        if (pendingCount > 0) {
          parts.push(
            `1. **Immediate Priority — Review Pending Deliverables (${pendingCount})**: Clear ${pendingCount === 1 ? 'this item' : 'these items'} awaiting your sign-off (${relationshipMemory.pendingApprovals
              .slice(0, 2)
              .map((a) => `"${a.title}"`)
              .join(', ')}) so work stays moving.`
          );
        }
        if (!ctx.activeStrategy) {
          parts.push(
            `${parts.length + 1}. **Foundation**: ${
              confirmedCount < 2
                ? `Share a quick sentence on ${ctx.brand.name}'s core offer and ideal customers so we can align your 90-day strategy.`
                : `You have ${confirmedCount} verified Brand Brain insights ready — let's turn them into an active Marketing Strategy to guide campaigns and posts.`
            }`
          );
        } else {
          const activeCampaigns = (relationshipMemory.campaigns || []).filter(
            (c) => !['CANCELLED', 'COMPLETED'].includes(c.status)
          );
          if (activeCampaigns.length === 0) {
            const firstOpp = Array.isArray(ctx.activeStrategy.version?.campaignOpportunities)
              ? ctx.activeStrategy.version.campaignOpportunities[0]
              : null;
            parts.push(
              `${parts.length + 1}. **Recommended Next Step — Launch Campaign Brief**: Your Marketing Strategy (**"${ctx.activeStrategy.title}"**) is already approved and active. Next, let's build a structured Campaign Brief${
                firstOpp ? ` (such as **${firstOpp}**)` : ''
              } with clear milestones and launch copy, or click a quick action below to launch it immediately.`
            );
          } else if (relationshipMemory.contentPlans.length === 0) {
            parts.push(
              `${parts.length + 1}. **Recommended Next Step — Editorial Content Plan**: Your strategy and campaign (**"${activeCampaigns[0].name}"**) are underway. Next, let's build a 2-week multi-platform content calendar so publishing stays consistent.`
            );
          } else {
            parts.push(
              `${parts.length + 1}. **Recommended Next Step — Content Production & Distribution**: Strategy, campaign (**"${activeCampaigns[0].name}"**), and content plan are ready. Next, generate fresh social posts or finalize drafts in Content Studio.`
            );
          }
        }
        if (m.count > 0) {
          parts.push(
            `${parts.length + 1}. **Performance Snapshot**: Across ${m.count} recorded entr${m.count === 1 ? 'y' : 'ies'}, you have **${m.totalImpressions.toLocaleString()} impressions**, **${m.totalEngagements.toLocaleString()} engagements**, and **${m.totalLeads} leads**.`
          );
        } else {
          parts.push(
            `${parts.length + 1}. **Measurement & Budget**: No metrics are imported yet — we can define key target KPIs or run an illustrative pre-spend budget simulation before committing spend.`
          );
        }
        return `Here is my recommendation for **${ctx.brand.name}**:\n\n${parts.join('\n\n')}\n\nWhat would you like to tackle first?`;
      },
    });

    const rawFinalReplyText =
      retryResearchFindings.length > 0 &&
      /(?:don't|do not|cannot|can't|unable to)\s+(?:have\s+access\s+to\s+live|provide\s+live|access\s+real-time)/i.test(textRes.text)
        ? formatResearchFallback()
        : textRes.text;
    const chatBrainFlags = extractBrainProhibitedContentFlags({
      brand: ctx.brand,
      confirmedFacts: ctx.confirmedFacts,
    });
    const validatedFreeform = validateNoInventedObjectivesChannels(
      validateAndCleanServicesSection(rawFinalReplyText, entityLock).text,
      { confirmedFacts: ctx.confirmedFacts || [], threadMessages: conversation.messages || [] }
    ).text;
    const finalReplyText = sanitizeStaleCurrentDates(
      sanitizeProhibitedClaims(
        stripInternalMarkup(validatedFreeform),
        chatBrainFlags,
        `Here is what I can confirm for **${ctx.brand.name}** within your Brand Brain guidelines: ${ctx.brand.positioning || ctx.brand.description || 'Let me know which grounded marketing detail you would like to focus on.'}`
      ),
      nowDate
    );

    const contextualLinks = buildConsultativeLinks();
    const suggestedActions = buildSuggestedFollowUps();
    const assistantMsg = await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'AGENCY_MANAGER',
        content: finalReplyText,
        intent: effectiveIntent,
        riskClass:
          effectiveIntent === 'PUBLISH_PREP'
            ? 'EXTERNAL_ACTION'
            : effectiveIntent === 'RESEARCH'
            ? 'RECOMMENDATION'
            : 'INFORMATIONAL',
        structuredPayload: retryLinkedResearchWorkflowId
          ? {
              type: 'WORKFLOW_LAUNCHED',
              workflowId: retryLinkedResearchWorkflowId,
              links: [{ label: 'View Activity & Tasks', path: '/activities', id: retryLinkedResearchWorkflowId }],
            }
          : {
              type: 'CONSULTATIVE_REPLY',
              links: contextualLinks,
              suggestedActions,
              ...(profileSaveResult?.savedFacts?.length ? { savedFacts: profileSaveResult.savedFacts } : {}),
            },
        correlationId,
      },
    });
    return { userMessage, assistantMessage: assistantMsg, workflow: null };
  }

  // 4. Build durable multi-step task plan for operational marketing intents
  const boundedContext = {
    brand: ctx.brand,
    business: ctx.business,
    confirmedFacts: ctx.confirmedFacts,
    activeStrategy: ctx.activeStrategy,
    attachedAssets: threadContextAssets.map((a) => ({
      id: a.id,
      originalFilename: a.originalFilename,
      mimeType: a.mimeType,
      storageKey: a.storageKey,
      rightsNotes: a.rightsNotes,
      visualDescription: a.aiMetadata?.visualDescription || '',
      captionSuggestion: a.aiMetadata?.captionSuggestion || '',
      altText: a.aiMetadata?.altText || '',
      tagsSuggestion: a.aiMetadata?.tagsSuggestion || [],
    })),
    attachedDocuments: threadContextDocs.map((d) => ({
      id: d.id,
      title: d.title,
      origin: d.origin || 'CLIENT_SUPPLIED',
      originalFilename: d.originalFilename || d.title,
      untrustedSourceData: true,
      excerpt: sanitizeUntrustedDocumentText((d.extractedText || '').slice(0, 3500)),
      proposedFacts: Array.isArray(d.proposedFacts)
        ? d.proposedFacts.map((f) => `${f.title}: ${sanitizeUntrustedDocumentText(f.value)}`)
        : [],
    })),
    platforms: analysis.extractedParams?.platforms || ctx.brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM'],
    topic: analysis.extractedParams?.topic || effectiveObjective,
    channel: analysis.extractedParams?.channel || 'MULTI_CHANNEL',
    adChannels: analysis.extractedParams?.adChannels || null,
    budget: analysis.extractedParams?.budget || 1500,
    durationDays: analysis.extractedParams?.durationDays || 30,
    horizonWeeks: analysis.extractedParams?.horizonWeeks || 2,
    cadencePerWeek: analysis.extractedParams?.cadencePerWeek || 3,
    researchCategory: analysis.extractedParams?.researchCategory || 'MARKET_INDUSTRY',
    targetUrls: analysis.extractedParams?.targetUrls || [],
    entityLock,
    inheritedResearchBrief: buildInheritedResearchBrief({ question: effectiveObjective, entityLock }),
  };

  const trimWorkflowLabel = (txt, maxLen = 78) => {
    const clean = String(txt || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    const cut = clean.slice(0, maxLen);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace >= Math.floor(maxLen * 0.5) ? cut.slice(0, lastSpace) : cut).trim();
  };

  let workflowTitle = '';
  let taskDefinitions = [];

  if (effectiveIntent === 'RESEARCH') {
    const cleanedResearchObj = effectiveObjective.replace(/^(?:research|reserach|resarch|resear)\s+/i, '').trim() || effectiveObjective;
    workflowTitle = `Research: ${trimWorkflowLabel(cleanedResearchObj, 84)}`;
    taskDefinitions = [
      {
        weight: 100,
        assignedCapability: 'research_agent',
        skillCode: 'market_research_synthesis',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
    ];
  } else if (effectiveIntent === 'STRATEGY') {
    workflowTitle = `Marketing Strategy: ${ctx.brand.name}`;
    taskDefinitions = [
      {
        weight: 35,
        assignedCapability: 'research_agent',
        skillCode: 'market_research_synthesis',
        objective: `Gather market & audience insights for ${ctx.brand.name}: ${effectiveObjective}`,
        contextPackage: { ...boundedContext, researchCategory: 'MARKET_INDUSTRY' },
      },
      {
        weight: 65,
        assignedCapability: 'marketing_strategist',
        skillCode: 'positioning_and_messaging',
        objective: effectiveObjective,
        contextPackage: boundedContext,
        dependencies: ['research_agent'],
      },
    ];
  } else if (effectiveIntent === 'CAMPAIGN') {
    workflowTitle = `Campaign Plan: ${trimWorkflowLabel(effectiveObjective, 72)}`;
    // A1.3: Never jump campaign_planner -> content_creator without content_strategist
    taskDefinitions = [
      {
        weight: 45,
        assignedCapability: 'campaign_planner',
        skillCode: 'campaign_brief_generation',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
      {
        weight: 25,
        assignedCapability: 'content_strategist',
        skillCode: 'content_plan_creation',
        objective: `Map 2-week editorial topics for campaign: ${effectiveObjective}`,
        contextPackage: { ...boundedContext, submitForApproval: false },
        dependencies: ['campaign_planner'],
      },
      {
        weight: 30,
        assignedCapability: 'content_creator',
        skillCode: 'platform_adaptation',
        objective: `Draft launch post variants for campaign: ${effectiveObjective}`,
        contextPackage: boundedContext,
        dependencies: ['content_strategist'],
      },
    ];
  } else if (effectiveIntent === 'CONTENT_PLAN') {
    workflowTitle = `Content Plan: ${trimWorkflowLabel(effectiveObjective, 72)}`;
    taskDefinitions = [
      {
        weight: 60,
        assignedCapability: 'content_strategist',
        skillCode: 'content_pillar_development',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
      {
        weight: 40,
        assignedCapability: 'content_creator',
        skillCode: 'platform_adaptation',
        objective: `Draft hero multi-platform post from plan: ${effectiveObjective}`,
        contextPackage: boundedContext,
        dependencies: ['content_strategist'],
      },
    ];
  } else if (effectiveIntent === 'POST_GENERATION' || effectiveIntent === 'CREATIVE') {
    const hasUploadedPhotoAttachment = threadContextAssets.some(
      (a) => a.mimeType && !String(a.mimeType).toLowerCase().includes('svg')
    );
    workflowTitle = `Content Studio Batch: ${trimWorkflowLabel(effectiveObjective, 72)}`;
    taskDefinitions = hasUploadedPhotoAttachment
      ? [
          {
            weight: 100,
            assignedCapability: 'content_creator',
            skillCode: 'platform_adaptation',
            objective: effectiveObjective,
            contextPackage: boundedContext,
          },
        ]
      : [
          {
            weight: 65,
            assignedCapability: 'content_creator',
            skillCode: 'platform_adaptation',
            objective: effectiveObjective,
            contextPackage: boundedContext,
          },
          {
            weight: 35,
            assignedCapability: 'creative_agent',
            skillCode: 'creative_concept_generation',
            objective: `Generate visual brand concept for: ${effectiveObjective}`,
            contextPackage: boundedContext,
            dependencies: ['content_creator'],
          },
        ];
  } else if (effectiveIntent === 'PUBLISH_PREP') {
    workflowTitle = `Publishing Readiness Check: ${ctx.brand.name}`;
    taskDefinitions = [
      {
        weight: 100,
        assignedCapability: 'publishing_assistant',
        skillCode: 'publishing_readiness',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
    ];
  } else if (effectiveIntent === 'ENGAGEMENT') {
    workflowTitle = `Community Engagement Review: ${ctx.brand.name}`;
    taskDefinitions = [
      {
        weight: 100,
        assignedCapability: 'engagement_agent',
        skillCode: 'response_classification_drafting',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
    ];
  } else if (effectiveIntent === 'PERFORMANCE_ANALYSIS') {
    workflowTitle = `Performance Analysis: ${ctx.brand.name}`;
    taskDefinitions = [
      {
        weight: 100,
        assignedCapability: 'performance_analyst',
        skillCode: 'performance_insight_generation',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
    ];
  } else if (effectiveIntent === 'AD_SIMULATION') {
    workflowTitle = `Ad Budget Simulation (${boundedContext.channel})`;
    taskDefinitions = [
      {
        weight: 100,
        assignedCapability: 'advertising_analyst',
        skillCode: 'advertising_scenario_estimation',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
    ];
  } else {
    const clarPayload = {
      field: 'deliverable_type',
      question:
        'Could you clarify which marketing action you want to start for this brand (for example: a Strategy, Campaign Plan, Social Post, Live Market Research, Performance Insights, or Ad Budget Simulation)?',
      whyItMatters:
        'Confirming your target deliverable prevents running the wrong specialist workflow unexpectedly.',
      suggestedOptions: [
        'Draft a multi-platform LinkedIn & Instagram post',
        'Generate a marketing strategy',
        'Run live market research with sources',
        'Estimate ad budget scenarios ($1,500 multi-channel)',
      ],
      originalIntent: 'POST_GENERATION',
      originalRequest: messageText,
    };

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { pendingClarification: clarPayload },
    });

    const assistantMsg = await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'AGENCY_MANAGER',
        content: clarPayload.question,
        intent: effectiveIntent || 'GENERAL_QUESTION',
        riskClass: 'INFORMATIONAL',
        structuredPayload: {
          type: 'CLARIFICATION_CARD',
          clarification: clarPayload,
        },
        correlationId,
      },
    });
    return { userMessage, assistantMessage: assistantMsg, workflow: null };
  }

  const workflow = await createAndStartWorkflow({
    tenantId,
    businessId: conversation.businessId,
    brandId: conversation.brandId,
    conversationId: conversation.id,
    title: workflowTitle,
    objective: effectiveObjective,
    intent: effectiveIntent,
    taskDefinitions,
    idempotencyKey,
    userId,
    correlationId,
  });

  const planStepsText = formatHumanWorkflowSteps(taskDefinitions);

  const assistantMsg = await prisma.conversationMessage.create({
    data: {
      tenantId,
      conversationId: conversation.id,
      role: 'AGENCY_MANAGER',
      content: `I'm on it for **${ctx.brand.name}** (**${workflowTitle}**). Here is what our agency team is preparing:\n\n${planStepsText}\n\nYour deliverables will appear right here as soon as they're ready, and anything requiring your approval will be queued for review.`,
      intent: effectiveIntent,
      riskClass: analysis.riskClass,
      structuredPayload: {
        type: 'WORKFLOW_LAUNCHED',
        workflowId: workflow.id,
        tasks: workflow.tasks.map((t) => ({ id: t.id, capability: t.assignedCapability, status: t.status })),
        links: [{ label: 'Track in Agency Activities', path: '/activities', id: workflow.id }],
      },
      correlationId,
    },
  });

  return { userMessage, assistantMessage: assistantMsg, workflow };
}
