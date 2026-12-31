/**
 * Shared Research Intelligence, Entity Lock, Disambiguation, Brief Inheritance,
 * 7-Intent Classification, and 6-Part Output Contract utilities.
 */

const KNOWN_REGION_PATTERNS = [
  { label: 'India', re: /\bindia\b/i },
  { label: 'UAE', re: /\b(?:uae|united\s+arab\s+emirates|dubai|abu\s+dhabi)\b/i },
  { label: 'UK', re: /\b(?:uk|u\.k\.|united\s+kingdom|britain|london)\b/i },
  { label: 'USA', re: /\b(?:usa|u\.s\.a?\.|united\s+states|america|north\s+america)\b/i },
  { label: 'Australia', re: /\baustralia\b/i },
  { label: 'Canada', re: /\bcanada\b/i },
  { label: 'Singapore', re: /\bsingapore\b/i },
  { label: 'Europe', re: /\b(?:europe|eu)\b/i },
  { label: 'APAC', re: /\bapac\b/i },
  { label: 'MENA', re: /\bmena\b/i },
  { label: 'Global', re: /\b(?:global|worldwide|international)\b/i },
];

const KNOWN_SEGMENT_PATTERNS = [
  { label: 'SMBs', re: /\b(?:smbs?|smes?|small\s+(?:and\s+medium\s+)?businesses?|small\s+business)\b/i },
  { label: 'Startups', re: /\bstart[- ]?ups?\b/i },
  { label: 'Enterprises', re: /\b(?:enterprises?|enterprise\s+clients?|large\s+enterprises?)\b/i },
  { label: 'Mid-market', re: /\bmid[- ]?market\b/i },
  { label: 'B2B', re: /\bb2b\b/i },
  { label: 'B2C', re: /\bb2c\b/i },
  { label: 'D2C', re: /\b(?:d2c|dtc)\b/i },
  { label: 'SaaS', re: /\bsaas\b/i },
  { label: 'E-commerce', re: /\be[- ]?commerce\b/i },
  { label: 'Agencies', re: /\bagenc(?:y|ies)\b/i },
  { label: 'Founders', re: /\bfounders?\b/i },
];

// Homonym collision terms commonly returned for defense/engineering lookalikes (e.g. Sentient Digital Inc. / sdi.ai)
const DEFENSE_ACOUSTIC_COLLISION_RE =
  /\b(?:sdi\.ai|sentient\s+digital,?\s+inc\.?|undersea\s+warfare|submarine|anti[- ]?submarine|sonar|acoustics?|lima[cç]on|naval\s+(?:systems?|warfare|defense|research)|department\s+of\s+the\s+navy|torpedo|defense\s+contractor|hydrophone|ocean\s+acoustics?|wave\s+propagation|doi\.org\/10\.)\b/i;

// Typo-tolerant research verb matching ("resear", "reserach", "resarch", "reasearch", "research")
export const TYPO_TOLERANT_RESEARCH_RE =
  /\b(?:research(?:ing|ed|es)?|reserach|resarch|reasearch|resecrh|rearch|resear(?=\s+(?:on|about|for|into|what|how|which|smb|smbs|startup|enterprise|market|demand|service|competitor|trend|industry)\b))\b/i;

export function normalizeDomain(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    const u = new URL(withProto);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host || !host.includes('.') || host.includes(' ')) return null;
    if (/^(?:internal|localhost)$/.test(host)) return null;
    return host;
  } catch {
    const m = s.match(/\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,})+)\b/i);
    return m ? m[1].toLowerCase().replace(/^www\./, '') : null;
  }
}

export function extractDomainsFromText(text) {
  const matches = String(text || '').matchAll(/\b(?:https?:\/\/)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:in|com|ai|io|co|org|net|co\.uk|co\.in|ae|com\.au|app|dev|tech|agency|digital)(?:\/[^\s,)]*)?)/gi);
  const out = [];
  for (const m of matches) {
    const d = normalizeDomain(m[1]);
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

export function extractRegionsFromText(text) {
  const raw = String(text || '');
  return KNOWN_REGION_PATTERNS.filter((p) => p.re.test(raw)).map((p) => p.label);
}

export function extractSegmentsFromText(text) {
  const raw = String(text || '');
  return KNOWN_SEGMENT_PATTERNS.filter((p) => p.re.test(raw)).map((p) => p.label);
}

function dedupeStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr || []) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Extracts explicit user corrections (corrected website/domain, excluded wrong-company names/domains, target segments, regions).
 */
export function extractCorrectionsFromMessage(messageText) {
  const raw = String(messageText || '').trim();
  const domains = [];
  const excludedDomains = [];
  const excludedTerms = [];

  // Patterns like "not sdi.ai", "wrong company: sdi.ai", "ignore Sentient Digital Inc", "exclude undersea warfare"
  for (const m of raw.matchAll(/\b(?:not|ignore|exclude|wrong(?:\s+company|\s+domain|\s+site)?[:\s]+|stop\s+citing|never\s+cite)\s+(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+\.[a-z0-9.-]+)\b/gi)) {
    const d = normalizeDomain(m[1]);
    if (d) excludedDomains.push(d);
  }
  for (const m of raw.matchAll(/\b(?:not|ignore|exclude|wrong\s+company[:\s]+)\s+["']?([^.,;\n"']{3,60})["']?/gi)) {
    const phrase = String(m[1] || '').trim();
    if (phrase && !/^(?:our|the|this|that|a|an|my|it|they|we|just|only|yet|here|there|now)$/i.test(phrase)) {
      if (/[a-z0-9-]+\.[a-z]{2,}/i.test(phrase)) {
        const d = normalizeDomain(phrase);
        if (d) excludedDomains.push(d);
      } else {
        excludedTerms.push(phrase);
      }
    }
  }

  // Positive domain assertions ("our website is sentient-digital.in", "correct domain is ...", "actually it's https://...")
  for (const m of raw.matchAll(/\b(?:correct\s+(?:website|domain|site|url)|official\s+(?:website|domain|site|url)|our\s+(?:website|domain|site|url)|website|domain|actually(?:\s+it'?s)?|use)\s*(?:is|:|=)?\s*(?:https?:\/\/)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:in|com|ai|io|co|org|net|co\.uk|co\.in|ae|com\.au|app|dev|tech|agency|digital))\b/gi)) {
    const d = normalizeDomain(m[1]);
    if (d && !excludedDomains.includes(d)) domains.push(d);
  }
  if (domains.length === 0) {
    for (const d of extractDomainsFromText(raw)) {
      if (!excludedDomains.includes(d)) domains.push(d);
    }
  }

  return {
    correctedDomain: domains[0] || null,
    domains: dedupeStrings(domains),
    excludedDomains: dedupeStrings(excludedDomains),
    excludedTerms: dedupeStrings(excludedTerms),
    segments: extractSegmentsFromText(raw),
    regions: extractRegionsFromText(raw),
  };
}

/**
 * Classifies a user chat message into the 7 primary routing intents BEFORE any LLM or job runs.
 * Returns null when the turn should fall through to operational/existing workflow routing (STRATEGY/CAMPAIGN/AD_SIMULATION/etc.).
 */
export function classifyPrimaryRouterIntent(messageText, { hasPriorResearch = false } = {}) {
  const raw = String(messageText || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return null;

  // 1. META_SUFFICIENCY: questions about whether Brain/docs/profile/readiness are loaded or enough
  const asksMetaSufficiency =
    /\b(?:have\s+you\s+(?:checked|read|reviewed|seen|loaded|looked\s+at)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|brand\s+brain|profile)|did\s+you\s+(?:check|read|review|see|load)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|profile)|do\s+you\s+have\s+(?:enough|all|the\s+updated|updated|our\s+updated)\s+(?:data|info|information|context|profile|facts?|details?)|enough\s+(?:data|info|information|context|details?)\b|is\s+(?:that|this|our\s+brain)\s+enough|what(?:'s|\s+is)\s+(?:missing|in\s+(?:our|my)\s+(?:brand\s+)?brain)|are\s+we\s+ready\s+for\s+(?:strategy|campaign|content|research)|check\s+(?:our\s+)?(?:readiness|brain\s+status|documents?))\b/i.test(
      raw
    );
  if (asksMetaSufficiency) return { kind: 'META_SUFFICIENCY' };

  // 2. SUMMARY_OF_PRIOR: synthesize stored findings unless user explicitly requests NEW/FRESH research
  const explicitlyRequestsFreshResearch =
    /\b(?:new|fresh|another|run\s+(?:a\s+)?new|rerun|re-run|do\s+more|additional)\s+(?:web\s+|live\s+|market\s+)?(?:research|reserach|resarch|resear)\b/i.test(
      raw
    );
  const asksSummaryOfPrior =
    !explicitlyRequestsFreshResearch &&
    /\b(?:summari[sz]e\s+(?:all\s+|the\s+|our\s+|prior\s+|previous\s+)?(?:research|findings?|outcomes?|results?)|summary\s+of\s+(?:all\s+|the\s+|prior\s+)?research|what\s+are\s+(?:the\s+|our\s+|your\s+)?(?:research\s+)?(?:findings?|outcomes?|takeaways?)|so\s+what\s+are\s+(?:the\s+)?(?:research\s+)?findings?|share\s+(?:the\s+)?(?:research\s+)?(?:findings?|summary|outcomes?)|recap\s+(?:the\s+)?research|all\s+research\s+outcomes?)\b/i.test(
      raw
    );
  if (asksSummaryOfPrior || (!explicitlyRequestsFreshResearch && hasPriorResearch && /\bwhat\s+did\s+(?:you|we|the\s+research)\s+find\b/i.test(raw))) {
    return { kind: 'SUMMARY_OF_PRIOR' };
  }

  // 3. CORRECTION: explicit fix/override of wrong company, wrong domain, typo, or previously missed profile info
  const hasCorrectionCue =
    /\b(?:wrong\s+(?:company|domain|site|website|brand|source|entity)|not\s+(?:sdi\.ai|that\s+company|sentient\s+digital,?\s+inc)|correction[:\s]|that\s+(?:domain|site|website|url)\s+is\s+(?:wrong|incorrect)|incorrect\s+(?:domain|site|website|url)|misspelled|typo|i\s+(?:already|previously)\s+(?:told|shared|gave)\s+you|our\s+actual\s+(?:website|domain|site)|fix\s+(?:the\s+|that\s+)?(?:domain|website|url|name)|stop\s+citing|we\s+are\s+not\s+|actually,?\s+(?:our|the|it'?s)|no,?\s+(?:our|the)\s+(?:website|domain|site|correct|company))\b/i.test(
      raw
    );
  if (hasCorrectionCue && !/\b(?:create|draft|write|generate|build)\s+(?:a\s+|an\s+|new\s+)?(?:post|campaign|strategy|calendar)\b/i.test(raw)) {
    return { kind: 'CORRECTION' };
  }

  // 4. Explicit RESEARCH_REQUEST (typo-tolerant; NEVER fires on bare "market" / "marketing" / profile statement!)
  const hasOperationalDeliverableVerb =
    /\b(?:create|draft|write|generate|build|launch|plan)\s+(?:a\s+|an\s+|new\s+|our\s+)?(?:\d+[-\s]*week\s+)?(?:marketing\s+)?(?:strategy|campaign|content\s+(?:plan|calendar)|social\s+posts?|posts?)\b/i.test(
      raw
    );
  const asksExplicitResearch =
    !hasOperationalDeliverableVerb &&
    (TYPO_TOLERANT_RESEARCH_RE.test(raw) ||
      /\b(?:live\s+sources?|latest\s+(?:news|headlines|trends|reports?|updates?)|recent\s+(?:news|headlines|trends)|current\s+(?:headlines|trends|market\s+demand)|give\s+me\s+(?:live\s+)?sources?|with\s+links|cite\s+sources?|competitor\s+(?:analysis|benchmark|landscape)|industry\s+trends|demand\s+(?:for|analysis|trends?))\b/i.test(
        raw
      ));
  if (asksExplicitResearch && !/\b(?:our\s+services\s+include|we\s+(?:sell|offer|serve|target)|our\s+target\s+(?:audience|customers?|market|segments?)\s*(?:is|are|:))\b/i.test(raw)) {
    return { kind: 'RESEARCH_REQUEST' };
  }

  // 5. PROFILE_UPDATE: user shares target segments, regions, website, services, objectives, tone, or repeats target+site
  const hasProfileLabels =
    /\b(?:target(?:ing|ed)?\s*(?:audience|customers?|segments?|market|clients?|regions?)?|regions?\s*[:=-]|markets?\s*[:=-]|geograph(?:y|ies)\s*[:=-]|we\s+(?:sell|offer|serve|target|build|provide|operate\s+in|work\s+with|focus\s+on)|our\s+(?:main\s+|core\s+|flagship\s+)?(?:products?|services?|solutions?|customers?|target|segments?|regions?|website|domain|goal|objective|brand\s+voice|tone)|update\s+(?:our\s+)?(?:brand\s+)?(?:profile|brain)|remember\s+(?:for|that)|official\s+(?:website|domain))\b/i.test(
      raw
    );
  const segmentsFound = extractSegmentsFromText(raw);
  const regionsFound = extractRegionsFromText(raw);
  const domainsFound = extractDomainsFromText(raw);
  const looksLikeBareProfileStatement =
    (segmentsFound.length > 0 && (regionsFound.length > 0 || domainsFound.length > 0)) ||
    (domainsFound.length > 0 && regionsFound.length > 0);
  if (
    (hasProfileLabels || looksLikeBareProfileStatement) &&
    !hasOperationalDeliverableVerb &&
    !/\?$/.test(raw) &&
    !/\b(?:what\s+are|list\s+our|tell\s+me|show\s+me|explain|describe)\b/i.test(lower)
  ) {
    return { kind: 'PROFILE_UPDATE' };
  }

  // 6. Brain-first services/profile question -> GENERAL_QUESTION (never RESEARCH!)
  const asksAboutOwnBrandOrServices =
    /\b(?:what\s+(?:are|is)\s+(?:our|my|the)\s+(?:services?|solutions?|products?|offerings?|brand\s+profile|target|segments?|website)|list\s+(?:our|my)\s+(?:services?|solutions?|products?|offerings?|facts?)|tell\s+me\s+(?:about\s+)?(?:our|my)\s+(?:brand|services?|solutions?|business)|services?\s+profile|our\s+services\??$)\b/i.test(
      raw
    );
  if (asksAboutOwnBrandOrServices) {
    return { kind: 'GENERAL_QUESTION', brainFirstFocus: 'SERVICES' };
  }

  return null;
}

/**
 * Builds the canonical Brand Entity Lock from Brain, Business, Brand, and thread history.
 */
export function extractBrandEntityLock({
  brand = {},
  business = {},
  confirmedFacts = [],
  pendingFacts = [],
  threadMessages = [],
} = {}) {
  const factText = [...confirmedFacts, ...pendingFacts]
    .map((f) => `${f.title || ''}: ${f.value || ''}`)
    .join('\n');
  const userThreadText = (threadMessages || [])
    .filter((m) => m.role === 'USER')
    .map((m) => m.content || '')
    .join('\n');

  // Official domain: prefer confirmed website/domain Brain fact, then brand.website, then correction in thread
  const websiteFacts = confirmedFacts.filter((f) =>
    /\b(?:website|domain|url|official\s+site|site)\b/i.test(`${f.key || ''} ${f.title || ''}`)
  );
  let officialDomain = null;
  for (const wf of websiteFacts) {
    const d = normalizeDomain(wf.value);
    if (d) {
      officialDomain = d;
      break;
    }
  }
  if (!officialDomain && brand?.website) officialDomain = normalizeDomain(brand.website);
  if (!officialDomain) {
    const corrMatches = [...(threadMessages || [])].filter((m) => m.role === 'USER').reverse();
    for (const m of corrMatches) {
      const c = extractCorrectionsFromMessage(m.content);
      if (c.correctedDomain) {
        officialDomain = c.correctedDomain;
        break;
      }
    }
  }

  // Confirmed services & solutions list
  const serviceFacts = confirmedFacts.filter((f) =>
    ['PRODUCT', 'OFFER', 'CLAIM'].includes(f.category) ||
    /\b(?:service|solution|offering|product|automation|marketing|seo|ppc|social\s+media|ai\s+)\b/i.test(`${f.title || ''} ${f.key || ''}`)
  );
  const services = dedupeStrings([
    ...serviceFacts.map((f) => (f.title ? `${f.title}: ${String(f.value || '').slice(0, 140)}` : String(f.value || '').slice(0, 140))),
    ...(Array.isArray(brand?.keyMessages) ? brand.keyMessages : []),
  ]).slice(0, 12);

  // Target segments
  const audienceFacts = confirmedFacts.filter((f) => f.category === 'AUDIENCE' || /\b(?:target|audience|segment|customer|buyer)\b/i.test(`${f.key || ''} ${f.title || ''}`));
  const segments = dedupeStrings([
    ...(Array.isArray(brand?.targetAudience) ? brand.targetAudience : []),
    ...audienceFacts.flatMap((f) => extractSegmentsFromText(f.value)),
    ...extractSegmentsFromText(userThreadText),
  ]);

  // Regions
  const regionFacts = confirmedFacts.filter((f) => /\b(?:region|geography|country|countries|market|location)\b/i.test(`${f.key || ''} ${f.title || ''}`));
  const regions = dedupeStrings([
    ...(business?.geography ? String(business.geography).split(/[,;|/]+/) : []),
    ...regionFacts.flatMap((f) => extractRegionsFromText(f.value)),
    ...extractRegionsFromText(userThreadText),
  ]);

  // Industry
  const industry = String(
    business?.industry ||
      confirmedFacts.find((f) => /\bindustry|sector|vertical\b/i.test(`${f.key || ''} ${f.title || ''}`))?.value ||
      brand?.description ||
      ''
  ).trim();

  // Explicit exclusions from Brain GUIDELINES + thread corrections
  const guidelineFacts = confirmedFacts.filter((f) => f.category === 'GUIDELINES' || /exclude|wrong_company|disambig/i.test(`${f.key || ''} ${f.title || ''}`));
  const excludedDomains = [];
  const excludedTerms = [];
  for (const gf of guidelineFacts) {
    const corr = extractCorrectionsFromMessage(`${gf.title}: ${gf.value}`);
    excludedDomains.push(...corr.excludedDomains);
    excludedTerms.push(...corr.excludedTerms);
  }
  for (const m of (threadMessages || []).filter((msg) => msg.role === 'USER')) {
    const corr = extractCorrectionsFromMessage(m.content);
    excludedDomains.push(...corr.excludedDomains);
    excludedTerms.push(...corr.excludedTerms);
  }

  // Automatic homonym defense for Sentient Digital (and any non-defense/non-acoustics brand)
  const ownCorpus = `${brand?.name || ''} ${industry} ${factText}`.toLowerCase();
  const isDefenseOrAcousticsBrand = /\b(?:undersea|submarine|sonar|naval|defense\s+contractor|hydrophone|acoustics?)\b/i.test(ownCorpus);
  if (!isDefenseOrAcousticsBrand) {
    if (/\bsentient\s+digital\b/i.test(String(brand?.name || ''))) {
      excludedDomains.push('sdi.ai');
      excludedTerms.push('Sentient Digital, Inc.', 'Sentient Digital Inc', 'undersea warfare', 'acoustics', 'sonar', 'Limaçon');
    }
  }

  return {
    brandName: String(brand?.name || '').trim(),
    officialDomain,
    industry,
    services,
    serviceTitles: dedupeStrings(serviceFacts.map((f) => f.title)).slice(0, 12),
    segments,
    regions,
    excludedDomains: dedupeStrings(excludedDomains).filter((d) => !officialDomain || d !== officialDomain),
    excludedTerms: dedupeStrings(excludedTerms),
    isDefenseOrAcousticsBrand,
  };
}

export function isOwnBrandDomain(urlOrHost, entityLock = {}) {
  const host = normalizeDomain(urlOrHost);
  if (!host) return false;
  if (entityLock.officialDomain && (host === entityLock.officialDomain || host.endsWith(`.${entityLock.officialDomain}`))) {
    return true;
  }
  const raw = String(urlOrHost || '').toLowerCase();
  const brandSlug = String(entityLock.brandName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (host.includes('linkedin.com') && brandSlug && raw.includes(`/${brandSlug}`)) {
    return true;
  }
  return false;
}

/**
 * Verifies a candidate web source or stored ResearchFinding against the brand's Entity Lock.
 * Silently rejects same-name company collisions (e.g. sdi.ai, undersea warfare, acoustics DOI papers)
 * and separates own website/LinkedIn profile sources from external market-demand findings.
 */
export function verifySourceEntityMatch(source = {}, entityLock = {}, { allowOwnProfile = false } = {}) {
  const url = String(source.sourceUrl || source.source_url || source.url || '').trim();
  const host = normalizeDomain(url) || '';
  const hay = `${url} ${source.sourceTitle || source.source_title || source.title || ''} ${source.publisher || ''} ${source.claim || ''} ${source.summary || ''} ${source.excerpt || ''}`.toLowerCase();

  // Check explicit excluded domains
  for (const exDom of entityLock.excludedDomains || []) {
    if (host === exDom || host.endsWith(`.${exDom}`) || hay.includes(exDom.toLowerCase())) {
      return { ok: false, reason: `EXCLUDED_DOMAIN:${exDom}`, isOwnProfile: false };
    }
  }

  // Check explicit excluded phrases
  for (const exTerm of entityLock.excludedTerms || []) {
    const clean = String(exTerm || '').toLowerCase().trim();
    if (clean.length >= 4 && hay.includes(clean)) {
      return { ok: false, reason: `EXCLUDED_ENTITY:${exTerm}`, isOwnProfile: false };
    }
  }

  // Hard guard against defense/acoustics/DOI homonym collisions for non-defense brands
  if (!entityLock.isDefenseOrAcousticsBrand && DEFENSE_ACOUSTIC_COLLISION_RE.test(hay)) {
    return { ok: false, reason: 'WRONG_COMPANY_COLLISION', isOwnProfile: false };
  }

  // Check own brand domain / LinkedIn company page
  const ownProfile = isOwnBrandDomain(url, entityLock);
  if (ownProfile && !allowOwnProfile) {
    return { ok: false, reason: 'OWN_PROFILE_SOURCE', isOwnProfile: true };
  }

  return { ok: true, reason: ownProfile ? 'OWN_PROFILE_SOURCE' : 'VERIFIED_MATCH', isOwnProfile: ownProfile };
}

/**
 * Builds an entity-locked, inherited research brief for search + agent prompt.
 */
export function buildInheritedResearchBrief({ question, entityLock = {} }) {
  const parts = [];
  if (entityLock.industry) parts.push(`Industry: ${entityLock.industry.slice(0, 100)}`);
  if (entityLock.serviceTitles?.length) parts.push(`Services: ${entityLock.serviceTitles.slice(0, 5).join(', ')}`);
  if (entityLock.segments?.length) parts.push(`Segments: ${entityLock.segments.slice(0, 4).join(', ')}`);
  if (entityLock.regions?.length) parts.push(`Regions: ${entityLock.regions.slice(0, 5).join(', ')}`);

  // Search query uses industry + services + segments + regions (NOT brand name collisionbait when researching market demand!)
  const isDemandOrMarket = /\b(?:demand|smbs?|startups?|enterprises?|services?|trends?|market|industry|buyers?|adoption|spend)\b/i.test(String(question || ''));
  const negTerms = (entityLock.excludedDomains || []).slice(0, 2).map((d) => `-${d}`);
  if (!entityLock.isDefenseOrAcousticsBrand && /sentient\s+digital/i.test(entityLock.brandName || '')) {
    negTerms.push('-undersea', '-sonar', '-acoustics');
  }
  const searchQuery = [
    String(question || '').trim(),
    isDemandOrMarket && !String(question || '').toLowerCase().includes((entityLock.industry || '').toLowerCase().slice(0, 10))
      ? entityLock.industry?.slice(0, 60)
      : '',
    entityLock.segments?.length && !extractSegmentsFromText(question).length ? entityLock.segments.slice(0, 2).join(' ') : '',
    entityLock.regions?.length && !extractRegionsFromText(question).length ? entityLock.regions.slice(0, 3).join(' ') : '',
    ...negTerms,
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);

  return {
    entityLabel: `${entityLock.brandName || 'Brand'}${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''}`,
    briefSummary: parts.join(' | ') || entityLock.industry || entityLock.brandName || '',
    searchQuery,
    exclusions: [...(entityLock.excludedDomains || []), ...(entityLock.excludedTerms || [])],
  };
}

/**
 * Maps a finding to the closest service x segment x region from entityLock.
 */
export function mapFindingToServiceSegmentRegion(finding = {}, entityLock = {}) {
  const hay = `${finding.claim || ''} ${finding.summary || ''} ${finding.sourceTitle || ''}`.toLowerCase();
  const matchedService =
    (entityLock.serviceTitles || []).find((s) =>
      s
        .toLowerCase()
        .split(/\W+/)
        .some((tok) => tok.length >= 4 && hay.includes(tok))
    ) || (entityLock.serviceTitles?.[0] || 'Core Confirmed Services');
  const foundSegs = extractSegmentsFromText(hay);
  const mappedSegment = foundSegs.length ? foundSegs.join(', ') : (entityLock.segments?.slice(0, 2).join(', ') || 'Target segments (confirm in Brain)');
  const foundRegs = extractRegionsFromText(hay);
  const mappedRegion = foundRegs.length ? foundRegs.join(', ') : (entityLock.regions?.slice(0, 3).join(', ') || 'Target regions (confirm in Brain)');
  const relevance = foundSegs.length || foundRegs.length || (entityLock.serviceTitles || []).some((s) => hay.includes(s.toLowerCase().slice(0, 6)))
    ? 'HIGH'
    : finding.isVerified
      ? 'MEDIUM'
      : 'LOW';
  return { mappedService: matchedService, mappedSegment, mappedRegion, relevance };
}

/**
 * Enforces the 6-part Research Output Contract (bans "Findings: N" count-only templates):
 * (a) Direct Answer, (b) Claim-level Citations, (c) Relevance & Confidence,
 * (d) Service x Segment x Region Mapping, (e) Material Gaps/Assumptions, (f) Next Decision/Step.
 */
export function formatResearchOutputContract({
  brandName,
  question,
  findings = [],
  gaps = [],
  recommendations = [],
  entityLock = {},
  directAnswer = '',
  nextStep = '',
}) {
  const validFindings = (findings || []).filter((f) => verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false }).ok);
  const lead =
    directAnswer ||
    (validFindings.length > 0
      ? `Based on ${validFindings.length} verified relevant source(s) for **${brandName}**${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''}, the strongest demand signal relates to: ${validFindings[0].claim}.`
      : `No verified external market-demand sources matched **${brandName}**'s entity lock${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''} for "${question}". Wrong-company lookalikes and own-profile pages were excluded.`);

  const findingBlocks = validFindings.slice(0, 8).map((f, idx) => {
    const map = mapFindingToServiceSegmentRegion(f, entityLock);
    const title = f.sourceTitle || f.publisher || 'Source';
    const url = f.sourceUrl || '';
    const citation = url && /^https?:\/\//i.test(url) ? `[${title}](${url})` : `${title} (${url || 'internal://brand-brain'})`;
    const conf = f.confidence || (f.isVerified ? 'MEDIUM' : 'LOW');
    return `${idx + 1}. **${f.claim}**\n   - ${f.summary}\n   - **Source:** ${citation} | **Confidence:** ${conf} | **Relevance:** ${map.relevance}\n   - **Mapping:** ${map.mappedService} × ${map.mappedSegment} × ${map.mappedRegion}`;
  });

  const cleanGaps = dedupeStrings(gaps || []).slice(0, 4);
  const gapSection = cleanGaps.length
    ? cleanGaps.map((g) => `- ${g}`).join('\n')
    : '- Live market sources represent point-in-time snapshots; validate pricing/demand with active campaign metrics or client discovery calls.';

  const action =
    nextStep ||
    recommendations?.[0] ||
    (validFindings.length > 0
      ? 'Confirm whether to turn these mapped demand insights into a Marketing Strategy draft or a segment-specific Campaign Brief.'
      : 'Confirm target segments, regions, or specific competitor/industry URLs in Brand Brain so we can run a tighter external demand search.');

  const sections = [
    `**Direct Answer:** ${lead}`,
    findingBlocks.length
      ? `**Key Findings & Claim-Level Citations:**\n${findingBlocks.join('\n\n')}`
      : `**Key Findings & Claim-Level Citations:**\n- No verified third-party market-demand findings are available yet after entity-lock filtering.`,
    `**Material Gaps & Assumptions:**\n${gapSection}`,
    `**Next Step:** ${action}`,
  ];

  return {
    text: sections.join('\n\n'),
    validFindings,
    evidenceLines: validFindings.slice(0, 8).map((f) => {
      const map = mapFindingToServiceSegmentRegion(f, entityLock);
      return `${f.claim} — ${f.sourceTitle || f.publisher} (${f.sourceUrl}) [Confidence: ${f.confidence || 'MEDIUM'} | Relevance: ${map.relevance} | ${map.mappedService} × ${map.mappedSegment} × ${map.mappedRegion}]`;
    }),
  };
}
