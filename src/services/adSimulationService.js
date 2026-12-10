import { prisma } from '../config/db.js';
import { recordAudit } from './auditService.js';
import { ValidationError } from '../utils/errors.js';

const CALCULATION_VERSION = '1.0.0';

/**
 * Pure deterministic calculation engine strictly implementing v2.0 Section 17.2:
 * - impressions = (budget / CPM) * 1000
 * - clicks = impressions * CTR
 * - leads = clicks * landing_page_conversion_rate
 * - CPC = budget / clicks when clicks > 0
 * - CPL = budget / leads when leads > 0
 * - estimated_reach = impressions / average_frequency only when supplied/assumed and labelled
 */
export function calculateChannelScenario({ budget, cpm, ctr, cvr, avgFrequency = null }) {
  if (budget <= 0 || cpm <= 0) {
    throw new ValidationError('Budget and CPM must be greater than zero.');
  }
  const impressions = Math.round((budget / cpm) * 1000);
  const clicks = Math.round(impressions * ctr);
  const leads = Math.round(clicks * cvr);
  const cpc = clicks > 0 ? Number((budget / clicks).toFixed(2)) : null;
  const cpl = leads > 0 ? Number((budget / leads).toFixed(2)) : null;
  const estimatedReach = avgFrequency && avgFrequency > 0 ? Math.round(impressions / avgFrequency) : null;

  return {
    budget: Number(budget.toFixed(2)),
    cpm: Number(cpm.toFixed(2)),
    ctrPct: Number((ctr * 100).toFixed(2)),
    cvrPct: Number((cvr * 100).toFixed(2)),
    impressions,
    estimatedReach,
    reachLabelledAssumption: avgFrequency ? `Assumed average frequency ${avgFrequency}x` : null,
    clicks,
    leads,
    cpc,
    cpl,
  };
}

const SUPPORTED_AD_CHANNELS = ['META_ADS', 'INSTAGRAM_ADS', 'GOOGLE_ADS', 'LINKEDIN_ADS'];

function toPrismaAdChannel(ch) {
  return ch === 'INSTAGRAM_ADS' ? 'META_ADS' : ch;
}

function formatAdChannelLabel(ch) {
  switch (ch) {
    case 'INSTAGRAM_ADS':
      return 'Instagram Ads';
    case 'LINKEDIN_ADS':
      return 'LinkedIn Ads';
    case 'GOOGLE_ADS':
      return 'Google Ads';
    case 'META_ADS':
      return 'Meta Ads';
    default:
      return String(ch || 'MULTI_CHANNEL').replace(/_/g, ' ');
  }
}

export async function runAdSimulation({
  tenantId,
  businessId,
  brandId,
  channel,
  channels = null,
  objective = 'LEADS',
  geography = 'North America / Global Tier-1',
  audience = 'Target ICP',
  durationDays = 30,
  totalBudget,
  currency = 'USD',
  offerContext = '',
  customAssumptions = null,
  userId = null,
  correlationId = null,
}) {
  if (!totalBudget || totalBudget <= 0) {
    throw new ValidationError('Total budget must be greater than zero.');
  }
  if (!durationDays || durationDays <= 0) {
    throw new ValidationError('Duration in days must be greater than zero.');
  }

  const dailyBudget = Number((totalBudget / durationDays).toFixed(2));
  const requestedList = Array.isArray(channels)
    ? Array.from(new Set(channels.filter((c) => SUPPORTED_AD_CHANNELS.includes(c))))
    : [];
  const targetChannels =
    requestedList.length > 0
      ? requestedList
      : channel === 'MULTI_CHANNEL'
      ? ['META_ADS', 'GOOGLE_ADS', 'LINKEDIN_ADS']
      : [channel];

  // Fetch matching benchmarks (Instagram Ads placement calibrates from META_ADS benchmark reference)
  const dbLookupChannels = Array.from(new Set(targetChannels.map(toPrismaAdChannel)));
  const allBenchmarks = await prisma.benchmarkReference.findMany({
    where: { channel: { in: dbLookupChannels } },
  });

  const channelBreakdowns = [];
  const benchmarkSnapshots = [];

  // Allocation weights: preserve default 3-channel split or normalize proportionally across requested subset
  const baseWeightMap =
    objective === 'LEADS'
      ? { LINKEDIN_ADS: 0.4, GOOGLE_ADS: 0.35, META_ADS: 0.25, INSTAGRAM_ADS: 0.25 }
      : { META_ADS: 0.45, INSTAGRAM_ADS: 0.45, GOOGLE_ADS: 0.3, LINKEDIN_ADS: 0.25 };
  const rawWeightSum = targetChannels.reduce((acc, ch) => acc + (baseWeightMap[ch] || 1 / targetChannels.length), 0);
  const allocationWeights = Object.fromEntries(
    targetChannels.map((ch) => [
      ch,
      targetChannels.length === 1
        ? 1.0
        : (baseWeightMap[ch] || 1 / targetChannels.length) / (rawWeightSum || 1),
    ])
  );

  for (const ch of targetChannels) {
    const lookupCh = toPrismaAdChannel(ch);
    const matched =
      allBenchmarks.find((b) => b.channel === lookupCh && b.objective === objective) ||
      allBenchmarks.find((b) => b.channel === lookupCh) ||
      null;

    const isInstagramPlacement = ch === 'INSTAGRAM_ADS';
    const cpmScale = isInstagramPlacement ? 1.06 : 1.0;
    const ctrScale = isInstagramPlacement ? 0.92 : 1.0;
    const cvrScale = isInstagramPlacement ? 0.9 : 1.0;

    const chBudget = Number((totalBudget * (allocationWeights[ch] || 1 / targetChannels.length)).toFixed(2));
    const useCustom = customAssumptions && (customAssumptions.cpm || customAssumptions.ctr || customAssumptions.cvr);

    const cpmBase = Number(customAssumptions?.cpm || (matched?.cpmBase || 15) * cpmScale);
    const ctrBase = Number(customAssumptions?.ctr || (matched?.ctrBase || 0.012) * ctrScale);
    const cvrBase = Number(customAssumptions?.cvr || (matched?.cvrBase || 0.04) * cvrScale);
    const freq = customAssumptions?.avgFrequency ?? matched?.avgFrequency ?? null;

    // Conservative (Low outcome: higher CPM, lower CTR/CVR), Base, Optimistic (High outcome: lower CPM, higher CTR/CVR)
    const lowScenario = calculateChannelScenario({
      budget: chBudget,
      cpm: matched && !useCustom ? matched.cpmHigh * cpmScale : cpmBase * 1.35,
      ctr: matched && !useCustom ? matched.ctrLow * ctrScale : ctrBase * 0.7,
      cvr: matched && !useCustom ? matched.cvrLow * cvrScale : cvrBase * 0.65,
      avgFrequency: freq,
    });

    const baseScenario = calculateChannelScenario({
      budget: chBudget,
      cpm: cpmBase,
      ctr: ctrBase,
      cvr: cvrBase,
      avgFrequency: freq,
    });

    const highScenario = calculateChannelScenario({
      budget: chBudget,
      cpm: matched && !useCustom ? matched.cpmLow * cpmScale : cpmBase * 0.75,
      ctr: matched && !useCustom ? matched.ctrHigh * ctrScale : ctrBase * 1.35,
      cvr: matched && !useCustom ? matched.cvrHigh * cvrScale : cvrBase * 1.4,
      avgFrequency: freq,
    });

    benchmarkSnapshots.push({
      channel: ch,
      channelLabel: formatAdChannelLabel(ch),
      sourceType: useCustom ? 'USER_ILLUSTRATIVE_ASSUMPTIONS' : matched ? 'BENCHMARK_REFERENCE' : 'ILLUSTRATIVE_FALLBACK',
      sourceName: useCustom
        ? 'User-supplied custom assumptions'
        : matched?.sourceName
        ? isInstagramPlacement
          ? `${matched.sourceName} (Instagram placement)`
          : matched.sourceName
        : 'Illustrative baseline',
      sourceUrl: matched?.sourceUrl || null,
      observedDate: matched?.observedDate || new Date().toISOString(),
      applicabilityNotes: isInstagramPlacement
        ? 'Calibrated from META_ADS benchmark reference for Instagram Feed/Stories/Reels placement dynamics.'
        : matched?.applicabilityNotes || 'No exact benchmark matched; illustrative editable assumptions used.',
    });

    channelBreakdowns.push({
      channel: ch,
      channelLabel: formatAdChannelLabel(ch),
      recommendedAllocationPct: Math.round((allocationWeights[ch] || 1) * 100),
      allocatedBudget: chBudget,
      low: lowScenario,
      base: baseScenario,
      high: highScenario,
    });
  }

  const aggregateScenario = (tier) => {
    const impressions = channelBreakdowns.reduce((s, c) => s + c[tier].impressions, 0);
    const clicks = channelBreakdowns.reduce((s, c) => s + c[tier].clicks, 0);
    const leads = channelBreakdowns.reduce((s, c) => s + c[tier].leads, 0);
    const reachSum = channelBreakdowns.every((c) => c[tier].estimatedReach !== null)
      ? channelBreakdowns.reduce((s, c) => s + (c[tier].estimatedReach || 0), 0)
      : null;
    return {
      budget: totalBudget,
      impressions,
      estimatedReach: reachSum,
      clicks,
      leads,
      cpc: clicks > 0 ? Number((totalBudget / clicks).toFixed(2)) : null,
      cpl: leads > 0 ? Number((totalBudget / leads).toFixed(2)) : null,
    };
  };

  const scenarios = {
    displayChannel: channel,
    requestedChannels: targetChannels,
    low: aggregateScenario('low'),
    base: aggregateScenario('base'),
    high: aggregateScenario('high'),
    channelBreakdown: channelBreakdowns,
  };

  const uncertaintyFactors = [
    'Estimates are non-binding pre-spend models and NOT guaranteed outcomes.',
    'Live auction CPM/CPC fluctuates based on seasonality, creative thumbstop rate, and competitor bidding.',
    'Landing page speed, offer-market fit, and conversion tracking fidelity strongly impact realized CPL.',
    'MVP boundary: simulation and planning only — no live ad account spending or bidding is executed.',
  ];

  const sim = await prisma.adSimulation.create({
    data: {
      tenantId,
      businessId,
      brandId,
      channel: toPrismaAdChannel(channel),
      objective,
      geography,
      audience,
      durationDays,
      totalBudget,
      dailyBudget,
      currency,
      offerContext,
      assumptions: {
        requestedChannel: channel,
        requestedChannels: targetChannels,
        customAssumptions: customAssumptions || null,
        formulas: {
          impressions: '(budget / CPM) * 1000',
          clicks: 'impressions * CTR',
          leads: 'clicks * landing_page_conversion_rate',
          CPC: 'budget / clicks',
          CPL: 'budget / leads',
          estimated_reach: 'impressions / average_frequency (when supplied)',
        },
      },
      benchmarkSnapshot: benchmarkSnapshots,
      calculationVersion: CALCULATION_VERSION,
      scenarios,
      confidence: customAssumptions ? 'LOW' : 'MEDIUM',
      uncertaintyFactors,
      createdById: userId,
    },
  });

  // Persist normalized AdSimulationScenario rows for each channel and tier
  const scenarioRows = [];
  for (const ch of channelBreakdowns) {
    for (const tier of ['low', 'base', 'high']) {
      const s = ch[tier];
      scenarioRows.push({
        tenantId,
        simulationId: sim.id,
        tier: tier.toUpperCase(),
        channel: toPrismaAdChannel(ch.channel),
        allocatedBudget: ch.allocatedBudget,
        cpm: s.cpm,
        ctrPct: s.ctrPct,
        cvrPct: s.cvrPct,
        impressions: s.impressions,
        estimatedReach: s.estimatedReach,
        clicks: s.clicks,
        leads: s.leads,
        cpc: s.cpc,
        cpl: s.cpl,
      });
    }
  }
  if (scenarioRows.length > 0) {
    await prisma.adSimulationScenario.createMany({ data: scenarioRows });
  }

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    action: 'AD_SIMULATION_CREATED',
    objectType: 'AD_SIMULATION',
    objectId: sim.id,
    details: { channel, totalBudget, currency },
    correlationId,
  });

  return sim;
}
