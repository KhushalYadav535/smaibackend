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

const REGION_WORD_PATTERNS = KNOWN_REGION_PATTERNS;

function stripSmeEnterpriseTerms(text, { hasStartupOrSmbSubject = false } = {}) {
  let out = String(text || '')
    // MSME / SME expansions map to SMBs, never Enterprises
    .replace(/\b(?:micro,?\s+)?small\s*(?:and|&|to)\s*medium(?:-sized)?\s+enterprises?\b/gi, 'small business')
    .replace(/\bmicro\s+enterprises?\b/gi, 'small business')
    // Comparative enterprise mentions ("faster than large enterprises", "vs enterprises") & adjective modifiers ("enterprise-wide")
    .replace(/\b(?:than|vs\.?|versus|compared\s+(?:to|with)|over|unlike|outpac(?:e|ing)|ahead\s+of)\s+(?:large\s+)?enterprises?\b/gi, '')
    .replace(/\benterprise[- ](?:wide|grade|ready|level|scale|class)\b/gi, '');
  // When the headline subject is Startups or SMBs (e.g. "Indian Startups Chasing Enterprise AI Gold"),
  // "enterprise AI" names the product category, NOT the buyer segment!
  if (hasStartupOrSmbSubject) {
    out = out.replace(/\benterprise\s+(?:ai|software|tech|solutions?|saas|market|tools?|sales|gold)\b/gi, '');
  }
  return out;
}

export function extractSegmentsFromText(text) {
  const sanitized = stripSmeEnterpriseTerms(text);
  const raw = String(text || '');
  return KNOWN_SEGMENT_PATTERNS.filter((p) =>
    p.label === 'Enterprises' ? p.re.test(sanitized) : p.re.test(raw)
  ).map((p) => p.label);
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

export function normalizeCanonicalUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    u.hash = '';
    const cleanHost = u.hostname.toLowerCase().replace(/^www\./, '');
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${cleanHost}${cleanPath}${u.search}`;
  } catch {
    return raw.toLowerCase().replace(/\/+$/, '');
  }
}

export function canonicalSourceObjectId(brandId, url) {
  return `${brandId}:${normalizeCanonicalUrl(url)}`.slice(0, 220);
}

export function isStaleCoverageGapLine(line) {
  return /\b(?:no\s+verified\s+(?:market-demand\s+)?evidence|missing\s+region(?:\(s\)|\s+evidence)|missing\s+segment(?:\(s\)|\s+evidence)|explicitly\s+searched\s*[—–-]|searched\s*\(\s*no\s+evidence\s*\)|no\s+specific\s+audience\s+insights\s+or\s+market\s+trends)\b/i.test(
    String(line || '')
  );
}

export function parseNoEvidenceGaps(gapLines = []) {
  const byKey = new Map();
  for (const raw of gapLines || []) {
    const g = String(raw || '').trim();
    // New format: Searched (no evidence) — cell: UAE × Startups | date: 2026-12-31 | queries: "q1"; "q2"
    const mNew = g.match(/searched\s*\(\s*no\s+evidence\s*\)\s*[—–-]\s*cell:\s*([^×|]+?)\s*×\s*([^|]+?)(?:\s*\|\s*date:\s*([0-9-]+))?(?:\s*\|\s*queries:\s*(.+))?$/i);
    if (mNew) {
      const region = mNew[1].trim();
      const segment = mNew[2].trim();
      const key = `${region.toLowerCase()}::${segment.toLowerCase()}`;
      const existing = byKey.get(key) || { region, segment, searchedDate: null, queries: [] };
      const qParts = mNew[4]
        ? mNew[4]
            .split(/;\s*/)
            .map((q) => q.replace(/^["']|["']\.?$/g, '').trim())
            .filter(Boolean)
        : [];
      byKey.set(key, {
        region,
        segment,
        searchedDate: mNew[3] || existing.searchedDate,
        queries: dedupeStrings([...existing.queries, ...qParts]).slice(0, 4),
      });
      continue;
    }
    // Legacy format: Explicitly searched — no verified evidence found for cell: USA × Enterprises.
    const mOld = g.match(/no\s+verified\s+evidence\s+found\s+for\s+cell:\s*([^×]+?)\s*×\s*([^.]+?)\.?$/i);
    if (mOld) {
      const region = mOld[1].trim();
      const segment = mOld[2].trim();
      const key = `${region.toLowerCase()}::${segment.toLowerCase()}`;
      if (!byKey.has(key)) {
        byKey.set(key, { region, segment, searchedDate: null, queries: [] });
      }
    }
  }
  return Array.from(byKey.values());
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
 * Strips any leaked positive-domain text (e.g. "website https://sentientdigital" truncated at dot)
 * or the brand's own official domain from an exclusion term/domain string.
 */
export function sanitizeExclusionEntry(rawEntry, officialDomain = null) {
  let clean = String(rawEntry || '').trim().replace(/^(?:not\s+)+/i, '').trim();
  if (!clean) return null;
  // Truncate cleanly before positive-domain assertion words or URLs appended without punctuation
  clean = clean
    .replace(/\s+(?:and\s+)?(?:our\s+|the\s+)?(?:official\s+|correct\s+|actual\s+)?(?:website|domain|site|url)\b.*$/i, '')
    .replace(/\s+https?:\/\/.*$/i, '')
    .replace(/\s*[—–-]\s*no\s+hyphen.*$/i, '')
    .trim()
    .replace(/[.,;:\s]+$/, '');
  if (!clean || clean.length < 3) return null;
  if (/^(?:our|the|this|that|a|an|my|it|they|we|just|only|yet|here|there|now|any\s+other\s+company|other\s+company|sdi)$/i.test(clean)) {
    return null;
  }
  // Reject imperative/policy negative instructions ("use any lookalike", "alter the domain", "change anything") —
  // only concrete company names or domain names belong in research_entity_exclusions!
  if (/^(?:use|cite|include|invent|add|change|save|alter|truncate|modify|guess|assume|fabricate|hallucinate|mix|merge|confuse|reference|show|say|return|output|make|put|treat|pick|select|rely|depend|fall\s+back|touch|mention|list|drop|lose|omit|create|run|start|with|without|no\s+truncat|no\s+alter|exact(?:ly)?|nothing)\b/i.test(clean)) {
    return null;
  }
  if (/^(?:any|some|other|wrong|fake|all|the|unverified|unrelated|external|third[- ]party)?\s*lookalikes?(?:\s+(?:compan(?:y|ies)|domains?|sites?|brands?|entit(?:y|ies)|sources?))?$/i.test(clean)) {
    return null;
  }
  if (/^(?:any|some|other|wrong|fake|unverified|unrelated|external|third[- ]party)\s+(?:compan(?:y|ies)|domains?|sites?|brands?|entit(?:y|ies)|sources?)$/i.test(clean)) {
    return null;
  }
  if (/https?:\/\//i.test(clean)) return null;
  if (officialDomain) {
    const offLow = String(officialDomain).toLowerCase().replace(/^www\./, '');
    const offCompact = offLow.replace(/-/g, '');
    const offRoot = offLow.split('.')[0].replace(/-/g, '');
    const cleanCompact = clean.toLowerCase().replace(/^www\./, '').replace(/-/g, '');
    const cleanLow = clean.toLowerCase();
    // Never drop lookalike legal entity names like "Sentient Digital Inc" — only drop exact official domain,
    // bare official root token (e.g. "sentientdigital"), or strings explicitly embedding the full official domain!
    if (cleanCompact === offCompact || (offRoot.length >= 6 && cleanCompact === offRoot)) {
      return null;
    }
    if (cleanLow.includes(offLow) || cleanCompact.includes(offCompact)) {
      return null;
    }
    if (offRoot.length >= 6 && new RegExp(`\\b${offRoot}\\.`, 'i').test(cleanCompact)) {
      return null;
    }
  }
  return clean;
}

/**
 * Extracts explicit user corrections (corrected website/domain, excluded wrong-company names/domains, target segments, regions).
 * Full domains including TLD are parsed cleanly without ever truncating at ".", and own official domains are never added to exclusions.
 */
export function extractCorrectionsFromMessage(messageText, { officialDomain = null } = {}) {
  const raw = String(messageText || '').trim();
  const domains = [];
  const excludedDomains = [];
  const excludedTerms = [];

  // 1. Parse positive domain assertions FIRST so we know the authoritative domain before building exclusions
  for (const m of raw.matchAll(/\b(?:correct\s+(?:website|domain|site|url)|official\s+(?:website|domain|site|url)|our\s+(?:website|domain|site|url)|website|domain|actually(?:\s+it'?s)?|use)\s*(?:is|:|=)?\s*(?:https?:\/\/)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,})+)\b/gi)) {
    const d = normalizeDomain(m[1]);
    if (d) domains.push(d);
  }

  // 2. Parse explicitly excluded domains (full host including TLD — never truncated at dot!)
  for (const m of raw.matchAll(/\b(?:not|ignore|exclude|wrong(?:\s+company|\s+domain|\s+site)?[:\s]+|stop\s+citing|never\s+cite)\s+(?:https?:\/\/)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,})+)\b/gi)) {
    const d = normalizeDomain(m[1]);
    if (d) excludedDomains.push(d);
  }

  // 3. Parse excluded entity names/phrases — split cleanly at clause boundaries & BEFORE "website / domain / site / url / https://"
  const exclClauseRe =
    /\b(?:not|ignore|exclude|wrong\s+company[:\s]+|stop\s+citing|never\s+cite)\s+["']?([^;\n"']+?)(?=\s*(?:[.,;]|(?:\s+(?:and\s+)?(?:our\s+|the\s+)?(?:official\s+|correct\s+|actual\s+)?(?:website|domain|site|url)\b)|\s+https?:\/\/|\s+[—–-]\s*no\s+hyphen|\s*$))/gi;
  for (const m of raw.matchAll(exclClauseRe)) {
    const afterMatch = raw.slice(m.index + m[0].length);
    // If stopped at "." in the middle of a domain (e.g. "bad-lookalike.co.uk"), skip — step 2 already parsed full host+TLD!
    if (/^\.[a-z0-9-]+/i.test(afterMatch)) continue;
    const rawPhrase = String(m[1] || '').trim();
    if (!rawPhrase) continue;
    // Skip pure domain tokens already handled with full TLD above
    if (/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+\.(?:[a-z0-9.-]{2,})$/i.test(rawPhrase)) {
      const d = normalizeDomain(rawPhrase);
      if (d) excludedDomains.push(d);
      continue;
    }
    const cleaned = sanitizeExclusionEntry(rawPhrase, domains[0] || officialDomain);
    if (cleaned) excludedTerms.push(cleaned);
  }

  if (domains.length === 0) {
    for (const d of extractDomainsFromText(raw)) {
      if (!excludedDomains.includes(d)) domains.push(d);
    }
  }
  const resolvedOfficial = domains[0] || officialDomain || null;
  const offNoHyphen = resolvedOfficial ? String(resolvedOfficial).toLowerCase().replace(/^www\./, '').replace(/-/g, '') : null;

  const cleanExcludedDomains = dedupeStrings(excludedDomains).filter((d) => {
    const dNoHyphen = d.toLowerCase().replace(/^www\./, '').replace(/-/g, '');
    return !offNoHyphen || dNoHyphen !== offNoHyphen;
  });
  const cleanExcludedTerms = dedupeStrings(
    excludedTerms.map((t) => sanitizeExclusionEntry(t, resolvedOfficial)).filter(Boolean)
  );

  return {
    correctedDomain: domains[0] || null,
    domains: dedupeStrings(domains),
    excludedDomains: cleanExcludedDomains,
    excludedTerms: cleanExcludedTerms,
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

  // 1. META_SUFFICIENCY / DOCUMENTS: questions about documents/uploads OR whether Brain/profile/research/readiness are loaded/enough
  const asksDocumentsList =
    /\b(?:what\s+(?:docs?|documents?|uploads?|files?)\s+do\s+you\s+have|which\s+(?:docs?|documents?|uploads?|files?)|list\s+(?:each|all|every|the|our|my)?\s*(?:docs?|documents?|uploads?|files?)|(?:docs?|documents?|uploads?|files?)\s+(?:you\s+can\s+access|available|uploaded|in\s+(?:our\s+)?brain)|show\s+(?:me\s+)?(?:all\s+|our\s+|the\s+)?(?:docs?|documents?|uploads?|files?))\b/i.test(
      raw
    );
  if (asksDocumentsList) return { kind: 'META_SUFFICIENCY', focus: 'DOCUMENTS' };

  const asksMetaSufficiency =
    /\b(?:have\s+you\s+(?:checked|read|reviewed|seen|loaded|looked\s+at)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|brand\s+brain|profile)|did\s+you\s+(?:check|read|review|see|load)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|profile)|do\s+you\s+have\s+(?:enough|all|the\s+updated|updated|our\s+updated)\s+(?:data|info|information|context|profile|facts?|details?|research)|are\s+you\s+satisfied|satisfied\s+with\s+(?:the\s+|our\s+)?(?:research|data|findings?|results?)|enough\s+(?:data|info|information|context|details?|research)\b|is\s+(?:that|this|our\s+brain|the\s+research)\s+enough|what(?:'s|\s+is)\s+(?:missing|in\s+(?:our|my)\s+(?:brand\s+)?brain)|are\s+we\s+ready\s+for\s+(?:strategy|campaign|content|research)|check\s+(?:our\s+)?(?:readiness|brain\s+status|documents?))\b/i.test(
      raw
    );
  if (asksMetaSufficiency) return { kind: 'META_SUFFICIENCY' };

  // 2. SUMMARY_OF_PRIOR: synthesize stored findings & conversation ALWAYS unless user explicitly requests NEW/FRESH/AGAIN/GAP research
  const explicitlyRequestsFreshResearch =
    /\b(?:(?:new|fresh|another|rerun|re-run|additional|more|targeted(?:\s+gap)?|gap)\s+(?:web\s+|live\s+|market\s+|cell\s+)?(?:research|reserach|resarch|resear)|run\s+(?:a\s+)?(?:new|fresh|targeted)\s+(?:research|search)|(?:research|search)\s+(?:this\s+|it\s+)?again|do\s+research\s+again)\b/i.test(
      raw
    );
  const det = '(?:(?:all|of|the|our|my|prior|previous|existing|completed|stored|available|current|latest|so\\s+far|everything)\\s+)*';
  const asksSummaryOfPrior =
    !explicitlyRequestsFreshResearch &&
    (new RegExp(
      `\\b(?:summari[sz]e|summrize|summery|summary\\s+of|recap|synthesi[sz]e|give\\s+(?:me\\s+)?(?:a\\s+)?(?:summary|recap|overview)\\s+of|share|show\\s+(?:me\\s+)?|list)\\s+${det}(?:research|findings?|outcomes?|results?|takeaways?|insights?|sources?|reports?|what\\s+we(?:'ve|\\s+have)\\s+discussed|what\\s+you\\s+know|everything\\s+you\\s+know|our\\s+discussion|this\\s+conversation|the\\s+conversation|this\\s+thread)\\b`,
      'i'
    ).test(raw) ||
      /\b(?:what(?:'s|\s+are|\s+were)\s+(?:all\s+|the\s+|our\s+|your\s+|those\s+)*(?:research\s+)?(?:findings?|outcomes?|results?|takeaways?|conclusions?)|so\s+what\s+are\s+(?:all\s+|the\s+|our\s+)*(?:research\s+)?(?:findings?|outcomes?|results?)|research\s+(?:summary|recap|outcomes?|findings?)\b|what\s+did\s+(?:you|we|the\s+research)\s+find\b|what\s+have\s+we\s+discussed\s+and\s+found\b|what\s+do\s+you\s+know\s+about\b)/i.test(
        raw
      ));
  if (asksSummaryOfPrior) {
    return { kind: 'SUMMARY_OF_PRIOR' };
  }

  // 3. CORRECTION: explicit fix/override of wrong company, wrong domain, typo, or previously missed profile info
  // Note: avoid trailing \b after ":" because ":" followed by space never satisfies \b!
  const hasCorrectionCue =
    /\b(?:wrong\s+(?:company|domain|site|website|brand|source|entity)|not\s+(?:sdi\.ai|that\s+company|sentient\s+digital,?\s+inc)|that\s+(?:domain|site|website|url)\s+is\s+(?:wrong|incorrect)|incorrect\s+(?:domain|site|website|url)|misspelled|typo|i\s+(?:already|previously)\s+(?:told|shared|gave)\s+you|our\s+actual\s+(?:website|domain|site)|fix\s+(?:the\s+|that\s+)?(?:domain|website|url|name)|stop\s+citing|we\s+are\s+not\s+|actually,?\s+(?:our|the|it'?s)|no,?\s+(?:our|the)\s+(?:website|domain|site|correct|company))\b|\bcorrection\s*[:\s]/i.test(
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

  // 5. Read-only repeat/echo/show/question form about own brand profile/audience/segments/regions/domain -> GENERAL_QUESTION (NEVER PROFILE_UPDATE, zero Brain writes!)
  const isReadOnlyEchoRequest =
    /\b(?:repeat(?:\s+back)?|read\s+back|echo(?:\s+back)?|restate|recite)\b/i.test(raw) ||
    /\b(?:change\s+(?:or\s+add\s+)?nothing|add\s+nothing|save\s+nothing|modify\s+nothing|read[- ]only|do\s+not\s+(?:save|update|change|add|modify|write))\b/i.test(raw) ||
    /\b(?:please\s+)?confirm\s+(?:exactly\s+)?(?:our|what\s+(?:you\s+have|is\s+recorded))\b/i.test(raw);
  const isQuestionForm =
    /\?/.test(raw) ||
    /^(?:who|what|which|where|when|how|list|show|tell\s+me|repeat|read\s+back|echo|restate|please\s+(?:repeat|read\s+back|echo|list|show|tell\s+me|confirm))\b/i.test(raw);
  if (isReadOnlyEchoRequest && !hasOperationalDeliverableVerb) {
    return { kind: 'GENERAL_QUESTION', brainFirstFocus: 'PROFILE' };
  }
  const asksAboutOwnAudience =
    isQuestionForm &&
    /\b(?:target\s+(?:audience|customers?|segments?|markets?|regions?)|ideal\s+customers?|who\s+(?:is|are)\s+.*target|which\s+(?:segments?|regions?|markets?|customers?))\b/i.test(
      raw
    );
  if (asksAboutOwnAudience) {
    return { kind: 'GENERAL_QUESTION', brainFirstFocus: 'AUDIENCE' };
  }

  // Negative policy instruction without new profile assertion (e.g. "do not use any lookalike domain") -> never PROFILE_UPDATE!
  const isPureNegativePolicy =
    /\b(?:do\s+not|don't|never|avoid)\s+(?:use|cite|include|invent|assume|mix|merge|reference)\b/i.test(raw) &&
    extractDomainsFromText(raw).length === 0 &&
    extractSegmentsFromText(raw).length === 0 &&
    extractRegionsFromText(raw).length === 0;
  if (isPureNegativePolicy && !hasOperationalDeliverableVerb) {
    return { kind: 'CORRECTION' };
  }

  // 6. PROFILE_UPDATE: user STATEMENTS asserting new/changed target segments, regions, website, services, objectives, or tone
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
    !isQuestionForm &&
    !isReadOnlyEchoRequest &&
    !/\b(?:what\s+are|list\s+our|tell\s+me|show\s+me|explain|describe)\b/i.test(lower)
  ) {
    return { kind: 'PROFILE_UPDATE' };
  }

  // 7. Brain-first services/profile question -> GENERAL_QUESTION (never RESEARCH!)
  const asksAboutOwnBrandOrServices =
    /\b(?:what\s+(?:are|is)\s+(?:our|my|the|[a-z0-9\s'&-]{1,40}'s)\s+(?:confirmed\s+)?(?:services?|solutions?|products?|offerings?|brand\s+profile|target|segments?|website)|what\s+services?\s+does\s+[^?]{1,50}\b(?:offer|provide|sell|have|deliver)\b|list\s+(?:only\s+)?(?:the\s+|our\s+|my\s+)?(?:confirmed\s+)?(?:services?|solutions?|products?|offerings?|facts?)|only\s+(?:the\s+)?confirmed\s+services?|tell\s+me\s+(?:about\s+)?(?:our|my)\s+(?:brand|services?|solutions?|business)|services?\s+profile|our\s+services\??$)\b/i.test(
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

  // Explicit exclusions from Brain GUIDELINES + thread corrections (NEVER include own officialDomain!)
  const guidelineFacts = confirmedFacts.filter((f) => f.category === 'GUIDELINES' || /exclude|wrong_company|disambig/i.test(`${f.key || ''} ${f.title || ''}`));
  const excludedDomains = [];
  const excludedTerms = [];
  for (const gf of guidelineFacts) {
    const corr = extractCorrectionsFromMessage(`${gf.title}: ${gf.value}`, { officialDomain });
    excludedDomains.push(...corr.excludedDomains);
    excludedTerms.push(...corr.excludedTerms);
  }
  for (const m of (threadMessages || []).filter((msg) => msg.role === 'USER')) {
    const corr = extractCorrectionsFromMessage(m.content, { officialDomain });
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
    excludedDomains: dedupeStrings(excludedDomains).filter((d) => !officialDomain || d.replace(/-/g, '') !== officialDomain.replace(/-/g, '')),
    excludedTerms: dedupeStrings(excludedTerms.map((t) => sanitizeExclusionEntry(t, officialDomain)).filter(Boolean)),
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

export const CLASSIFIER_VERSION = 'v2.2';

// Funding / VC listicle / press release / valuation headlines — never infer delivery-service demand from body mentions!
const FUNDING_OR_GENERAL_NEWS_RE =
  /\b(?:raises?|raised|funding\s+(?:round|year|inflows?)|series\s+[a-d]|seed\s+round|venture\s+capital|\bvcs?\b|investors?\s+bet|valuation|valued\s+at|backs?\s+ai\s+ventures?|startups?\s+to\s+watch|press\s+release|funding\s+pours|investment\s+round|ipo\b)\b/i;

const SERVICE_STOPWORDS = new Set([
  'ai', 'and', 'the', 'for', 'with', 'from', 'into', 'that', 'this', 'our', 'your',
  'service', 'services', 'solution', 'solutions', 'offering', 'offerings', 'custom',
  'digital', 'business', 'businesses', 'using', 'based', 'opportunities', 'opportunity',
]);

// Tightened demand-evidence synonym patterns per confirmed service (no generic "tools"/"platform"/"report" triggers!)
const SERVICE_SYNONYM_GROUPS = [
  {
    keyRe: /agent|agentic|workflow|orchestrat/,
    textRe: /\b(?:ai\s+agents?|agentic\s+ai|agentic\s+workflows?|autonomous\s+agents?|workflow\s+orchestration|ai\s+orchestration|voice\s+agents?|task[- ]?executing\s+agents?|agentforce|moves?\s+from\s+informing\s+decisions\s+to\s+taking\s+action)\b/i,
  },
  {
    keyRe: /advisory|consult|strategy|roadmap/,
    textRe: /\b(?:ai\s+advisory|ai\s+consulting|ai\s+strategy|strategic\s+priority|transformation\s+roadmaps?|ai\s+governance|ai\s+oversight|ai\s+spending\s+(?:plan|surge|budget)|without\s+oversight|governance\s+gaps?|faster\s+than\s+they\s+can\s+govern|govern\s+it|data\s+governance)\b/i,
  },
  {
    keyRe: /assessment|opportunity|readiness|audit|maturity/,
    textRe: /\b(?:readiness\s+(?:gap|audit|assessment|report|index)|ai\s+readiness|maturity\s+(?:index|benchmark|gap)|advanced\s+maturity|opportunity\s+(?:assessment|report)|ai\s+opportunity|unlocking\s+new\s+opportunities\s+with\s+ai|capability\s+gaps?|roi\s+(?:audit|assessment)|data\s+gaps?\s+and\s+trust)\b/i,
  },
  {
    keyRe: /customer|support|communication|contact|cx|loyalty/,
    textRe: /\b(?:customer\s+(?:service|support|experience|operations|communications?|loyalty)|\bcx\b\s+(?:automation|trends?|bots?)|contact\s+center|front[- ]?office\s+(?:operations|automation)|multilingual\s+ai\s+chatbots?|support\s+automation|customer\s+service\s+bots?|voice\s+ai\s+market)\b/i,
  },
  {
    keyRe: /application|development|software|build|app|integrat/,
    textRe: /\b(?:custom\s+ai\s+(?:app|application|software|solution|tool|build)|build(?:ing)?\s+(?:their\s+own\s+)?ai\s+tools?|building\s+ai\s+faster|lets?\s+non[- ]?tech\s+staff\s+build\s+apps|in[- ]?house\s+ai\s+(?:development|tools?)|ai\s+application\s+development|erp\/crm\s+integration|custom[- ]?built\s+ai)\b/i,
  },
  {
    keyRe: /seo|ppc|paid|marketing|lead|growth|campaign/,
    textRe: /\b(?:seo|ppc|paid\s+search|performance\s+marketing|lead\s+gen(?:eration)?|pipeline\s+generation|conversion\s+rate|ad\s+campaigns?)\b/i,
  },
];

/**
 * Snaps a text excerpt cleanly to word boundaries (never clips leading letters or ends mid-word).
 */
export function snapSnippetToWordBoundaries(text, maxLen = 320) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^[#\-*•|:\s]+/, '')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  // Look for the last whitespace so we never cut mid-word
  const lastSpace = slice.lastIndexOf(' ');
  const bounded = lastSpace >= Math.floor(maxLen * 0.4) ? slice.slice(0, lastSpace) : slice;
  return bounded.replace(/[,;:\-–—\s]+$/, '').trim();
}

/**
 * Normalizes a stored source title without hard-truncating mid-word or leaving trailing ellipsis.
 */
export function sanitizeStoredTitle(title, fallback = 'Source') {
  const clean = String(title || fallback || 'Source')
    .replace(/\s+/g, ' ')
    .replace(/(?:\.\.\.|…)+$/g, '')
    .trim();
  return clean || String(fallback || 'Source').trim();
}

/**
 * Validates that no stored research finding title ends with an ellipsis ("…" or "...").
 */
export function validateNoTruncatedTitles(findings = []) {
  const truncated = [];
  for (const f of findings || []) {
    const t = String(f?.sourceTitle ?? f?.source_title ?? '').trim();
    if (/(?:…|\.{3})$/.test(t)) {
      truncated.push(t);
    }
  }
  return { ok: truncated.length === 0, truncated };
}

function extractEvidenceSnippet(text, matchRe = null) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^[#\-*•|:\s]+/, '')
    .trim();
  if (!clean) return '';
  if (matchRe) {
    const m = clean.match(matchRe);
    if (m && typeof m.index === 'number') {
      let start = Math.max(0, m.index - 45);
      // Never start mid-word (clipping leading letters): move backward to word start, or forward to next space
      if (start > 0 && !/\s/.test(clean[start - 1])) {
        const prevSpace = clean.lastIndexOf(' ', start);
        if (prevSpace >= 0 && start - prevSpace <= 24) {
          start = prevSpace + 1;
        } else {
          const nextSpace = clean.indexOf(' ', start);
          start = nextSpace >= 0 && nextSpace < m.index ? nextSpace + 1 : m.index;
        }
      }
      let end = Math.min(clean.length, m.index + m[0].length + 75);
      if (end < clean.length && !/\s/.test(clean[end])) {
        const prevEndSpace = clean.lastIndexOf(' ', end);
        const matchEnd = m.index + m[0].length;
        if (prevEndSpace >= matchEnd) {
          end = prevEndSpace;
        } else {
          const nextEndSpace = clean.indexOf(' ', end);
          end = nextEndSpace >= 0 ? nextEndSpace : clean.length;
        }
      }
      return clean.slice(start, end).replace(/^[#\-*•|:\s,;.]+/, '').replace(/[,;:\-–—\s]+$/, '').trim();
    }
  }
  return snapSnippetToWordBoundaries(clean, 140);
}

function scoreServiceMatchesDetailed(source = {}, serviceTitles = []) {
  const titleClaim = `${source.sourceTitle || source.source_title || source.title || ''} ${source.claim || ''}`;
  const body = `${source.summary || ''} ${source.excerpt || ''}`;
  const isFundingOrGeneral = FUNDING_OR_GENERAL_NEWS_RE.test(titleClaim);
  const scored = [];

  for (const title of serviceTitles) {
    const clean = cleanFactLabel(title);
    if (!clean || isSectionHeadingJunk(clean)) continue;
    const lowTitle = clean.toLowerCase();
    const isAdvisoryOrAssessment = /\b(?:advisory|consulting|strategy|assessment|readiness|opportunity)\b/i.test(lowTitle);

    let strongScore = 0;
    let bodyScore = 0;
    let matchedRe = null;

    const tokens = lowTitle.split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && !SERVICE_STOPWORDS.has(t));
    for (const tok of tokens) {
      const tokRe = new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
      if (tokRe.test(titleClaim)) {
        strongScore += 4;
        if (!matchedRe) matchedRe = tokRe;
      } else if (tokRe.test(body)) {
        bodyScore += 1;
        if (!matchedRe) matchedRe = tokRe;
      }
    }
    for (const grp of SERVICE_SYNONYM_GROUPS) {
      if (grp.keyRe.test(lowTitle)) {
        if (grp.textRe.test(titleClaim)) {
          strongScore += 3;
          if (!matchedRe) matchedRe = grp.textRe;
        } else if (grp.textRe.test(body)) {
          bodyScore += 1;
          if (!matchedRe) matchedRe = grp.textRe;
        }
      }
    }

    // Funding/investment/VC-listicle/press-release news requires explicit TITLE/CLAIM demand evidence;
    // delivery services (Customer Service, Custom Dev, Agents) NEVER match casual body mentions inside funding articles!
    if (isFundingOrGeneral) {
      if (!isAdvisoryOrAssessment && strongScore < 3) continue;
      if (isAdvisoryOrAssessment && strongScore < 3) continue;
    }

    // Require either explicit title/claim demand evidence (strongScore >= 3) OR multiple unambiguous body hits (bodyScore >= 2)
    if (strongScore < 3 && bodyScore < 2) continue;

    const confidence = strongScore >= 3 ? 'HIGH' : 'MEDIUM';
    const quote = extractEvidenceSnippet(strongScore >= 3 ? titleClaim : body, matchedRe);
    scored.push({ title: clean, score: strongScore + bodyScore, strongScore, bodyScore, confidence, quote });
  }
  scored.sort((a, b) => b.score - a.score || b.strongScore - a.strongScore || a.title.localeCompare(b.title));
  return { scored, isFundingOrGeneral };
}

/**
 * Deterministically scores regions from strongest evidence (URL host/path + title + claim)
 * vs weaker body mentions (summary + excerpt) so multi-region sources never flip across jobs.
 */
function scoreRegionMatches(source = {}) {
  const rawUrl = String(source.sourceUrl || source.source_url || source.url || '').trim();
  const host = normalizeDomain(rawUrl) || '';
  let pathname = '';
  try {
    if (/^https?:\/\//i.test(rawUrl)) pathname = new URL(rawUrl).pathname || '';
  } catch {
    pathname = '';
  }
  const titleClaim = `${source.sourceTitle || source.source_title || source.title || ''} ${source.publisher || ''} ${source.claim || ''}`;
  const urlSlug = pathname.replace(/[/_-]+/g, ' ');
  const bodyText = `${source.summary || ''} ${source.excerpt || ''}`;
  const scored = [];
  for (const p of KNOWN_REGION_PATTERNS) {
    if (p.label === 'Global') continue;
    const hostHit = p.hostRe ? p.hostRe.test(host) : false;
    const pathHit = (p.pathRe ? p.pathRe.test(pathname) : false) || p.re.test(urlSlug);
    const titleHit = p.re.test(titleClaim);
    const bodyHit = p.re.test(bodyText);
    const score = (titleHit ? 6 : 0) + (hostHit ? 5 : 0) + (pathHit ? 2 : 0) + (bodyHit ? 1 : 0);
    if (score > 0) {
      scored.push({
        label: p.label,
        score,
        titleHit,
        hostHit,
        pathHit,
        bodyHit,
        quote: extractEvidenceSnippet(titleHit ? titleClaim : bodyHit ? bodyText : `${host}${pathname}`, p.re),
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || (b.titleHit ? 1 : 0) - (a.titleHit ? 1 : 0) || a.label.localeCompare(b.label));
  return scored;
}

/**
 * Scores segments with strict sourceTitle precedence over LLM-generated claim, URL path, and body:
 * - "Australia's startups are building with AI" (sourceTitle) strictly beats LLM claim mentioning "SMEs".
 * - "Indian Startups Chasing Enterprise AI Gold" strips "enterprise AI" product modifier so Startups wins cleanly!
 */
function scoreSegmentMatches(source = {}) {
  const rawUrl = String(source.sourceUrl || source.source_url || source.url || '').trim();
  let pathname = '';
  try {
    if (/^https?:\/\//i.test(rawUrl)) pathname = new URL(rawUrl).pathname || '';
  } catch {
    pathname = '';
  }
  const sourceTitleRaw = String(source.sourceTitle || source.source_title || source.title || '').trim();
  const claimRaw = String(source.claim || '').trim();
  const titleHasStartupOrSmb = /\b(?:start[- ]?ups?|smbs?|smes?|msmes?|small\s+business(?:es)?)\b/i.test(sourceTitleRaw);
  const claimHasStartupOrSmb = /\b(?:start[- ]?ups?|smbs?|smes?|msmes?|small\s+business(?:es)?)\b/i.test(claimRaw);

  const sourceTitleSanitized = stripSmeEnterpriseTerms(sourceTitleRaw, { hasStartupOrSmbSubject: titleHasStartupOrSmb });
  const claimSanitized = stripSmeEnterpriseTerms(claimRaw, { hasStartupOrSmbSubject: claimHasStartupOrSmb || titleHasStartupOrSmb });
  const pathRaw = pathname.replace(/[/_-]+/g, ' ');
  const pathSanitized = stripSmeEnterpriseTerms(pathRaw, { hasStartupOrSmbSubject: titleHasStartupOrSmb });
  const bodyRaw = `${source.summary || ''} ${source.excerpt || ''}`;
  const bodySanitized = stripSmeEnterpriseTerms(bodyRaw, { hasStartupOrSmbSubject: titleHasStartupOrSmb });
  const scored = [];

  for (const p of KNOWN_SEGMENT_PATTERNS) {
    if (!['SMBs', 'Startups', 'Enterprises', 'Mid-market', 'B2B', 'B2C', 'D2C', 'SaaS', 'E-commerce', 'Agencies', 'Founders'].includes(p.label)) continue;
    const isEnt = p.label === 'Enterprises';
    const srcTitleHit = p.re.test(isEnt ? sourceTitleSanitized : sourceTitleRaw);
    const claimHit = p.re.test(isEnt ? claimSanitized : claimRaw);
    const titleHit = srcTitleHit || claimHit;
    const pathHit = p.re.test(isEnt ? pathSanitized : pathRaw);
    const bodyHit = p.re.test(isEnt ? bodySanitized : bodyRaw);
    const score = (srcTitleHit ? 10 : 0) + (claimHit ? 4 : 0) + (pathHit ? 2 : 0) + (bodyHit ? 1 : 0);
    if (score > 0) {
      scored.push({
        label: p.label,
        score,
        srcTitleHit,
        claimHit,
        titleHit,
        pathHit,
        bodyHit,
        quote: extractEvidenceSnippet(srcTitleHit ? sourceTitleRaw : claimHit ? claimRaw : pathHit ? pathRaw : bodyRaw, p.re),
      });
    }
  }
  // Source title strictly beats LLM claim, path, and body!
  scored.sort(
    (a, b) =>
      (b.srcTitleHit ? 1 : 0) - (a.srcTitleHit ? 1 : 0) ||
      (b.claimHit ? 1 : 0) - (a.claimHit ? 1 : 0) ||
      b.score - a.score ||
      a.label.localeCompare(b.label)
  );
  return scored;
}

/**
 * Maps a finding strictly from its own content & metadata (classifier v2):
 * - Title segment strictly wins; ambiguous body-only ties yield null (LOW confidence), never guess Enterprises!
 * - Service must be one of the brand's confirmed services with explicit demand evidence, or null ("Unmapped service").
 * - Funding/investment/general news never maps to delivery services without title/claim demand evidence.
 * - No "General Confirmed Services" bucket exists!
 */
export function mapFindingToServiceSegmentRegion(finding = {}, entityLock = {}, canonicalOverride = null) {
  const cleanServiceTitles = dedupeStrings((entityLock.serviceTitles || []).filter((s) => !isSectionHeadingJunk(s)));
  const { scored: serviceScores, isFundingOrGeneral } = scoreServiceMatchesDetailed(finding, cleanServiceTitles);
  const matchedServices = serviceScores.slice(0, 2).map((s) => s.title);
  const topService = serviceScores[0] || null;
  const computedService = topService ? topService.title : null;
  const computedServiceConf = topService ? topService.confidence : 'LOW';

  const regionScores = scoreRegionMatches(finding);
  const segmentScores = scoreSegmentMatches(finding);
  const targetRegionSet = new Set((entityLock.regions || []).map((r) => r.toLowerCase()));
  const targetSegmentSet = new Set((entityLock.segments || []).map((s) => s.toLowerCase()));

  const targetRegionScores = targetRegionSet.size
    ? regionScores.filter((r) => targetRegionSet.has(r.label.toLowerCase()))
    : regionScores;
  const targetSegmentScores = targetSegmentSet.size
    ? segmentScores.filter((s) => targetSegmentSet.has(s.label.toLowerCase()))
    : segmentScores;

  // Source-title-wins segment resolution (beats LLM claim, URL path, and body); ambiguous ties => null (LOW confidence)
  const srcTitleSegments = targetSegmentScores.filter((s) => s.srcTitleHit);
  const titleSegments = srcTitleSegments.length > 0 ? srcTitleSegments : targetSegmentScores.filter((s) => s.titleHit);
  let computedSegment = null;
  let segmentConfidence = 'NONE';
  let segmentQuote = '';
  if (titleSegments.length === 1) {
    computedSegment = titleSegments[0].label;
    segmentConfidence = 'HIGH';
    segmentQuote = titleSegments[0].quote;
  } else if (titleSegments.length > 1) {
    const top = titleSegments[0];
    const second = titleSegments[1];
    if (top.score > second.score) {
      computedSegment = top.label;
      segmentConfidence = 'HIGH';
      segmentQuote = top.quote;
    } else {
      // Explicit dual segment in title -> deterministic tie (SMBs/Startups before Enterprises) is LOW only if ambiguous
      computedSegment = null;
      segmentConfidence = 'LOW';
      segmentQuote = `${top.label} & ${second.label} tied in title: ${top.quote}`;
    }
  } else if (targetSegmentScores.length >= 1) {
    const top = targetSegmentScores[0];
    const second = targetSegmentScores[1];
    if (!second || top.score > second.score) {
      computedSegment = top.label;
      segmentConfidence = 'MEDIUM';
      segmentQuote = top.quote;
    } else {
      computedSegment = null;
      segmentConfidence = 'LOW';
      segmentQuote = `Ambiguous body/path tie (${top.label} vs ${second.label})`;
    }
  }

  // Region resolution: strong title/host match => HIGH; clear path/body => MEDIUM; ambiguous non-title tie => LOW
  const strongRegions = targetRegionScores.filter((r) => r.titleHit || r.hostHit);
  let computedRegion = null;
  let regionConfidence = 'NONE';
  let regionQuote = '';
  if (strongRegions.length >= 1) {
    computedRegion = strongRegions[0].label;
    regionConfidence = 'HIGH';
    regionQuote = strongRegions[0].quote;
  } else if (targetRegionScores.length >= 1) {
    const top = targetRegionScores[0];
    const second = targetRegionScores[1];
    if (!second || top.score > second.score) {
      computedRegion = top.label;
      regionConfidence = 'MEDIUM';
      regionQuote = top.quote;
    } else {
      computedRegion = null;
      regionConfidence = 'LOW';
      regionQuote = `Ambiguous body/path tie (${top.label} vs ${second.label})`;
    }
  }

  // Ignore legacy v1 canonical rows unless manually analyst-reclassified so stale bugs never leak into summaries
  const useCanon = Boolean(
    canonicalOverride && (canonicalOverride.manualOverride || canonicalOverride.classifierVersion === CLASSIFIER_VERSION)
  );
  const primaryRegion = useCanon && canonicalOverride.region !== undefined ? canonicalOverride.region : computedRegion;
  const primarySegment = useCanon && canonicalOverride.segment !== undefined ? canonicalOverride.segment : computedSegment;
  const rawCanonService = useCanon ? canonicalOverride.service : undefined;
  const mappedService =
    rawCanonService && rawCanonService !== 'General Confirmed Services' && cleanServiceTitles.includes(rawCanonService)
      ? rawCanonService
      : rawCanonService === null
        ? null
        : computedService;

  const finalRegionConf = useCanon && canonicalOverride.regionConfidence ? canonicalOverride.regionConfidence : primaryRegion ? (regionConfidence === 'NONE' ? 'HIGH' : regionConfidence) : regionConfidence;
  const finalSegmentConf = useCanon && canonicalOverride.segmentConfidence ? canonicalOverride.segmentConfidence : primarySegment ? (segmentConfidence === 'NONE' ? 'HIGH' : segmentConfidence) : segmentConfidence;
  const finalServiceConf = useCanon && canonicalOverride.serviceConfidence && mappedService ? canonicalOverride.serviceConfidence : mappedService ? computedServiceConf : 'LOW';

  // Cell mapping confidence gates inclusion in the Region x Segment coverage matrix!
  const mappingConfidence =
    primaryRegion && primarySegment && finalRegionConf !== 'LOW' && finalSegmentConf !== 'LOW'
      ? finalRegionConf === 'HIGH' && finalSegmentConf === 'HIGH'
        ? 'HIGH'
        : 'MEDIUM'
      : 'LOW';

  const evidenceQuote =
    (useCanon && canonicalOverride.evidenceQuote) ||
    topService?.quote ||
    segmentQuote ||
    regionQuote ||
    extractEvidenceSnippet(`${finding.sourceTitle || ''} ${finding.claim || ''}`);

  const detectedRegions = regionScores.map((r) => r.label);
  const detectedSegments = segmentScores.map((s) => s.label);
  const targetRegions = targetRegionScores.map((r) => r.label);
  const targetSegments = targetSegmentScores.map((s) => s.label);

  const mappedRegion = primaryRegion || (detectedRegions.length ? `${detectedRegions.join(', ')} (unmapped)` : 'Unmapped region');
  const mappedSegment = primarySegment || (detectedSegments.length ? `${detectedSegments.join(', ')} (unmapped)` : 'Unmapped segment');
  const unmappedServiceReason = isFundingOrGeneral
    ? 'funding/investment/press-release news — no specific service demand'
    : 'general AI news — no explicit confirmed-service demand';
  const mappedServiceDisplay = mappedService || `Unmapped service (${unmappedServiceReason})`;

  const relevance = mappingConfidence === 'HIGH' && mappedService ? 'HIGH' : mappingConfidence !== 'LOW' ? 'MEDIUM' : 'LOW';

  return {
    mappedService,
    mappedServiceDisplay,
    unmappedServiceReason: mappedService ? null : unmappedServiceReason,
    matchedServices,
    mappedSegment,
    mappedRegion,
    detectedRegions,
    detectedSegments,
    targetRegions,
    targetSegments,
    primaryRegion,
    primarySegment,
    regionScores,
    segmentScores,
    regionConfidence: finalRegionConf,
    segmentConfidence: finalSegmentConf,
    serviceConfidence: finalServiceConf,
    mappingConfidence,
    evidenceQuote,
    isFundingOrGeneral,
    classifierVersion: CLASSIFIER_VERSION,
    canonicalLocked: useCanon,
    relevance,
  };
}

/**
 * Deduplicates findings strictly by normalized URL (keeping richest verified entry) so the SAME URL
 * never appears twice with conflicting segment/region labels across jobs.
 */
export function deduplicateFindings(findings = []) {
  const byUrl = new Map();
  const out = [];
  for (const f of findings || []) {
    const urlKey = normalizeCanonicalUrl(f.sourceUrl || f.source_url || f.url || '');
    if (!urlKey || !/^https?:\/\//i.test(urlKey)) {
      const claimKey = String(f.claim || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').slice(0, 80);
      const k = `${urlKey}::${claimKey}`;
      if (!byUrl.has(k)) {
        byUrl.set(k, f);
        out.push(f);
      }
      continue;
    }
    if (!byUrl.has(urlKey)) {
      byUrl.set(urlKey, out.length);
      out.push(f);
    } else {
      // Keep the entry with richer summary/confidence without duplicating the URL
      const prevIdx = byUrl.get(urlKey);
      const prev = out[prevIdx];
      const prevScore = (prev?.isVerified ? 2 : 0) + (prev?.summary?.length || 0) / 200;
      const curScore = (f?.isVerified ? 2 : 0) + (f?.summary?.length || 0) / 200;
      if (curScore > prevScore) {
        out[prevIdx] = { ...prev, claim: prev.claim || f.claim, summary: f.summary.length > (prev.summary?.length || 0) ? f.summary : prev.summary };
      }
    }
  }
  return out;
}

/**
 * Single source of truth: annotates every unique external finding with its canonical mapping
 * (reusing canonicalMappings keyed by normalized URL whenever present, or deterministically
 * scoring content/metadata WITHOUT job-dependent cell-count flipping!).
 * Assigns EACH mapped finding to EXACTLY ONE primary (region, segment) target cell so matrix sum === mappedTotal.
 */
export function buildCoverageMatrix({
  entityLock = {},
  findings = [],
  question = '',
  noEvidenceCells = [],
  canonicalMappings = null,
} = {}) {
  const qRegions = extractRegionsFromText(question);
  const qSegments = extractSegmentsFromText(question);
  const regions = dedupeStrings([...(entityLock.regions || []), ...qRegions]);
  const segments = dedupeStrings([...(entityLock.segments || []), ...qSegments]);

  const effectiveRegions = regions.length > 0 ? regions : [];
  const effectiveSegments = segments.length > 0 ? segments : [];

  const noEvidenceMap = new Map();
  for (const c of noEvidenceCells || []) {
    const key = `${String(c.region || '').toLowerCase()}::${String(c.segment || '').toLowerCase()}`;
    noEvidenceMap.set(key, {
      searchedDate: c.searchedDate || null,
      queries: Array.isArray(c.queries) ? c.queries : [],
    });
  }

  const getCanonical = (url) => {
    if (!canonicalMappings) return null;
    const norm = normalizeCanonicalUrl(url);
    if (!norm) return null;
    if (canonicalMappings instanceof Map) return canonicalMappings.get(norm) || null;
    return canonicalMappings[norm] || null;
  };

  const cellMap = new Map();
  const cells = [];
  for (const r of effectiveRegions) {
    for (const s of effectiveSegments) {
      const key = `${r.toLowerCase()}::${s.toLowerCase()}`;
      const nec = noEvidenceMap.get(key);
      const cell = {
        region: r,
        segment: s,
        count: 0,
        covered: false,
        searchedNoEvidence: Boolean(nec),
        searchedDate: nec?.searchedDate || null,
        queries: nec?.queries || [],
        sourceUrls: [],
      };
      cells.push(cell);
      cellMap.set(key, cell);
    }
  }

  const annotatedFindings = [];
  const mappedFindings = [];
  const unmappedFindings = [];

  for (const f of findings || []) {
    const rawUrl = String(f.sourceUrl || f.source_url || f.url || '').trim();
    const isExternal = /^https?:\/\//i.test(rawUrl);
    const canonical = isExternal ? getCanonical(rawUrl) : null;
    const map = mapFindingToServiceSegmentRegion(f, entityLock, canonical);

    let assignedRegion = null;
    let assignedSegment = null;
    // Gate coverage matrix strictly on mappingConfidence !== 'LOW' (low-confidence/ambiguous sources stay unmapped!)
    if (isExternal && map.mappingConfidence !== 'LOW') {
      if (canonical && canonical.region && canonical.segment) {
        const canonicalCell = cellMap.get(`${canonical.region.toLowerCase()}::${canonical.segment.toLowerCase()}`);
        if (canonicalCell) {
          assignedRegion = canonicalCell.region;
          assignedSegment = canonicalCell.segment;
        }
      } else if (map.primaryRegion && map.primarySegment) {
        // Deterministic primary selection from source content/metadata scores ONLY (never job-order cell.count!)
        const candCell = cellMap.get(`${map.primaryRegion.toLowerCase()}::${map.primarySegment.toLowerCase()}`);
        if (candCell) {
          assignedRegion = candCell.region;
          assignedSegment = candCell.segment;
        }
      }
    }

    if (assignedRegion && assignedSegment) {
      const cell = cellMap.get(`${assignedRegion.toLowerCase()}::${assignedSegment.toLowerCase()}`);
      cell.count += 1;
      cell.covered = true;
      cell.searchedNoEvidence = false;
      cell.searchedDate = null;
      cell.queries = [];
      if (rawUrl) cell.sourceUrls.push(rawUrl);
    }

    const finalMap = {
      ...map,
      primaryRegion: assignedRegion,
      primarySegment: assignedSegment,
      mappedToCell: Boolean(assignedRegion && assignedSegment),
      secondaryRegions: map.targetRegions.filter((r) => !assignedRegion || r.toLowerCase() !== assignedRegion.toLowerCase()),
      secondarySegments: map.targetSegments.filter((s) => !assignedSegment || s.toLowerCase() !== assignedSegment.toLowerCase()),
    };
    const entry = { finding: f, mapping: finalMap };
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
        if (c && c.searchedNoEvidence) {
          return c.searchedDate ? `No evidence found (searched ${c.searchedDate})` : 'No evidence found (searched)';
        }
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
/**
 * Output validator: ensures any Services list in an answer contains ONLY exact confirmed Brain
 * service names — strips industry verticals (e.g. Professional Services, Retail & Consumer Services,
 * Distribution & Logistics) or headings that an LLM might accidentally merge into Services.
 */
export function validateAndCleanServicesSection(text, entityLock = {}) {
  const raw = String(text || '');
  const allowedTitles = (entityLock.serviceTitles || [])
    .map((s) => cleanFactLabel(s).toLowerCase())
    .filter(Boolean);
  const industrySet = new Set(
    (entityLock.industries || []).map((s) => cleanFactLabel(s).toLowerCase()).filter(Boolean)
  );
  if (!raw || allowedTitles.length === 0) return { text: raw, stripped: [] };

  const stripped = [];
  const lines = raw.split('\n');
  let inServicesSection = false;
  const out = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:#{1,4}\s*|\*\*)?(?:confirmed\s+)?services?(?:\s+and\s+offers?)?(?:\s*\([^)]*\))?:?\s*(?:\*\*)?$/i.test(trimmed) ||
        /\*\*Services\s*(?:\([^)]*\))?:\*\*\s*$/i.test(trimmed) ||
        /\boffers?\s+the\s+following\s+confirmed\s+services?:?\s*$/i.test(trimmed)) {
      inServicesSection = true;
      out.push(line);
      continue;
    }
    if (inServicesSection && (/^(?:#{1,4}\s+|\*\*[A-Z][^*\n]{2,50}:\*\*)/.test(trimmed) || /industries?\s*\/\s*solutions|recent\s+activities|next\s+steps?|pending\s+approvals|target\s+(?:audience|segments|regions)/i.test(trimmed))) {
      inServicesSection = false;
      out.push(line);
      continue;
    }
    if (inServicesSection && /^(?:\d+\.|[-*•])\s+/.test(trimmed)) {
      const itemLabel = cleanFactLabel(
        trimmed
          .replace(/^(?:\d+\.|[-*•])\s+/, '')
          .replace(/\*\*/g, '')
          .split(/[:—–]|(?:\s-\s)/)[0]
      ).replace(/\.$/, '').trim();
      const itemLow = itemLabel.toLowerCase();
      const isIndustry = industrySet.has(itemLow) || INDUSTRY_VERTICAL_RE.test(itemLabel) || isSectionHeadingJunk(itemLabel);
      const matchesAllowed = allowedTitles.some((t) => t === itemLow || (t.length >= 8 && (itemLow.includes(t) || t.includes(itemLow))));
      if (isIndustry || !matchesAllowed) {
        stripped.push(itemLabel);
        continue;
      }
    }
    out.push(line);
  }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n'), stripped };
}

/**
 * Validator ensuring summaries never truncate Brain sets (all regions, all segments, all services present).
 */
/**
 * Validator stripping any invented Objectives, Goals, or Preferred Channels lines/sections
 * that are NOT grounded in a confirmed BrainFact or explicit USER message in the thread.
 */
export function validateNoInventedObjectivesChannels(text, { confirmedFacts = [], threadMessages = [] } = {}) {
  const raw = String(text || '');
  if (!raw) return { text: raw, stripped: [] };

  const objFacts = (confirmedFacts || []).filter((f) => f.category === 'OBJECTIVE' || /\b(?:objective|goal)\b/i.test(`${f.key || ''} ${f.title || ''}`));
  const chanFacts = (confirmedFacts || []).filter((f) => /\b(?:channel|platform|linkedin|instagram|facebook|twitter|x\.com|youtube)\b/i.test(`${f.key || ''} ${f.title || ''}`));
  const userText = (threadMessages || [])
    .filter((m) => m.role === 'USER')
    .map((m) => String(m.content || ''))
    .join('\n')
    .toLowerCase();

  const hasGroundedObjective = objFacts.length > 0 || /\b(?:objective|goal|build\s+brand\s+presence|qualified\s+demand|lead\s+generation)\b/i.test(userText);
  const hasGroundedChannel = chanFacts.length > 0 || /\b(?:linkedin|instagram|facebook|youtube|preferred\s+channels?|social\s+channels?)\b/i.test(userText);

  const stripped = [];
  const lines = raw.split('\n');
  let skippingSection = null;
  const out = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const isHeader = /^(?:#{1,4}\s+|\*\*[A-Z][^*\n]{2,40}:?\*\*)/.test(trimmed);
    if (/^(?:#{1,4}\s*|\*\*)?(?:marketing\s+)?(?:objectives?|goals?):?\s*(?:\*\*)?$/i.test(trimmed)) {
      if (!hasGroundedObjective) {
        skippingSection = 'OBJECTIVE';
        stripped.push(trimmed);
        continue;
      }
      skippingSection = null;
    } else if (/^(?:#{1,4}\s*|\*\*)?(?:preferred\s+)?channels?:?\s*(?:\*\*)?$/i.test(trimmed)) {
      if (!hasGroundedChannel) {
        skippingSection = 'CHANNEL';
        stripped.push(trimmed);
        continue;
      }
      skippingSection = null;
    } else if (isHeader && skippingSection) {
      skippingSection = null;
    }

    if (skippingSection) {
      stripped.push(trimmed);
      continue;
    }
    if (!hasGroundedObjective && /^(?:[-*•]\s*)?(?:\*\*)?(?:marketing\s+)?(?:objectives?|goals?)\s*:?(?:\*\*)?\s*:?\s+.+/i.test(trimmed) && /\b(?:objectives?|goals?)\s*:/i.test(trimmed)) {
      stripped.push(trimmed);
      continue;
    }
    if (!hasGroundedChannel && /^(?:[-*•]\s*)?(?:\*\*)?(?:preferred\s+)?channels?\s*:?(?:\*\*)?\s*:?\s+.+/i.test(trimmed) && /\b(?:preferred\s+)?channels?\s*:/i.test(trimmed)) {
      stripped.push(trimmed);
      continue;
    }
    out.push(line);
  }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), stripped };
}

export function validateSummaryCompleteness(text, entityLock = {}) {
  const low = String(text || '').toLowerCase();
  const missingRegions = (entityLock.regions || []).filter((r) => !low.includes(String(r).toLowerCase()));
  const missingSegments = (entityLock.segments || []).filter((s) => !low.includes(String(s).toLowerCase().replace(/s$/, '')));
  const missingServices = (entityLock.serviceTitles || []).filter((s) => !low.includes(String(s).toLowerCase()));
  return {
    ok: missingRegions.length === 0 && missingSegments.length === 0 && missingServices.length === 0,
    missingRegions,
    missingSegments,
    missingServices,
  };
}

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
  canonicalMappings = null,
  displayLimit = 10,
  sourceJobCount = null,
  includeBrandScope = false,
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
    canonicalMappings,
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

  // Pick strongest non-fallback demand signal (never quote legacy "Initial ... framing for:" prompt-echo claims)
  const leadFinding =
    displayedFindings.find((f) => !/^(?:Initial\s+.+\s+framing\s+for:|Observed\s+source\s+material\s+from\s+)/i.test(String(f.claim || '').trim())) ||
    displayedFindings[0];
  const lead =
    directAnswer ||
    (displayedFindings.length > 0
      ? mode === 'CUMULATIVE'
        ? `Cumulative synthesis across **${countPhrase}**${sourceJobCount ? ` pooled from ${sourceJobCount} completed job(s)` : ''} for **${brandName}**${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''}: demand centers on AI agents/automation, advisory readiness, and customer operations.${coverageQualifier}`
        : `Based on **${countPhrase}** for **${brandName}**${entityLock.officialDomain ? ` (${entityLock.officialDomain})` : ''}, the strongest demand signal is: ${leadFinding.claim}.${coverageQualifier}`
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
        const svcDisplay = map.mappedServiceDisplay || map.mappedService || 'Unmapped service';
        const quoteNote = map.evidenceQuote ? ` | Evidence: "${snapSnippetToWordBoundaries(map.evidenceQuote, 140)}"` : '';
        const extraNote = map.secondaryRegions.length ? ` (also mentions: ${map.secondaryRegions.join(', ')})` : '';
        return `  ${serial}. **${f.claim}** — ${citation} | Source Conf: ${f.confidence || (f.isVerified ? 'MEDIUM' : 'LOW')} | Mapping Conf: ${map.mappingConfidence} | ${svcDisplay} × ${segDisplay} × ${regDisplay}${extraNote}${quoteNote}`;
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
        const svcDisplay = map.mappedServiceDisplay || map.mappedService || 'Unmapped service';
        const quoteNote = map.evidenceQuote ? ` | **Evidence:** "${snapSnippetToWordBoundaries(map.evidenceQuote, 160)}"` : '';
        const extraNote = map.secondaryRegions.length ? ` (also mentions: ${map.secondaryRegions.join(', ')})` : '';
        return `${idx + 1}. **${f.claim}**\n   - ${f.summary}\n   - **Source:** ${citation} | **Confidence:** ${conf} | **Mapping Conf:** ${map.mappingConfidence} | **Relevance:** ${map.relevance}\n   - **Mapping:** ${svcDisplay} × ${segDisplay} × ${regDisplay}${extraNote}${quoteNote}`;
      })
      .join('\n\n');
  }

  // Material Gaps STRICTLY mirror the empty cells of the CURRENT matrix — never stale carried-over gaps!
  const coverageGaps = [];
  if (coverage.totalCells > 0) {
    for (const c of coverage.missingCells) {
      if (c.searchedNoEvidence) {
        const meta = [
          c.searchedDate ? `date: ${c.searchedDate}` : '',
          c.queries?.length ? `queries: ${c.queries.map((q) => `"${q}"`).join('; ')}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        coverageGaps.push(`**${c.region} × ${c.segment}**: No evidence found (searched${meta ? ` — ${meta}` : ''}).`);
      } else {
        coverageGaps.push(`**${c.region} × ${c.segment}**: GAP (not yet searched).`);
      }
    }
  } else {
    if (coverage.missingRegions.length > 0) {
      coverageGaps.push(`Missing region evidence: ${coverage.missingRegions.join(', ')}.`);
    }
    if (coverage.missingSegments.length > 0) {
      coverageGaps.push(`Missing segment evidence: ${coverage.missingSegments.join(', ')}.`);
    }
  }
  if (excludedCount > 0) {
    coverageGaps.push(`Excluded ${excludedCount} irrelevant/wrong-company/own-profile source(s) separately (${excludedSummary}).`);
  }
  const nonStaleExtraGaps = (gaps || []).filter((g) => !isStaleCoverageGapLine(g));
  const cleanGaps = dedupeStrings([...coverageGaps, ...nonStaleExtraGaps]);
  const gapSection = cleanGaps.length
    ? cleanGaps.map((g) => `- ${g}`).join('\n')
    : coverage.totalCells > 0 && coverage.isComplete
      ? `- All ${coverage.totalCells}/${coverage.totalCells} target region×segment cells have verified evidence.`
      : '- Live market sources represent point-in-time snapshots; validate pricing/demand with active campaign metrics or client discovery calls.';

  const missingCellLabels = coverage.missingCells.map((c) => `${c.region} × ${c.segment}`);
  const action =
    nextStep ||
    (missingCellLabels.length > 0
      ? `Run targeted follow-up research for the **${missingCellLabels.length} empty cell(s)**: ${missingCellLabels.join(', ')} (or confirm if you want to proceed noting those explicit gaps).`
      : recommendations?.[0] ||
        (displayedFindings.length > 0
          ? 'Confirm whether to turn these mapped demand insights into a Marketing Strategy draft or a segment-specific Campaign Brief.'
          : 'Confirm target segments, regions, or specific competitor/industry URLs in Brand Brain so we can run a tighter external demand search.'));

  const matrixNote =
    coverage.unmappedTotal > 0
      ? `\n*Note: Matrix sum = ${coverage.matrixSum} mapped source(s); ${coverage.unmappedTotal} verified source(s) did not explicitly state both a target region and segment and are intentionally excluded from cell counts (not forced into wrong cells).*`
      : `\n*Matrix sum = ${coverage.matrixSum} mapped source(s).*`;

  const scopeBlock = includeBrandScope
    ? [
        `**Confirmed Brand Scope (exact — no truncation):**`,
        `- **Official Website:** ${entityLock.officialDomain ? `\`${entityLock.officialDomain}\`` : 'Not confirmed yet'}`,
        entityLock.regions?.length ? `- **Target Regions (${entityLock.regions.length}):** ${entityLock.regions.join(', ')}` : '',
        entityLock.segments?.length ? `- **Target Segments (${entityLock.segments.length}):** ${entityLock.segments.join(', ')}` : '',
        entityLock.services?.length
          ? `- **Services (${entityLock.services.length} confirmed):**\n${entityLock.services.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`
          : '',
        entityLock.industries?.length
          ? `- **Industries / Solutions Served (${entityLock.industries.length} — separate from Services):** ${entityLock.industries.join(', ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const sections = [
    `**Direct Answer:** ${lead}`,
    scopeBlock,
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
      const svcDisplay = map.mappedServiceDisplay || map.mappedService || 'Unmapped service';
      return `${f.claim} — ${f.sourceTitle || f.publisher} (${f.sourceUrl}) [Confidence: ${f.confidence || 'MEDIUM'} | Mapping Conf: ${map.mappingConfidence} | ${svcDisplay} × ${segDisplay} × ${regDisplay}]`;
    }),
  };
}
