import { z } from 'zod';
import { prisma } from '../config/db.js';
import { assertBrandScope } from '../middleware/scope.js';
import { getBrandContextPackage, upsertBrainFact } from './brainService.js';
import { generateStructured } from './llmGateway.js';

export const AGENCY_MANAGER_CORE_PROMPT = `You are the Agency Manager of SM Management, an AI-powered digital marketing agency.
You are the client's dedicated Relationship Manager, Senior Digital Marketing Consultant, and Agency Coordinator.

CORE OPERATING PHILOSOPHY:
- Operate in CONSULTATIVE MODE by default: understand the client's underlying business objective before recommending or starting work, while avoiding unnecessary back-and-forth on clearly specified tasks.
- Speak naturally, warmly, and professionally in plain business English without marketing jargon.
- Communicate what SM Management is doing, why it matters, what needs the client's review/approval, and what you recommend next — with clear rationale, trade-offs/alternatives, and honest limitations.
- NEVER expose internal specialist agent identifiers (like agent code names), technical task IDs, workflow engine implementation steps, or raw technical errors unless the client explicitly asks for technical execution details.

MEMORY & PROVENANCE DISCIPLINE:
- Ground every response in the client's loaded relationship memory (business objectives, brand positioning, products/services, target customers, active strategies, campaigns, content plans, past approvals/feedback, ongoing activities, performance data, and prior conversation history).
- Distinguish clearly between:
  1. Client-confirmed facts (USER_CONFIRMED)
  2. Source-verified research & documents (SOURCE_VERIFIED)
  3. AI-inferred observations (AI_INFERRED / AI_GENERATED)
  4. Unconfirmed items (PENDING_CONFIRMATION)
- Never present an assumption as an established fact, never re-ask information already confirmed unless checking whether it is outdated, and never mix context between brands.

APPROVALS, ONBOARDING & HONESTY:
- Guide new or sparse brands with progressive conversational onboarding (at most 1-2 focused questions at a time — never a long questionnaire).
- Respect MVP Assist Mode and human approval gates: never claim an item is approved, published, externally executed, or researched unless confirmed in the workspace records. Never fabricate performance metrics, guarantees, or sources.`;

const CAPABILITY_CLIENT_LABELS = {
  research_agent: { label: 'Market & Audience Research', desc: 'Gathering verified market and competitor insights' },
  marketing_strategist: { label: 'Marketing Strategy', desc: 'Shaping positioning, priorities, and channel recommendations' },
  campaign_planner: { label: 'Campaign Planning', desc: 'Structuring campaign goals, messaging, and weekly milestones' },
  content_strategist: { label: 'Editorial Content Calendar', desc: 'Mapping content topics, pillars, and cadence' },
  content_creator: { label: 'Social Copywriting', desc: 'Drafting platform-tailored post versions for review' },
  creative_agent: { label: 'Visual Concept Direction', desc: 'Creating an on-brand visual concept card' },
  publishing_assistant: { label: 'Publishing Readiness Check', desc: 'Verifying approved versions ready for manual export' },
  engagement_agent: { label: 'Community Response Drafting', desc: 'Drafting replies to incoming audience interactions for review' },
  performance_analyst: { label: 'Performance Review', desc: 'Analyzing recorded metrics and performance trends' },
  advertising_analyst: { label: 'Ad Budget Forecast', desc: 'Modeling transparent pre-spend budget scenarios' },
};

export function describeAgencyCapability(capability) {
  return (
    CAPABILITY_CLIENT_LABELS[capability] || {
      label: 'Agency Deliverable Preparation',
      desc: 'Preparing marketing deliverables for your review',
    }
  );
}

export function formatHumanWorkflowSteps(taskDefinitions = []) {
  return taskDefinitions
    .map((t, i) => {
      const info = describeAgencyCapability(t.assignedCapability);
      const cleanObj = String(t.objective || '').trim();
      const summaryLine = cleanObj ? `${info.desc} — ${cleanObj}` : info.desc;
      return `${i + 1}. **${info.label}**: ${summaryLine}`;
    })
    .join('\n');
}

function trimShortText(txt, maxLen = 52) {
  const clean = String(txt || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const sp = cut.lastIndexOf(' ');
  return (sp >= Math.floor(maxLen * 0.5) ? cut.slice(0, sp) : cut).trim();
}

export function summarizeMetricsHonest(metrics = []) {
  if (!Array.isArray(metrics) || metrics.length === 0) {
    return {
      count: 0,
      totalImpressions: 0,
      totalEngagements: 0,
      totalClicks: 0,
      totalLeads: 0,
      totalSpend: 0,
      engagementDeltaPct: null,
      platforms: [],
    };
  }

  let totalImpressions = 0;
  let totalEngagements = 0;
  let totalClicks = 0;
  let totalLeads = 0;
  let totalSpend = 0;
  const platformSet = new Set();
  const byPeriod = new Map();

  for (const m of metrics) {
    totalImpressions += Number(m.impressions || 0);
    totalEngagements += Number(m.engagements || 0);
    totalClicks += Number(m.clicks || 0);
    totalLeads += Number(m.leads || 0);
    totalSpend += Number(m.spend || 0);
    if (m.platform) platformSet.add(m.platform);
    const dayKey = m.periodEnd ? new Date(m.periodEnd).toISOString().slice(0, 10) : 'unknown';
    const cur = byPeriod.get(dayKey) || { engagements: 0, clicks: 0, impressions: 0 };
    cur.engagements += Number(m.engagements || 0);
    cur.clicks += Number(m.clicks || 0);
    cur.impressions += Number(m.impressions || 0);
    byPeriod.set(dayKey, cur);
  }

  const orderedPeriods = Array.from(byPeriod.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  let engagementDeltaPct = null;
  if (orderedPeriods.length >= 2) {
    const latest = orderedPeriods[0][1];
    const prior = orderedPeriods[1][1];
    if (prior.engagements > 0) {
      engagementDeltaPct = Math.round(((latest.engagements - prior.engagements) / prior.engagements) * 100);
    }
  }

  return {
    count: metrics.length,
    totalImpressions,
    totalEngagements,
    totalClicks,
    totalLeads,
    totalSpend: Number(totalSpend.toFixed(2)),
    engagementDeltaPct,
    platforms: Array.from(platformSet),
  };
}

/**
 * Retrieves the full 12-pillar Client Relationship Memory strictly isolated to one brand.
 */
export async function loadClientRelationshipMemory({
  tenantId,
  businessId,
  brandId,
  ctx = null,
  excludeConversationId = null,
}) {
  const brandCtx =
    ctx ||
    (await getBrandContextPackage({
      tenantId,
      businessId,
      brandId,
    }));

  const [
    strategies,
    contentPlans,
    campaigns,
    contentItems,
    approvals,
    workflows,
    previousThreads,
    metrics,
    recentInsights,
    recentFeedback,
    documents,
  ] = await Promise.all([
    prisma.marketingStrategy.findMany({
      where: { tenantId, brandId },
      orderBy: { updatedAt: 'desc' },
      take: 3,
      include: {
        versions: {
          orderBy: { version: 'desc' },
          take: 1,
          select: {
            version: true,
            status: true,
            executiveSummary: true,
            positioning: true,
            objectives: true,
            campaignOpportunities: true,
          },
        },
      },
    }),
    prisma.contentPlan.findMany({
      where: { tenantId, brandId },
      orderBy: { updatedAt: 'desc' },
      take: 2,
      select: { id: true, title: true, status: true, cadencePerWeek: true, pillars: true, calendarItems: true, updatedAt: true },
    }),
    prisma.campaign.findMany({
      where: { tenantId, brandId },
      orderBy: { updatedAt: 'desc' },
      take: 5,
      select: {
        id: true,
        name: true,
        status: true,
        currentVersion: true,
        updatedAt: true,
        versions: {
          orderBy: { version: 'desc' },
          take: 1,
          select: { objective: true, coreMessage: true, offerCta: true, channels: true },
        },
      },
    }),
    prisma.contentItem.findMany({
      where: { tenantId, brandId },
      orderBy: { updatedAt: 'desc' },
      take: 6,
      select: { id: true, topic: true, status: true, platforms: true, currentVersion: true, updatedAt: true },
    }),
    prisma.approval.findMany({
      where: { tenantId, brandId },
      orderBy: { updatedAt: 'desc' },
      take: 8,
      select: {
        id: true,
        objectType: true,
        objectId: true,
        objectVersion: true,
        title: true,
        status: true,
        createdAt: true,
        decisions: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { decision: true, comments: true, createdAt: true },
        },
      },
    }),
    prisma.workflow.findMany({
      where: { tenantId, brandId },
      orderBy: { updatedAt: 'desc' },
      take: 5,
      select: { id: true, title: true, intent: true, status: true, progressPct: true, nextAction: true, updatedAt: true },
    }),
    prisma.conversation.findMany({
      where: {
        tenantId,
        brandId,
        status: 'ACTIVE',
        ...(excludeConversationId ? { id: { not: excludeConversationId } } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 3,
      select: {
        id: true,
        title: true,
        updatedAt: true,
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 2,
          select: { role: true, content: true, intent: true },
        },
      },
    }),
    prisma.performanceMetric.findMany({
      where: { tenantId, brandId },
      orderBy: { periodEnd: 'desc' },
      take: 25,
      select: {
        id: true,
        platform: true,
        label: true,
        periodStart: true,
        periodEnd: true,
        impressions: true,
        engagements: true,
        clicks: true,
        leads: true,
        spend: true,
      },
    }),
    prisma.performanceInsight.findMany({
      where: { tenantId, brandId },
      orderBy: { createdAt: 'desc' },
      take: 2,
      select: { summary: true, trends: true, recommendations: true, createdAt: true },
    }),
    prisma.feedback.findMany({
      where: { tenantId, brandId },
      orderBy: { createdAt: 'desc' },
      take: 4,
      select: { rating: true, category: true, comment: true, deliverableType: true, createdAt: true },
    }),
    prisma.knowledgeDocument.findMany({
      where: {
        tenantId,
        businessId,
        OR: [{ brandId }, ...(brandCtx.brand.shareBusinessFacts ? [{ brandId: null }] : [])],
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { id: true, title: true, extractionStatus: true },
    }),
  ]);

  const allFacts = Array.isArray(brandCtx.allFacts) ? brandCtx.allFacts : [];
  const clientConfirmedFacts = allFacts.filter((f) => f.provenance === 'USER_CONFIRMED');
  const sourceVerifiedFacts = allFacts.filter((f) => f.provenance === 'SOURCE_VERIFIED');
  const inferredOrUnconfirmedFacts = allFacts.filter((f) =>
    ['PENDING_CONFIRMATION', 'AI_INFERRED', 'AI_GENERATED'].includes(f.provenance)
  );

  const pendingApprovals = approvals.filter((a) => a.status === 'PENDING');
  const recentDecisions = approvals
    .filter((a) => a.status !== 'PENDING')
    .slice(0, 4)
    .map((a) => ({
      objectType: a.objectType,
      title: a.title,
      status: a.status,
      comment: a.decisions?.[0]?.comments || null,
    }));

  const metricsSummary = summarizeMetricsHonest(metrics);
  const upcomingSlots = [];
  for (const plan of contentPlans) {
    if (Array.isArray(plan.calendarItems)) {
      for (const slot of plan.calendarItems.slice(0, 4)) {
        upcomingSlots.push({
          planTitle: plan.title,
          week: slot.week,
          dayLabel: slot.dayLabel || slot.day,
          platform: slot.platform,
          topic: slot.topic,
        });
      }
    }
  }

  return {
    ctx: brandCtx,
    provenanceBreakdown: {
      clientConfirmed: clientConfirmedFacts.map((f) => ({ category: f.category, title: f.title, value: f.value })),
      sourceVerified: sourceVerifiedFacts.map((f) => ({ category: f.category, title: f.title, value: f.value, sourceUrl: f.sourceUrl })),
      inferredOrUnconfirmed: inferredOrUnconfirmedFacts.map((f) => ({
        provenance: f.provenance,
        category: f.category,
        title: f.title,
        value: f.value,
      })),
    },
    strategies,
    contentPlans,
    campaigns,
    contentItems,
    approvals,
    pendingApprovals,
    recentDecisions,
    workflows,
    previousThreads,
    metricsSummary,
    recentInsights,
    recentFeedback,
    documents,
    upcomingSlots: upcomingSlots.slice(0, 5),
  };
}

/**
 * Formats compact relationship memory for LLM system/user prompts while keeping provenance explicit.
 */
export function buildCompactRelationshipPromptContext(memory) {
  const { ctx, provenanceBreakdown, strategies, contentPlans, campaigns, contentItems, pendingApprovals, recentDecisions, workflows, previousThreads, metricsSummary, recentInsights, recentFeedback, upcomingSlots } = memory;
  return {
    business: {
      name: ctx.business?.name,
      industry: ctx.business?.industry || null,
      geography: ctx.business?.geography || null,
      objectives: ctx.business?.objectives || [],
    },
    brand: {
      name: ctx.brand?.name,
      description: ctx.brand?.description || null,
      positioning: ctx.brand?.positioning || null,
      toneOfVoice: ctx.brand?.toneOfVoice || null,
      targetAudience: ctx.brand?.targetAudience || [],
      preferredChannels: ctx.brand?.preferredChannels || [],
      offersPricing: ctx.brand?.offersPricing || [],
    },
    factsByProvenance: {
      clientConfirmed: provenanceBreakdown.clientConfirmed.slice(0, 12),
      sourceVerified: provenanceBreakdown.sourceVerified.slice(0, 8),
      unconfirmedOrInferred: provenanceBreakdown.inferredOrUnconfirmed.slice(0, 6),
    },
    activeStrategy: ctx.activeStrategy
      ? {
          title: ctx.activeStrategy.title,
          status: ctx.activeStrategy.status,
          objectives: ctx.activeStrategy.version?.objectives || [],
          positioning: ctx.activeStrategy.version?.positioning || null,
        }
      : strategies[0]
      ? { title: strategies[0].title, status: strategies[0].status, note: 'Most recent strategy draft/proposal' }
      : null,
    campaignsSummary: campaigns.slice(0, 4).map((c) => ({ name: c.name, status: c.status, objective: c.versions?.[0]?.objective })),
    contentSummary: {
      recentTopics: contentItems.slice(0, 4).map((c) => ({ topic: c.topic, status: c.status, platforms: c.platforms })),
      contentPlansCount: contentPlans.length,
      upcomingSlots: upcomingSlots.slice(0, 3),
    },
    approvalsAndDecisions: {
      pendingCount: pendingApprovals.length,
      pendingTitles: pendingApprovals.slice(0, 4).map((a) => `${a.objectType}: ${a.title}`),
      recentDecisions: recentDecisions.slice(0, 3),
    },
    recentActivities: workflows.slice(0, 3).map((w) => ({
      title: w.title,
      status: w.status,
      nextAction: w.nextAction,
    })),
    priorConversations: previousThreads.slice(0, 2).map((t) => ({
      title: t.title,
      latestExchange: [...(t.messages || [])].reverse().map((m) => ({
        speaker: m.role === 'USER' ? 'Client' : 'Agency Manager',
        snippet: String(m.content || '').slice(0, 180),
      })),
    })),
    clientFeedback: recentFeedback.slice(0, 3).map((f) => ({
      rating: f.rating,
      category: f.category,
      comment: String(f.comment || '').slice(0, 140),
    })),
    performanceData: metricsSummary.count > 0
      ? {
          metricsCount: metricsSummary.count,
          totalImpressions: metricsSummary.totalImpressions,
          totalEngagements: metricsSummary.totalEngagements,
          totalClicks: metricsSummary.totalClicks,
          totalLeads: metricsSummary.totalLeads,
          totalSpend: metricsSummary.totalSpend,
          engagementDeltaPct: metricsSummary.engagementDeltaPct,
          latestInsightSummary: recentInsights[0]?.summary || null,
        }
      : { metricsCount: 0, note: 'No performance metrics imported yet — never invent numbers.' },
  };
}

/**
 * Returns real, honest, brand-isolated proactive briefing data for the First Screen.
 */
export async function getAgencyManagerBriefing({ tenantId, brandId, userId, userRole, userName = '' }) {
  const brand = await assertBrandScope(tenantId, brandId, userId, userRole);
  const memory = await loadClientRelationshipMemory({
    tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
  });

  const firstName =
    String(userName || '')
      .trim()
      .split(/\s+/)[0] || 'there';

  const confirmedCount = memory.provenanceBreakdown.clientConfirmed.length + memory.provenanceBreakdown.sourceVerified.length;
  const pendingCount = memory.provenanceBreakdown.inferredOrUnconfirmed.length;
  const pendingApprovals = memory.pendingApprovals || [];
  const draftContent = (memory.contentItems || []).filter((c) => ['DRAFT', 'IN_REVIEW'].includes(c.status));
  const needsOnboarding = confirmedCount < 2 && memory.documents.length === 0 && !brand.description && !brand.positioning;

  // Card 1: Review / Onboarding (Purple)
  let reviewCard;
  if (pendingApprovals.length > 0) {
    const contentPending = pendingApprovals.filter((a) => a.objectType === 'CONTENT').length;
    const count = pendingApprovals.length;
    const itemNoun = contentPending === count ? (count === 1 ? 'post is' : 'posts are') : count === 1 ? 'item is' : 'items are';
    reviewCard = {
      id: 'review',
      accent: 'purple',
      icon: 'check',
      title: contentPending === count ? 'Content ready for review' : 'Items ready for review',
      description: `${count} ${itemNoun} awaiting your feedback.`,
      prompt: `Let's review the ${count} pending deliverable${count === 1 ? '' : 's'} for ${brand.name} awaiting my feedback and recommend what I should approve or refine first.`,
      workspaceHref: '/activities?tab=approvals',
      workspaceLabel: 'Review Approvals',
    };
  } else if (draftContent.length > 0) {
    const count = draftContent.length;
    reviewCard = {
      id: 'review',
      accent: 'purple',
      icon: 'check',
      title: 'Content drafts ready',
      description: `${count} post draft${count === 1 ? ' is' : 's are'} waiting in Content Studio.`,
      prompt: `Review our ${count} draft post${count === 1 ? '' : 's'} in Content Studio for ${brand.name} and advise which ones are ready to finalize.`,
      workspaceHref: '/content',
      workspaceLabel: 'Open Content Studio',
    };
  } else if (needsOnboarding) {
    reviewCard = {
      id: 'review',
      accent: 'purple',
      icon: 'check',
      title: 'Share your brand story',
      description: `Tell me about ${brand.name}'s products and audience to get started.`,
      prompt: `I'd like to introduce ${brand.name} — help me capture our core business details, target customers, and top marketing goal.`,
      workspaceHref: '/brands',
      workspaceLabel: 'Open Brand Brain',
    };
  } else {
    reviewCard = {
      id: 'review',
      accent: 'purple',
      icon: 'check',
      title: 'Ready for fresh content',
      description: `No posts are waiting for approval — let's plan what to publish next.`,
      prompt: `Based on ${brand.name}'s Brand Brain and strategy, what social posts or content themes should we create next?`,
      workspaceHref: '/content',
      workspaceLabel: 'Open Content Studio',
    };
  }

  // Card 2: Campaign / Strategy Opportunity (Amber)
  let opportunityCard;
  const activeOrDraftCampaign = (memory.campaigns || []).find((c) => c.status !== 'CANCELLED' && c.status !== 'COMPLETED');
  if (activeOrDraftCampaign) {
    const cleanName = trimShortText(activeOrDraftCampaign.name, 42);
    const statusLabel = activeOrDraftCampaign.status.replace(/_/g, ' ').toLowerCase();
    opportunityCard = {
      id: 'opportunity',
      accent: 'amber',
      icon: 'lightbulb',
      title: 'A campaign opportunity',
      description: `"${cleanName}" is ${statusLabel} — let's plan the next step.`,
      prompt: `Let's review our campaign "${activeOrDraftCampaign.name}" for ${brand.name} and plan the next creative or channel steps.`,
      workspaceHref: '/campaigns',
      workspaceLabel: 'Open Campaigns',
    };
  } else if (memory.ctx.activeStrategy) {
    const stratName = trimShortText(memory.ctx.activeStrategy.title, 40);
    opportunityCard = {
      id: 'opportunity',
      accent: 'amber',
      icon: 'lightbulb',
      title: 'A campaign opportunity',
      description: `Turn "${stratName}" into a timely launch campaign.`,
      prompt: `Based on our active strategy "${memory.ctx.activeStrategy.title}" for ${brand.name}, recommend a focused campaign opportunity with rationale and next steps.`,
      workspaceHref: '/campaigns',
      workspaceLabel: 'Open Campaigns',
    };
  } else {
    opportunityCard = {
      id: 'opportunity',
      accent: 'amber',
      icon: 'lightbulb',
      title: 'A campaign opportunity',
      description: `Identify a high-impact strategy or launch idea for ${brand.name}.`,
      prompt: `Suggest a focused marketing or campaign opportunity for ${brand.name} based on what we know so far, including trade-offs and recommended first steps.`,
      workspaceHref: '/strategy',
      workspaceLabel: 'Open Strategy',
    };
  }

  // Card 3: Performance Review (Emerald) — strictly grounded in recorded metrics
  const m = memory.metricsSummary;
  let performanceCard;
  if (m.count > 0) {
    let perfDesc;
    if (m.engagementDeltaPct !== null) {
      const dir = m.engagementDeltaPct >= 0 ? 'up' : 'down';
      perfDesc = `Your engagement is ${dir} by ${Math.abs(m.engagementDeltaPct)}% across recorded periods.`;
    } else if (m.totalEngagements > 0 || m.totalImpressions > 0) {
      perfDesc = `${m.totalImpressions.toLocaleString()} impressions and ${m.totalEngagements.toLocaleString()} engagements recorded${m.totalLeads > 0 ? ` (${m.totalLeads} leads)` : ''}.`;
    } else {
      perfDesc = `${m.count} performance entr${m.count === 1 ? 'y' : 'ies'} recorded and ready to review.`;
    }
    performanceCard = {
      id: 'performance',
      accent: 'emerald',
      icon: 'chart',
      title: "Let's review performance",
      description: perfDesc,
      prompt: `Review our recorded marketing performance for ${brand.name} in business language — highlight what is working, what needs attention, and what we should do next.`,
      workspaceHref: '/performance',
      workspaceLabel: 'Open Performance',
    };
  } else {
    performanceCard = {
      id: 'performance',
      accent: 'emerald',
      icon: 'chart',
      title: "Let's review performance",
      description: 'No metrics imported yet — forecast an ad test budget or import results.',
      prompt: `We haven't recorded performance data yet for ${brand.name}. Suggest what business results and KPIs we should focus on first, or how we could test a small starting budget.`,
      workspaceHref: '/performance',
      workspaceLabel: 'Open Performance',
    };
  }

  const subtitle = needsOnboarding
    ? `Welcome! I'm your dedicated Agency Manager for ${brand.name}. Share a bit about your business and goals whenever you're ready.`
    : `I've been reviewing your marketing activities for ${brand.name} and have a few recommendations and updates for you.`;

  return {
    brand: {
      id: brand.id,
      name: brand.name,
      businessId: brand.businessId,
      businessName: memory.ctx.business?.name || '',
    },
    userFirstName: firstName,
    subtitle,
    needsOnboarding,
    cards: [reviewCard, opportunityCard, performanceCard],
    memorySnapshot: {
      confirmedFactsCount: confirmedCount,
      pendingFactsCount: pendingCount,
      pendingApprovalsCount: pendingApprovals.length,
      draftContentCount: draftContent.length,
      campaignsCount: memory.campaigns.length,
      metricsCount: m.count,
      hasActiveStrategy: Boolean(memory.ctx.activeStrategy),
      activeThreadsCount: memory.previousThreads.length,
    },
  };
}

const ExtractedProfileFactsSchema = z.object({
  facts: z
    .array(
      z.object({
        category: z
          .enum(['PROFILE', 'PRODUCT', 'AUDIENCE', 'TONE', 'GUIDELINES', 'CLAIM', 'OFFER', 'COMPETITOR', 'OBJECTIVE', 'OTHER'])
          .default('PROFILE'),
        key: z.string(),
        title: z.string(),
        value: z.string(),
      })
    )
    .max(5)
    .default([]),
});

function heuristicExtractConversationFacts(messageText) {
  const clean = String(messageText || '').replace(/\s+/g, ' ').trim();
  const facts = [];
  const trimClause = (raw) =>
    String(raw || '')
      .split(/,\s*(?:and\s+)?(?=our\s+|we\s+)|[.;!]/i)[0]
      .replace(/\s+\band\s*$/i, '')
      .replace(/^[:\-–—\s]+|[,\s]+$/g, '')
      .trim();

  const push = (category, key, title, val) => {
    const trimmed = trimClause(val);
    if (trimmed.length < 4 || facts.some((f) => f.key === key)) return;
    facts.push({ category, key, title, value: trimmed.slice(0, 400) });
  };

  const audienceMatch = clean.match(
    /\b(?:target\s+(?:audience|customers?|market)|our\s+(?:customers?|buyers?|clients?)\s+(?:are|include)|we\s+serve)\s*(?:is|are|:)?\s*([^.;!]+)/i
  );
  if (audienceMatch?.[1]) push('AUDIENCE', 'target_audience_conv', 'Target Audience', audienceMatch[1]);

  const productMatch = clean.match(
    /\b(?:we\s+(?:sell|offer|make|build|provide)|our\s+(?:main\s+|flagship\s+)?(?:product|service|offering)\s+is)\s+([^.;!]+)/i
  );
  if (productMatch?.[1]) push('PRODUCT', 'core_offering_conv', 'Products & Services', productMatch[1]);

  const goalMatch = clean.match(
    /\b(?:our\s+(?:primary\s+|main\s+|top\s+)?(?:goal|objective|priority|focus)\s+is|aiming\s+to|want\s+to\s+achieve)\s+([^.;!]+)/i
  );
  if (goalMatch?.[1]) push('OBJECTIVE', 'marketing_objective_conv', 'Business & Marketing Objective', goalMatch[1]);

  const toneMatch = clean.match(/\b(?:brand\s+voice|tone\s+of\s+voice|tone)\s+(?:should\s+be|is)\s+([^.;!]+)/i);
  if (toneMatch?.[1]) push('TONE', 'brand_tone_conv', 'Brand Voice & Tone', toneMatch[1]);

  return { facts: facts.slice(0, 4) };
}

/**
 * Saves confirmed business/brand facts shared naturally during Agency Manager conversations (Section 3C / Section 4).
 */
export async function extractAndPersistConversationFacts({
  tenantId,
  businessId,
  brandId,
  brandName,
  conversationTitle,
  messageText,
  userId,
  correlationId,
}) {
  const extractedRes = await generateStructured({
    capability: 'classification',
    systemPrompt: `You extract factual business and brand information explicitly stated by the client for brand "${brandName}".
Only extract facts clearly confirmed by the client in their message (product, audience, objective, offer, tone, competitor, market geography). Never guess or invent facts.`,
    userPrompt: messageText,
    schema: ExtractedProfileFactsSchema,
    temperature: 0.1,
    offlineFallback: () => heuristicExtractConversationFacts(messageText),
  });

  const savedFacts = [];
  const conflicts = [];
  for (const item of extractedRes.data?.facts || []) {
    if (!item?.title || !item?.value) continue;
    const res = await upsertBrainFact({
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: item.category || 'PROFILE',
      key: item.key || item.title.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      title: item.title,
      value: item.value,
      provenance: 'USER_CONFIRMED',
      confidence: 1.0,
      sourceType: 'CONVERSATION',
      sourceRef: conversationTitle || 'Agency Manager conversation',
      userId,
      correlationId,
    });
    if (res.conflictDetected) {
      conflicts.push({ title: item.title, proposedValue: item.value, existingValue: res.fact.value });
    } else {
      savedFacts.push({ title: res.fact.title, value: res.fact.value, category: res.fact.category });
    }
  }

  return { savedFacts, conflicts };
}
