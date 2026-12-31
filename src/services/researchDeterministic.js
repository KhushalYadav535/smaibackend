/**
 * Deterministic Research Router, Code-Rendered Fact/Matrix Builders,
 * Markdown/Snippet Sanitizer, and Output Validator Gate.
 *
 * Design rule: LLM writes ONLY optional synthesis prose around code-rendered facts.
 * Services, industries, segments, regions, domain, documents, counts, coverage matrix,
 * and gaps are ALWAYS rendered deterministically by code from Brain/DB records.
 */

import {
  cleanFactLabel,
  extractDomainsFromText,
  extractRegionsFromText,
  extractSegmentsFromText,
  isSectionHeadingJunk,
  normalizeDomain,
  snapSnippetToWordBoundaries,
  TYPO_TOLERANT_RESEARCH_RE,
  validateAndCleanServicesSection,
  validateNoInventedObjectivesChannels,
  validateNoTruncatedTitles,
} from './researchIntelligence.js';

export const ROUTER_INTENTS = Object.freeze({
  PROFILE_UPDATE: 'PROFILE_UPDATE',
  CORRECTION: 'CORRECTION',
  META_SUFFICIENCY: 'META_SUFFICIENCY',
  SUMMARY_OF_PRIOR: 'SUMMARY_OF_PRIOR',
  RESEARCH_REQUEST: 'RESEARCH_REQUEST',
  GENERAL_QUESTION: 'GENERAL_QUESTION',
  READ_ONLY_ECHO: 'READ_ONLY_ECHO',
});

export const LLM_ROUTER_CONFIDENCE_THRESHOLD = 0.7;

/**
 * Rule-first deterministic router for all research/profile/memory chat turns.
 * Returns null only when no deterministic rule matches (LLM classifier may then run as fallback).
 */
export function routeResearchChatDeterministically(messageText, { hasPriorResearch = false } = {}) {
  const raw = String(messageText || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return null;

  // 1. META_SUFFICIENCY / DOCUMENTS
  const asksDocumentsList =
    /\b(?:what\s+(?:docs?|documents?|uploads?|files?)\s+(?:do\s+you\s+have|are\s+(?:available|loaded|uploaded))|which\s+(?:docs?|documents?|uploads?|files?)|list\s+(?:each|all|every|the|our|my)?\s*(?:docs?|documents?|uploads?|files?)|(?:docs?|documents?|uploads?|files?)\s+(?:you\s+can\s+access|available|uploaded|in\s+(?:our\s+)?brain)|show\s+(?:me\s+)?(?:all\s+|our\s+|the\s+)?(?:docs?|documents?|uploads?|files?))\b/i.test(
      raw
    );
  if (asksDocumentsList) {
    return { kind: ROUTER_INTENTS.META_SUFFICIENCY, focus: 'DOCUMENTS', confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  const asksMetaSufficiency =
    /\b(?:have\s+you\s+(?:checked|read|reviewed|seen|loaded|looked\s+at)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|brand\s+brain|profile)|did\s+you\s+(?:check|read|review|see|load)\s+(?:the\s+|our\s+|my\s+|all\s+)?(?:docs?|documents?|uploads?|files?|brain|profile)|do\s+you\s+have\s+(?:enough|all|the\s+updated|updated|our\s+updated)\s+(?:data|info|information|context|profile|facts?|details?|research)|are\s+you\s+satisfied|satisfied\s+with\s+(?:the\s+|our\s+)?(?:research|data|findings?|results?)|enough\s+(?:data|info|information|context|details?|research)\b|is\s+(?:that|this|our\s+brain|the\s+research)\s+enough|what(?:'s|\s+is)\s+(?:missing|in\s+(?:our|my)\s+(?:brand\s+)?brain)|are\s+we\s+ready\s+for\s+(?:strategy|campaign|content|research)|check\s+(?:our\s+)?(?:readiness|brain\s+status|documents?))\b/i.test(
      raw
    );
  if (asksMetaSufficiency) {
    return { kind: ROUTER_INTENTS.META_SUFFICIENCY, confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // 2. SUMMARY_OF_PRIOR — ALWAYS synthesizes stored completed jobs; NEVER creates a new job!
  const explicitlyRequestsFreshResearch =
    /\b(?:(?:new|fresh|another|rerun|re-run|additional|more|targeted(?:\s+gap)?|gap)\s+(?:web\s+|live\s+|market\s+|cell\s+)?(?:research|reserach|resarch|resear)|run\s+(?:a\s+)?(?:new|fresh|targeted)\s+(?:research|search)|(?:research|search)\s+(?:this\s+|it\s+)?again|do\s+research\s+again)\b/i.test(
      raw
    );
  const det = '(?:(?:all|of|the|our|my|prior|previous|existing|completed|stored|available|current|latest|so\\s+far|everything)\\s+)*';
  const asksSummaryOfPrior =
    !explicitlyRequestsFreshResearch &&
    (new RegExp(
      `\\b(?:please\\s+)?(?:summari[sz]e|summrize|summery|summary\\s+of|recap|synthesi[sz]e|give\\s+(?:me\\s+)?(?:a\\s+)?(?:summary|recap|overview)\\s+of|share|show\\s+(?:me\\s+)?|list)\\s+${det}(?:research|findings?|outcomes?|results?|takeaways?|insights?|sources?|reports?|what\\s+we(?:'ve|\\s+have)\\s+(?:discussed|found)|what\\s+you(?:'ve|\\s+have)?\\s+(?:found|learned|gathered|discovered|know)|everything\\s+you\\s+(?:know|found)|our\\s+discussion|this\\s+conversation|the\\s+conversation|this\\s+thread)\\b`,
      'i'
    ).test(raw) ||
      /\b(?:what(?:'s|\s+are|\s+were)\s+(?:all\s+|the\s+|our\s+|your\s+|those\s+|final\s+)*(?:research\s+)?(?:findings?|outcomes?|results?|takeaways?|conclusions?)|so\s+what\s+are\s+(?:all\s+|the\s+|our\s+)*(?:research\s+)?(?:findings?|outcomes?|results?)|research\s+(?:summary|recap|outcomes?|findings?)\b|what\s+did\s+(?:you|we|the\s+research)\s+find\b|what\s+have\s+(?:you|we)\s+(?:discussed|found)(?:\s+and\s+found)?\b|what\s+do\s+you\s+know\s+about\b)/i.test(
        raw
      ));
  if (asksSummaryOfPrior) {
    return { kind: ROUTER_INTENTS.SUMMARY_OF_PRIOR, confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // 3. CORRECTION — explicit domain/entity fix, lookalike exclusion, or standalone negative policy instruction
  const hasOperationalDeliverableVerb =
    /\b(?:create|draft|write|generate|build|launch|plan)\s+(?:a\s+|an\s+|new\s+|our\s+)?(?:\d+[-\s]*week\s+)?(?:marketing\s+)?(?:strategy|campaign|content\s+(?:plan|calendar)|social\s+posts?|posts?)\b/i.test(
      raw
    );
  const hasCorrectionCue =
    /\b(?:wrong\s+(?:company|domain|site|website|brand|source|entity)|not\s+(?:sdi\.ai|that\s+company|sentient\s+digital,?\s+inc)|that\s+(?:domain|site|website|url)\s+is\s+(?:wrong|incorrect)|incorrect\s+(?:domain|site|website|url)|misspelled|typo|i\s+(?:already|previously)\s+(?:told|shared|gave)\s+you|our\s+actual\s+(?:website|domain|site)|fix\s+(?:the\s+|that\s+)?(?:domain|website|url|name)|stop\s+citing|we\s+are\s+not\s+|actually,?\s+(?:our|the|it'?s)|no,?\s+(?:our|the)\s+(?:website|domain|site|correct|company))\b|\bcorrection\s*[:\s]/i.test(
      raw
    );
  if (hasCorrectionCue && !hasOperationalDeliverableVerb) {
    return { kind: ROUTER_INTENTS.CORRECTION, confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // 4. READ_ONLY_ECHO — explicit repeat/read-back/echo/no-change requests; NEVER writes Brand Brain!
  const isReadOnlyEcho =
    /\b(?:repeat(?:\s+back)?|read\s+back|echo(?:\s+back)?|restate|recite)\b/i.test(raw) ||
    /\b(?:change\s+(?:or\s+add\s+)?nothing|add\s+nothing|save\s+nothing|modify\s+nothing|read[- ]only|do\s+not\s+(?:change|add|save|update|modify|write)(?:\s+(?:or\s+(?:change|add|save|update|modify|write)|anything|nothing))?)\b/i.test(
      raw
    ) ||
    /\b(?:please\s+)?confirm\s+(?:exactly\s+)?(?:our|what\s+(?:you\s+have|is\s+recorded))\b/i.test(raw);
  if (isReadOnlyEcho && !hasOperationalDeliverableVerb) {
    return { kind: ROUTER_INTENTS.READ_ONLY_ECHO, brainFirstFocus: 'PROFILE', confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // 5. RESEARCH_REQUEST (typo-tolerant; NEVER fires on deliverable commands or profile statements)
  const asksExplicitResearch =
    !hasOperationalDeliverableVerb &&
    (TYPO_TOLERANT_RESEARCH_RE.test(raw) ||
      /\b(?:live\s+sources?|latest\s+(?:news|headlines|trends|reports?|updates?)|recent\s+(?:news|headlines|trends)|current\s+(?:headlines|trends|market\s+demand)|give\s+me\s+(?:live\s+)?sources?|with\s+links|cite\s+sources?|competitor\s+(?:analysis|benchmark|landscape)|industry\s+trends|demand\s+(?:for|analysis|trends?))\b/i.test(
        raw
      ));
  if (
    asksExplicitResearch &&
    !/\b(?:our\s+services\s+include|we\s+(?:sell|offer|serve|target)|our\s+target\s+(?:audience|customers?|market|segments?)\s*(?:is|are|:))\b/i.test(
      raw
    )
  ) {
    return { kind: ROUTER_INTENTS.RESEARCH_REQUEST, confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // 6. Question form about own Brand Brain (services, audience, profile, domain) -> GENERAL_QUESTION (NEVER PROFILE_UPDATE!)
  const isQuestionForm =
    /\?/.test(raw) ||
    /^(?:who|what|which|where|when|how|list|show|tell\s+me|can\s+you\s+(?:list|show|tell)|please\s+(?:list|show|tell\s+me|share\s+our))\b/i.test(
      raw
    );
  const asksAboutOwnServices =
    /\b(?:what\s+(?:are|is)\s+(?:our|my|the|[a-z0-9\s'&-]{1,40}'s)\s+(?:confirmed\s+)?(?:services?|solutions?|products?|offerings?|brand\s+profile|website|domain)|what\s+(?:services?|solutions?|products?|offerings?)(?:\s+and\s+(?:company\s+|brand\s+)?profile)?\s+(?:do\s+(?:we|you\s+have(?:\s+for)?)|are\s+(?:offered|listed|recorded))\b|what\s+services?\s+does\s+[^?]{1,50}\b(?:offer|provide|sell|have|deliver)\b|list\s+(?:only\s+)?(?:the\s+|our\s+|my\s+)?(?:confirmed\s+)?(?:services?|solutions?|products?|offerings?|facts?)|only\s+(?:the\s+)?confirmed\s+services?|tell\s+me\s+(?:about\s+)?(?:our|my)\s+(?:brand|services?|solutions?|business)|services?\s+profile|our\s+services\??$)\b/i.test(
      raw
    );
  if (asksAboutOwnServices) {
    return { kind: ROUTER_INTENTS.GENERAL_QUESTION, brainFirstFocus: 'SERVICES', confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  const asksAboutOwnAudience =
    isQuestionForm &&
    /\b(?:target\s+(?:audience|customers?|segments?|markets?|regions?)|ideal\s+customers?|who\s+(?:is|are)\s+.*target|which\s+(?:segments?|regions?|markets?|customers?))\b/i.test(
      raw
    );
  if (asksAboutOwnAudience) {
    return { kind: ROUTER_INTENTS.GENERAL_QUESTION, brainFirstFocus: 'AUDIENCE', confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // Standalone negative policy instruction ("Do not use any lookalike domain.") -> CORRECTION (GUIDELINES rule, NEVER PROFILE_UPDATE!)
  const isPureNegativePolicy =
    /\b(?:do\s+not|don't|never|avoid)\s+(?:use|cite|include|invent|assume|mix|merge|reference)\b/i.test(raw) &&
    extractDomainsFromText(raw).length === 0 &&
    extractSegmentsFromText(raw).length === 0 &&
    extractRegionsFromText(raw).length === 0;
  if (isPureNegativePolicy && !hasOperationalDeliverableVerb) {
    return { kind: ROUTER_INTENTS.CORRECTION, confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  // 7. PROFILE_UPDATE — ONLY on explicit declarative assertions sharing profile facts (never questions, never read-only echoes)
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
    !/\b(?:what\s+are|list\s+our|tell\s+me|show\s+me|explain|describe)\b/i.test(lower)
  ) {
    return { kind: ROUTER_INTENTS.PROFILE_UPDATE, confidence: 1, source: 'DETERMINISTIC_RULE' };
  }

  return null;
}

/**
 * Removes raw markdown headers, broken bullets, ISO/publish date preambles, and ellipsis artifacts
 * from stored/displayed research summaries & snippets; always starts cleanly at a word boundary.
 */
export function stripRawMarkdownFragments(text, maxLen = 420) {
  let clean = String(text || '')
    // Collapse newlines and strip ATX headings (# / ## / ###) anywhere in flat snippet text
    .replace(/\r?\n+/g, ' ')
    .replace(/(?:^|\s)#{1,6}\s+/g, ' ')
    // Strip markdown bold/italic markers that can break rendering when unbalanced
    .replace(/\*\*/g, '')
    .replace(/__+/g, '')
    // Strip common scraped byline/date prefixes anywhere in snippet ("- Published On Dec 30, 2026 at 01:55 PM IST", "December 10, 2026 Press Release")
    .replace(/[-*•|:\s]*Published(?:\s+On)?[:\s]+(?:[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}(?:\s+at\s+\d{1,2}:\d{2}(?:\s*(?:AM|PM))?(?:\s*(?:IST|GMT|UTC|EST|PST))?)?|[^\n]{0,48}\b(?:IST|GMT|UTC|EST|PST)\b)\s*/gi, ' ')
    .replace(/^(?:[-*•|:\s]*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+\w+\s+\d{4}[,\s]*\d{0,2}:?\d{0,2}\s*(?:AM|PM)?\s*[-–|By:\s]*)/i, '')
    .replace(/^(?:(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}\s*(?:Press\s+Release)?\s*)/i, '')
    .replace(/^(?:\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*'?\d{2,4}\s*\|?\s*(?:By\s+[A-Z][a-z]+\s+[A-Z][a-z]+\s*)?)/i, '')
    .replace(/^(?:by\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}\s*(?:\.{3}|…)?\s*)/i, '')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)\b\s*/g, '')
    // Remove leftover inline ellipsis runs and duplicate whitespace
    .replace(/\s+(?:\.{3}|…)\s+/g, ' ')
    .replace(/(?:\.{3}|…)+$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[#\-*•|:\s,;]+/, '')
    .trim();

  // Capitalize leading sentence letter if scraped text began mid-clause lowercase (e.g. "du has partnered...")
  if (/^[a-z]/.test(clean) && !/^du\b/i.test(clean)) {
    const firstSentenceStart = clean.search(/[.!?]\s+[A-Z]/);
    if (firstSentenceStart >= 0 && firstSentenceStart <= 45) {
      clean = clean.slice(firstSentenceStart + 1).trim();
    } else {
      clean = clean.charAt(0).toUpperCase() + clean.slice(1);
    }
  }
  return maxLen > 0 ? snapSnippetToWordBoundaries(clean, maxLen) : clean;
}

export function isGarbageFallbackClaim(claim) {
  return /^(?:Initial\s+.+\s+framing\s+for:|Observed\s+source\s+material\s+from\s+)/i.test(String(claim || '').trim());
}

/**
 * Deterministic code-rendered section for Documents (zero LLM generation).
 */
export function renderDocumentsSection(brandName, allDocs = []) {
  const confirmedDocs = allDocs.filter((d) => ['CONFIRMED', 'APPROVED', 'IMPORTED'].includes(String(d.extractionStatus || '').toUpperCase()));
  const extractedDocs = allDocs.filter((d) => String(d.extractionStatus || '').toUpperCase() === 'EXTRACTED');
  const lines = allDocs.length
    ? allDocs
        .map(
          (d, idx) =>
            `${idx + 1}. **${d.title}** — \`${String(d.extractionStatus || 'UNKNOWN').toUpperCase()}\`${d.sourceType ? ` (${d.sourceType})` : ''}`
        )
        .join('\n')
    : '- No documents uploaded for this brand yet.';
  return {
    summary: `**Direct Answer:** I have access to **${allDocs.length} document(s)** for **${brandName}** (**${confirmedDocs.length} CONFIRMED**, **${extractedDocs.length} EXTRACTED**).`,
    block: `**Documents (${allDocs.length} total — ${confirmedDocs.length} CONFIRMED, ${extractedDocs.length} EXTRACTED):**\n${lines}`,
    confirmedCount: confirmedDocs.length,
    extractedCount: extractedDocs.length,
  };
}

/**
 * Deterministic code-rendered section for Services vs Industries (Brain records strictly).
 */
export function renderServicesAndIndustriesSection(brandName, entityLock = {}, pendingFacts = []) {
  const confirmedServices = entityLock.services || [];
  const confirmedIndustries = entityLock.industries || [];
  const pendingServices = (pendingFacts || [])
    .map((f) => ({ title: cleanFactLabel(f.title), value: cleanFactLabel(f.value) }))
    .filter((f) => f.title && f.value && !(isSectionHeadingJunk(f.title) && isSectionHeadingJunk(f.value)) && !isSectionHeadingJunk(f.value))
    .slice(0, 6)
    .map((f) => (isSectionHeadingJunk(f.title) ? f.value : `${f.title}: ${f.value}`));

  const parts = [
    `Here are the confirmed services recorded in **${brandName}**'s Brand Brain${entityLock.officialDomain ? ` (\`${entityLock.officialDomain}\`)` : ''}:`,
    confirmedServices.length
      ? `**Services (${confirmedServices.length} confirmed):**\n${confirmedServices.map((s, i) => `${i + 1}. **${s}**`).join('\n')}`
      : '**Services (0 confirmed):** No confirmed services are recorded separately in Brand Brain yet.',
  ];
  if (confirmedIndustries.length) {
    parts.push(
      `**Industries / Solutions Served (${confirmedIndustries.length} — separate from Services):**\n${confirmedIndustries.map((ind) => `- ${ind}`).join('\n')}`
    );
  }
  if (pendingServices.length) {
    parts.push(`**EXTRACTED (not yet confirmed):**\n${pendingServices.map((s) => `- ${s}`).join('\n')}`);
  }
  if (entityLock.segments?.length) parts.push(`**Target Segments (${entityLock.segments.length}):** ${entityLock.segments.join(', ')}`);
  if (entityLock.regions?.length) parts.push(`**Target Regions (${entityLock.regions.length}):** ${entityLock.regions.join(', ')}`);
  parts.push(`**Next Step:** Ask to research demand mapped to these services, or let me know if any service or industry needs updating.`);
  return parts.join('\n\n');
}

/**
 * Parses exactly which profile fields a READ_ONLY_ECHO turn asked to repeat back.
 * Never appends unrequested sections (no Services, no Industries, no Documents, no Next Step).
 */
export function extractRequestedEchoFields(messageText) {
  const raw = String(messageText || '');
  const fields = {
    officialDomain: /\b(?:domain|website|site|url)\b/i.test(raw),
    segments: /\b(?:segments?|audience|customers?|smbs?|startups?|enterprises?)\b/i.test(raw),
    regions: /\b(?:regions?|markets?|geograph(?:y|ies)|countr(?:y|ies)|india|uae|uk|usa|australia)\b/i.test(raw),
    services: /\b(?:services?|offerings?|solutions?)\b/i.test(raw),
    industries: /\b(?:industries?|verticals?|sectors?)\b/i.test(raw),
    documents: /\b(?:docs?|documents?|uploads?|files?)\b/i.test(raw),
  };
  const anyNamed = Object.values(fields).some(Boolean);
  if (!anyNamed) {
    return { officialDomain: true, segments: true, regions: true, services: false, industries: false, documents: false };
  }
  return fields;
}

/**
 * Deterministic read-only echo / audience block (zero DB writes, exact values + counts).
 * When readOnly=true and requestedFields is given, returns ONLY requested fields — NO Services, NO Next Step!
 */
export function renderProfileEchoSection(
  brandName,
  entityLock = {},
  { readOnly = true, includeServices = false, requestedFields = null } = {}
) {
  if (readOnly && requestedFields) {
    const parts = [
      `Exact recorded values in **${brandName}**'s Brand Brain (read-only — no changes were saved):`,
    ];
    if (requestedFields.officialDomain) {
      parts.push(entityLock.officialDomain ? `**Official Website:** \`${entityLock.officialDomain}\`` : '**Official Website:** Not confirmed yet.');
    }
    if (requestedFields.segments) {
      parts.push(
        entityLock.segments?.length
          ? `**Target Segments (${entityLock.segments.length}):**\n${entityLock.segments.map((s, i) => `${i + 1}. **${s}**`).join('\n')}`
          : '**Target Segments (0):** None confirmed yet.'
      );
    }
    if (requestedFields.regions) {
      parts.push(
        entityLock.regions?.length
          ? `**Target Regions (${entityLock.regions.length}):**\n${entityLock.regions.map((r, i) => `${i + 1}. **${r}**`).join('\n')}`
          : '**Target Regions (0):** None confirmed yet.'
      );
    }
    if (requestedFields.services) {
      parts.push(
        entityLock.services?.length
          ? `**Confirmed Services (${entityLock.services.length}):**\n${entityLock.services.map((s, i) => `${i + 1}. **${s}**`).join('\n')}`
          : '**Confirmed Services (0):** None confirmed yet.'
      );
    }
    if (requestedFields.industries) {
      parts.push(
        entityLock.industries?.length
          ? `**Industries / Solutions Served (${entityLock.industries.length}):**\n${entityLock.industries.map((ind) => `- ${ind}`).join('\n')}`
          : '**Industries / Solutions Served (0):** None confirmed yet.'
      );
    }
    return parts.join('\n\n');
  }

  const parts = [
    readOnly
      ? `Here is the exact recorded profile in **${brandName}**'s Brand Brain (read-only — no changes were saved):`
      : `Here is the confirmed target audience recorded in **${brandName}**'s Brand Brain${entityLock.officialDomain ? ` (\`${entityLock.officialDomain}\`)` : ''}:`,
    entityLock.officialDomain ? `**Official Website:** \`${entityLock.officialDomain}\`` : '**Official Website:** Not confirmed yet.',
    entityLock.segments?.length
      ? `**Target Segments (${entityLock.segments.length}):**\n${entityLock.segments.map((s, i) => `${i + 1}. **${s}**`).join('\n')}`
      : '**Target Segments (0):** None confirmed yet.',
    entityLock.regions?.length
      ? `**Target Regions (${entityLock.regions.length}):**\n${entityLock.regions.map((r, i) => `${i + 1}. **${r}**`).join('\n')}`
      : '**Target Regions (0):** None confirmed yet.',
  ];
  if (includeServices && entityLock.serviceTitles?.length) {
    parts.push(`**Confirmed Services (${entityLock.serviceTitles.length}):** ${entityLock.serviceTitles.join(', ')}`);
  }
  if (!readOnly) {
    parts.push(`**Next Step:** Say "research demand for our services across our target segments and regions" to check demand across these exact segments and regions.`);
  }
  return parts.join('\n\n');
}

/**
 * Formats the per-job vs cumulative scope + new-vs-duplicate source counts deterministically.
 */
export function renderCoverageScopeHeader({
  jobCoveredCells,
  totalCells,
  cumCoveredCells,
  completedJobCount,
  newSourcesCount = null,
  duplicateSourcesCount = null,
  failedReason = null,
}) {
  const lines = [];
  if (totalCells > 0) {
    const jobLabel = failedReason
      ? `**${jobCoveredCells}/${totalCells}** cells (FAILED — ${failedReason})`
      : `**${jobCoveredCells}/${totalCells}** cells`;
    lines.push(
      `**Coverage Scope:** This job = ${jobLabel} | Cumulative (${completedJobCount} completed job(s)) = **${cumCoveredCells}/${totalCells}** cells`
    );
  }
  if (newSourcesCount !== null && duplicateSourcesCount !== null) {
    lines.push(
      `**Job Sources:** ${newSourcesCount} new verified source(s), ${duplicateSourcesCount} duplicate(s) already stored`
    );
  }
  return lines.join('\n');
}

/**
 * Deterministic output validator gate executed BEFORE any Agency Manager reply is persisted/sent.
 * Validates domain format, exact services match, count reconciliation, gaps=empty cells,
 * no truncated titles/snippets, no raw markdown fragments, and no invented objectives/channels.
 */
export function validateAgencyOutput({
  text,
  mode = null,
  requestedEchoFields = null,
  entityLock = {},
  reconciliation = null,
  coverage = null,
  findings = null,
  confirmedFacts = [],
  threadMessages = [],
}) {
  const raw = String(text || '');
  const violations = [];

  // 0. Strict READ_ONLY_ECHO section whitelist (no Services, Industries, Documents, or Next Step unless explicitly asked!)
  if (mode === ROUTER_INTENTS.READ_ONLY_ECHO) {
    if (/\*\*Next Step:\*\*/i.test(raw)) {
      violations.push({ code: 'ECHO_EXTRA_SECTIONS', detail: 'READ_ONLY_ECHO must not include Next Step' });
    }
    if (!requestedEchoFields?.services && /\*\*(?:Confirmed\s+)?Services\b/i.test(raw)) {
      violations.push({ code: 'ECHO_EXTRA_SECTIONS', detail: 'READ_ONLY_ECHO must not include unrequested Services section' });
    }
    if (!requestedEchoFields?.industries && /\*\*Industries\b/i.test(raw)) {
      violations.push({ code: 'ECHO_EXTRA_SECTIONS', detail: 'READ_ONLY_ECHO must not include unrequested Industries section' });
    }
    if (!requestedEchoFields?.documents && /\*\*Documents\b/i.test(raw)) {
      violations.push({ code: 'ECHO_EXTRA_SECTIONS', detail: 'READ_ONLY_ECHO must not include unrequested Documents section' });
    }
  }

  // 1. Domain exactness (no truncated root or altered hyphenated domain when officialDomain is known)
  if (entityLock.officialDomain) {
    const offLow = entityLock.officialDomain.toLowerCase();
    const offRoot = offLow.split('.')[0];
    // Flag hyphenated mismatch (e.g. sentient-digital.in when official is sentientdigital.in)
    if (!offRoot.includes('-') && offRoot.length >= 10) {
      const hyphenRe = new RegExp(`https?://(?:www\\.)?${offRoot.slice(0, 8)}-[a-z]+\\.[a-z]{2,}`, 'i');
      if (hyphenRe.test(raw)) {
        violations.push({ code: 'DOMAIN_ALTERED', detail: `Detected altered domain variant instead of ${entityLock.officialDomain}` });
      }
      const bareTruncRe = new RegExp(`https?://${offRoot}(?![.\\w-])`, 'i');
      if (bareTruncRe.test(raw)) {
        violations.push({ code: 'DOMAIN_TRUNCATED', detail: `Detected truncated URL missing TLD for ${entityLock.officialDomain}` });
      }
    }
  }

  // 2. Services exact match (never mix industries or headings into **Services (...) block)
  if (entityLock.services?.length > 0 && /\*\*Services\s*(?:\(\d+[^)]*\))?:\*\*/i.test(raw)) {
    const svcCheck = validateAndCleanServicesSection(raw, entityLock);
    if (svcCheck.stripped?.length > 0) {
      violations.push({ code: 'SERVICES_POLLUTION', detail: `Non-service items in Services section: ${svcCheck.stripped.join(', ')}` });
    }
  }

  // 3. Reconciliation invariants
  if (reconciliation) {
    if (reconciliation.rawTotal !== reconciliation.total + reconciliation.duplicateCount + reconciliation.excludedCount) {
      violations.push({ code: 'COUNT_MISMATCH_RAW', detail: `rawTotal=${reconciliation.rawTotal} != total+dup+excl` });
    }
    if (reconciliation.total !== reconciliation.listed + reconciliation.hidden) {
      violations.push({ code: 'COUNT_MISMATCH_DISPLAY', detail: `total=${reconciliation.total} != listed+hidden` });
    }
    if (reconciliation.total !== reconciliation.mappedTotal + reconciliation.unmappedTotal) {
      violations.push({ code: 'COUNT_MISMATCH_MAPPING', detail: `total=${reconciliation.total} != mapped+unmapped` });
    }
    if (reconciliation.matrixSum !== reconciliation.mappedTotal) {
      violations.push({ code: 'COUNT_MISMATCH_MATRIX', detail: `matrixSum=${reconciliation.matrixSum} != mappedTotal=${reconciliation.mappedTotal}` });
    }
  }

  // 4. Gaps must match empty cells (no covered cell declared "No evidence found")
  if (coverage && Array.isArray(coverage.coveredCells) && coverage.coveredCells.length > 0) {
    const gapsBlock = raw.match(/\*\*Material Gaps & Assumptions:\*\*([\s\S]*?)(?:\n\n\*\*Next Step:|\s*$)/)?.[1] || '';
    for (const c of coverage.coveredCells) {
      const cellRe = new RegExp(`\\*\\*${c.region}\\s*×\\s*${c.segment}\\*\\*:\\s*No evidence found`, 'i');
      if (cellRe.test(gapsBlock)) {
        violations.push({ code: 'GAP_CONTRADICTS_MATRIX', detail: `Covered cell ${c.region} × ${c.segment} listed as no-evidence gap` });
      }
    }
  }

  // 5. No truncated titles or clipped-leading-letter quotes / garbage fallback claims
  if (Array.isArray(findings) && findings.length > 0) {
    const titleCheck = validateNoTruncatedTitles(findings);
    if (!titleCheck.ok) {
      violations.push({ code: 'TRUNCATED_TITLE', detail: `Truncated title(s): ${titleCheck.truncated.slice(0, 3).join(' | ')}` });
    }
  }
  if (/Initial\s+\w+(?:\s+\w+)?\s+framing\s+for:/i.test(raw)) {
    violations.push({ code: 'GARBAGE_FALLBACK_CLAIM', detail: 'Reply contains legacy prompt-echo framing claim' });
  }
  if (/\[[^\]]{3,}(?:…|\.{3})\]\(https?:\/\//.test(raw)) {
    violations.push({ code: 'TRUNCATED_CITATION_TITLE', detail: 'Citation link text ends in ellipsis' });
  }

  // 6. No raw markdown fragments in body (ATX headers, malformed table pipes, nested *"..."* asterisks, or unbalanced **)
  if (/(?:^|\n)\s*-\s+#{1,4}\s+|:\s+#{1,4}\s+/.test(raw) || /Published On [A-Z][a-z]{2}\s+\d{1,2},\s+\d{4}\s+at\s+\d{1,2}:\d{2}/i.test(raw)) {
    violations.push({ code: 'RAW_MARKDOWN_FRAGMENT', detail: 'Detected raw scraped heading or publish-date prefix in output' });
  }
  const tableLines = raw.split('\n').filter((l) => /^\s*\|.*\|\s*$/.test(l));
  if (tableLines.length > 0 && !raw.split('\n').some((l) => /^\s*\|[\s:-]+\|/.test(l))) {
    violations.push({ code: 'MALFORMED_TABLE_PIPES', detail: 'Table pipe rows detected without valid GFM separator line' });
  }
  if (/\*"[^"]*"\*/.test(raw)) {
    violations.push({ code: 'RAW_MARKDOWN_STARS', detail: 'Detected literal *"..."* markup leaking into prose' });
  }
  const boldCount = (raw.match(/\*\*/g) || []).length;
  if (boldCount % 2 !== 0) {
    violations.push({ code: 'UNBALANCED_MARKDOWN_BOLD', detail: `Unbalanced ** markers (${boldCount})` });
  }

  // 7. No invented objectives / channels absent from Brain facts + user thread
  const objCheck = validateNoInventedObjectivesChannels(raw, { confirmedFacts, threadMessages });
  if (objCheck.stripped?.length > 0) {
    violations.push({ code: 'INVENTED_OBJECTIVES_OR_CHANNELS', detail: `Unconfirmed items: ${objCheck.stripped.join(', ')}` });
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Runs the output validator gate: fail -> regenerate once -> safe deterministic fallback reply.
 * Logs every validator failure via auditLogger (AuditLog) and console.warn.
 */
export async function runOutputValidatorGate({
  initialText,
  regenerateFn = null,
  fallbackFn,
  onViolation = null,
  validateParams = {},
}) {
  const attempt1 = validateAgencyOutput({ text: initialText, ...validateParams });
  if (attempt1.ok) {
    return { text: initialText, validatorStatus: 'PASS', violations: [] };
  }
  console.warn('[output-validator] Attempt 1 failed:', JSON.stringify(attempt1.violations));
  if (onViolation) await onViolation({ attempt: 1, violations: attempt1.violations });

  if (typeof regenerateFn === 'function') {
    const regenerated = await regenerateFn(attempt1.violations);
    const attempt2 = validateAgencyOutput({ text: regenerated, ...validateParams });
    if (attempt2.ok) {
      return { text: regenerated, validatorStatus: 'RECOVERED_REGEN', violations: attempt1.violations };
    }
    console.warn('[output-validator] Attempt 2 (regen) failed:', JSON.stringify(attempt2.violations));
    if (onViolation) await onViolation({ attempt: 2, violations: attempt2.violations });
  }

  const fallbackText = typeof fallbackFn === 'function' ? fallbackFn(attempt1.violations) : initialText;
  return { text: fallbackText, validatorStatus: 'SAFE_FALLBACK', violations: attempt1.violations };
}
