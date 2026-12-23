import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured } from './llmGateway.js';
import { getBrandContextPackage } from './brainService.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import { recordAudit } from './auditService.js';
import { ValidationError } from '../utils/errors.js';

const InsightOutputSchema = z.object({
  summary: z.string(),
  observedFacts: z.array(z.string()),
  trends: z.array(z.string()),
  hypotheses: z.array(z.string()),
  experiments: z.array(z.string()),
  recommendations: z.array(z.string()),
  limitations: z.array(z.string()),
});

function toOptionalInt(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function toOptionalFloat(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Computes derived metrics ONLY when source fields support them (v2.0 Section 16).
 */
export function computeDerivedMetrics(row) {
  const impressions = toOptionalInt(row.impressions);
  const clicks = toOptionalInt(row.clicks);
  const leads = toOptionalInt(row.leads);
  const spend = toOptionalFloat(row.spend);

  const derivedCtr = impressions && impressions > 0 && clicks !== null ? Number(((clicks / impressions) * 100).toFixed(2)) : null;
  const derivedCpm = impressions && impressions > 0 && spend !== null ? Number(((spend / impressions) * 1000).toFixed(2)) : null;
  const derivedCpc = clicks && clicks > 0 && spend !== null ? Number((spend / clicks).toFixed(2)) : null;
  const derivedCpl = leads && leads > 0 && spend !== null ? Number((spend / leads).toFixed(2)) : null;

  return { derivedCtr, derivedCpm, derivedCpc, derivedCpl };
}

export async function importPerformanceMetrics({
  tenantId,
  businessId,
  brandId,
  sourceType = 'MANUAL',
  filename = null,
  periodStart,
  periodEnd,
  currency = 'USD',
  rows = [],
  csvText = null,
  userId,
  correlationId = null,
}) {
  let normalizedRows = rows;
  if (csvText) {
    try {
      normalizedRows = parse(csvText, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
      });
    } catch (err) {
      throw new ValidationError(`Invalid CSV format: ${err.message}`);
    }
  }

  if (!Array.isArray(normalizedRows) || normalizedRows.length === 0) {
    throw new ValidationError('At least one metric row is required.');
  }

  const hasExplicitDates =
    Boolean(periodStart && periodEnd) &&
    !(String(periodStart).startsWith('no-date') || String(periodEnd).startsWith('no-date'));
  const start = hasExplicitDates ? new Date(periodStart) : new Date(0);
  const end = hasExplicitDates ? new Date(periodEnd) : new Date(0);
  if (hasExplicitDates && (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()))) {
    throw new ValidationError('Valid periodStart and periodEnd dates are required when specifying a date range.');
  }

  const validPlatforms = ['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'];
  const rowErrors = [];
  const validatedRows = [];
  const nonNegIntFields = ['impressions', 'reach', 'engagements', 'reactions', 'comments', 'shares', 'clicks', 'linkClicks', 'link_clicks', 'followersGained', 'followers_gained', 'leads'];
  const nonNegFloatFields = ['spend'];

  normalizedRows.forEach((r, idx) => {
    const rowNum = idx + 1;
    const rawPlatform = String(r?.platform ?? '').toUpperCase().trim();
    const labelStr = String(r?.label ?? r?.post ?? r?.campaign ?? '').trim();
    if (!labelStr) {
      rowErrors.push(`Row ${rowNum}: missing label (campaign or post name).`);
    }
    const platform = rawPlatform || 'LINKEDIN';
    if (rawPlatform && !validPlatforms.includes(rawPlatform)) {
      rowErrors.push(`Row ${rowNum}: invalid platform "${rawPlatform}" (allowed: ${validPlatforms.join(', ')}).`);
    }
    for (const field of nonNegIntFields) {
      const rawVal = r?.[field];
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') continue;
      const num = Number(rawVal);
      if (!Number.isFinite(num) || num < 0) {
        rowErrors.push(`Row ${rowNum}: invalid ${field} "${rawVal}" (must be a non-negative number).`);
      }
    }
    for (const field of nonNegFloatFields) {
      const rawVal = r?.[field];
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') continue;
      const num = Number(rawVal);
      if (!Number.isFinite(num) || num < 0) {
        rowErrors.push(`Row ${rowNum}: invalid ${field} "${rawVal}" (must be a non-negative number).`);
      }
    }
    if (r?.periodStart) {
      const ps = new Date(r.periodStart);
      if (Number.isNaN(ps.getTime())) {
        rowErrors.push(`Row ${rowNum}: invalid periodStart date "${r.periodStart}".`);
      }
    }
    if (r?.periodEnd) {
      const pe = new Date(r.periodEnd);
      if (Number.isNaN(pe.getTime())) {
        rowErrors.push(`Row ${rowNum}: invalid periodEnd date "${r.periodEnd}".`);
      }
    }
    validatedRows.push({ r, platform: validPlatforms.includes(platform) ? platform : 'LINKEDIN', labelStr });
  });

  if (rowErrors.length > 0) {
    throw new ValidationError(`Metric import validation failed: ${rowErrors.join(' | ')}`, rowErrors);
  }

  const result = await prisma.$transaction(async (tx) => {
    const metricImport = await tx.metricImport.create({
      data: {
        tenantId,
        businessId,
        brandId,
        sourceType,
        filename,
        periodStart: start,
        periodEnd: end,
        currency,
        rowCount: validatedRows.length,
        importedById: userId,
      },
    });

    const createdMetrics = [];
    for (const { r, platform, labelStr } of validatedRows) {
      const derived = computeDerivedMetrics(r);

      const m = await tx.performanceMetric.create({
        data: {
          tenantId,
          businessId,
          brandId,
          importId: metricImport.id,
          platform,
          contentItemId: r.contentItemId || null,
          campaignId: r.campaignId || null,
          label: labelStr || `${platform} Entry`,
          periodStart: r.periodStart ? new Date(r.periodStart) : start,
          periodEnd: r.periodEnd ? new Date(r.periodEnd) : end,
          impressions: toOptionalInt(r.impressions),
          reach: toOptionalInt(r.reach),
          engagements: toOptionalInt(r.engagements),
          reactions: toOptionalInt(r.reactions),
          comments: toOptionalInt(r.comments),
          shares: toOptionalInt(r.shares),
          clicks: toOptionalInt(r.clicks),
          linkClicks: toOptionalInt(r.linkClicks || r.link_clicks),
          followersGained: toOptionalInt(r.followersGained || r.followers_gained),
          leads: toOptionalInt(r.leads),
          spend: toOptionalFloat(r.spend),
          currency: r.currency || currency,
          ...derived,
          rawMetrics: {
            ...r,
            _hasExplicitDateRange: Boolean((r.periodStart && r.periodEnd) || hasExplicitDates),
          },
        },
      });
      createdMetrics.push(m);
    }

    return { import: metricImport, metrics: createdMetrics };
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    action: 'PERFORMANCE_METRICS_IMPORTED',
    objectType: 'METRIC_IMPORT',
    objectId: result.import.id,
    details: { rowCount: normalizedRows.length, sourceType },
    correlationId,
  });

  return result;
}

export async function generatePerformanceInsights({ tenantId, businessId, brandId, correlationId = null }) {
  const [ctx, metrics, skill] = await Promise.all([
    getBrandContextPackage({ tenantId, businessId, brandId }),
    prisma.performanceMetric.findMany({
      where: { tenantId, businessId, brandId },
      orderBy: { periodEnd: 'desc' },
      take: 50,
    }),
    resolveActiveSkillInstructions({
      code: 'performance_insight_generation',
      tenantId,
      businessId,
      brandId,
    }),
  ]);

  if (metrics.length === 0) {
    const emptyInsight = await prisma.performanceInsight.create({
      data: {
        tenantId,
        businessId,
        brandId,
        summary: `No marketing performance metrics have been imported yet for ${ctx.brand.name}. Import CSV or manual post/campaign metrics in the Performance workspace to unlock CTR, CPC, CPL trends and grounded insights.`,
        observedFacts: [
          `0 imported metric rows found for ${ctx.brand.name}.`,
        ],
        trends: ['Baseline period has not been recorded yet.'],
        hypotheses: ['Connect social performance exports or manual weekly KPI rows to begin identifying high-performing formats and pillars.'],
        experiments: ['Import at least 5–10 recent posts (Impressions, Engagements, Clicks, Leads, Spend) as a 30-day baseline before scaling ad spend.'],
        recommendations: [
          'Go to Performance → Import Metrics / CSV to log your recent LinkedIn, Instagram, Facebook, or X post stats.',
          'Run an Ad Simulation in Performance → Advertising Cost Simulation if you need pre-spend estimates before live campaign data arrives.',
        ],
        limitations: ['No fabricated metrics: KPIs, CTR, and CPL cannot be calculated until at least one real metric record is imported.'],
      },
    });
    return { ...emptyInsight, metricsCount: 0 };
  }

  const totals = metrics.reduce(
    (acc, m) => {
      acc.impressions += m.impressions || 0;
      acc.reach += m.reach || 0;
      acc.engagements += m.engagements || 0;
      acc.clicks += m.clicks || 0;
      acc.leads += m.leads || 0;
      acc.spend += m.spend || 0;
      return acc;
    },
    { impressions: 0, reach: 0, engagements: 0, clicks: 0, leads: 0, spend: 0 }
  );

  const isMetricMissingDates = (m) => {
    const raw = m?.rawMetrics && typeof m.rawMetrics === 'object' ? m.rawMetrics : {};
    if (raw._hasExplicitDateRange === false) return true;
    const ps = m?.periodStart ? new Date(m.periodStart).getTime() : 0;
    const pe = m?.periodEnd ? new Date(m.periodEnd).getTime() : 0;
    return !ps || !pe || ps <= 86400000 || pe <= 86400000;
  };
  const anyDated = metrics.some((m) => !isMetricMissingDates(m));
  const dateRangeNote = anyDated
    ? 'Use ONLY the explicit periodStart and periodEnd dates present on dated rows; mark undated rows as having no date range.'
    : 'no date range on imported metrics';

  const systemPrompt = `You are the Performance Analyst specialist agent.
${skill ? `Active Skill Instructions (v${skill.version}, ${skill.scope}): ${skill.instructions}` : ''}
Analyze the brand's imported marketing metrics.
STRICT ANALYTICAL RULES (v2.0 Section 16):
- Clearly separate observedFacts (strictly grounded in the numbers provided) from hypotheses (possible causes).
- Do NOT claim causation solely from correlation.
- Note metric definition/sample size limitations honestly.
- Always use the EXACT full brandName verbatim — NEVER truncate or shorten it.
- ${anyDated
    ? 'Always use the explicit periodStart and periodEnd ISO dates present on rows when naming dates; NEVER infer a year like 2018 from short label tokens like "Dec18".'
    : 'CRITICAL (Z48): These imported metrics have NO date range. State "no date range on imported metrics" verbatim — NEVER invent or fabricate a 30-day window or reporting dates from currentDate.'}
Return JSON: { summary, observedFacts: string[], trends: string[], hypotheses: string[], experiments: string[], recommendations: string[], limitations: string[] }.`;

  const userPrompt = JSON.stringify({
    brandName: ctx.brand.name,
    dateRangeNote,
    totals,
    recordCount: metrics.length,
    sampleRecords: metrics.slice(0, 15).map((m) => {
      const undated = isMetricMissingDates(m);
      return {
        platform: m.platform,
        label: m.label,
        ...(undated
          ? { periodStart: null, periodEnd: null }
          : {
              periodStart: new Date(m.periodStart).toISOString().slice(0, 10),
              periodEnd: new Date(m.periodEnd).toISOString().slice(0, 10),
            }),
        impressions: m.impressions,
        engagements: m.engagements,
        clicks: m.clicks,
        leads: m.leads,
        spend: m.spend,
        ctr: m.derivedCtr,
        cpc: m.derivedCpc,
        cpl: m.derivedCpl,
      };
    }),
  });

  const result = await generateStructured({
    capability: 'default',
    systemPrompt,
    userPrompt,
    schema: InsightOutputSchema,
    temperature: 0.2,
    offlineFallback: () => {
      const avgCtr = totals.impressions > 0 ? ((totals.clicks / totals.impressions) * 100).toFixed(2) : 'N/A';
      return {
        summary: `Analyzed ${metrics.length} imported metric records for ${ctx.brand.name} (${anyDated ? 'dated metrics' : 'no date range on imported metrics'}) totaling ${totals.impressions.toLocaleString()} impressions, ${totals.clicks.toLocaleString()} clicks, and ${totals.leads.toLocaleString()} leads.`,
        observedFacts: [
          `Total recorded impressions: ${totals.impressions.toLocaleString()}; total clicks: ${totals.clicks.toLocaleString()} (aggregate CTR: ${avgCtr}%).`,
          `Total recorded engagements: ${totals.engagements.toLocaleString()}; total leads: ${totals.leads.toLocaleString()}.`,
          ...(anyDated ? [] : ['Date range: no date range on imported metrics.']),
        ],
        trends: [`${metrics[0].platform} contributed the recorded activity (${metrics[0].label}).`],
        hypotheses: ['Higher CTR entries may reflect stronger opening hooks or tighter audience-channel alignment (correlation only; requires A/B validation).'],
        experiments: ['Test two distinct opening hooks on your primary platform while holding creative format constant for 14 days.'],
        recommendations: ['Double down on top-engaging content pillars while refreshing underperforming CTAs.'],
        limitations: [
          `Analysis covers ${metrics.length} manually imported records${anyDated ? '' : ' (no date range on imported metrics)'}; attribution windows and organic vs paid splits may differ across platforms.`,
        ],
      };
    },
  });

  if (!anyDated) {
    const joined = JSON.stringify(result.data).toLowerCase();
    if (!joined.includes('no date range')) {
      result.data.limitations = [
        'Date range limitation: no date range on imported metrics.',
        ...(Array.isArray(result.data.limitations) ? result.data.limitations : []),
      ];
      if (!String(result.data.summary || '').toLowerCase().includes('no date range')) {
        result.data.summary = `${result.data.summary} (no date range on imported metrics).`;
      }
    }
  }

  const insight = await prisma.performanceInsight.create({
    data: {
      tenantId,
      businessId,
      brandId,
      ...result.data,
    },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorType: 'AGENT',
    action: 'PERFORMANCE_INSIGHT_GENERATED',
    objectType: 'PERFORMANCE_INSIGHT',
    objectId: insight.id,
    correlationId,
  });

  return insight;
}
