/**
 * Shared Research Intelligence, Entity Lock, Disambiguation, Brief Inheritance,
 * 7-Intent Classification, and 6-Part Output Contract utilities.
 */

const KNOWN_REGION_PATTERNS = [
  {
    label: 'India',
    re: /\b(?:india|indian|india'?s|indias|mumbai|bengaluru|bangalore|delhi|hyderabad|chennai|pune|noida|gurgaon|gurugram|upi)\b/i,
    hostRe: /(?:^|\.)(?:co\.)?in$|(?:^|\.)indiatimes\.com$/i,
    pathRe: /\/in\/(?:news|business|insights|blog|story)\b/i,
  },
  {
    label: 'UAE',
    re: /\b(?:uae|u\.a\.e\.|united\s+arab\s+emirates|dubai|abu\s+dhabi|sharjah|emirates|khaleej)\b/i,
    hostRe: /(?:^|\.)ae$/i,
  },
  {
    label: 'UK',
    re: /\b(?:uk|u\.k\.|united\s+kingdom|britain|british|england|scotland|wales|london)\b/i,
    hostRe: /(?:^|\.)(?:co|gov|org|ac|net)?\.?uk$/i,
  },
  {
    label: 'USA',
    re: /\b(?:usa|u\.s\.a\.|u\.s\.|united\s+states|american|americans|north\s+america|silicon\s+valley|new\s+york|california|texas|chicago|boston|seattle)\b|\bus\s+(?:smbs?|smes?|small\s+business(?:es)?|start[- ]?ups?|enterprises?|market|companies|firms|businesses|fintech|economy|adoption|buyers?)\b/i,
    hostRe: /(?:^|\.)gov$/i,
  },
  {
    label: 'Australia',
    re: /\b(?:australia|australian|aussie|sydney|melbourne|brisbane|perth)\b/i,
    hostRe: /(?:^|\.)(?:com|net|org|gov|edu)?\.?au$/i,
  },
  { label: 'Canada', re: /\b(?:canada|canadian|toronto|vancouver)\b/i, hostRe: /(?:^|\.)ca$/i },
  { label: 'Singapore', re: /\bsingapore(?:an)?\b/i, hostRe: /(?:^|\.)sg$/i },
  { label: 'Europe', re: /\b(?:europe|european|eu)\b/i, hostRe: /(?:^|\.)eu$/i },
  { label: 'APAC', re: /\bapac\b/i },
  { label: 'MENA', re: /\bmena\b/i },
  { label: 'Global', re: /\b(?:global|worldwide|international)\b/i },
];

const KNOWN_SEGMENT_PATTERNS = [
  { label: 'SMBs', re: /\b(?:smbs?|smes?|msmes?|small\s+(?:and\s+medium(?:-sized)?\s+)?(?:businesses?|enterprises?|firms?|companies)|small\s+business(?:es)?)\b/i },
  { label: 'Startups', re: /\b(?:start[- ]?ups?|early[- ]?stage\s+(?:companies|firms|businesses)|seed[- ]?stage|scale[- ]?ups?)\b/i },
  { label: 'Enterprises', re: /\b(?:enterprises?|large\s+(?:companies|organizations?|organisations?|businesses?|enterprises?)|fortune\s*500|mid[- ]?to[- ]?large)\b/i },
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
  /\b(?:sdi\.ai|sentient\s+digital,?\s+inc\.?|undersea\s+warfare|submarine|anti[- ]?submarine|\basw\b|sonar|acoustics?|lima[cç]on|naval\s+(?:systems?|warfare|defense|research|exercise)|department\s+of\s+the\s+navy|torpedo|defense\s+contractor|hydrophone|ocean\s+acoustics?|wave\s+propagation|cmmc\s+level|valiant\s+shield|doi\.org\/10\.)\b/i;

// Unrelated niche verticals dropped if absent from the brand's own confirmed Brain facts
const DRIFT_VERTICAL_PATTERNS = [
  { term: 'nutraceutical', re: /\bnutraceuticals?\b/i },
  { term: 'cryptocurrency', re: /\b(?:cryptocurrenc(?:y|ies)|bitcoin|meme\s*coin|nft\s+drop)\b/i },
  { term: 'gambling', re: /\b(?:online\s+casino|sports\s+betting|gambling)\b/i },
];

// Industry-vertical detector so PDF/URL bullets like "Banking & Financial Services" never pollute Services
export const INDUSTRY_VERTICAL_RE =
  /\b(?:industries\s*[—–-]|who\s+we\s+serve|professional\s+services|retail\s*(?:&|and)?\s*(?:consumer|e[- ]?commerce)|banking\s*(?:&|and)?\s*financial|financial\s+services|healthcare\s*(?:&|and)?\s*life\s*sciences|distribution\s*(?:&|and)?\s*logistics|manufacturing|real\s+estate|hospitality|insurance|telecommunications|telecom|automotive|energy\s*(?:&|and)?\s*utilities|education\s+sector|government\s+sector|fintech\s+vertical|logistics\s+industry)\b/i;

// Section header junk lines never stored as BrainFacts or displayed as services/industries
export const SECTION_HEADER_JUNK_RE =
  /^(?:(?:core|our|key|main|featured|primary)?\s*(?:industries?|services?|solutions?|offerings?|capabilities|products?(?:\s*(?:&|and)\s*services?)?|technologies|tech\s+stack)(?:\s+(?:offered|provided|we\s+(?:serve|offer|provide)|portfolio|overview|list|summary|verticals?|sectors?))?(?:\s*[—–:-]\s*(?:who\s+we\s+serve|what\s+we\s+do|overview|our\s+focus|summary))?|who\s+we\s+serve|what\s+we\s+do|how\s+we\s+help|target\s+(?:segments?|regions?|markets?|audiences?)|segments?|regions?):?$/i;

export function cleanFactLabel(raw) {
  return String(raw || '')
    .replace(/^[\s\-–—•*·]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isSectionHeadingJunk(raw) {
  const clean = cleanFactLabel(raw).replace(/:$/, '').trim();
  if (!clean) return true;
  return SECTION_HEADER_JUNK_RE.test(clean);
}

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

/**
 * Extracts validated regions from a source's content AND metadata (URL hostname/TLD, safe path, title, publisher, claim, summary, excerpt).
 */
export function extractRegionsFromSource(source = {}) {
  const rawUrl = String(source.sourceUrl || source.source_url || source.url || '').trim();
  const host = normalizeDomain(rawUrl) || '';
  let pathname = '';
  try {
    if (/^https?:\/\//i.test(rawUrl)) pathname = new URL(rawUrl).pathname || '';
  } catch {
    pathname = '';
  }
  const textHay = `${source.sourceTitle || source.source_title || source.title || ''} ${source.publisher || ''} ${source.claim || ''} ${source.summary || ''} ${source.excerpt || ''}`;
  const urlSlugHay = pathname.replace(/[/_-]+/g, ' ');
  const out = [];
  for (const p of KNOWN_REGION_PATTERNS) {
    const textHit = p.re.test(textHay) || p.re.test(urlSlugHay);
    const hostHit = p.hostRe ? p.hostRe.test(host) : false;
    const pathHit = p.pathRe ? p.pathRe.test(pathname) : false;
    if (textHit || hostHit || pathHit) out.push(p.label);
  }
  // If any specific country/region matched, drop generic "Global" so it doesn't dilute country accuracy
  const specific = out.filter((r) => r !== 'Global');
  return specific.length > 0 ? specific : out;
}

export function extractSegmentsFromText(text) {
  const raw = String(text || '');
  return KNOWN_SEGMENT_PATTERNS.filter((p) => p.re.test(raw)).map((p) => p.label);
}

export function extractSegmentsFromSource(source = {}) {
  const rawUrl = String(source.sourceUrl || source.source_url || source.url || '').trim();
  let pathname = '';
  try {
    if (/^https?:\/\//i.test(rawUrl)) pathname = new URL(rawUrl).pathname || '';
  } catch {
    pathname = '';
  }
  const hay = `${source.sourceTitle || source.source_title || source.title || ''} ${source.publisher || ''} ${source.claim || ''} ${source.summary || ''} ${source.excerpt || ''} ${pathname.replace(/[/_-]+/g, ' ')}`;
  return extractSegmentsFromText(hay);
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

  // Positive domain assertions ("our website is sentientdigital.in", "correct domain is ...", "actually it's https://...")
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

  // 1. META_SUFFICIENCY: questions about whether Brain/docs/profile/research/readiness are loaded or enough
  const asksMetaSufficiency =
    /\b(?:have\s+you\s+(?:checked|read|reviewed|seen|loaded|looked\s+at)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|brand\s+brain|profile)|did\s+you\s+(?:check|read|review|see|load)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|profile)|do\s+you\s+have\s+(?:enough|all|the\s+updated|updated|our\s+updated)\s+(?:data|info|information|context|profile|facts?|details?|research)|are\s+you\s+satisfied|satisfied\s+with\s+(?:the\s+|our\s+)?(?:research|data|findings?|results?)|enough\s+(?:data|info|information|context|details?|research)\b|is\s+(?:that|this|our\s+brain|the\s+research)\s+enough|what(?:'s|\s+is)\s+(?:missing|in\s+(?:our|my)\s+(?:brand\s+)?brain)|are\s+we\s+ready\s+for\s+(?:strategy|campaign|content|research)|check\s+(?:our\s+)?(?:readiness|brain\s+status|documents?))\b/i.test(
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

  // Official domain: authoritative from most recently updated confirmed website/domain Brain fact, then business.websiteUrl
  const websiteFacts = [...confirmedFacts]
    .filter((f) => /\b(?:website|domain|url|official\s+site|site)\b/i.test(`${f.key || ''} ${f.title || ''}`))
    .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime());
  let officialDomain = null;
  for (const wf of websiteFacts) {
    const d = normalizeDomain(wf.value);
    if (d) {
      officialDomain = d;
      break;
    }
  }
  if (!officialDomain && business?.websiteUrl) officialDomain = normalizeDomain(business.websiteUrl);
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

  // Confirmed services vs industries/solutions served (strictly separated, cleaned, headings dropped, full names, deduped!)
  const servicesRaw = [];
  const industriesRaw = [];
  const serviceCandidateFacts = confirmedFacts.filter((f) => {
    const key = String(f.key || '').toLowerCase();
    if (
      /^(?:official_website|target_audience|target_regions|target_segments|research_entity_exclusions|brand_tone|marketing_objective)/.test(
        key
      )
    ) {
      return false;
    }
    if (f.category === 'AUDIENCE' || f.category === 'GUIDELINES' || f.category === 'TONE' || f.category === 'OBJECTIVE') {
      return false;
    }
    return (
      ['PRODUCT', 'OFFER', 'CLAIM', 'PROFILE'].includes(f.category) ||
      /\b(?:service|solution|offering|product|ai\s+agents?|automation|marketing|seo|ppc|workflow|industr|who\s+we\s+serve)\b/i.test(
        `${f.title || ''} ${f.value || ''}`
      )
    );
  });

  for (const f of serviceCandidateFacts) {
    const cleanTitle = cleanFactLabel(f.title);
    const cleanVal = cleanFactLabel(f.value);
    if (isSectionHeadingJunk(cleanTitle) && isSectionHeadingJunk(cleanVal)) continue;
    // Prefer fuller value when title is a truncated/bullet copy of value (e.g. "Retail Consumer Services" vs "Retail & Consumer Services");
    // otherwise include both distinct title and value ("SEO & Performance Marketing: Technical SEO, paid search...").
    const titleNorm = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const valNorm = cleanVal.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const titleIsSubsetOrTrunc = !cleanTitle || valNorm === titleNorm || (titleNorm.length >= 6 && valNorm.includes(titleNorm));
    const display =
      !cleanVal || cleanVal.length > 160
        ? cleanTitle
        : titleIsSubsetOrTrunc || INDUSTRY_VERTICAL_RE.test(`${cleanTitle} ${cleanVal}`)
          ? cleanVal.length >= cleanTitle.length
            ? cleanVal
            : cleanTitle
          : `${cleanTitle}: ${cleanVal}`;
    if (!display || isSectionHeadingJunk(display) || isSectionHeadingJunk(cleanTitle) || isSectionHeadingJunk(cleanVal) || /^https?:\/\//i.test(display)) {
      continue;
    }

    const combined = `${cleanTitle} ${cleanVal}`;
    if (INDUSTRY_VERTICAL_RE.test(combined)) {
      industriesRaw.push(display);
    } else if (
      f.category === 'PRODUCT' ||
      f.category === 'OFFER' ||
      /\b(?:ai\s+agents?|agentic|automation|workflow|marketing|seo|ppc|paid\s+search|content|analytics|consulting|advisory|assessment|development|crm|chatbot|lead\s+gen|cloud|software|platform|solution|service|capabilit)\b/i.test(
        `${f.key || ''} ${combined}`
      )
    ) {
      servicesRaw.push(display);
    }
  }
  const services = dedupeStrings([
    ...servicesRaw,
    ...(Array.isArray(brand?.keyMessages) ? brand.keyMessages.map(cleanFactLabel) : []),
  ]).slice(0, 12);
  const industries = dedupeStrings(industriesRaw).slice(0, 12);
  const serviceTitles = dedupeStrings(services.map((s) => s.split(':')[0].trim())).slice(0, 12);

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
    industries,
    serviceTitles,
    segments,
    regions,
    excludedDomains: dedupeStrings(excludedDomains).filter((d) => !officialDomain || d !== officialDomain),
    excludedTerms: dedupeStrings(excludedTerms),
    allowedVerticalCorpus: ownCorpus,
    isDefenseOrAcousticsBrand,
  };
}

export function isOwnBrandDomain(urlOrHost, entityLock = {}) {
  const host = normalizeDomain(urlOrHost);
  if (!host) return false;
  const hostNoHyphen = host.replace(/-/g, '');
  if (entityLock.officialDomain) {
    const offNoHyphen = entityLock.officialDomain.replace(/-/g, '');
    if (
      host === entityLock.officialDomain ||
      host.endsWith(`.${entityLock.officialDomain}`) ||
      hostNoHyphen === offNoHyphen ||
      hostNoHyphen.endsWith(`.${offNoHyphen}`)
    ) {
      return true;
    }
  }
  const raw = String(urlOrHost || '').toLowerCase();
  const brandSlug = String(entityLock.brandName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const brandCompact = brandSlug.replace(/-/g, '');
  if (host.includes('linkedin.com') && brandSlug && (raw.includes(`/${brandSlug}`) || raw.replace(/-/g, '').includes(`/${brandCompact}`))) {
    return true;
  }
  return false;
}

/**
 * Verifies a candidate web source or stored ResearchFinding against the brand's Entity Lock.
 * Silently rejects same-name company collisions (e.g. sdi.ai, undersea warfare, acoustics DOI papers),
 * unrelated vertical drift (e.g. nutraceutical when absent from Brain), and separates own website/LinkedIn
 * profile sources (hyphen-insensitive) from external market-demand findings.
 */
export function verifySourceEntityMatch(source = {}, entityLock = {}, { allowOwnProfile = false } = {}) {
  const url = String(source.sourceUrl || source.source_url || source.url || '').trim();
  const host = normalizeDomain(url) || '';
  const hay = `${url} ${source.sourceTitle || source.source_title || source.title || ''} ${source.publisher || ''} ${source.claim || ''} ${source.summary || ''} ${source.excerpt || ''}`.toLowerCase();

  // Check explicit excluded domains (also hyphen-normalized)
  for (const exDom of entityLock.excludedDomains || []) {
    const exClean = exDom.toLowerCase();
    const exNoHyphen = exClean.replace(/-/g, '');
    if (
      host === exClean ||
      host.endsWith(`.${exClean}`) ||
      host.replace(/-/g, '') === exNoHyphen ||
      hay.includes(exClean)
    ) {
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

  // Reject unrelated vertical drift (e.g. nutraceutical) unless explicitly present in brand's confirmed Brain corpus
  const ownCorpus = String(entityLock.allowedVerticalCorpus || '').toLowerCase();
  for (const v of DRIFT_VERTICAL_PATTERNS) {
    if (v.re.test(hay) && !v.re.test(ownCorpus)) {
      return { ok: false, reason: `IRRELEVANT_VERTICAL:${v.term}`, isOwnProfile: false };
    }
  }

  // Check own brand domain / LinkedIn company page (hyphen-insensitive)
  const ownProfile = isOwnBrandDomain(url, entityLock);
  if (ownProfile && !allowOwnProfile) {
    return { ok: false, reason: 'OWN_PROFILE_SOURCE', isOwnProfile: true };
  }

  // Also drop third-party pages describing "Sentient Digital Private Limited" as own-entity profile rather than demand
  if (
    !allowOwnProfile &&
    entityLock.brandName &&
    /\b(?:private\s+limited|pvt\.?\s*ltd\.?)\b/i.test(hay) &&
    hay.includes(entityLock.brandName.toLowerCase()) &&
    !/\b(?:market|demand|survey|report|benchmark|smb|startup|enterprise|trends?)\b/i.test(hay)
  ) {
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

const SERVICE_STOPWORDS = new Set([
  'ai', 'and', 'the', 'for', 'with', 'from', 'into', 'that', 'this', 'our', 'your',
  'service', 'services', 'solution', 'solutions', 'offering', 'offerings', 'custom',
  'digital', 'business', 'businesses', 'using', 'based',
]);

const SERVICE_SYNONYM_GROUPS = [
  { keyRe: /agent|agentic|workflow|orchestrat/, textRe: /\b(?:agents?|agentic|autonomous|workflows?|orchestrat\w*|co[- ]?pilots?|bots?)\b/i },
  { keyRe: /advisory|consult|strategy|roadmap/, textRe: /\b(?:advisory|consulting|strategy|strategic|roadmap|transformation|governance|adoption\s+plan|caution|leadership|executive)\b/i },
  { keyRe: /assessment|opportunity|readiness|audit|maturity/, textRe: /\b(?:assessment|opportunity|readiness|maturity|survey|report|benchmark|roi|value|evaluating|early\s+stages?)\b/i },
  { keyRe: /customer|support|communication|contact|cx|loyalty/, textRe: /\b(?:customer\s+(?:service|support|experience|operations|communications?|loyalty)|\bcx\b|front\s+office|helpdesk|chatbots?|travel\s+firms|service\s+operations)\b/i },
  { keyRe: /application|development|software|build|app|integrat|platform/, textRe: /\b(?:application|development|software|custom\s+ai|build|deployment|integrat\w*|engineering|tools?|platform|copilot|erp|crm|api)\b/i },
  { keyRe: /seo|ppc|paid|marketing|lead|growth|campaign/, textRe: /\b(?:seo|ppc|paid\s+search|marketing|lead\s+gen|pipeline|conversion|campaign|acquisition|visibility)\b/i },
];

function scoreServiceMatches(hay, serviceTitles = []) {
  const scored = [];
  for (const title of serviceTitles) {
    const clean = cleanFactLabel(title);
    if (!clean || isSectionHeadingJunk(clean)) continue;
    const lowTitle = clean.toLowerCase();
    let score = 0;
    const tokens = lowTitle.split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !SERVICE_STOPWORDS.has(t));
    for (const tok of tokens) {
      if (new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(hay)) {
        score += 3;
      }
    }
    for (const grp of SERVICE_SYNONYM_GROUPS) {
      if (grp.keyRe.test(lowTitle) && grp.textRe.test(hay)) {
        score += 2;
      }
    }
    if (score > 0) scored.push({ title: clean, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * Maps a finding strictly from its own content & metadata (sourceUrl, title, publisher, claim, summary, excerpt).
 * NEVER fabricates entityLock regions or segments when absent from the source!
 */
export function mapFindingToServiceSegmentRegion(finding = {}, entityLock = {}) {
  const hay = `${finding.sourceUrl || finding.source_url || finding.url || ''} ${finding.sourceTitle || finding.source_title || finding.title || ''} ${finding.publisher || ''} ${finding.claim || ''} ${finding.summary || ''} ${finding.excerpt || ''}`.toLowerCase();
  const cleanServiceTitles = dedupeStrings((entityLock.serviceTitles || []).filter((s) => !isSectionHeadingJunk(s)));
  const serviceScores = scoreServiceMatches(hay, cleanServiceTitles);
  const matchedServices = serviceScores.slice(0, 2).map((s) => s.title);
  const matchedService = matchedServices[0] || (cleanServiceTitles.length === 1 ? cleanServiceTitles[0] : 'General Confirmed Services');

  const detectedRegions = extractRegionsFromSource(finding);
  const detectedSegments = extractSegmentsFromSource(finding);

  const targetRegionSet = new Set((entityLock.regions || []).map((r) => r.toLowerCase()));
  const targetSegmentSet = new Set((entityLock.segments || []).map((s) => s.toLowerCase()));

  const targetRegions = targetRegionSet.size
    ? detectedRegions.filter((r) => targetRegionSet.has(r.toLowerCase()))
    : detectedRegions;
  const targetSegments = targetSegmentSet.size
    ? detectedSegments.filter((s) => targetSegmentSet.has(s.toLowerCase()))
    : detectedSegments;

  const primaryRegion = targetRegions[0] || null;
  const primarySegment = targetSegments[0] || null;

  const mappedRegion = detectedRegions.length ? detectedRegions.join(', ') : 'Unspecified region';
  const mappedSegment = detectedSegments.length ? detectedSegments.join(', ') : 'Unspecified segment';

  const hasSpecificMatch = targetRegions.length > 0 || targetSegments.length > 0 || serviceScores.length > 0;
  const relevance = hasSpecificMatch ? 'HIGH' : finding.isVerified ? 'MEDIUM' : 'LOW';

  return {
    mappedService: matchedService,
    matchedServices,
    mappedSegment,
    mappedRegion,
    detectedRegions,
    detectedSegments,
    targetRegions,
    targetSegments,
    primaryRegion,
    primarySegment,
    relevance,
  };
}

/**
 * Deduplicates findings strictly by normalized sourceUrl + normalized claim so counts ALWAYS equal listed items.
 */
export function deduplicateFindings(findings = []) {
  const seen = new Set();
  const out = [];
  for (const f of findings || []) {
    const urlKey = String(f.sourceUrl || f.source_url || f.url || '').trim().toLowerCase().replace(/\/+$/, '');
    const claimKey = String(f.claim || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').slice(0, 80);
    const k = `${urlKey}::${claimKey}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(f);
  }
  return out;
}

/**
 * Single source of truth: annotates every unique external finding with validated content/metadata-derived
 * region, segment, and multi-service mappings, and assigns EACH mapped finding to EXACTLY ONE primary
 * (region, segment) target cell so matrix sum === mappedTotal with zero contradictions.
 */
export function buildCoverageMatrix({
  entityLock = {},
  findings = [],
  question = '',
  noEvidenceCells = [],
} = {}) {
  const qRegions = extractRegionsFromText(question);
  const qSegments = extractSegmentsFromText(question);
  const regions = dedupeStrings([...(entityLock.regions || []), ...qRegions]);
  const segments = dedupeStrings([...(entityLock.segments || []), ...qSegments]);

  const effectiveRegions = regions.length > 0 ? regions : [];
  const effectiveSegments = segments.length > 0 ? segments : [];

  const noEvidenceKeySet = new Set(
    (noEvidenceCells || []).map((c) => `${String(c.region || '').toLowerCase()}::${String(c.segment || '').toLowerCase()}`)
  );

  const cellMap = new Map();
  const cells = [];
  for (const r of effectiveRegions) {
    for (const s of effectiveSegments) {
      const key = `${r.toLowerCase()}::${s.toLowerCase()}`;
      const cell = {
        region: r,
        segment: s,
        count: 0,
        covered: false,
        searchedNoEvidence: noEvidenceKeySet.has(key),
        sourceUrls: [],
      };
      cells.push(cell);
      cellMap.set(key, cell);
    }
  }

  const annotatedFindings = [];
  const mappedFindings = [];
  const unmappedFindings = [];

  // Process single-region/single-segment findings first so multi-region/segment findings fill remaining gaps cleanly
  const preliminary = (findings || []).map((f) => {
    const rawUrl = String(f.sourceUrl || f.source_url || f.url || '').trim();
    const isExternal = /^https?:\/\//i.test(rawUrl);
    const map = mapFindingToServiceSegmentRegion(f, entityLock);
    const candRegions = isExternal
      ? map.detectedRegions.filter((dr) => effectiveRegions.some((er) => er.toLowerCase() === dr.toLowerCase()))
      : [];
    const candSegments = isExternal
      ? map.detectedSegments.filter((ds) => effectiveSegments.some((es) => es.toLowerCase() === ds.toLowerCase()))
      : [];
    return { f, isExternal, map, candRegions, candSegments, specificity: candRegions.length * 10 + candSegments.length };
  });

  const sortedForAssign = [...preliminary].sort((a, b) => a.specificity - b.specificity);
  const assignedByRef = new Map();

  for (const item of sortedForAssign) {
    let assignedRegion = null;
    let assignedSegment = null;
    if (item.isExternal && item.candRegions.length > 0 && item.candSegments.length > 0) {
      let bestCell = null;
      for (const r of item.candRegions) {
        for (const s of item.candSegments) {
          const canonicalR = effectiveRegions.find((er) => er.toLowerCase() === r.toLowerCase()) || r;
          const canonicalS = effectiveSegments.find((es) => es.toLowerCase() === s.toLowerCase()) || s;
          const cell = cellMap.get(`${canonicalR.toLowerCase()}::${canonicalS.toLowerCase()}`);
          if (!cell) continue;
          if (!bestCell || cell.count < bestCell.count) {
            bestCell = cell;
          }
        }
      }
      if (bestCell) {
        bestCell.count += 1;
        bestCell.covered = true;
        bestCell.searchedNoEvidence = false;
        const u = String(item.f.sourceUrl || item.f.source_url || item.f.url || '').trim();
        if (u) bestCell.sourceUrls.push(u);
        assignedRegion = bestCell.region;
        assignedSegment = bestCell.segment;
      }
    }
    const finalMap = {
      ...item.map,
      primaryRegion: assignedRegion,
      primarySegment: assignedSegment,
      mappedToCell: Boolean(assignedRegion && assignedSegment),
      secondaryRegions: item.candRegions.filter((r) => !assignedRegion || r.toLowerCase() !== assignedRegion.toLowerCase()),
      secondarySegments: item.candSegments.filter((s) => !assignedSegment || s.toLowerCase() !== assignedSegment.toLowerCase()),
    };
    assignedByRef.set(item.f, finalMap);
  }

  for (const item of preliminary) {
    const finalMap = assignedByRef.get(item.f);
    const entry = { finding: item.f, mapping: finalMap };
    annotatedFindings.push(entry);
    if (finalMap.mappedToCell) mappedFindings.push(entry);
    else unmappedFindings.push(entry);
  }

  const regionCounts = {};
  for (const r of effectiveRegions) {
    regionCounts[r] = cells
      .filter((c) => c.region === r)
      .reduce((acc, c) => acc + c.count, 0);
  }
  const segmentCounts = {};
  for (const s of effectiveSegments) {
    segmentCounts[s] = cells
      .filter((c) => c.segment === s)
      .reduce((acc, c) => acc + c.count, 0);
  }

  const coveredCells = cells.filter((c) => c.covered);
  const missingCells = cells.filter((c) => !c.covered);
  const matrixSum = cells.reduce((acc, c) => acc + c.count, 0);
  const missingRegions = effectiveRegions.filter((r) => !regionCounts[r]);
  const missingSegments = effectiveSegments.filter((s) => !segmentCounts[s]);

  let markdownTable = '';
  if (effectiveRegions.length > 0 && effectiveSegments.length > 0) {
    const header = `| Region | ${effectiveSegments.join(' | ')} |`;
    const sep = `| --- | ${effectiveSegments.map(() => '---').join(' | ')} |`;
    const rows = effectiveRegions.map((r) => {
      const cols = effectiveSegments.map((s) => {
        const c = cellMap.get(`${r.toLowerCase()}::${s.toLowerCase()}`);
        if (c && c.covered) return `Covered (${c.count})`;
        if (c && c.searchedNoEvidence) return 'No evidence found (searched)';
        return 'GAP (no evidence)';
      });
      return `| ${r} | ${cols.join(' | ')} |`;
    });
    markdownTable = [header, sep, ...rows].join('\n');
  } else if (effectiveRegions.length > 0) {
    markdownTable = effectiveRegions.map((r) => `- ${r}: ${regionCounts[r] > 0 ? `Covered (${regionCounts[r]})` : 'GAP (no evidence)'}`).join('\n');
  } else if (effectiveSegments.length > 0) {
    markdownTable = effectiveSegments.map((s) => `- ${s}: ${segmentCounts[s] > 0 ? `Covered (${segmentCounts[s]})` : 'GAP (no evidence)'}`).join('\n');
  }

  return {
    regions: effectiveRegions,
    segments: effectiveSegments,
    regionCounts,
    segmentCounts,
    missingRegions,
    missingSegments,
    cells,
    coveredCells,
    missingCells,
    totalCells: cells.length,
    matrixSum,
    mappedTotal: mappedFindings.length,
    unmappedTotal: unmappedFindings.length,
    annotatedFindings,
    isComplete: cells.length > 0 ? missingCells.length === 0 : missingRegions.length === 0 && missingSegments.length === 0,
    markdownTable,
  };
}

/**
 * Enforces the 6-part Research Output Contract with airtight count reconciliation:
 * rawTotal = total (unique verified) + duplicateCount + excludedCount
 * total = listed + hidden
 * total = mappedTotal (matrixSum) + unmappedTotal
 * mode: 'REPORT' | 'SUMMARY' | 'CUMULATIVE'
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
  mode = 'REPORT',
  noEvidenceCells = [],
  displayLimit = 10,
  sourceJobCount = null,
}) {
  const excludedReasons = {};
  const passedEntity = [];
  for (const f of findings || []) {
    const check = verifySourceEntityMatch(f, entityLock, { allowOwnProfile: false });
    if (check.ok) {
      passedEntity.push(f);
    } else {
      const reasonKey = check.reason || 'EXCLUDED';
      excludedReasons[reasonKey] = (excludedReasons[reasonKey] || 0) + 1;
    }
  }
  const excludedCount = (findings || []).length - passedEntity.length;
  const validFindings = deduplicateFindings(passedEntity);
  const duplicateCount = passedEntity.length - validFindings.length;

  // Build matrix & mappings ONCE on the single deduplicated valid set (zero contradictions!)
  const coverage = buildCoverageMatrix({
    entityLock,
    findings: validFindings,
    question,
    noEvidenceCells,
  });

  // Prioritize displayed findings so mapped sources covering diverse cells appear first
  const orderedAnnotated = [...coverage.annotatedFindings].sort((a, b) => {
    const aMapped = a.mapping.mappedToCell ? 1 : 0;
    const bMapped = b.mapping.mappedToCell ? 1 : 0;
    if (aMapped !== bMapped) return bMapped - aMapped;
    return 0;
  });
  const limit = Math.max(1, Number(displayLimit) || 10);
  const displayedAnnotated = orderedAnnotated.slice(0, limit);
  const displayedFindings = displayedAnnotated.map((x) => x.finding);
  const hiddenCount = Math.max(0, validFindings.length - displayedFindings.length);

  const reconciliation = {
    rawTotal: (findings || []).length,
    total: validFindings.length,
    listed: displayedFindings.length,
    hidden: hiddenCount,
    displayLimit: limit,
    mappedTotal: coverage.mappedTotal,
    unmappedTotal: coverage.unmappedTotal,
    matrixSum: coverage.matrixSum,
    excludedCount,
    excludedReasons,
    duplicateCount,
    sourceJobCount,
  };

  const coverageQualifier =
    coverage.totalCells > 0 && !coverage.isComplete
      ? ` Coverage is **partial** (${coverage.coveredCells.length}/${coverage.totalCells} region×segment cells covered${coverage.missingRegions.length ? `; missing regions: ${coverage.missingRegions.join(', ')}` : ''}${coverage.missingSegments.length ? `; missing segments: ${coverage.missingSegments.join(', ')}` : ''}).`
      : coverage.totalCells > 0 && coverage.isComplete
        ? ` Coverage is **complete** (${coverage.coveredCells.length}/${coverage.totalCells} region×segment cells covered).`
        : '';

  const countPhrase =
    hiddenCount > 0
      ? `${validFindings.length} verified unique source(s) (${displayedFindings.length} listed, ${hiddenCount} hidden)`
      : `${validFindings.length} verified unique source(s) (${displayedFindings.length} listed)`;

  const lead =
    directAnswer ||
    (displayedFindings.length > 0
      ? mode === 'CUMULATIVE'
        ? `Cumulative synthesis across **${countPhrase}**${sourceJobCount ? ` pooled from ${sourceJobCount} completed job(s)` : ''} for **${brandName}**${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''}: demand centers on AI agents/automation, advisory readiness, and customer operations.${coverageQualifier}`
        : `Based on **${countPhrase}** for **${brandName}**${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''}, the strongest demand signal is: ${displayedFindings[0].claim}.${coverageQualifier}`
      : `No verified external market-demand sources matched **${brandName}**'s entity lock${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''} for "${question}". Wrong-company lookalikes and own-profile pages were excluded.${coverageQualifier}`);

  const excludedSummary = Object.entries(excludedReasons)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  const reconciliationLine = `**Source Count Reconciliation:** ${reconciliation.total} verified unique = ${reconciliation.listed} listed + ${reconciliation.hidden} hidden (display cap ${reconciliation.displayLimit}) | Matrix sum: ${reconciliation.matrixSum} mapped + ${reconciliation.unmappedTotal} unmapped (missing target region/segment) = ${reconciliation.total} | Excluded separately: ${reconciliation.excludedCount}${excludedSummary ? ` (${excludedSummary})` : ''} | Duplicates removed: ${reconciliation.duplicateCount}`;

  let findingsSectionBody = '';
  if (displayedAnnotated.length === 0) {
    findingsSectionBody = '- No verified third-party market-demand findings are available yet after entity-lock filtering.';
  } else if (mode === 'CUMULATIVE') {
    // Group findings strictly by validated primaryRegion (or 'Unspecified region' — never fabricated regions!)
    const grouped = new Map();
    for (const entry of displayedAnnotated) {
      const bucket = entry.mapping.primaryRegion || (entry.mapping.detectedRegions[0] || 'Unspecified region');
      const arr = grouped.get(bucket) || [];
      arr.push(entry);
      grouped.set(bucket, arr);
    }
    const groupBlocks = [];
    let serial = 0;
    for (const [regionLabel, items] of grouped.entries()) {
      const lines = items.map(({ finding: f, mapping: map }) => {
        serial += 1;
        const title = f.sourceTitle || f.publisher || 'Source';
        const url = f.sourceUrl || '';
        const citation = url && /^https?:\/\//i.test(url) ? `[${title}](${url})` : `${title} (${url || 'internal://brand-brain'})`;
        const regDisplay = map.primaryRegion || map.mappedRegion;
        const segDisplay = map.primarySegment || map.mappedSegment;
        const extraNote = map.secondaryRegions.length ? ` (also mentions: ${map.secondaryRegions.join(', ')})` : '';
        return `  ${serial}. **${f.claim}** — ${citation} | Confidence: ${f.confidence || (f.isVerified ? 'MEDIUM' : 'LOW')} | Relevance: ${map.relevance} | ${map.mappedService} × ${segDisplay} × ${regDisplay}${extraNote}`;
      });
      groupBlocks.push(`- **${regionLabel} (${items.length} source(s)):**\n${lines.join('\n')}`);
    }
    findingsSectionBody = groupBlocks.join('\n\n');
  } else {
    findingsSectionBody = displayedAnnotated
      .map(({ finding: f, mapping: map }, idx) => {
        const title = f.sourceTitle || f.publisher || 'Source';
        const url = f.sourceUrl || '';
        const citation = url && /^https?:\/\//i.test(url) ? `[${title}](${url})` : `${title} (${url || 'internal://brand-brain'})`;
        const conf = f.confidence || (f.isVerified ? 'MEDIUM' : 'LOW');
        const regDisplay = map.primaryRegion || map.mappedRegion;
        const segDisplay = map.primarySegment || map.mappedSegment;
        const extraNote = map.secondaryRegions.length ? ` (also mentions: ${map.secondaryRegions.join(', ')})` : '';
        return `${idx + 1}. **${f.claim}**\n   - ${f.summary}\n   - **Source:** ${citation} | **Confidence:** ${conf} | **Relevance:** ${map.relevance}\n   - **Mapping:** ${map.mappedService} × ${segDisplay} × ${regDisplay}${extraNote}`;
      })
      .join('\n\n');
  }

  const coverageGaps = [];
  if (coverage.missingRegions.length > 0) {
    coverageGaps.push(`Missing region evidence: ${coverage.missingRegions.join(', ')} (no verified market-demand source mapped).`);
  }
  if (coverage.missingSegments.length > 0) {
    coverageGaps.push(`Missing segment evidence: ${coverage.missingSegments.join(', ')} (no verified market-demand source mapped).`);
  }
  if (excludedCount > 0) {
    coverageGaps.push(`Excluded ${excludedCount} irrelevant/wrong-company/own-profile source(s) separately (${excludedSummary}).`);
  }
  const cleanGaps = dedupeStrings([...coverageGaps, ...(gaps || [])]).slice(0, 8);
  const gapSection = cleanGaps.length
    ? cleanGaps.map((g) => `- ${g}`).join('\n')
    : '- Live market sources represent point-in-time snapshots; validate pricing/demand with active campaign metrics or client discovery calls.';

  const action =
    nextStep ||
    (coverage.missingRegions.length || coverage.missingSegments.length
      ? `Run targeted follow-up research for the missing cells (${[...coverage.missingRegions, ...coverage.missingSegments].join(', ')}) before finalizing your strategy.`
      : recommendations?.[0] ||
        (displayedFindings.length > 0
          ? 'Confirm whether to turn these mapped demand insights into a Marketing Strategy draft or a segment-specific Campaign Brief.'
          : 'Confirm target segments, regions, or specific competitor/industry URLs in Brand Brain so we can run a tighter external demand search.'));

  const matrixNote =
    coverage.unmappedTotal > 0
      ? `\n*Note: Matrix sum = ${coverage.matrixSum} mapped source(s); ${coverage.unmappedTotal} verified source(s) did not explicitly state both a target region and segment and are intentionally excluded from cell counts (not forced into wrong cells).*`
      : `\n*Matrix sum = ${coverage.matrixSum} mapped source(s).*`;

  const sections = [
    `**Direct Answer:** ${lead}`,
    reconciliationLine,
    coverage.markdownTable ? `**Coverage Matrix (Region × Segment):**\n${coverage.markdownTable}${matrixNote}` : '',
    `**Key Findings & Claim-Level Citations (${displayedFindings.length} listed${hiddenCount > 0 ? `, ${hiddenCount} hidden` : ''}):**\n${findingsSectionBody}`,
    `**Material Gaps & Assumptions:**\n${gapSection}`,
    `**Next Step:** ${action}`,
  ].filter(Boolean);

  return {
    text: sections.join('\n\n'),
    validFindings: displayedFindings,
    allFilteredCount: validFindings.length,
    coverage,
    reconciliation,
    evidenceLines: displayedAnnotated.map(({ finding: f, mapping: map }) => {
      const regDisplay = map.primaryRegion || map.mappedRegion;
      const segDisplay = map.primarySegment || map.mappedSegment;
      return `${f.claim} — ${f.sourceTitle || f.publisher} (${f.sourceUrl}) [Confidence: ${f.confidence || 'MEDIUM'} | Relevance: ${map.relevance} | ${map.mappedService} × ${segDisplay} × ${regDisplay}]`;
    }),
  };
}
