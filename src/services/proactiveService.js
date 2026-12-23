import { prisma } from '../config/db.js';
import { createNotification, recordAudit } from './auditService.js';
import { isWithinQuietHours } from './schedulerService.js';
import { evaluateBrandAutonomyLadder } from './autonomyService.js';
import { createContentRecord } from './contentService.js';
import { createAndStartWorkflow } from './workflowEngine.js';
import { ConflictError } from '../utils/errors.js';

const UPCOMING_CALENDAR_MOMENTS = [
  { month: 1, day: 1, name: "New Year's Day", tag: '#NewYear' },
  { month: 2, day: 14, name: "Valentine's Day", tag: '#ValentinesDay' },
  { month: 3, day: 8, name: "International Women's Day", tag: '#IWD' },
  { month: 4, day: 22, name: 'Earth Day', tag: '#EarthDay' },
  { month: 5, day: 1, name: 'May Launch / Q2 Midpoint', tag: '#Q2Goals' },
  { month: 6, day: 5, name: 'World Environment Day', tag: '#WorldEnvironmentDay' },
  { month: 7, day: 1, name: 'Mid-Year / H2 Kickoff', tag: '#H2Planning' },
  { month: 9, day: 21, name: 'Zero Emissions Day', tag: '#Sustainability' },
  { month: 10, day: 1, name: 'Q4 Planning Kickoff', tag: '#Q4Growth' },
  { month: 11, day: 27, name: 'Black Friday / Cyber Week', tag: '#BlackFriday' },
  { month: 12, day: 20, name: 'Year-End Wrap & Reflection', tag: '#YearInReview' },
  { month: 12, day: 25, name: 'Holiday Season', tag: '#HolidaySeason' },
  { month: 12, day: 31, name: "New Year's Eve", tag: '#YearEnd' },
];

async function recordSignalAndProposal({
  tenantId,
  businessId,
  brandId,
  signalType,
  title,
  summary,
  confidence,
  severity = 'INFO',
  timeSensitive = false,
  sourceRef = null,
  rawPayload = {},
  dedupeKey,
  suggestedAction,
  actionType = 'DRAFT_POST',
  rationale,
  expectedImpact,
  riskClass = 'LOW',
  prewrittenDraft = {},
}) {
  const existing = await prisma.proactiveSignal.findUnique({ where: { dedupeKey } });
  if (existing) {
    return { created: false, signal: existing };
  }

  const signal = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType,
      title,
      summary,
      confidence,
      severity,
      timeSensitive,
      sourceRef,
      rawPayload,
      dedupeKey,
      status: 'PROPOSED',
      expiresAt: new Date(Date.now() + 14 * 24 * 3600 * 1000),
    },
  });

  const proposal = await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: signal.id,
      triggerSummary: title,
      suggestedAction,
      actionType,
      rationale,
      expectedImpact,
      riskClass,
      confidence,
      prewrittenDraft,
      status: 'PROPOSED',
    },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorType: 'SYSTEM',
    action: 'PROACTIVE_PROPOSAL_CREATED',
    objectType: 'PROACTIVE_PROPOSAL',
    objectId: proposal.id,
    details: { signalId: signal.id, signalType, confidence, riskClass, timeSensitive },
  });

  return { created: true, signal, proposal };
}

/**
 * Runs all event-driven sensing jobs for a brand and generates scored Opportunity proposals (§10).
 */
export async function runProactiveSensingForBrand({ tenantId, brandId, now = new Date(), correlationId = null }) {
  const brand = await prisma.brand.findFirst({
    where: { id: brandId, tenantId },
    include: { tenant: true, researchPermissions: true },
  });
  if (!brand || !brand.proactiveEnabled) {
    return { skipped: true, reason: 'Proactive layer disabled for brand.', signalsCreated: 0 };
  }

  const dateKey = now.toISOString().slice(0, 10);
  const created = [];

  // 1. Festival / Moment Calendar sensing (next 14 days)
  for (const m of UPCOMING_CALENDAR_MOMENTS) {
    const candidate = new Date(Date.UTC(now.getUTCFullYear(), m.month - 1, m.day));
    if (candidate.getTime() < now.getTime() - 86400_000) {
      candidate.setUTCFullYear(candidate.getUTCFullYear() + 1);
    }
    const diffDays = Math.round((candidate.getTime() - now.getTime()) / 86400_000);
    if (diffDays >= 0 && diffDays <= 14) {
      const res = await recordSignalAndProposal({
        tenantId,
        businessId: brand.businessId,
        brandId: brand.id,
        signalType: 'FESTIVAL_CALENDAR',
        title: `Upcoming moment in ${diffDays}d: ${m.name}`,
        summary: `${m.name} falls on ${candidate.toISOString().slice(0, 10)} — timely window for brand-aligned organic storytelling.`,
        confidence: 0.82,
        severity: diffDays <= 3 ? 'HIGH' : 'INFO',
        timeSensitive: diffDays <= 3,
        sourceRef: 'calendar_moments_v1',
        dedupeKey: `moment:${brand.id}:${candidate.toISOString().slice(0, 10)}:${m.name.toLowerCase().replace(/\s+/g, '_')}`,
        suggestedAction: `Draft a ${brand.name} post tying confirmed value propositions to ${m.name}.`,
        actionType: 'DRAFT_POST',
        rationale: `Timely calendar moments consistently lift relevance when anchored to genuine brand proof.`,
        expectedImpact: 'Improved seasonal impressions and saves without paid spend.',
        riskClass: 'LOW',
        prewrittenDraft: {
          topic: `${brand.name} — ${m.name} Spotlight`,
          coreCopy: `${m.name} is just around the corner! Here is how ${brand.name} helps our community make a practical difference every day. ${brand.positioning || ''}`.trim(),
          cta: `Explore ${brand.name} today`,
          hashtags: [`#${brand.name.replace(/[^a-zA-Z0-9]/g, '')}`, m.tag],
          platforms: Array.isArray(brand.preferredChannels) && brand.preferredChannels.length > 0 ? brand.preferredChannels : ['LINKEDIN'],
        },
      });
      if (res.created) created.push(res.proposal);
    }
  }

  // 2. Audience Sentiment sensing from recent SocialInteraction rows
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600_000);
  const recentInts = await prisma.socialInteraction.findMany({
    where: { tenantId, brandId: brand.id, createdAt: { gte: weekAgo } },
    select: { id: true, sentiment: true },
  });
  const negCount = recentInts.filter((i) => ['NEGATIVE', 'URGENT'].includes(i.sentiment)).length;
  if (recentInts.length >= 3 && negCount / recentInts.length >= 0.25) {
    const res = await recordSignalAndProposal({
      tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      signalType: 'AUDIENCE_SENTIMENT',
      title: `Sentiment spike: ${negCount}/${recentInts.length} negative/urgent interactions in 7d`,
      summary: `Negative or urgent audience feedback exceeded 25% over the past week.`,
      confidence: 0.88,
      severity: 'HIGH',
      timeSensitive: true,
      sourceRef: 'social_interactions_7d',
      rawPayload: { total: recentInts.length, negativeOrUrgent: negCount },
      dedupeKey: `sentiment:${brand.id}:${dateKey}`,
      suggestedAction: 'Review escalated responses and draft a transparent FAQ/clarification post.',
      actionType: 'REPLY_ACTION',
      rationale: 'Addressing recurring audience concerns quickly prevents trust erosion.',
      expectedImpact: 'Reduced repeat complaints and faster resolution SLA.',
      riskClass: 'HIGH',
      prewrittenDraft: { note: 'Review escalated responses in Responses workspace before posting publicly.' },
    });
    if (res.created) created.push(res.proposal);
  }

  // 3. Performance Anomaly detection vs per-brand rolling baseline
  const recentMetrics = await prisma.performanceMetric.findMany({
    where: { tenantId, brandId: brand.id },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  if (recentMetrics.length >= 4) {
    const latestCtr = Number(recentMetrics[0]?.derivedCtr || 0);
    const baselineRows = recentMetrics.slice(1).filter((m) => m.derivedCtr !== null && m.derivedCtr !== undefined);
    if (baselineRows.length >= 3 && latestCtr > 0) {
      const avgCtr = baselineRows.reduce((s, r) => s + Number(r.derivedCtr || 0), 0) / baselineRows.length;
      if (avgCtr > 0 && latestCtr < avgCtr * 0.65) {
        const res = await recordSignalAndProposal({
          tenantId,
          businessId: brand.businessId,
          brandId: brand.id,
          signalType: 'PERFORMANCE_ANOMALY',
          title: `CTR drop detected (${latestCtr.toFixed(2)}% vs ${avgCtr.toFixed(2)}% baseline)`,
          summary: `Latest entry "${recentMetrics[0].label || recentMetrics[0].platform}" underperformed brand rolling CTR baseline by >35%.`,
          confidence: 0.76,
          severity: 'MEDIUM',
          timeSensitive: false,
          sourceRef: 'performance_metrics_baseline',
          rawPayload: { latestCtr, avgCtr },
          dedupeKey: `anomaly:${brand.id}:${dateKey}`,
          suggestedAction: 'Refresh hook & CTA on upcoming content slots and A/B test a new angle.',
          actionType: 'STRATEGY_REVIEW',
          rationale: 'Material CTR dips against baseline indicate hook fatigue or channel mismatch.',
          expectedImpact: 'Recover CTR back toward brand rolling average.',
          riskClass: 'MEDIUM',
          prewrittenDraft: { recommendation: 'Launch a fresh hook test focusing on proof points and clear CTA.' },
        });
        if (res.created) created.push(res.proposal);
      }
    }
  }

  // 4. Token & QA Health sensing
  const [expiringAccounts, recentBlockedQa] = await Promise.all([
    prisma.socialAccount.findMany({
      where: {
        tenantId,
        brandId: brand.id,
        status: 'CONNECTED',
        tokenExpiresAt: { lte: new Date(now.getTime() + 7 * 24 * 3600_000) },
      },
      select: { id: true, platform: true, displayName: true, tokenExpiresAt: true },
    }),
    prisma.qualityGateCheck.count({
      where: { tenantId, brandId: brand.id, passed: false, createdAt: { gte: weekAgo } },
    }),
  ]);
  for (const acc of expiringAccounts) {
    const res = await recordSignalAndProposal({
      tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      signalType: 'TOKEN_HEALTH',
      title: `${acc.platform} token expiring soon (${acc.displayName})`,
      summary: `OAuth token expires ${acc.tokenExpiresAt?.toISOString().slice(0, 10)}. Reconnect or trigger token refresh to prevent publish holds.`,
      confidence: 0.99,
      severity: 'HIGH',
      timeSensitive: true,
      sourceRef: `social_account:${acc.id}`,
      dedupeKey: `tokhealth:${acc.id}:${dateKey}`,
      suggestedAction: 'Run token refresh or reconnect OAuth in Business & Brands.',
      actionType: 'TOKEN_ALERT',
      rationale: 'Expired tokens immediately block native auto-publishing and Insights sync.',
      expectedImpact: 'Zero missed scheduled posts or engagement polling gaps.',
      riskClass: 'HIGH',
    });
    if (res.created) created.push(res.proposal);
  }
  if (recentBlockedQa >= 3) {
    const res = await recordSignalAndProposal({
      tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      signalType: 'QA_HEALTH',
      title: `QA gate blocked ${recentBlockedQa} deliverable(s) in last 7d`,
      summary: 'Elevated QA blocks detected — review active skill instructions or Brand Brain approved claims.',
      confidence: 0.85,
      severity: 'MEDIUM',
      timeSensitive: false,
      sourceRef: 'quality_gate_7d',
      dedupeKey: `qahealth:${brand.id}:${dateKey}`,
      suggestedAction: 'Inspect blocked QA checks and evaluate a skill improvement proposal.',
      actionType: 'STRATEGY_REVIEW',
      rationale: 'Repeated QA failures reduce automation throughput and trigger autonomy demotion.',
      expectedImpact: 'Raise QA pass rate above 92% promotion threshold.',
      riskClass: 'MEDIUM',
    });
    if (res.created) created.push(res.proposal);
  }

  // 5. Trend & Competitor watch signal hook (only when research permissions allow!)
  // Z220: brand.researchPermissions is a Prisma 1-to-many array relation; unwrap first record.
  const perm = Array.isArray(brand.researchPermissions)
    ? brand.researchPermissions[0] || null
    : brand.researchPermissions || null;
  if (perm?.audienceTrends || perm?.competitorResearch) {
    const trendKey = `trend:${brand.id}:${dateKey}`;
    const already = await prisma.proactiveSignal.findUnique({ where: { dedupeKey: trendKey } });
    if (!already) {
      const res = await recordSignalAndProposal({
        tenantId,
        businessId: brand.businessId,
        brandId: brand.id,
        signalType: perm.competitorResearch ? 'COMPETITOR_WATCH' : 'TREND_HASHTAG',
        title: `Scheduled market & trend watch for ${brand.name}`,
        summary: `Research permissions enabled — ready to gather fresh audience trend hashtags and competitor updates.`,
        confidence: 0.72,
        severity: 'INFO',
        timeSensitive: false,
        sourceRef: 'research_permission_enabled',
        dedupeKey: trendKey,
        suggestedAction: `Run live Research Agent sweep for ${brand.name} trends and competitor angles.`,
        actionType: 'CAMPAIGN_IDEA',
        rationale: 'Fresh third-party citations keep content calendar angles grounded in current market discussions.',
        expectedImpact: 'Higher topical relevance with source-verified hooks.',
        riskClass: 'LOW',
      });
      if (res.created) created.push(res.proposal);
    }
  }

  // Auto-execute eligible proposals at L3+ within guardrails (confidence, daily cap, quiet hours, kill switch)
  const quiet = isWithinQuietHours({
    quietHoursStart: brand.tenant?.quietHoursStart,
    quietHoursEnd: brand.tenant?.quietHoursEnd,
    timezone: brand.tenant?.schedulerTimezone,
    now,
  });

  let autoExecuted = 0;
  if (
    !quiet &&
    !brand.tenant?.killSwitchActive &&
    !brand.killSwitchActive &&
    ['L3_AUTO_PUBLISH', 'L4_FULL_LOOP'].includes(brand.autonomyLevel)
  ) {
    const dayStart = new Date(now.getTime() - 24 * 3600_000);
    const executedToday = await prisma.proactiveProposal.count({
      where: { tenantId, brandId: brand.id, status: 'AUTO_EXECUTED', decidedAt: { gte: dayStart } },
    });
    const maxDaily = Number(brand.maxProactivePerDay ?? 4);
    let remainingBudget = Math.max(0, maxDaily - executedToday);

    for (const p of created) {
      if (remainingBudget <= 0) break;
      if (p.confidence < Number(brand.proactiveMinConfidence ?? 0.65)) continue;
      if (p.riskClass !== 'LOW' && brand.autonomyLevel !== 'L4_FULL_LOOP') continue;
      if (p.riskClass === 'HIGH') continue; // High risk always requires human approval!

      const execRes = await executeProactiveProposal({
        tenantId,
        proposalId: p.id,
        autoMode: true,
        correlationId,
      });
      if (execRes?.executed) {
        autoExecuted += 1;
        remainingBudget -= 1;
      }
    }
  }

  // Interrupt alerts ONLY for time-sensitive items (respecting quiet hours)
  if (!quiet) {
    const urgent = created.filter((p) => p.riskClass === 'HIGH');
    for (const u of urgent) {
      await createNotification({
        tenantId,
        businessId: brand.businessId,
        brandId: brand.id,
        type: 'PROACTIVE_REMINDER',
        title: `Action needed: ${u.triggerSummary}`,
        message: `${u.suggestedAction} (${u.rationale})`,
        linkPath: '/automation',
        dedupeKey: `proactive_urgent::${u.id}`,
        metadata: { proposalId: u.id, signalId: u.signalId },
      });
    }
  }

  // Check if brand should auto-demote due to underperforming proactive actions (never silently auto-promote Human Review brands)
  if (created.length > 0) {
    await evaluateBrandAutonomyLadder({ tenantId, brandId: brand.id, applyChange: true, allowPromote: false, correlationId }).catch(() => {});
  }

  return { skipped: false, signalsCreated: created.length, autoExecuted };
}

export async function executeProactiveProposal({ tenantId, proposalId, userId = null, autoMode = false, correlationId = null }) {
  const proposal = await prisma.proactiveProposal.findFirst({
    where: { id: proposalId, tenantId },
    include: { brand: { include: { tenant: { select: { killSwitchActive: true, killSwitchReason: true } } } }, signal: true },
  });
  if (!proposal) return { executed: false, reason: 'Proposal not found.' };
  if (proposal.brand?.tenant?.killSwitchActive || proposal.brand?.killSwitchActive) {
    const haltReason = proposal.brand?.tenant?.killSwitchActive
      ? `Workspace emergency kill switch is active (${proposal.brand.tenant.killSwitchReason || 'Paused globally'}).`
      : `Brand emergency kill switch is active (${proposal.brand?.killSwitchReason || 'Paused'}).`;
    if (autoMode) {
      return { executed: false, haltedByKillSwitch: true, proposal, reason: haltReason };
    }
    throw new ConflictError(`Cannot execute proposal while halted: ${haltReason}`);
  }
  if (['APPROVED', 'EXECUTED', 'AUTO_EXECUTED', 'DISMISSED'].includes(proposal.status)) {
    return { executed: false, proposal, reason: 'Proposal already processed.' };
  }

  let executedContentId = null;
  let executedWorkflowId = null;
  let routedToHumanReview = false;
  let humanReviewReason = null;

  if (proposal.actionType === 'DRAFT_POST' && proposal.prewrittenDraft?.topic) {
    const d = proposal.prewrittenDraft;
    const platforms = Array.isArray(d.platforms) && d.platforms.length ? d.platforms : ['LINKEDIN'];
    const baseCopy = String(d.coreCopy || proposal.suggestedAction || '').trim();
    const baseCta = String(d.cta || 'Learn more').trim();
    const hashtags = Array.isArray(d.hashtags) ? d.hashtags : [];
    const payloadArgs = {
      tenantId,
      businessId: proposal.businessId,
      brandId: proposal.brandId,
      topic: d.topic,
      objective: proposal.suggestedAction,
      platforms,
      idempotencyKey: `proactive_prop:${proposal.id}`,
      userId,
      versionPayload: {
        coreCopy: baseCopy,
        cta: baseCta,
        hashtags,
        platformVariants: platforms.map((plat) => ({
          platform: plat,
          copy: baseCopy,
          cta: baseCta,
          hashtags,
        })),
      },
      correlationId,
    };
    try {
      const item = await createContentRecord({
        ...payloadArgs,
        submitForApproval: !autoMode,
      });
      executedContentId = item.id;
    } catch (err) {
      // Z66: Never dead-end a proactive approval if QA blocks generated copy — save as DRAFT needing human review with clear reason.
      humanReviewReason = err?.message || 'Quality check required manual review before submitting.';
      routedToHumanReview = true;
      const draftItem = await createContentRecord({
        ...payloadArgs,
        submitForApproval: false,
      });
      await prisma.contentItem.update({
        where: { id: draftItem.id },
        data: { status: 'NEEDS_REVIEW', needsReviewReason: humanReviewReason },
      });
      executedContentId = draftItem.id;
    }
  } else if (proposal.actionType === 'CAMPAIGN_IDEA') {
    const wf = await createAndStartWorkflow({
      tenantId,
      businessId: proposal.businessId,
      brandId: proposal.brandId,
      title: `Proactive Research: ${proposal.brand?.name || 'Brand'}`,
      objective: proposal.suggestedAction,
      intent: 'RESEARCH',
      idempotencyKey: `proactive_wf:${proposal.id}`,
      taskDefinitions: [
        {
          assignedCapability: 'research_agent',
          skillCode: 'market_research_synthesis',
          weight: 100,
          objective: proposal.suggestedAction,
          contextPackage: { researchCategory: 'AUDIENCE_TRENDS' },
        },
      ],
      userId,
      correlationId,
    });
    executedWorkflowId = wf.id;
  }

  const updated = await prisma.proactiveProposal.update({
    where: { id: proposal.id },
    data: {
      status: autoMode ? 'AUTO_EXECUTED' : 'EXECUTED',
      executedContentId,
      executedWorkflowId,
      decidedById: userId,
      decidedAt: new Date(),
    },
  });
  await prisma.proactiveSignal.update({
    where: { id: proposal.signalId },
    data: { status: 'EXECUTED' },
  });
  await recordAudit({
    tenantId,
    businessId: proposal.businessId,
    brandId: proposal.brandId,
    actorId: userId,
    actorType: autoMode ? 'SYSTEM' : 'USER',
    action: autoMode ? 'PROACTIVE_PROPOSAL_AUTO_EXECUTED' : 'PROACTIVE_PROPOSAL_APPROVED',
    objectType: 'PROACTIVE_PROPOSAL',
    objectId: proposal.id,
    details: { signalId: proposal.signalId, actionType: proposal.actionType, executedContentId, executedWorkflowId },
    correlationId,
  });

  return {
    executed: true,
    proposal: updated,
    executedContentId,
    executedWorkflowId,
    routedToHumanReview,
    humanReviewReason,
  };
}

export async function runProactiveSensingAllBrands({ tenantId = null, now = new Date(), correlationId = null } = {}) {
  const brands = await prisma.brand.findMany({
    where: { ...(tenantId ? { tenantId } : {}), proactiveEnabled: true },
    select: { id: true, tenantId: true },
    take: 50,
  });
  let totalSignals = 0;
  let totalAutoExecuted = 0;
  for (const b of brands) {
    const r = await runProactiveSensingForBrand({ tenantId: b.tenantId, brandId: b.id, now, correlationId });
    totalSignals += r.signalsCreated || 0;
    totalAutoExecuted += r.autoExecuted || 0;
  }
  return { brandsChecked: brands.length, totalSignals, totalAutoExecuted };
}
