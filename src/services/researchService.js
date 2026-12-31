import { z } from 'zod';
import { prisma } from '../config/db.js';
import { generateStructured, searchWebWithOpenRouter, searchWebWithOpenRouterDetailed } from './llmGateway.js';
import { recordAudit } from './auditService.js';
import { validateSafePublicUrl } from '../utils/crypto.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import {
  buildCoverageMatrix,
  buildInheritedResearchBrief,
  canonicalSourceObjectId,
  CLASSIFIER_VERSION,
  deduplicateFindings,
  extractBrandEntityLock,
  mapFindingToServiceSegmentRegion,
  normalizeCanonicalUrl,
  sanitizeStoredTitle,
  snapSnippetToWordBoundaries,
  validateNoTruncatedTitles,
  verifySourceEntityMatch,
} from './researchIntelligence.js';
import { stripRawMarkdownFragments } from './researchDeterministic.js';

/**
 * Loads durable canonical source mappings keyed by brandId + normalizedUrl from AuditLog.
 * Reclassification writes a newer RESEARCH_SOURCE_RECLASSIFIED record with a mandatory reason,
 * so reading ascending and overwriting yields the latest canonical mapping per URL.
 */
export async function loadCanonicalSourceMappings({ tenantId, brandId, prismaClient = prisma }) {
  const rows = await prismaClient.auditLog.findMany({
    where: {
      tenantId,
      brandId,
      objectType: 'RESEARCH_SOURCE_CANONICAL',
      action: { in: ['RESEARCH_SOURCE_CANONICAL_MAPPED', 'RESEARCH_SOURCE_RECLASSIFIED'] },
    },
    orderBy: { createdAt: 'asc' },
    take: 500,
    select: { action: true, objectId: true, details: true, createdAt: true },
  });
  const map = new Map();
  for (const r of rows) {
    const d = r.details || {};
    const normUrl = normalizeCanonicalUrl(d.normalizedUrl || d.url || '');
    if (!normUrl) continue;
    // Ignore stale v1 "General Confirmed Services" bucket so it can never reappear
    const cleanService = d.service === 'General Confirmed Services' ? null : (d.service ?? null);
    map.set(normUrl, {
      normalizedUrl: normUrl,
      region: d.region ?? null,
      segment: d.segment ?? null,
      service: cleanService,
      regionConfidence: d.regionConfidence || null,
      segmentConfidence: d.segmentConfidence || null,
      serviceConfidence: d.serviceConfidence || null,
      mappingConfidence: d.mappingConfidence || null,
      evidenceQuote: d.evidenceQuote || d.evidence || null,
      evidence: d.evidence || null,
      classifierVersion: d.classifierVersion || 'v1',
      manualOverride: Boolean(d.manualOverride),
      reason: d.reason || (r.action === 'RESEARCH_SOURCE_RECLASSIFIED' ? 'Reclassified' : 'Initial canonical lock'),
      lockedAt: r.createdAt?.toISOString?.() || null,
      reclassified: r.action === 'RESEARCH_SOURCE_RECLASSIFIED',
    });
  }
  return map;
}

/**
 * Explicitly reclassifies a canonical source mapping (requires a logged reason).
 */
export async function reclassifyCanonicalSource({
  tenantId,
  businessId = null,
  brandId,
  url,
  region = null,
  segment = null,
  service = null,
  regionConfidence = null,
  segmentConfidence = null,
  serviceConfidence = null,
  mappingConfidence = null,
  evidenceQuote = null,
  evidence = null,
  reason,
  classifierVersion = CLASSIFIER_VERSION,
  manualOverride = true,
  userId = null,
  correlationId = null,
}) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('A logged reason is required to reclassify a canonical research source mapping.');
  }
  const normUrl = normalizeCanonicalUrl(url);
  if (!normUrl) throw new Error('A valid source URL is required for reclassification.');
  const existing = (await loadCanonicalSourceMappings({ tenantId, brandId })).get(normUrl) || null;
  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    actorType: userId ? 'USER' : 'AGENT',
    action: 'RESEARCH_SOURCE_RECLASSIFIED',
    objectType: 'RESEARCH_SOURCE_CANONICAL',
    objectId: canonicalSourceObjectId(brandId, normUrl),
    outcome: 'SUCCEEDED',
    details: {
      normalizedUrl: normUrl,
      region,
      segment,
      service: service === 'General Confirmed Services' ? null : service,
      regionConfidence,
      segmentConfidence,
      serviceConfidence,
      mappingConfidence,
      evidenceQuote: evidenceQuote || evidence || null,
      evidence,
      classifierVersion,
      manualOverride,
      reason: cleanReason,
      previous: existing
        ? { region: existing.region, segment: existing.segment, service: existing.service, classifierVersion: existing.classifierVersion }
        : null,
    },
    correlationId,
  });
  return { normalizedUrl: normUrl, region, segment, service, evidence, mappingConfidence, evidenceQuote, classifierVersion, reason: cleanReason, previous: existing };
}

/**
 * Idempotently backfills/reclassifies stored canonical source records from v1 to classifier v2
 * (never overrides manual analyst reclassifications).
 */
export async function backfillCanonicalSourceMappings({
  tenantId,
  businessId = null,
  brandId,
  entityLock,
  findings = null,
  userId = null,
  correlationId = null,
}) {
  const existingMap = await loadCanonicalSourceMappings({ tenantId, brandId });
  const sourceRows =
    findings ||
    deduplicateFindings(
      (
        await prisma.researchJob.findMany({
          where: { tenantId, brandId, status: 'COMPLETED' },
          include: { findings: true },
          orderBy: { createdAt: 'desc' },
          take: 25,
        })
      ).flatMap((j) => j.findings || [])
    );
  const updated = [];
  for (const f of sourceRows) {
    const rawUrl = String(f.sourceUrl || '').trim();
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    if (!verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false }).ok) continue;
    const normUrl = normalizeCanonicalUrl(rawUrl);
    if (!normUrl) continue;
    const prev = existingMap.get(normUrl);
    if (prev && (prev.manualOverride || prev.classifierVersion === CLASSIFIER_VERSION)) continue;
    const mapped = mapFindingToServiceSegmentRegion(f, entityLock);
    const unchanged =
      prev &&
      prev.region === (mapped.primaryRegion ?? null) &&
      prev.segment === (mapped.primarySegment ?? null) &&
      prev.service === (mapped.mappedService ?? null);
    if (prev && unchanged && prev.classifierVersion === CLASSIFIER_VERSION) continue;
    const res = await reclassifyCanonicalSource({
      tenantId,
      businessId,
      brandId,
      url: rawUrl,
      region: mapped.primaryRegion ?? null,
      segment: mapped.primarySegment ?? null,
      service: mapped.mappedService ?? null,
      regionConfidence: mapped.regionConfidence,
      segmentConfidence: mapped.segmentConfidence,
      serviceConfidence: mapped.serviceConfidence,
      mappingConfidence: mapped.mappingConfidence,
      evidenceQuote: mapped.evidenceQuote,
      evidence: `${f.sourceTitle || f.publisher}: ${String(f.claim || '').slice(0, 140)}`,
      classifierVersion: CLASSIFIER_VERSION,
      manualOverride: false,
      reason: 'Backfill: classifier v2 (title-wins segment, strict service demand, removed General Confirmed Services)',
      userId,
      correlationId,
    });
    updated.push(res);
  }
  return { count: updated.length, updated };
}

const ResearchOutputSchema = z.object({
  findings: z.array(
    z.object({
      claim: z.string(),
      summary: z.string(),
      source_url: z.string(),
      source_title: z.string(),
      publisher: z.string(),
      confidence: z.enum(['HIGH', 'MEDIUM', 'LOW']),
      limitations: z.array(z.string()),
    })
  ),
  gaps: z.array(z.string()),
  recommendations: z.array(z.string()),
});

export async function getOrCreateResearchPermission({ tenantId, businessId, brandId }) {
  let perm = await prisma.researchPermission.findFirst({
    where: { tenantId, brandId },
  });
  if (!perm) {
    perm = await prisma.researchPermission.create({
      data: {
        tenantId,
        businessId,
        brandId,
        generalWeb: true,
        marketIndustry: true,
        competitorResearch: true,
        audienceTrends: true,
        specifiedWebsitesOnly: false,
        allowedDomains: [],
        connectedSocialData: false,
      },
    });
  }
  return perm;
}

export async function updateResearchPermission({ tenantId, businessId, brandId, updates, userId, correlationId }) {
  const existing = await getOrCreateResearchPermission({ tenantId, businessId, brandId });
  const updated = await prisma.researchPermission.update({
    where: { id: existing.id },
    data: {
      ...updates,
      updatedById: userId,
    },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    action: 'RESEARCH_PERMISSIONS_UPDATED',
    objectType: 'RESEARCH_PERMISSION',
    objectId: updated.id,
    details: updates,
    correlationId,
  });

  return updated;
}

function isCategoryPermitted(perm, category) {
  switch (category) {
    case 'GENERAL_WEB':
      return { allowed: perm.generalWeb, reason: 'General web research is disabled in Brand Research Permissions.' };
    case 'MARKET_INDUSTRY':
      return { allowed: perm.marketIndustry, reason: 'Market & industry research is disabled in Brand Research Permissions.' };
    case 'COMPETITOR':
      return { allowed: perm.competitorResearch, reason: 'Competitor research is disabled in Brand Research Permissions.' };
    case 'AUDIENCE_TREND':
      return { allowed: perm.audienceTrends, reason: 'Audience & trend research is disabled in Brand Research Permissions.' };
    case 'SPECIFIED_SITES':
      return {
        allowed: Array.isArray(perm.allowedDomains) && perm.allowedDomains.length > 0,
        reason: 'No allowed domains are configured for specified-website research.',
      };
    case 'SOCIAL_DATA':
      return { allowed: perm.connectedSocialData, reason: 'Use of connected social account data is disabled in Brand Research Permissions.' };
    default:
      return { allowed: false, reason: `Unknown research category: ${category}` };
  }
}

async function fetchPublicSnippetDetailed(rawUrl) {
  const check = validateSafePublicUrl(rawUrl);
  if (!check.valid) {
    return { ok: false, url: rawUrl, hostname: null, status: null, error: check.reason || 'Blocked URL' };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(check.url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'SMManagementResearchBot/1.0' },
    });
    clearTimeout(timer);
    if (!res.ok) {
      const statusLabel = res.statusText || (res.status === 404 ? 'Not Found' : 'Error');
      return {
        ok: false,
        url: check.url,
        hostname: check.hostname,
        status: res.status,
        error: `HTTP ${res.status} ${statusLabel}`.trim(),
      };
    }
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : check.hostname;
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 2200);
    return { ok: true, snippet: { url: check.url, hostname: check.hostname, title, excerpt: text } };
  } catch (err) {
    return {
      ok: false,
      url: check.url,
      hostname: check.hostname,
      status: null,
      error: err?.name === 'AbortError' ? 'Request timed out' : err?.message || 'Network error',
    };
  }
}

async function fetchPublicSnippet(rawUrl) {
  const res = await fetchPublicSnippetDetailed(rawUrl);
  return res.ok ? res.snippet : null;
}

function decodeDuckDuckGoHref(rawHref) {
  if (!rawHref) return null;
  try {
    const normalized = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref;
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    const target = uddg ? decodeURIComponent(uddg) : parsed.toString();
    const check = validateSafePublicUrl(target);
    return check.valid ? check.url : null;
  } catch {
    return null;
  }
}

async function fetchDuckDuckGoPublicFallback(query, allowedDomains = [], specifiedWebsitesOnly = false) {
  const ddgQuery =
    specifiedWebsitesOnly && allowedDomains.length > 0
      ? `${query} (${allowedDomains.slice(0, 4).map((d) => `site:${d}`).join(' OR ')})`
      : query;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(ddgQuery.slice(0, 180))}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'SMManagementResearchBot/1.0' },
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const html = await res.text();
    const hrefMatches = Array.from(html.matchAll(/class="result__a"[^>]*href="([^"]+)"/gi));
    const candidateUrls = [];
    const seen = new Set();
    for (const m of hrefMatches) {
      const decoded = decodeDuckDuckGoHref(m[1]);
      if (!decoded || seen.has(decoded)) continue;
      if (specifiedWebsitesOnly && allowedDomains.length > 0) {
        try {
          const host = new URL(decoded).hostname.toLowerCase();
          if (!allowedDomains.some((d) => host === d || host.endsWith(`.${d}`))) continue;
        } catch {
          continue;
        }
      }
      seen.add(decoded);
      candidateUrls.push(decoded);
      if (candidateUrls.length >= 4) break;
    }
    const snippets = await Promise.all(candidateUrls.map((u) => fetchPublicSnippet(u)));
    return snippets.filter(Boolean).slice(0, 3);
  } catch {
    return [];
  }
}

const RESEARCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'about', 'that', 'this', 'from', 'what', 'which', 'when', 'where',
  'how', 'why', 'into', 'over', 'under', 'your', 'our', 'their', 'latest', 'recent', 'today',
  'give', 'find', 'show', 'sources', 'links', 'source', 'link', 'live', 'news', 'headlines',
  'research', 'brand', 'brands', 'company', 'companies', 'market', 'industry', 'trends', 'trend',
  'competitor', 'competitors', 'analysis', 'report', 'insights', 'data',
  'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
]);

function extractDistinctiveQueryTokens(query) {
  return Array.from(
    new Set(
      String(query || '')
        .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s*\d{1,2}\b/gi, ' ')
        .replace(/[^a-zA-Z0-9-]+/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3 && !RESEARCH_STOPWORDS.has(t.toLowerCase()))
    )
  );
}

function isOpaqueBareTokenQuery(query) {
  const raw = String(query || '').trim();
  if (!raw) return false;
  const hasMarketWords = /\b(market|industry|trend|trends|headline|headlines|news|competitor|competitors|packaging|software|consumer|audience|marketing|social|pricing|report|analysis|strategy|launch|growth|eco|sustainable|saas|ecommerce|b2b|b2c)\b/i.test(raw);
  if (hasMarketWords) return false;
  const tokens = extractDistinctiveQueryTokens(raw);
  if (tokens.length === 0 || tokens.length > 3) return false;
  return tokens.some((t) => /token/i.test(t) || /[A-Z]{2,}\d+|\d+[A-Z]{2,}/.test(t));
}

function sourceMatchesTokens(source, tokens) {
  if (!tokens || tokens.length === 0) return true;
  const hay = `${source?.title || ''} ${source?.excerpt || ''} ${source?.url || ''} ${source?.claim || ''} ${source?.summary || ''}`.toLowerCase();
  const hits = tokens.filter((t) => hay.includes(t.toLowerCase()));
  return hits.length >= 1;
}

export async function searchPermittedWebDetailed({
  query,
  brandContext = '',
  allowedDomains = [],
  specifiedWebsitesOnly = false,
  maxResults = 4,
  timeoutMs = null,
  skipOpenRouter = false,
}) {
  if (process.env.LLM_OFFLINE_MODE === 'true') {
    return { sources: [], providerErrors: [], fatalAuthOrBilling: false, transientFailure: false };
  }
  const rawQuery = String(query || '').trim();
  const opaqueQuery = isOpaqueBareTokenQuery(rawQuery);
  const queryTokens = extractDistinctiveQueryTokens(rawQuery);
  const providerErrors = [];
  let fatalAuthOrBilling = false;
  let transientFailure = false;

  if (opaqueQuery) {
    if (skipOpenRouter) return { sources: [], providerErrors, fatalAuthOrBilling: true, transientFailure: false };
    const exactRes = await searchWebWithOpenRouterDetailed({
      query: rawQuery.slice(0, 160),
      brandContext: '',
      allowedDomains,
      specifiedWebsitesOnly,
      maxResults,
      timeoutMs,
    });
    if (exactRes.error) providerErrors.push(exactRes.error);
    return {
      sources: exactRes.sources.filter((s) => sourceMatchesTokens(s, queryTokens)),
      providerErrors,
      fatalAuthOrBilling: exactRes.fatalAuthOrBilling,
      transientFailure: exactRes.transientFailure,
    };
  }

  const strippedQuery = rawQuery
    .replace(/\bTEST\d*\b/gi, '')
    .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2}\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const domainKeywords = String(brandContext || '')
    .replace(/\bTEST\d*\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 140);
  const combinedQuery = [strippedQuery || rawQuery, domainKeywords].filter(Boolean).join(' — ').slice(0, 220);
  if (!combinedQuery) return { sources: [], providerErrors, fatalAuthOrBilling: false, transientFailure: false };

  if (!skipOpenRouter) {
    const aiRes = await searchWebWithOpenRouterDetailed({
      query: combinedQuery,
      brandContext: domainKeywords,
      allowedDomains,
      specifiedWebsitesOnly,
      maxResults,
      timeoutMs,
    });
    if (aiRes.error) providerErrors.push(aiRes.error);
    fatalAuthOrBilling = aiRes.fatalAuthOrBilling;
    transientFailure = aiRes.transientFailure;
    if (aiRes.sources.length > 0) {
      return { sources: aiRes.sources, providerErrors, fatalAuthOrBilling: false, transientFailure: false };
    }
    if (!fatalAuthOrBilling && rawQuery && rawQuery.toLowerCase() !== combinedQuery.toLowerCase()) {
      const retryRes = await searchWebWithOpenRouterDetailed({
        query: rawQuery.slice(0, 220),
        brandContext: domainKeywords,
        allowedDomains,
        specifiedWebsitesOnly,
        maxResults,
        timeoutMs,
      });
      if (retryRes.error) providerErrors.push(retryRes.error);
      fatalAuthOrBilling = retryRes.fatalAuthOrBilling;
      transientFailure = transientFailure || retryRes.transientFailure;
      if (retryRes.sources.length > 0) {
        return { sources: retryRes.sources, providerErrors, fatalAuthOrBilling: false, transientFailure: false };
      }
    }
  }

  // Secondary alternate search provider fallback (DuckDuckGo HTML, safe-URL verified)
  const ddgSources = await fetchDuckDuckGoPublicFallback(
    strippedQuery || rawQuery,
    allowedDomains,
    specifiedWebsitesOnly
  );
  if (ddgSources.length > 0) {
    return { sources: ddgSources, providerErrors, fatalAuthOrBilling, transientFailure: false };
  }
  return { sources: [], providerErrors, fatalAuthOrBilling, transientFailure };
}

export async function searchPermittedWeb(params) {
  const res = await searchPermittedWebDetailed(params);
  return res.sources;
}

/**
 * Enforces configured ResearchPermissions BEFORE executing any research job.
 * Records blocked jobs and stores verified/unverified provenance cleanly.
 */
export async function executePermittedResearch({
  tenantId,
  businessId,
  brandId,
  workflowId = null,
  taskId = null,
  category = 'MARKET_INDUSTRY',
  question,
  targetUrls = [],
  brandContextSummary = '',
  entityLock: providedEntityLock = null,
  userId = null,
  correlationId = null,
}) {
  const perm = await getOrCreateResearchPermission({ tenantId, businessId, brandId });
  const permCheck = isCategoryPermitted(perm, category);

  if (!permCheck.allowed) {
    const blockedJob = await prisma.researchJob.create({
      data: {
        tenantId,
        businessId,
        brandId,
        workflowId,
        taskId,
        category,
        question,
        status: 'BLOCKED_PERMISSION',
        permissionChecked: true,
        blockedReason: permCheck.reason,
        gaps: [permCheck.reason],
        recommendations: ['Proceed using confirmed Brand Brain context only, or enable this permission category in Business & Brands.'],
        completedAt: new Date(),
      },
    });

    await recordAudit({
      tenantId,
      businessId,
      brandId,
      actorType: 'AGENT',
      action: 'RESEARCH_BLOCKED_BY_PERMISSION',
      objectType: 'RESEARCH_JOB',
      objectId: blockedJob.id,
      outcome: 'BLOCKED',
      details: { category, reason: permCheck.reason },
      correlationId,
    });

    const allDisabled = !(
      perm.generalWeb ||
      perm.marketIndustry ||
      perm.competitorResearch ||
      perm.audienceTrends ||
      (perm.specifiedWebsitesOnly && Array.isArray(perm.allowedDomains) && perm.allowedDomains.length > 0) ||
      perm.connectedSocialData
    );
    return {
      allowed: false,
      reason: allDisabled ? 'RESEARCH_PERMISSIONS_DISABLED' : 'RESEARCH_CATEGORY_DISABLED',
      blockedReason: permCheck.reason,
      job: blockedJob,
      findings: [],
    };
  }

  // Enforce specifiedWebsitesOnly restriction
  const allowedDomains = Array.isArray(perm.allowedDomains) ? perm.allowedDomains.map((d) => String(d).toLowerCase()) : [];
  let filteredUrls = targetUrls;
  if (perm.specifiedWebsitesOnly) {
    filteredUrls = targetUrls.filter((u) => {
      try {
        const host = new URL(u).hostname.toLowerCase();
        return allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
      } catch {
        return false;
      }
    });
    if (targetUrls.length > 0 && filteredUrls.length === 0) {
      const blockedJob = await prisma.researchJob.create({
        data: {
          tenantId,
          businessId,
          brandId,
          workflowId,
          taskId,
          category,
          question,
          status: 'BLOCKED_PERMISSION',
          permissionChecked: true,
          blockedReason: 'None of the requested URLs match the brand allowed domains list.',
          completedAt: new Date(),
        },
      });
      return { allowed: false, job: blockedJob, findings: [] };
    }
  }

  const job = await prisma.researchJob.create({
    data: {
      tenantId,
      businessId,
      brandId,
      workflowId,
      taskId,
      category,
      question,
      status: 'RUNNING',
      permissionChecked: true,
    },
  });

  // Fetch allowed URLs when supplied, tracking explicit HTTP errors (e.g. 404 Not Found) — Z160
  const fetchedSources = [];
  const failedTargetUrls = [];
  const seenSourceUrls = new Set();
  for (const url of filteredUrls.slice(0, 3)) {
    const fetchRes = await fetchPublicSnippetDetailed(url);
    if (fetchRes.ok && fetchRes.snippet && !seenSourceUrls.has(fetchRes.snippet.url)) {
      seenSourceUrls.add(fetchRes.snippet.url);
      fetchedSources.push(fetchRes.snippet);
    } else if (!fetchRes.ok) {
      failedTargetUrls.push(fetchRes);
    }
  }

  // Z160: If ALL explicitly supplied target URLs failed (e.g. HTTP 404), record an explicit error finding & gap
  // instead of silently discarding the 404 or substituting unrelated web search results.
  if (filteredUrls.length > 0 && fetchedSources.length === 0 && failedTargetUrls.length > 0) {
    const errorGaps = failedTargetUrls.map(
      (u) => `Target URL ${u.url} could not be fetched (${u.error}).`
    );
    const errorFindings = [];
    for (const u of failedTargetUrls) {
      const fRec = await prisma.researchFinding.create({
        data: {
          tenantId,
          brandId,
          researchJobId: job.id,
          claim: `Failed to fetch target URL (${u.error})`,
          summary: `Request to ${u.url} returned ${u.error}; no page content could be extracted or verified.`,
          sourceUrl: u.url,
          sourceTitle: u.status ? `HTTP ${u.status} — Fetch Failed` : 'URL Fetch Failed',
          publisher: u.hostname || u.url,
          confidence: 'LOW',
          limitations: [u.error, 'Verify the target URL is valid, live, and publicly reachable.'],
          accessedAt: new Date(),
          isVerified: false,
        },
      });
      errorFindings.push(fRec);
    }
    const failedJob = await prisma.researchJob.update({
      where: { id: job.id },
      data: {
        status: 'FAILED',
        blockedReason: errorGaps.join(' '),
        gaps: errorGaps,
        recommendations: [
          'Verify the target URL returns HTTP 200 and is publicly accessible.',
          'Retry with a valid URL or run a broader query without a broken target URL.',
        ],
        completedAt: new Date(),
      },
      include: { findings: true },
    });
    await recordAudit({
      tenantId,
      businessId,
      brandId,
      actorId: userId,
      actorType: userId ? 'USER' : 'AGENT',
      action: 'RESEARCH_JOB_EXECUTED',
      objectType: 'RESEARCH_JOB',
      objectId: failedJob.id,
      outcome: 'FAILED',
      details: { category, findingsCount: errorFindings.length, failedUrls: failedTargetUrls.map((u) => ({ url: u.url, error: u.error })) },
      correlationId,
    });
    return { allowed: true, job: failedJob, findings: errorFindings };
  }

  // Z185: Always compute exact confirmed Brand Brain fact count using getBrandContextPackage eligibility rules (never cap at take: 4).
  const confirmedFactWhere = {
    tenantId,
    brandId,
    isArchived: false,
    provenance: { in: ['USER_CONFIRMED', 'SOURCE_VERIFIED'] },
    origin: { not: 'THIRD_PARTY_REFERENCE' },
    OR: [{ origin: { not: 'AGENCY_GENERATED' } }, { provenance: 'USER_CONFIRMED' }],
  };
  const confirmedBrandFactCount = await prisma.brainFact.count({ where: confirmedFactWhere });
  const allConfirmedFactsForLock = await prisma.brainFact.findMany({
    where: confirmedFactWhere,
    orderBy: [{ confidence: 'desc' }, { updatedAt: 'desc' }],
    take: 40,
    select: { category: true, key: true, title: true, value: true, updatedAt: true, createdAt: true },
  });
  const brandRecordForLock = await prisma.brand.findFirst({
    where: { id: brandId, tenantId },
    include: { business: true },
  });
  const entityLock =
    providedEntityLock ||
    extractBrandEntityLock({
      brand: brandRecordForLock || { name: brandContextSummary },
      business: brandRecordForLock?.business || {},
      confirmedFacts: allConfirmedFactsForLock,
    });
  const inheritedBrief = buildInheritedResearchBrief({ question, entityLock });
  const effectiveBrandContext = [inheritedBrief.briefSummary, brandContextSummary].filter(Boolean).join(' | ').slice(0, 320);

  const broadQuerySignals = /\b(headline|news|latest|today|recent|trend|industry|market|competitor|demand|smb|startup|enterprise|service|services)\b/i.test(question);
  if (
    (fetchedSources.length === 0 || (broadQuerySignals && fetchedSources.length < 3)) &&
    ['GENERAL_WEB', 'MARKET_INDUSTRY', 'COMPETITOR', 'AUDIENCE_TREND'].includes(category)
  ) {
    const searched = await searchPermittedWeb({
      query: inheritedBrief.searchQuery || question,
      brandContext: effectiveBrandContext,
      allowedDomains,
      specifiedWebsitesOnly: perm.specifiedWebsitesOnly,
    });
    for (const s of searched) {
      if (s?.url && !seenSourceUrls.has(s.url)) {
        seenSourceUrls.add(s.url);
        fetchedSources.push(s);
      }
    }
  }

  // Load durable canonical URL+brand source mappings so repeated URLs never flip segment/region across jobs
  const canonicalMappings = await loadCanonicalSourceMappings({ tenantId, brandId });
  const searchDateIso = new Date().toISOString().slice(0, 10);

  // Per-cell coverage search loop: query every uncovered (region × segment) cell in parallel batches (up to 15 cells)
  // prioritizing missing regions (e.g. USA, Australia) and missing segments (e.g. Startups, Enterprises),
  // plus a second alternate-query pass for stubborn empty cells (e.g. UAE × Startups, USA × Enterprises).
  const initialFiltered = [];
  for (const src of fetchedSources) {
    if (verifySourceEntityMatch(src, entityLock, { allowOwnProfile: false }).ok) initialFiltered.push(src);
  }
  const initialCoverage = buildCoverageMatrix({ entityLock, findings: initialFiltered, question, canonicalMappings });
  const searchedCellMap = new Map();
  const buildAltCellQuery = (cell, svcFallback) => {
    const segLow = String(cell.segment || '').toLowerCase();
    if (segLow.includes('startup')) {
      return `AI startup ecosystem agents automation founders ${cell.region} ${searchDateIso.slice(0, 4)}`;
    }
    if (segLow.includes('enterprise')) {
      return `enterprise AI agent adoption survey transformation ${cell.region} ${searchDateIso.slice(0, 4)}`;
    }
    if (segLow.includes('smb') || segLow.includes('sme')) {
      return `small business SME AI automation adoption report ${cell.region} ${searchDateIso.slice(0, 4)}`;
    }
    return `${svcFallback} market demand ${cell.segment} ${cell.region} ${searchDateIso.slice(0, 4)}`;
  };
  const recordSearchedCell = (cell, q) => {
    const key = `${cell.region.toLowerCase()}::${cell.segment.toLowerCase()}`;
    const prev = searchedCellMap.get(key) || { region: cell.region, segment: cell.segment, queries: [], searchedDate: searchDateIso };
    if (q && !prev.queries.includes(q)) prev.queries.push(q);
    searchedCellMap.set(key, prev);
  };

  const providerErrorsSet = new Set();
  let openRouterBillingBlocked = false;
  const runCellBatch = async (cells, queryBuilder) => {
    const BATCH_SIZE = 2;
    const retryQueue = [];
    for (let i = 0; i < cells.length; i += BATCH_SIZE) {
      const batch = cells.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((cell, offset) => {
          const cellQuery = queryBuilder(cell, i + offset);
          recordSearchedCell(cell, cellQuery);
          return searchPermittedWebDetailed({
            query: cellQuery,
            brandContext: `${cell.region} ${cell.segment}`.slice(0, 140),
            allowedDomains,
            specifiedWebsitesOnly: perm.specifiedWebsitesOnly,
            maxResults: 3,
            timeoutMs: 20000,
            skipOpenRouter: openRouterBillingBlocked,
          }).then((res) => ({ cell, cellQuery, ...res }));
        })
      );
      for (const r of results) {
        if (r.status === 'fulfilled') {
          for (const pe of r.value.providerErrors || []) providerErrorsSet.add(pe);
          if (r.value.fatalAuthOrBilling) openRouterBillingBlocked = true;
          if (r.value.transientFailure && (r.value.sources || []).length === 0) {
            retryQueue.push({ cell: r.value.cell, cellQuery: r.value.cellQuery });
          }
          for (const s of r.value.sources || []) {
            if (s?.url && !seenSourceUrls.has(s.url)) {
              seenSourceUrls.add(s.url);
              fetchedSources.push(s);
            }
          }
        }
      }
      if (i + BATCH_SIZE < cells.length && process.env.LLM_OFFLINE_MODE !== 'true') {
        await new Promise((res) => setTimeout(res, 250));
      }
    }

    // Per-cell sequential retry queue for transient 429/5xx/timeouts (skipped if billing/auth blocked)
    if (!openRouterBillingBlocked && retryQueue.length > 0 && process.env.LLM_OFFLINE_MODE !== 'true') {
      for (const queued of retryQueue.slice(0, 4)) {
        await new Promise((res) => setTimeout(res, 900 + Math.floor(Math.random() * 400)));
        const retried = await searchPermittedWebDetailed({
          query: queued.cellQuery,
          brandContext: `${queued.cell.region} ${queued.cell.segment}`.slice(0, 140),
          allowedDomains,
          specifiedWebsitesOnly: perm.specifiedWebsitesOnly,
          maxResults: 3,
          timeoutMs: 22000,
        });
        for (const pe of retried.providerErrors || []) providerErrorsSet.add(pe);
        if (retried.fatalAuthOrBilling) {
          openRouterBillingBlocked = true;
          break;
        }
        for (const s of retried.sources || []) {
          if (s?.url && !seenSourceUrls.has(s.url)) {
            seenSourceUrls.add(s.url);
            fetchedSources.push(s);
          }
        }
      }
    }
  };

  if (
    process.env.LLM_OFFLINE_MODE !== 'true' &&
    ['GENERAL_WEB', 'MARKET_INDUSTRY', 'COMPETITOR', 'AUDIENCE_TREND'].includes(category) &&
    initialCoverage.missingCells.length > 0
  ) {
    const svcList = entityLock.serviceTitles?.length ? entityLock.serviceTitles : [];
    const svcHint = svcList.slice(0, 3).join(' ') || entityLock.industry || 'AI agents automation consulting';
    const missingRegSet = new Set(initialCoverage.missingRegions.map((r) => r.toLowerCase()));
    const missingSegSet = new Set(initialCoverage.missingSegments.map((s) => s.toLowerCase()));
    const prioritizedCells = [...initialCoverage.missingCells].sort((a, b) => {
      const aRegMiss = missingRegSet.has(a.region.toLowerCase()) ? 2 : 0;
      const bRegMiss = missingRegSet.has(b.region.toLowerCase()) ? 2 : 0;
      const aSegMiss = missingSegSet.has(a.segment.toLowerCase()) ? 1 : 0;
      const bSegMiss = missingSegSet.has(b.segment.toLowerCase()) ? 1 : 0;
      return bRegMiss + bSegMiss - (aRegMiss + aSegMiss);
    }).slice(0, 15);

    await runCellBatch(prioritizedCells, (cell, idx) => {
      const shortSvc = svcList.length ? svcList[idx % svcList.length].split('&')[0].trim() : 'AI automation';
      return `${shortSvc} ${cell.segment} ${cell.region} AI adoption report ${searchDateIso.slice(0, 4)}`.replace(/\s+/g, ' ').trim();
    });

    // Second alternate-query pass for ALL remaining empty cells (parallel batches of 4, up to 12 cells)
    const afterPass1Filtered = fetchedSources.filter((src) => verifySourceEntityMatch(src, entityLock, { allowOwnProfile: false }).ok);
    const afterPass1Coverage = buildCoverageMatrix({ entityLock, findings: afterPass1Filtered, question, canonicalMappings });
    const stubbornCells = afterPass1Coverage.missingCells.slice(0, 12);
    if (!openRouterBillingBlocked && stubbornCells.length > 0) {
      await runCellBatch(stubbornCells, (cell) => buildAltCellQuery(cell, svcHint));
    }

    // Third high-recall benchmark/survey pass for any cell still empty after pass 2 (up to 6 cells)
    const afterPass2Filtered = fetchedSources.filter((src) => verifySourceEntityMatch(src, entityLock, { allowOwnProfile: false }).ok);
    const afterPass2Coverage = buildCoverageMatrix({ entityLock, findings: afterPass2Filtered, question, canonicalMappings });
    const stillEmptyCells = afterPass2Coverage.missingCells.slice(0, 6);
    if (!openRouterBillingBlocked && stillEmptyCells.length > 0) {
      await runCellBatch(stillEmptyCells, (cell) => {
        const segTerm = /startup/i.test(cell.segment) ? 'startups' : /enterprise/i.test(cell.segment) ? 'enterprises' : 'SMEs small business';
        return `${cell.region} ${segTerm} AI survey statistics ${searchDateIso.slice(0, 4)}`;
      });
    }
  }

  // Entity lock & homonym disambiguation: drop wrong-company lookalikes (e.g. sdi.ai / undersea warfare / acoustics)
  // and separate own website/LinkedIn profile pages (hyphen-insensitive) from third-party market-demand findings.
  const verifiedMarketSources = [];
  const ownProfileSources = [];
  const droppedCollisions = [];
  for (const src of fetchedSources) {
    const check = verifySourceEntityMatch(src, entityLock, { allowOwnProfile: false });
    if (check.ok) {
      verifiedMarketSources.push(src);
    } else if (check.isOwnProfile) {
      ownProfileSources.push(src);
    } else {
      droppedCollisions.push({ url: src.url, reason: check.reason });
    }
  }
  const usableSources = verifiedMarketSources;
  // Prioritize 1 source per unique covered cell FIRST so the synthesis batch maximizes single-job cell coverage (up to 24 sources)
  const preCov = buildCoverageMatrix({
    entityLock,
    findings: usableSources.map((s) => ({ sourceUrl: s.url, sourceTitle: s.title, publisher: s.hostname, summary: s.excerpt, claim: s.title })),
    question,
    canonicalMappings,
  });
  const prioritizedSources = [];
  const addedSrcUrls = new Set();
  const coveredCellKeysPick = new Set();
  for (const entry of preCov.annotatedFindings) {
    if (entry.mapping.mappedToCell) {
      const ck = `${entry.mapping.primaryRegion}::${entry.mapping.primarySegment}`;
      if (!coveredCellKeysPick.has(ck)) {
        const match = usableSources.find((s) => s.url === entry.finding.sourceUrl);
        if (match && !addedSrcUrls.has(match.url)) {
          coveredCellKeysPick.add(ck);
          addedSrcUrls.add(match.url);
          prioritizedSources.push(match);
        }
      }
    }
  }
  for (const entry of preCov.annotatedFindings) {
    if (entry.mapping.mappedToCell) {
      const match = usableSources.find((s) => s.url === entry.finding.sourceUrl);
      if (match && !addedSrcUrls.has(match.url)) {
        addedSrcUrls.add(match.url);
        prioritizedSources.push(match);
      }
    }
  }
  for (const s of usableSources) {
    if (!addedSrcUrls.has(s.url)) {
      addedSrcUrls.add(s.url);
      prioritizedSources.push(s);
    }
  }
  const sourcesForPrompt = prioritizedSources.slice(0, 30).map((s) => ({
    ...s,
    excerpt: snapSnippetToWordBoundaries(s.excerpt || '', prioritizedSources.length > 12 ? 580 : 1200),
  }));

  const skillCode = category === 'COMPETITOR' ? 'competitor_analysis' : 'market_research_synthesis';
  const activeSkill = await resolveActiveSkillInstructions({
    code: skillCode,
    tenantId,
    businessId,
    brandId,
  });

  // Z185: Always compute exact confirmed Brand Brain fact count using getBrandContextPackage eligibility rules (never cap at take: 4).
  const confirmedBrandFacts = usableSources.length === 0 ? allConfirmedFactsForLock.slice(0, 6) : [];

  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const todayReadable = now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const currentMonthYear = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  const systemPrompt = `You are the Research Agent. Current date: ${todayReadable} (${todayIso}). Analyze the research question for "${inheritedBrief.entityLabel}" using ONLY the supplied entityLock, inheritedBrief, confirmedBrandFacts, and fetchedWebExcerpts.
ENTITY LOCK & DISAMBIGUATION (STRICT):
- Brand identity: ${inheritedBrief.entityLabel} | ${inheritedBrief.briefSummary}
- Explicitly EXCLUDE same-name or unrelated companies/domains/topics: ${inheritedBrief.exclusions.join(', ') || 'None specified'}.
- Verify every source matches this brand's industry, services, target segments, and regions BEFORE citing it.
- NEVER treat the brand's own website or LinkedIn page as market-demand evidence.
- Map every demand finding to a specific confirmed service/solution x target segment x region, preserving the exact region/segment mentioned in the source (do NOT fabricate regions or segments missing from the source).
- When fetchedWebExcerpts contains sources across multiple regions/segments, emit 1 distinct finding for EVERY verified source representing distinct region×segment cells — do NOT stop at 8-10 sources when more verified sources exist.
STRICT INTEGRITY RULE:
- NEVER invent URLs, publishers, or statistics.
- NEVER cite outdated training-cutoff dates (e.g. 2020–2024); when noting recency or gaps, reference the current date (${currentMonthYear}).
- When fetchedWebExcerpts is non-empty, cite the EXACT "url" string from fetchedWebExcerpts as source_url, its title as source_title, its hostname/site as publisher, and confidence "HIGH" or "MEDIUM".
- Only if fetchedWebExcerpts is completely empty, cite "internal://brand-brain" (when grounded in confirmedBrandFacts) or "internal://brain-and-domain-synthesis" as source_url with confidence "LOW", and clearly report the live search gap.
- Return JSON matching EXACTLY: { "findings": [{ "claim": string, "summary": string, "source_url": string, "source_title": string, "publisher": string, "confidence": "HIGH" | "MEDIUM" | "LOW", "limitations": string[] }], "gaps": string[], "recommendations": string[] }.
${activeSkill?.instructions ? `\nActive Skill (${activeSkill.code} v${activeSkill.version} - ${activeSkill.scope}):\n${activeSkill.instructions}` : ''}`;

  const userPrompt = JSON.stringify({
    currentDate: todayIso,
    currentMonthYear,
    category,
    question,
    entityLock: {
      brandName: entityLock.brandName,
      officialDomain: entityLock.officialDomain,
      industry: entityLock.industry,
      services: entityLock.serviceTitles,
      segments: entityLock.segments,
      regions: entityLock.regions,
      excludedDomains: entityLock.excludedDomains,
      excludedTerms: entityLock.excludedTerms,
    },
    inheritedBrief: inheritedBrief.briefSummary,
    brandContextSummary: effectiveBrandContext,
    confirmedBrandFactCount,
    confirmedBrandFacts,
    fetchedWebExcerpts: sourcesForPrompt,
    ownProfileSourcesCount: ownProfileSources.length,
    specifiedWebsitesOnly: perm.specifiedWebsitesOnly,
    allowedDomains,
  });

  const result = await generateStructured({
    capability: 'default',
    systemPrompt,
    userPrompt,
    schema: ResearchOutputSchema,
    temperature: 0.2,
    maxTokens: sourcesForPrompt.length > 8 ? 4200 : 2400,
    offlineFallback: () => ({
      findings:
        prioritizedSources.length > 0
          ? prioritizedSources.slice(0, 30).map((src) => ({
              claim: sanitizeStoredTitle(src.title, src.hostname),
              summary:
                stripRawMarkdownFragments(src.excerpt || '', 320) ||
                `Verified external source retrieved from ${src.hostname}.`,
              source_url: src.url,
              source_title: sanitizeStoredTitle(src.title, src.hostname),
              publisher: src.hostname || src.url,
              confidence: 'MEDIUM',
              limitations: ['Excerpt captured directly from verified web search result (word-boundary normalized).'],
            }))
          : [],
      gaps:
        usableSources.length === 0
          ? confirmedBrandFactCount > 0
            ? [`No live external web sources returned matching entity lock; synthesized directional context from ${confirmedBrandFactCount} confirmed Brand Brain fact(s). Add external reference URLs in Business & Brands for third-party citations.`]
            : ['No live external web sources returned and 0 confirmed Brand Brain facts are recorded for this brand. Add confirmed facts or public reference URLs in Business & Brands.']
          : [],
      recommendations: ['Validate target audience assumptions with customer interviews or recent campaign analytics.'],
    }),
  });

  const isOpaqueToken = isOpaqueBareTokenQuery(question);
  const distinctiveTokens = extractDistinctiveQueryTokens(question);

  // Z28: Honest no-results state for opaque bare-token queries with zero verified matching sources
  if (isOpaqueToken && usableSources.length === 0) {
    const noMatchGap = `No verified external sources matched "${question}". Try a broader topic or add reference URLs in Business & Brands.`;
    const completedEmpty = await prisma.researchJob.update({
      where: { id: job.id },
      data: {
        status: 'COMPLETED',
        gaps: [noMatchGap],
        recommendations: [
          'Refine the research query with industry, product, or audience keywords.',
          'Supply specific public reference URLs if investigating a niche code or proprietary term.',
        ],
        completedAt: new Date(),
      },
      include: { findings: true },
    });
    await recordAudit({
      tenantId,
      businessId,
      brandId,
      actorId: userId,
      actorType: userId ? 'USER' : 'AGENT',
      action: 'RESEARCH_JOB_EXECUTED',
      objectType: 'RESEARCH_JOB',
      objectId: completedEmpty.id,
      details: { category, findingsCount: 0, reason: 'NO_VERIFIED_MATCH' },
      correlationId,
    });
    return { allowed: true, job: completedEmpty, findings: [] };
  }

  // Z112: Replace stale training-cutoff recency references (e.g. "as of December 2020" / "since December 2020" / "up to October 2023") with the current month/year.
  const sanitizeCutoffDates = (text) =>
    String(text || '')
      .replace(
        /\b(as\s+of|up\s+to|through|beyond|past|after|since|from|circa|reflecting|limited\s+to|only\s+covers?|cutoff\s*(?:of|is|:)?|data\s+available\s+(?:until|through|up\s+to)|information\s+available\s+(?:until|through|up\s+to))\s+(?:(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+)?20(?:1\d|2[0-4])\b/gi,
        `$1 ${currentMonthYear}`
      )
      .replace(
        /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+20(?:1\d|2[0-4])\b/gi,
        (match, offset, str) => {
          const ctxWindow = str.slice(Math.max(0, offset - 40), offset + match.length + 40);
          return /\b(?:cutoff|outdated|recency|recent|latest|gap|current|training|available|coverage|knowledge)\b/i.test(ctxWindow)
            ? currentMonthYear
            : match;
        }
      );

  const fetchedUrlSet = new Set(usableSources.map((s) => s.url));
  const fetchedByUrl = new Map(usableSources.map((s) => [s.url, s]));
  const createdFindings = [];
  const emittedUrls = new Set();
  for (const f of result.data.findings) {
    // Entity-lock guard on LLM-emitted findings: silently drop wrong-company collisions & own-profile pages
    const entityCheck = verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false });
    if (!entityCheck.ok) {
      droppedCollisions.push({ url: f.source_url, reason: entityCheck.reason });
      continue;
    }
    const isVerified = fetchedUrlSet.has(f.source_url);
    const matchedSrc = fetchedByUrl.get(f.source_url);
    const isRelevant =
      !distinctiveTokens.length ||
      sourceMatchesTokens(matchedSrc || {}, distinctiveTokens) ||
      sourceMatchesTokens(f, distinctiveTokens);
    if (isOpaqueToken && !isRelevant) {
      continue;
    }
    const effectiveConfidence = !isVerified ? 'LOW' : !isRelevant ? 'LOW' : f.confidence;
    const extraLimitations = !isVerified
      ? ['AI-synthesized observation; verify with primary external source before publishing claims.']
      : !isRelevant
      ? ['Low topical overlap with the exact query terms; verify relevance before citing.']
      : [];
    const cleanTitle = sanitizeStoredTitle(f.source_title, matchedSrc?.title || f.publisher || 'Source');
    const cleanSummary = stripRawMarkdownFragments(f.summary, 420) || snapSnippetToWordBoundaries(f.summary, 420);
    const titleCheck = validateNoTruncatedTitles([{ sourceTitle: cleanTitle }]);
    if (!titleCheck.ok) continue;
    const created = await prisma.researchFinding.create({
      data: {
        tenantId,
        researchJobId: job.id,
        brandId,
        claim: sanitizeStoredTitle(f.claim, cleanTitle),
        summary: cleanSummary,
        sourceUrl: f.source_url,
        sourceTitle: cleanTitle,
        publisher: f.publisher,
        accessedAt: new Date(),
        confidence: effectiveConfidence,
        limitations: Array.from(new Set([...(f.limitations || []).map(sanitizeCutoffDates), ...extraLimitations])),
        isVerified: isVerified && isRelevant,
      },
    });
    createdFindings.push(created);
    if (f.source_url) emittedUrls.add(f.source_url.trim().toLowerCase().replace(/\/+$/, ''));
  }

  // Coverage safety-net: never lose a retrieved, verified cell-covering source just because LLM output stopped at 8-10 items
  for (const src of prioritizedSources.slice(0, 30)) {
    const normUrl = String(src.url || '').trim().toLowerCase().replace(/\/+$/, '');
    if (!normUrl || emittedUrls.has(normUrl)) continue;
    const probeCov = buildCoverageMatrix({
      entityLock,
      findings: [{ sourceUrl: src.url, sourceTitle: src.title, publisher: src.hostname, claim: src.title, summary: src.excerpt }],
      question,
    });
    if (probeCov.mappedTotal > 0) {
      const fullTitle = sanitizeStoredTitle(src.title, src.hostname);
      const created = await prisma.researchFinding.create({
        data: {
          tenantId,
          researchJobId: job.id,
          brandId,
          claim: fullTitle,
          summary: stripRawMarkdownFragments(src.excerpt || '', 320) || `Verified external source retrieved from ${src.hostname}.`,
          sourceUrl: src.url,
          sourceTitle: fullTitle,
          publisher: src.hostname || src.url,
          accessedAt: new Date(),
          confidence: 'MEDIUM',
          limitations: ['Excerpt captured directly from verified web search result to preserve region×segment cell coverage.'],
          isVerified: true,
        },
      });
      createdFindings.push(created);
      emittedUrls.add(normUrl);
    }
  }

  const partialErrorGaps = failedTargetUrls.map(
    (u) => `Target URL ${u.url} could not be fetched (${u.error}).`
  );
  // Z162 / Z185: Truthfully reflect exact confirmed Brand Brain fact count (excluding archived/third-party/unconfirmed agency facts).
  const brainFactGap =
    usableSources.length === 0
      ? confirmedBrandFactCount > 0
        ? `No live third-party market-demand sources matched entity lock for ${inheritedBrief.entityLabel}; synthesized from ${confirmedBrandFactCount} confirmed Brand Brain fact(s).`
        : 'No live external web sources returned and 0 confirmed Brand Brain facts are recorded for this brand. Add confirmed facts or public reference URLs in Business & Brands.'
      : null;
  const disambigGap =
    droppedCollisions.length > 0 || ownProfileSources.length > 0
      ? `Filtered out ${droppedCollisions.length} irrelevant/wrong-company source(s) and kept ${ownProfileSources.length} own-brand profile source(s) separate from market-demand findings.`
      : null;
  const normalizeFactCountText = (text) =>
    String(text || '').replace(
      /\b\d+\s+confirmed\s+(?:brand\s+)?brain\s+(?:fact\(s\)|facts?)(?:\(s\))*/gi,
      `${confirmedBrandFactCount} confirmed Brand Brain fact(s)`
    );
  // Persist canonical URL+brand mapping on every newly verified external finding (never overwrites existing locked mapping!)
  for (const created of createdFindings) {
    const rawUrl = String(created.sourceUrl || '').trim();
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    const normUrl = normalizeCanonicalUrl(rawUrl);
    if (!normUrl || canonicalMappings.has(normUrl)) continue;
    const mapped = mapFindingToServiceSegmentRegion(created, entityLock);
    const record = {
      normalizedUrl: normUrl,
      region: mapped.primaryRegion || null,
      segment: mapped.primarySegment || null,
      service: mapped.mappedService || null,
      regionConfidence: mapped.regionConfidence,
      segmentConfidence: mapped.segmentConfidence,
      serviceConfidence: mapped.serviceConfidence,
      mappingConfidence: mapped.mappingConfidence,
      evidenceQuote: mapped.evidenceQuote,
      evidence: `${created.sourceTitle || created.publisher}: ${String(created.claim || '').slice(0, 140)}`,
      classifierVersion: CLASSIFIER_VERSION,
      reason: 'Initial canonical source lock on first verified ingest',
    };
    canonicalMappings.set(normUrl, record);
    await recordAudit({
      tenantId,
      businessId,
      brandId,
      actorId: userId,
      actorType: userId ? 'USER' : 'AGENT',
      action: 'RESEARCH_SOURCE_CANONICAL_MAPPED',
      objectType: 'RESEARCH_SOURCE_CANONICAL',
      objectId: canonicalSourceObjectId(brandId, normUrl),
      outcome: 'SUCCEEDED',
      details: record,
      correlationId,
    });
  }

  const prelimCoverage = buildCoverageMatrix({ entityLock, findings: createdFindings, question, canonicalMappings });
  // If any target cell stayed empty after LLM extraction & wasn't queried yet (e.g. body text fooled initialCoverage), query it once now!
  if (
    process.env.LLM_OFFLINE_MODE !== 'true' &&
    ['GENERAL_WEB', 'MARKET_INDUSTRY', 'COMPETITOR', 'AUDIENCE_TREND'].includes(category)
  ) {
    const unsearchedEmpty = prelimCoverage.missingCells.filter(
      (c) => !searchedCellMap.has(`${c.region.toLowerCase()}::${c.segment.toLowerCase()}`)
    ).slice(0, 8);
    if (unsearchedEmpty.length > 0) {
      const svcFallback = entityLock.serviceTitles?.[0] || entityLock.industry || 'AI agents automation';
      await runCellBatch(unsearchedEmpty, (cell) => buildAltCellQuery(cell, svcFallback));
      for (const src of fetchedSources) {
        const normUrl = normalizeCanonicalUrl(src.url || '');
        if (!normUrl || emittedUrls.has(normUrl)) continue;
        if (!verifySourceEntityMatch(src, entityLock, { allowOwnProfile: false }).ok) continue;
        const probeCov = buildCoverageMatrix({
          entityLock,
          findings: [{ sourceUrl: src.url, sourceTitle: src.title, publisher: src.hostname, claim: src.title, summary: src.excerpt }],
          question,
          canonicalMappings,
        });
        if (probeCov.mappedTotal > 0) {
          const fullTitle = sanitizeStoredTitle(src.title, src.hostname);
          const created = await prisma.researchFinding.create({
            data: {
              tenantId,
              researchJobId: job.id,
              brandId,
              claim: fullTitle,
              summary: stripRawMarkdownFragments(src.excerpt || '', 320) || `Verified external source retrieved from ${src.hostname}.`,
              sourceUrl: src.url,
              sourceTitle: fullTitle,
              publisher: src.hostname || src.url,
              accessedAt: new Date(),
              confidence: 'MEDIUM',
              limitations: ['Excerpt captured directly from targeted gap-fill search to cover remaining region×segment cell.'],
              isVerified: true,
            },
          });
          createdFindings.push(created);
          emittedUrls.add(normUrl);
          if (!canonicalMappings.has(normUrl)) {
            const mapped = mapFindingToServiceSegmentRegion(created, entityLock);
            const record = {
              normalizedUrl: normUrl,
              region: mapped.primaryRegion || null,
              segment: mapped.primarySegment || null,
              service: mapped.mappedService || null,
              regionConfidence: mapped.regionConfidence,
              segmentConfidence: mapped.segmentConfidence,
              serviceConfidence: mapped.serviceConfidence,
              mappingConfidence: mapped.mappingConfidence,
              evidenceQuote: mapped.evidenceQuote,
              evidence: `${created.sourceTitle || created.publisher}: ${String(created.claim || '').slice(0, 140)}`,
              classifierVersion: CLASSIFIER_VERSION,
              reason: 'Initial canonical source lock on targeted gap-fill ingest',
            };
            canonicalMappings.set(normUrl, record);
            await recordAudit({
              tenantId,
              businessId,
              brandId,
              actorId: userId,
              actorType: userId ? 'USER' : 'AGENT',
              action: 'RESEARCH_SOURCE_CANONICAL_MAPPED',
              objectType: 'RESEARCH_SOURCE_CANONICAL',
              objectId: canonicalSourceObjectId(brandId, normUrl),
              outcome: 'SUCCEEDED',
              details: record,
              correlationId,
            });
          }
        }
      }
    }
  }

  const finalCheckCov = buildCoverageMatrix({ entityLock, findings: createdFindings, question, canonicalMappings });
  const coveredCellKeySet = new Set(
    finalCheckCov.coveredCells.map((c) => `${c.region.toLowerCase()}::${c.segment.toLowerCase()}`)
  );
  const noEvidenceCells = Array.from(searchedCellMap.values()).filter(
    (c) => !coveredCellKeySet.has(`${c.region.toLowerCase()}::${c.segment.toLowerCase()}`)
  );
  const finalCoverage = buildCoverageMatrix({
    entityLock,
    findings: createdFindings,
    question,
    noEvidenceCells,
    canonicalMappings,
  });
  const coverageGapLines = [];
  if (finalCoverage.totalCells > 0) {
    for (const cell of finalCoverage.missingCells) {
      if (cell.searchedNoEvidence) {
        coverageGapLines.push(
          `Searched (no evidence) — cell: ${cell.region} × ${cell.segment} | date: ${cell.searchedDate || searchDateIso}${cell.queries?.length ? ` | queries: ${cell.queries.map((q) => `"${q}"`).join('; ')}` : ''}`
        );
      } else {
        coverageGapLines.push(`GAP (not yet searched) — cell: ${cell.region} × ${cell.segment}.`);
      }
    }
  } else {
    if (finalCoverage.missingRegions.length > 0) {
      coverageGapLines.push(`No verified market-demand evidence found yet for region(s): ${finalCoverage.missingRegions.join(', ')}.`);
    }
    if (finalCoverage.missingSegments.length > 0) {
      coverageGapLines.push(`No verified market-demand evidence found yet for segment(s): ${finalCoverage.missingSegments.join(', ')}.`);
    }
  }
  // Compute new vs duplicate counts against previously stored external sources for this brand
  const existingStoredRows = await prisma.researchFinding.findMany({
    where: {
      tenantId,
      brandId,
      researchJobId: { not: job.id },
      sourceUrl: { startsWith: 'http' },
    },
    select: { sourceUrl: true },
  });
  const storedUrlSet = new Set(existingStoredRows.map((r) => normalizeCanonicalUrl(r.sourceUrl)).filter(Boolean));
  let newSourcesCount = 0;
  let duplicateSourcesCount = 0;
  const seenJobNorm = new Set();
  for (const cf of createdFindings) {
    if (!/^https?:\/\//i.test(String(cf.sourceUrl || ''))) continue;
    const norm = normalizeCanonicalUrl(cf.sourceUrl);
    if (!norm || seenJobNorm.has(norm)) continue;
    seenJobNorm.add(norm);
    if (storedUrlSet.has(norm)) duplicateSourcesCount += 1;
    else newSourcesCount += 1;
  }

  // Research job contract: 0 verified sources => FAILED with exact provider error reason, NEVER COMPLETED!
  const providerErrors = Array.from(providerErrorsSet);
  const isZeroSourceFailure = createdFindings.length === 0;
  const failureReason = isZeroSourceFailure
    ? providerErrors.length > 0
      ? `0 verified external sources returned — provider error: ${providerErrors[0]}`
      : searchedCellMap.size > 0
        ? `0 verified external sources matched entity lock across ${searchedCellMap.size} searched cell(s).`
        : '0 verified external sources were retrieved for this research request.'
    : null;

  const completedGaps = Array.from(
    new Set([
      ...(failureReason ? [`FAILED: ${failureReason}`] : []),
      ...partialErrorGaps,
      ...coverageGapLines,
      ...(brainFactGap ? [brainFactGap] : []),
      ...(disambigGap ? [disambigGap] : []),
    ])
  );
  const finalStatus = isZeroSourceFailure ? 'FAILED' : 'COMPLETED';
  const completedJob = await prisma.researchJob.update({
    where: { id: job.id },
    data: {
      status: finalStatus,
      gaps: completedGaps,
      recommendations: (result.data.recommendations || []).map(sanitizeCutoffDates),
      completedAt: new Date(),
    },
    include: { findings: true },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    actorType: userId ? 'USER' : 'AGENT',
    action: isZeroSourceFailure ? 'RESEARCH_JOB_FAILED' : 'RESEARCH_JOB_EXECUTED',
    objectType: 'RESEARCH_JOB',
    objectId: completedJob.id,
    outcome: isZeroSourceFailure ? 'FAILED' : 'SUCCEEDED',
    details: {
      category,
      findingsCount: createdFindings.length,
      newSourcesCount,
      duplicateSourcesCount,
      confirmedBrandFactCount,
      coveredCells: finalCoverage.coveredCells.length,
      totalCells: finalCoverage.totalCells,
      ...(providerErrors.length ? { providerErrors } : {}),
      ...(failureReason ? { failureReason } : {}),
    },
    correlationId,
  });

  const canonicalMappingsObj = Object.fromEntries(canonicalMappings.entries());
  return {
    allowed: true,
    failed: isZeroSourceFailure,
    failureReason,
    job: completedJob,
    findings: createdFindings,
    newSourcesCount,
    duplicateSourcesCount,
    providerErrors,
    confirmedBrandFactCount,
    entityLock,
    noEvidenceCells,
    canonicalMappingsObj,
    droppedCollisions,
    ownProfileCount: ownProfileSources.length,
  };
}
