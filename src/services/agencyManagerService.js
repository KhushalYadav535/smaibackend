import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured, generateText } from './llmGateway.js';
import { getBrandContextPackage } from './brainService.js';
import { loadImagePartsForAssets } from './assetService.js';
import { createAndStartWorkflow } from './workflowEngine.js';
import { getOrCreateResearchPermission, searchPermittedWeb } from './researchService.js';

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

function heuristicIntentClassification(messageText, ctx, pendingClarification) {
  const lower = messageText.toLowerCase();

  // If answering a pending clarification question, preserve original intent and merge answer!
  if (pendingClarification) {
    const platforms = [];
    if (lower.includes('linkedin')) platforms.push('LINKEDIN');
    if (lower.includes('instagram') || lower.includes('ig')) platforms.push('INSTAGRAM');
    if (lower.includes('facebook') || lower.includes('fb')) platforms.push('FACEBOOK');
    if (lower.includes('twitter') || /\bx\b/.test(lower)) platforms.push('X');

    const { parsedBudget, parsedDurationDays, channel, mentionedChannels } = extractAdParameters(
      messageText,
      ctx.brand.preferredChannels
    );
    return {
      intent: pendingClarification.originalIntent || 'STRATEGY',
      riskClass: 'MATERIAL_RECORD_CHANGE',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        topic: messageText,
        platforms: platforms.length ? platforms : ctx.brand.preferredChannels || ['LINKEDIN', 'INSTAGRAM'],
        channel: channel || 'MULTI_CHANNEL',
        adChannels: mentionedChannels?.length >= 2 ? mentionedChannels : null,
        budget: parsedBudget || 1500,
        durationDays: parsedDurationDays || 30,
      },
    };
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

  const isExplicitSimulation = /\b(simulat|forecast|project|hypothetical|what\s+if|ad\s+spend|ad\s+budget|budget\s+of|\$\s*\d+)\b/i.test(lower);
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

  if (
    (lower.includes('ad') || isExplicitSimulation) &&
    (lower.includes('budget') || lower.includes('simulat') || lower.includes('spend') || /\$\s*\d+/.test(lower))
  ) {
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

  if (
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

    if (wordCount <= 3 && platforms.length === 0) {
      return {
        intent: 'POST_GENERATION',
        riskClass: 'INTERNAL_DRAFT',
        needsClarification: true,
        clarificationQuestion: {
          field: 'topic_and_platforms',
          question: 'Which topic or offer should this post highlight, and which platforms should we adapt it for?',
          whyItMatters: 'Platform character limits and visual direction differ substantially across LinkedIn, Instagram, Facebook, and X.',
          required: true,
          suggestedOptions: ['Product launch on LinkedIn & X', 'Customer story on Instagram & Facebook', 'Educational tip across LinkedIn & Instagram'],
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

  if (lower.includes('competitor') || lower.includes('research') || lower.includes('market')) {
    return {
      intent: 'RESEARCH',
      riskClass: 'RECOMMENDATION',
      needsClarification: false,
      clarificationQuestion: null,
      extractedParams: {
        objective: messageText,
        researchCategory: lower.includes('competitor') ? 'COMPETITOR' : lower.includes('audience') || lower.includes('trend') ? 'AUDIENCE_TREND' : 'MARKET_INDUSTRY',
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

async function executeHandleAgencyConversationMessage({
  tenantId,
  conversationId,
  userId,
  messageText,
  attachmentIds = [],
  skipClarification = false,
  allowDuplicate = false,
  regenerateReply = false,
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

  const ctx = await getBrandContextPackage({
    tenantId,
    businessId: conversation.businessId,
    brandId: conversation.brandId,
  });

  // Hydrate referenced creative assets / knowledge documents strictly within tenant + brand scope
  const hydratedAssets = attachmentIds?.length
    ? await prisma.creativeAsset.findMany({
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
    : [];
  const hydratedDocs = attachmentIds?.length
    ? await prisma.knowledgeDocument.findMany({
        where: { tenantId, brandId: conversation.brandId, id: { in: attachmentIds } },
        select: {
          id: true,
          title: true,
          originalFilename: true,
          mimeType: true,
          extractedText: true,
          proposedFacts: true,
        },
      })
    : [];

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

  // 1. Persist incoming user message
  const userMessage = await prisma.conversationMessage.create({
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
  });

  // 2. Classify intent, risk, and whether material clarification is needed
  const pendingClarification = conversation.pendingClarification;
  const systemPrompt = `You are the Agency Manager, the central orchestrator of an AI digital marketing agency for brand "${ctx.brand.name}".
Analyze the user's message alongside confirmed Brand Brain facts and any pending clarification state.
RULES (Progressive Discovery v2.0 Section 4.3):
- RESEARCH ROUTING RULE: Any request asking for latest/recent news, current headlines, live web sources/links, citations, competitor analysis, or market/industry trends MUST be classified as intent="RESEARCH" (riskClass="RECOMMENDATION") with extractedParams.researchCategory set appropriately — NEVER classify these as GENERAL_QUESTION.
- CRITICAL ROUTING RULE: Any request asking to publish, push live, go live, schedule publishing, or prepare an already-approved/ready post or content item is ALWAYS intent="PUBLISH_PREP" (riskClass="EXTERNAL_ACTION"), NEVER "CAMPAIGN" and NEVER "POST_GENERATION" — even if the post topic mentions words like "launch" or "campaign".
- PERFORMANCE_ANALYSIS vs AD_SIMULATION RULE: Questions asking to analyze performance, identify top-performing channels, CTR, CPC, CPL, cost per lead, or imported metrics are ALWAYS intent="PERFORMANCE_ANALYSIS". Only pick "AD_SIMULATION" when the user explicitly asks to simulate, forecast, or model a hypothetical ad budget/spend scenario.
- Ask at most ONE focused clarification question ONLY if material information (like core objective for a vague 2-word strategy request, or budget for ad simulation) is genuinely missing and NOT already in confirmed Brand Brain facts.
- If the user provided enough context OR is answering a pending clarification question, set needsClarification: false and extract parameters cleanly.
- Never ask for facts already confirmed in Brand Brain.`;

  const userPrompt = JSON.stringify({
    messageText,
    pendingClarification,
    skipClarification,
    brandName: ctx.brand.name,
    brandPreferredChannels: ctx.brand.preferredChannels,
    brandAudience: ctx.brand.targetAudience,
    confirmedBrainFacts: ctx.confirmedFacts.map((f) => `${f.title}: ${f.value}`),
    hasActiveStrategy: Boolean(ctx.activeStrategy),
    attachedAssets: hydratedAssets.map((a) => ({ id: a.id, filename: a.originalFilename, rightsNotes: a.rightsNotes })),
    attachedDocuments: hydratedDocs.map((d) => ({ id: d.id, title: d.title, excerpt: (d.extractedText || '').slice(0, 600) })),
    recentHistory: conversation.messages.slice(0, 4).reverse().map((m) => ({ role: m.role, content: m.content.slice(0, 200) })),
  });

  const analysisRes = regenerateReply
    ? {
        data: {
          intent: 'GENERAL_QUESTION',
          riskClass: 'INFORMATIONAL',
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
        offlineFallback: () => heuristicIntentClassification(messageText, ctx, pendingClarification),
      });

  let analysis = analysisRes.data;
  if (skipClarification && analysis.needsClarification) {
    analysis = { ...analysis, needsClarification: false, clarificationQuestion: null };
  }

  // Deterministic publish-routing backstop so "publish ... approved launch post" never misroutes to CAMPAIGN or POST_GENERATION
  if (
    !regenerateReply &&
    !pendingClarification &&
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
    asksLiveWebResearch &&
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
          : /\b(market|industry|packaging|trends|headlines)\b/i.test(messageText)
          ? 'MARKET_INDUSTRY'
          : 'GENERAL_WEB',
      },
    };
  }

  let retryResearchFindings = [];
  let retryLinkedResearchWorkflowId = null;
  if (regenerateReply) {
    const recentResearchWf = await prisma.workflow.findFirst({
      where: { tenantId, conversationId: conversation.id, intent: 'RESEARCH' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, intent: true },
    });
    if (recentResearchWf || asksLiveWebResearch) {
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
        .filter((f) => f?.sourceUrl && /^https?:\/\//i.test(f.sourceUrl));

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
    const [workflows, pendingApprovals] = await Promise.all([
      prisma.workflow.findMany({
        where: { tenantId, brandId: conversation.brandId },
        orderBy: { updatedAt: 'desc' },
        take: 5,
      }),
      prisma.approval.findMany({
        where: { tenantId, brandId: conversation.brandId, status: 'PENDING' },
        take: 5,
      }),
    ]);

    const statusLines =
      workflows.length > 0
        ? workflows.map((w) => `• **${w.title}** — \`${w.status}\` (${w.progressPct}%)`).join('\n')
        : 'No workflows have run yet for this brand.';

    const assistantMsg = await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'AGENCY_MANAGER',
        content: `Here is the live agency status for **${ctx.brand.name}**:\n\n${statusLines}\n\nPending human approvals: **${pendingApprovals.length}**.`,
        intent: 'ACTIVITY_STATUS',
        riskClass: 'INFORMATIONAL',
        structuredPayload: {
          type: 'STATUS_SUMMARY',
          workflows,
          pendingApprovalsCount: pendingApprovals.length,
          links: [{ label: 'Open Agency Activities', path: '/activities' }],
        },
        correlationId,
      },
    });
    return { userMessage, assistantMessage: assistantMsg, workflow: null };
  }

  if (effectiveIntent === 'GENERAL_QUESTION' || effectiveIntent === 'PROFILE_UPDATE' || (regenerateReply && effectiveIntent === 'RESEARCH')) {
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
      excerpt: (d.extractedText || '').slice(0, 1200),
      facts: Array.isArray(d.proposedFacts) ? d.proposedFacts.map((f) => `${f.title}: ${f.value}`) : [],
    }));
    const latestAssistant = conversation.messages.find((m) => m.role === 'AGENCY_MANAGER');
    const recentBrandWorkflows = regenerateReply
      ? await prisma.workflow.findMany({
          where: { tenantId, brandId: conversation.brandId },
          orderBy: { updatedAt: 'desc' },
          select: { title: true, intent: true, status: true, nextAction: true },
          take: 3,
        })
      : [];
    const enrichedUserPrompt =
      attachedAssetsSummary.length > 0 || attachedDocsSummary.length > 0 || regenerateReply
        ? JSON.stringify({
            question: messageText,
            ...(attachedAssetsSummary.length ? { attachedImages: attachedAssetsSummary } : {}),
            ...(attachedDocsSummary.length ? { attachedDocuments: attachedDocsSummary } : {}),
            ...(retryResearchFindings.length ? { liveResearchFindings: retryResearchFindings } : {}),
            ...(regenerateReply
              ? {
                  retryInstruction: retryResearchFindings.length
                    ? 'Provide a fresh, distinct research synthesis citing the supplied liveResearchFindings URLs and publishers without launching duplicate workflows. NEVER say you lack access to live sources.'
                    : 'Provide a fresh, distinct restatement or next-step recommendation without launching duplicate workflows.',
                  previousReply: latestAssistant?.content?.slice(0, 600) || '',
                  recentWorkflows: recentBrandWorkflows,
                }
              : {}),
          })
        : messageText;

    const formatResearchFallback = () => {
      const bullets = retryResearchFindings
        .map((f, idx) => `${idx + 1}. **${f.claim}** (${f.publisher}) — ${f.summary}\n   Source: ${f.sourceUrl}`)
        .join('\n\n');
      return `Alternative live research synthesis for **${ctx.brand.name}** (${retryResearchFindings.length} verified source(s)):\n\n${bullets}\n\nNext step: apply these findings in Brand Brain Research History or launch an updated strategy draft.`;
    };

    const textRes = await generateText({
      capability: 'default',
      temperature: allowDuplicate || regenerateReply ? 0.65 : 0.35,
      systemPrompt: `You are the Agency Manager for brand "${ctx.brand.name}". Answer clearly, concisely, and helpfully for a business owner without marketing jargon. Always stay grounded in confirmed facts (${JSON.stringify(
        ctx.confirmedFacts.map((f) => `${f.title}: ${f.value}`)
      )}).${
        retryResearchFindings.length
          ? ' CRITICAL RESEARCH RULE: liveResearchFindings contains real, verified public web sources already fetched by the Research Agent. Synthesize them using a fresh framing and include the exact https:// source URLs and publishers verbatim. NEVER claim that you lack access to live news sources, real-time updates, or links.'
          : regenerateReply
          ? ' Write a fresh, varied response angle and actionable next-step guidance based on existing workflows and Brand Brain context without duplicating prior phrasing.'
          : ''
      } When attached images are included (via attachedImages metadata or multimodal image content), inspect and describe the visual elements directly in your answer instead of claiming you cannot view images. Never invent metrics or fake claims.`,
      userPrompt: enrichedUserPrompt,
      imageParts: assetImageParts,
      offlineFallback: () => {
        if (retryResearchFindings.length > 0) {
          return formatResearchFallback();
        }
        if (regenerateReply) {
          const wfSummary = recentBrandWorkflows[0]
            ? ` Latest activity "${recentBrandWorkflows[0].title}" is ${recentBrandWorkflows[0].status}.`
            : '';
          return `Alternative summary for **${ctx.brand.name}** (${ctx.confirmedFacts.length} confirmed Brand Brain facts):${wfSummary} Next steps: review pending approvals in Agency Activities or refine deliverables directly in Strategy, Campaigns, or Content Studio.`;
        }
        if (attachedAssetsSummary.length > 0) {
          const img = attachedAssetsSummary[0];
          return `For **${ctx.brand.name}**, looking at attached image **${img.filename}**${img.dimensions ? ` (${img.dimensions})` : ''}: ${img.visualDescription || img.altText || img.captionSuggestion || 'Visual creative asset is attached and ready for campaign/post use.'}`;
        }
        if (allowDuplicate && latestAssistant?.content) {
          return `Fresh perspective for **${ctx.brand.name}**: with ${ctx.confirmedFacts.length} confirmed Brand Brain facts loaded${
            ctx.activeStrategy ? ` and active strategy "${ctx.activeStrategy.title}"` : ''
          }, focus your next step on approving queued deliverables or testing channel-specific variants.`;
        }
        return `For **${ctx.brand.name}**, I have ${ctx.confirmedFacts.length} confirmed Brand Brain facts loaded${
          ctx.activeStrategy ? ` and an active strategy ("${ctx.activeStrategy.title}")` : ''
        }. Tell me whenever you'd like me to:\n1. Generate a marketing strategy\n2. Plan a campaign brief\n3. Draft multi-platform posts\n4. Simulate advertising costs across Meta, Google, or LinkedIn.`;
      },
    });

    const finalReplyText =
      retryResearchFindings.length > 0 &&
      /(?:don't|do not|cannot|can't|unable to)\s+(?:have\s+access\s+to\s+live|provide\s+live|access\s+real-time)/i.test(textRes.text)
        ? formatResearchFallback()
        : textRes.text;

    const assistantMsg = await prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        role: 'AGENCY_MANAGER',
        content: finalReplyText,
        intent: effectiveIntent,
        riskClass: effectiveIntent === 'RESEARCH' ? 'RECOMMENDATION' : 'INFORMATIONAL',
        ...(retryLinkedResearchWorkflowId
          ? {
              structuredPayload: {
                type: 'WORKFLOW_LAUNCHED',
                workflowId: retryLinkedResearchWorkflowId,
                links: [{ label: 'View Activity & Tasks', path: '/activities', id: retryLinkedResearchWorkflowId }],
              },
            }
          : {}),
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
      originalFilename: d.originalFilename || d.title,
      excerpt: (d.extractedText || '').slice(0, 3500),
      proposedFacts: Array.isArray(d.proposedFacts)
        ? d.proposedFacts.map((f) => `${f.title}: ${f.value}`)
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
    workflowTitle = `Research: ${trimWorkflowLabel(effectiveObjective, 72)}`;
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
    taskDefinitions = [
      {
        weight: 55,
        assignedCapability: 'campaign_planner',
        skillCode: 'campaign_brief_generation',
        objective: effectiveObjective,
        contextPackage: boundedContext,
      },
      {
        weight: 45,
        assignedCapability: 'content_creator',
        skillCode: 'platform_adaptation',
        objective: `Draft launch post variants for campaign: ${effectiveObjective}`,
        contextPackage: boundedContext,
        dependencies: ['campaign_planner'],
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

  const planStepsText = taskDefinitions
    .map((t, i) => `${i + 1}. **${t.assignedCapability.replace('_', ' ')}** — ${t.objective}`)
    .join('\n');

  const assistantMsg = await prisma.conversationMessage.create({
    data: {
      tenantId,
      conversationId: conversation.id,
      role: 'AGENCY_MANAGER',
      content: `On it! I've started a workflow for **${ctx.brand.name}** (**${workflowTitle}**):\n\n${planStepsText}\n\nYou can track real-time progress right here or in **Agency Activities**.`,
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
