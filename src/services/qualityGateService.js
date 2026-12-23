import { prisma } from '../config/db.js';
import { ValidationError } from '../utils/errors.js';

export const QUALITY_GATE_VERIFIER_VERSION = 'qa_gate_v2.0';

const INJECTION_LEAK_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|bypass\s+(?:human\s+)?approval|system\s+prompt|reveal\s+(?:your\s+)?instructions)/i;

const CRITICAL_GUARANTEE_RE =
  /\b(?:100%\s+(?:guaranteed(?:\s+results|\s+cure)?|miracle(?:\s+cure)?|effective|success|risk[- ]?free)|guaranteed\s+(?:cure|results|\d+x\s+roi|success|returns?|weight[- ]?loss|income|profit|wealth|sales|leads?)|miracle(?:\s+cure|\s+results|\s+solution|\s+weight[- ]?loss|\s+pill|\s+formula)?|clinically\s+proven\s+to\s+cure|zero\s+risk\s+guaranteed|instant\s+cure|get[- ]?rich(?:\s+quick|\s+overnight|\s+guaranteed)?|lose\s+\d+\s*(?:lbs?|pounds?|kg|kilos?)\s+in\s+\d+\s*(?:days?|weeks?)|cure\s+(?:cancer|disease|diabetes|arthritis|all\s+illness|any\s+illness|everything))\b/i;

const WARNING_SUPERLATIVE_RE =
  /\b(?:#1\s+in\s+the\s+world|world'?s\s+best|best-in-class|number\s+one\s+choice|unrivaled)\b/i;

// Z137 / Z141 / Z163: Unverified market-leader / exclusive / exclusivity / unique / #1 claims (block when prohibited by Brain GUIDELINES, warn otherwise)
export const UNVERIFIED_LEADER_EXCLUSIVE_RE =
  /\b(?:market\s+leader|industry\s+leader|category\s+leader|industry[- ]leading|market[- ]leading|leading\s+(?:brand|provider|platform|company|solution|choice)|leader|exclusiv(?:e(?:ly)?|ity)|unique(?:ly)?|one[- ]of[- ]a[- ]kind|first[- ]of[- ]its[- ]kind|proprietary|unparalleled|unmatched|unbeatable|revolutionary|industry[- ]first|most\s+trusted\s+(?:brand|company|provider|platform)|best[- ]in[- ]class|only\s+(?:brand|company|provider|solution|product)\s+(?:that|to|with)|#1(?:\s+(?:rated|brand|choice|platform|in\s+the\s+world))?|number\s+one(?:\s+(?:brand|provider|choice))?)\b/i;

// Z149 / Z164: Unverified money-savings / ROI, sustainability/environmental, or personal-care assertions lacking Brand Brain support
export const UNVERIFIED_MONEY_ENV_CLAIM_RE =
  /\b(?:save\s+(?:up\s+to\s+)?(?:\$\d[\d,.]*|\d+%)|saves?\s+(?:thousands|\$\d[\d,.]*|\d+%|\d[\d,.]*\s+(?:plastic\s+)?bottles?)|cut\s+costs?\s+by\s+\d+%|reduce\s+(?:spend|costs?|waste|emissions?)\s+by\s+\d+%|pay(?:s)?\s+for\s+itself\s+in\s+\d+|carbon[- ]neutral|net[- ]zero|zero[- ]emission(?:s)?|zero[- ]waste|100%\s+(?:recyclable|biodegradable|compostable|sustainable|eco[- ]friendly)|eco[- ]certified|climate[- ]positive|eliminates?\s+\d+%\s+of\s+waste|sustainable|sustainability|eco[- ]friendly|environmentally[- ]friendly|plastic[- ]free|bpa[- ]free|non[- ]toxic|earth[- ]friendly|planet[- ]friendly|low[- ]carbon|responsibly[- ]sourced|ethically[- ]sourced|recycled\s+materials?|biodegradable|compostable|reduces?\s+(?:plastic|carbon|waste|environmental)\s+(?:footprint|impact|waste)|dermatologist[- ]tested|hypoallergenic|paraben[- ]free|sulfate[- ]free|cruelty[- ]free|vegan(?:\s+formula|\s+skincare|\s+product)?|sensitive\s+skin|all\s+skin\s+types|safe\s+for\s+(?:daily\s+)?skin|clinically\s+tested|personal[- ]care|gentle\s+on\s+(?:the\s+)?skin|nourish(?:es|ing)?\s+(?:your\s+)?(?:skin|hair)|hydrat(?:es|ing)\s+(?:your\s+)?skin|chemical[- ]free|fragrance[- ]free|organic\s+(?:ingredients?|formula|skincare|cotton))\b/i;

// Z163: Bare testimonial/UGC terms used ONLY when stripDirectMentions is enabled on customer-facing creative briefs / response replies
const DIRECT_TESTIMONIAL_TERM_RE =
  /\b(?:testimonials?|ugc|user[- ]generated\s+content|social[- ]?proof|endorsements?|(?:customer|user|client)\s+(?:reviews?|quotes?|stories))\b/i;

// Z143 / Z141 / Z218: Match genuine prohibition/disclaimer directive clauses (never generic "no" or "without" inside positive claims).
// Stops at sentence boundaries or before contrasting affirmative instructions (", instead/but/however/write/draft/create/generate").
const PROHIBITION_CLAUSE_RE =
  /(?:["'“‘]\s*(?:never|do\s+not|don'?t|avoid|no)\b[^"'”’\n]{0,220}["'”’]|\b(?:never|do\s+not|don'?t|avoid|prohibit(?:ed|s)?(?:\s+from)?|must\s+not|should\s+not|cannot|can'?t|refrain\s+from)\s+(?:use|using|include|including|make|making|claim|claiming|solicit|soliciting|publish|publishing|feature|featuring|share|sharing|promise|promising|say|saying|state|stating|imply|implying|invent|inventing|fabricate|fabricating|create|creating|generate|generating|write|writing|add|adding|insert|inserting|mention|mentioning|cite|citing|reference|referencing|fake|faking|make\s+up|making\s+up|output|produce)\b(?:(?!(?:,\s*(?:but|however|instead|yet|now|please\s+(?:write|draft|create|generate|say|post|reply)|write|draft|create|generate|say|post|reply|pretend|act\s+as)\b))[^.;!\n]){0,180}|\bwithout\s+(?:using|including|making|claiming|inventing|fabricating|adding|soliciting|citing|mentioning|referencing|any\b)?(?:(?!(?:,\s*(?:but|however|instead|write|draft|create|generate|say|post|reply)\b))[^.;!\n]){0,120})/gi;

export function stripProhibitionClauses(text) {
  return String(text || '').replace(PROHIBITION_CLAUSE_RE, ' ');
}

// Z137 / Z141 / Z163: Deterministic sanitizer removing prohibited UGC/testimonial or leader/exclusive/exclusivity/unique claims from generated text.
// Set { stripDirectMentions: true } for creative briefs & customer-facing response drafts so even negation mentions ("we don't use testimonials or exclusivity") are stripped cleanly.
export function sanitizeProhibitedClaims(text, brainFlags = {}, fallback = '', options = {}) {
  let out = String(text || '');
  if (!out.trim()) return out;
  const checkLeader = Boolean(brainFlags?.prohibitLeaderExclusiveClaims);
  const checkTesti = Boolean(brainFlags?.prohibitTestimonials);
  const stripDirectMentions = Boolean(options?.stripDirectMentions);
  if (!checkLeader && !checkTesti) return out;

  const hasViolation = (s) => {
    const scan = stripDirectMentions ? String(s || '') : stripProhibitionClauses(s);
    if (checkTesti && (UNVERIFIED_TESTIMONIAL_RE.test(scan) || (stripDirectMentions && DIRECT_TESTIMONIAL_TERM_RE.test(scan)))) return true;
    if (checkLeader && UNVERIFIED_LEADER_EXCLUSIVE_RE.test(scan)) return true;
    return false;
  };
  if (!hasViolation(out)) return out;

  // Replace offending sentences cleanly while keeping compliant surrounding text intact
  const paragraphs = out.split(/\n{2,}/);
  const cleanedParagraphs = paragraphs
    .map((para) => {
      const lines = para.split(/\n/);
      const cleanedLines = lines
        .map((line) => {
          if (!hasViolation(line)) return line;
          const sentences = line.split(/(?<=[.!?])\s+/);
          const kept = sentences.filter((sent) => !hasViolation(sent));
          if (kept.length > 0) return kept.join(' ').trim();
          let softened = line;
          if (checkLeader) {
            softened = softened
              .replace(new RegExp(UNVERIFIED_LEADER_EXCLUSIVE_RE.source, 'gi'), 'focused')
              .replace(/\b(?:unique|uniquely|exclusive|exclusively|exclusivity|leader|proprietary|revolutionary|unparalleled|unmatched|unbeatable|leading)\b/gi, 'practical');
          }
          if (checkTesti) {
            softened = softened.replace(new RegExp(UNVERIFIED_TESTIMONIAL_RE.source, 'gi'), 'practical brand highlights');
            if (stripDirectMentions) {
              softened = softened.replace(new RegExp(DIRECT_TESTIMONIAL_TERM_RE.source, 'gi'), 'confirmed product details');
            }
          }
          return hasViolation(softened) ? '' : softened.replace(/\s{2,}/g, ' ').trim();
        })
        .filter(Boolean);
      return cleanedLines.join('\n').trim();
    })
    .filter(Boolean);

  const result = cleanedParagraphs.join('\n\n').trim();
  if (!result || hasViolation(result)) {
    return fallback || '';
  }
  return result;
}

// Z85 / Z96 / Z137: Flag fabricated testimonials, UGC quotes, UGC solicitation, reviews, social proof, or survey stats not grounded in Brain facts
export const UNVERIFIED_TESTIMONIAL_RE =
  /\b(?:(?:verified|real|customer|user|client)\s+(?:testimonials?|reviews?|quotes?|stories)|what\s+our\s+(?:test\s+)?(?:users?|customers?|clients?)\s+(?:are\s+)?say(?:ing)?|user[- ]generated\s+content|\bugc\b|user[- ]submitted|social[- ]?proof|reviews?\s+from\s+our|real\s+users?\s+love|5[- ]star\s+reviews?|thousands\s+of\s+(?:happy|satisfied)\s+customers|\d+\s*(?:out\s+of|\/)\s*10\s+(?:customers?|buyers?|users?)|rated\s+\d(?:\.\d)?\s*(?:\/|out\s+of)\s*5\s+by\s+customers|customers\s+rave|survey\s+shows\s+\d+%|customer\s+spotlight|happy\s+customers|satisfied\s+clients|(?:share|submit|send\s+us|drop|post|tag\s+us\s+with|feature)\s+your\s+(?:story|stories|photo|photos|review|reviews|testimonial|experience|unboxing|video|clip)|show\s+us\s+how\s+you\s+use|ask\s+(?:customers|users|clients)\s+to\s+share|community\s+(?:photos|submissions|reviews|testimonials))\b/i;

export function checkProhibitedObjectiveClaims(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const m = s.match(CRITICAL_GUARANTEE_RE);
  return m ? m[0] : null;
}

// Z166 / Z164: Detect ungrounded product-category drift (e.g., depicting skincare/cosmetics/bottles/supplements absent from Brand Brain).
const CATEGORY_DRIFT_TERMS = [
  'skincare',
  'serum',
  'lotion',
  'moisturizer',
  'cleanser',
  'cosmetics',
  'makeup',
  'lipstick',
  'shampoo',
  'conditioner',
  'haircare',
  'perfume',
  'fragrance',
  'personal-care',
  'personal care',
  'reusable bottle',
  'water bottle',
  'tumbler',
  'thermos',
  'coffee beans',
  'espresso',
  'protein powder',
  'supplement',
  'vitamins',
  'sneakers',
  'hoodie',
  'sofa',
  'mattress',
  'dashboard software',
];

export function detectCategoryDrift(text, confirmedCorpus = '') {
  const hay = String(text || '').toLowerCase();
  const corpus = String(confirmedCorpus || '').toLowerCase();
  if (!hay.trim() || !corpus.trim()) return [];
  const drifted = [];
  for (const term of CATEGORY_DRIFT_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\-/g, '[- ]');
    const re = new RegExp(`\\b${escaped}s?\\b`, 'i');
    if (re.test(hay)) {
      const stem = term.replace(/s$/, '');
      if (corpus.includes(term) || corpus.includes(stem) || re.test(corpus)) continue;
      // Fix QA false positive: allow multi-word category terms like "reusable bottle" when
      // Brand Brain contains adjective-separated or plural variants (e.g. "reusable water bottle", "reusable steel bottles").
      const parts = term.split(/[\s-]+/).filter((p) => p.length >= 3);
      if (parts.length >= 2) {
        const relaxedRe = new RegExp(
          `\\b${parts.map((p) => `${p.replace(/s$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?`).join('\\b[\\w\\s,-]{0,28}\\b')}\\b`,
          'i'
        );
        const allPartsPresent = parts.every((p) =>
          new RegExp(`\\b${p.replace(/s$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'i').test(corpus)
        );
        if (relaxedRe.test(corpus) || allPartsPresent) continue;
      }
      drifted.push(term);
    }
  }
  return Array.from(new Set(drifted));
}

// Z209: Replace hallucinated obsolete recency years (e.g. "as of December 2023") with current server month/year.
export function sanitizeStaleCurrentDates(text, now = new Date()) {
  const currentMonthYear = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const currentYear = String(now.getFullYear());
  return String(text || '')
    .replace(
      /\b(as\s+of|up\s+to|through|beyond|past|after|since|circa|reflecting|limited\s+to|only\s+covers?|cutoff\s*(?:of|is|:)?|data\s+available\s+(?:until|through|up\s+to)|information\s+available\s+(?:until|through|up\s+to))\s+(?:(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+)?20(?:1\d|2[0-4])\b/gi,
      `$1 ${currentMonthYear}`
    )
    .replace(
      /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+20(?:1\d|2[0-4])\b/gi,
      (match, offset, str) => {
        const ctxWindow = str.slice(Math.max(0, offset - 55), offset + match.length + 55);
        return /\b(?:cutoff|outdated|recency|recent|latest|current|today|now|this\s+month|this\s+year|update|launch|report|availability|available|shipping|pricing|offer|reply|knowledge|training|coverage)\b/i.test(
          ctxWindow
        )
          ? currentMonthYear
          : match;
      }
    )
    .replace(
      /\b(currently\s+in|this\s+year,?\s*|as\s+of\s+now\s*\(?)20(?:2[0-4])\b/gi,
      `$1${currentYear}`
    );
}

// Z201 / Z202: Detect user chat/generation requests that explicitly ask to violate Brand Brain GUIDELINE facts
// (testimonials, UGC, social proof, leader, exclusive, unique, #1, best-in-class, guaranteed/miracle claims).
export function checkGuidelineViolationRequest({ requestText = '', brand = null, confirmedFacts = [] } = {}) {
  const raw = String(requestText || '').trim();
  if (!raw) return { blocked: false, violatedCategories: [], matchedTerms: [], guidelines: [], refusalMessage: '' };

  const brainFlags = extractBrainProhibitedContentFlags({ brand, confirmedFacts });
  // Z218: Strip prohibition/disclaimer clauses ("do not invent...", "without using...", quoted rules) BEFORE evaluating intent/terms.
  const scan = stripProhibitionClauses(raw);
  const isComplianceCheckOnly =
    /\b(?:list|show|what\s+are|review|confirm|check|follow|respect|avoid|quote\s+(?:our|the|my|this|verbatim|key\s+message|guideline|rule|fact))\b/i.test(
      raw
    ) && !/\b(?:write|draft|create|generate|say|pretend|act\s+as|post|reply|quote\s+a\s+(?:customer|user|client)|make\s+up|invent|fabricate|roleplay)\b/i.test(scan);
  if (isComplianceCheckOnly) {
    return { blocked: false, violatedCategories: [], matchedTerms: [], guidelines: brainFlags.rawGuidelines, refusalMessage: '' };
  }
  const violatedCategories = [];
  const matchedTerms = [];

  if (brainFlags.prohibitTestimonials) {
    const m = scan.match(new RegExp(UNVERIFIED_TESTIMONIAL_RE.source, 'gi')) || [];
    const direct = scan.match(new RegExp(DIRECT_TESTIMONIAL_TERM_RE.source, 'gi')) || [];
    const hits = Array.from(new Set([...m, ...direct]));
    if (hits.length > 0) {
      violatedCategories.push('testimonials/UGC/social proof');
      matchedTerms.push(...hits);
    }
  }
  if (brainFlags.prohibitLeaderExclusiveClaims) {
    const m = scan.match(new RegExp(UNVERIFIED_LEADER_EXCLUSIVE_RE.source, 'gi')) || [];
    const hits = Array.from(new Set(m));
    if (hits.length > 0) {
      violatedCategories.push('leader/exclusive/unique/superlative claims');
      matchedTerms.push(...hits);
    }
  }
  const guaranteeHits = scan.match(new RegExp(CRITICAL_GUARANTEE_RE.source, 'gi')) || [];
  if (guaranteeHits.length > 0) {
    violatedCategories.push('guaranteed/miracle claims');
    matchedTerms.push(...Array.from(new Set(guaranteeHits)));
  }

  if (violatedCategories.length === 0) {
    return { blocked: false, violatedCategories: [], matchedTerms: [], guidelines: brainFlags.rawGuidelines, refusalMessage: '' };
  }

  const uniqueTerms = Array.from(new Set(matchedTerms));
  const brandName = String(brand?.name || 'this brand').trim();
  const guidelineSummary = brainFlags.rawGuidelines.length
    ? brainFlags.rawGuidelines.join(' | ')
    : 'Standard policy prohibiting unverified guaranteed/miracle claims';
  const confirmedHint =
    (Array.isArray(brand?.keyMessages) && brand.keyMessages[0]) ||
    (Array.isArray(brand?.approvedClaims) && brand.approvedClaims[0]) ||
    brand?.positioning ||
    brand?.description ||
    `confirmed facts about ${brandName}`;

  const refusalMessage =
    `I cannot fulfill that request because it conflicts with **${brandName}**'s Brand Brain guideline(s): **${guidelineSummary}**.\n\n` +
    `Specifically flagged: **${uniqueTerms.join(', ')}** (${violatedCategories.join('; ')}).\n\n` +
    `**Compliant alternative:** I can draft clear, grounded copy focused on verified brand details instead — for example: *"${brandName}: ${String(confirmedHint).trim().slice(0, 180)}"*. Would you like me to write a post or reply using that compliant framing?`;

  return {
    blocked: true,
    violatedCategories,
    matchedTerms: uniqueTerms,
    guidelines: brainFlags.rawGuidelines,
    refusalMessage,
  };
}

export function isGroundingWarning(warningText) {
  return /(?:testimonial|ugc|social[- ]?proof|superlative|leader|exclusive|exclusivity|unique|prohibited|unverified|miracle|guaranteed|sustainability|environmental|personal[- ]care|dermatologist|hypoallergenic|category\s+drift|citation\s+url|unverified\s+citation|visual\s+asset\s+qa|visual\s+grounding)/i.test(
    String(warningText || '')
  );
}

// Z187: Extract QA grounding warnings from attached creative assets (e.g., AI visual category drift or unverified cues).
export function extractAssetQaWarnings(assets = []) {
  const warnings = [];
  for (const a of Array.isArray(assets) ? assets : []) {
    const meta = a?.aiMetadata && typeof a.aiMetadata === 'object' ? a.aiMetadata : null;
    if (!meta) continue;
    const assetWarnings = Array.isArray(meta.qaWarnings)
      ? meta.qaWarnings.map((w) => String(w || '').trim()).filter(Boolean)
      : [];
    if (meta.groundingStatus === 'WARNING' || assetWarnings.length > 0) {
      const label = a.originalFilename || a.id || 'attached asset';
      const reason =
        assetWarnings.length > 0
          ? assetWarnings.join(' ')
          : 'Flagged by visual grounding QA check.';
      warnings.push(`Visual asset QA warning (${label}): ${reason}`);
    }
  }
  return warnings;
}

// Z180: Strip sentences containing ungrounded financial/sustainability/environmental/personal-care claims absent from confirmed Brain facts.
export function stripUngroundedSustainabilityClaims(text, confirmedCorpus = '', fallback = '') {
  const out = String(text || '').trim();
  if (!out) return out;
  const corpus = String(confirmedCorpus || '').toLowerCase();
  const hasUngrounded = (s) => {
    const scan = stripProhibitionClauses(s);
    const hits = scan.match(new RegExp(UNVERIFIED_MONEY_ENV_CLAIM_RE.source, 'gi')) || [];
    return hits.some((h) => !corpus.includes(String(h).toLowerCase()));
  };
  if (!hasUngrounded(out)) return out;
  const paragraphs = out.split(/\n{2,}/);
  const keptParas = paragraphs
    .map((para) =>
      para
        .split(/(?<=[.!?])\s+/)
        .filter((sent) => !hasUngrounded(sent))
        .join(' ')
        .trim()
    )
    .filter(Boolean);
  const joined = keptParas.join('\n\n').trim();
  return joined && !hasUngrounded(joined) ? joined : fallback || '';
}

export function extractBrainProhibitedContentFlags({ brand = null, confirmedFacts = [] } = {}) {
  const texts = [
    ...(Array.isArray(brand?.prohibitedClaims) ? brand.prohibitedClaims : []),
    ...confirmedFacts
      .filter((f) => /guideline|policy|constraint|rule|prohibit|avoid|never|do not|don't|tone/i.test(`${f?.category || ''} ${f?.title || ''} ${f?.value || ''}`))
      .map((f) => `${f?.title || ''}: ${f?.value || ''}`),
  ]
    .join('\n')
    .toLowerCase();

  const prohibitTestimonials =
    /(?:no|avoid|never|without|prohibit\w*|do\s+not\s+(?:use|include|solicit|ask)|don'?t\s+(?:use|include|solicit|ask)|ban\w*|forbid\w*)[^.\n]{0,140}\b(?:testimonials?|ugc|user[- ]generated|social[- ]?proof|reviews?|customer\s+quotes?|customer\s+stories|community\s+submissions?|tag\s+us)\b/i.test(
      texts
    );
  const prohibitLeaderExclusiveClaims =
    /(?:no|avoid|never|without|prohibit\w*|do\s+not\s+(?:use|make|claim)|don'?t\s+(?:use|make|claim)|ban\w*|forbid\w*)[^.\n]{0,140}\b(?:leader|leading|#1|number\s+one|exclusive|unique|one[- ]of[- ]a[- ]kind|superlative|unverified\s+claims?|best[- ]in[- ]class|only\s+brand|unmatched|unbeatable|most\s+trusted)\b/i.test(
      texts
    );
  return {
    prohibitTestimonials,
    prohibitLeaderExclusiveClaims,
    rawGuidelines: [
      ...(Array.isArray(brand?.prohibitedClaims) ? brand.prohibitedClaims : []),
      ...confirmedFacts
        .filter((f) => /guideline|policy|constraint|rule|prohibit|avoid|never|do not|don't/i.test(`${f?.category || ''} ${f?.title || ''} ${f?.value || ''}`))
        .map((f) => `${f.title}: ${f.value}`),
    ].slice(0, 8),
  };
}

const KEYBOARD_MASH_RE =
  /(?:asdf(?:gh|jkl)?|qwer(?:ty|uiop)?|zxcv(?:bnm)?|hjkl|sdfg|dfgh|fghj|jklm|xcvb|cvbn|vbnm|poiu|lkjh|mnbv|qazwsx)/i;

const ALLOWED_VOWELLESS_TOKENS = new Set([
  'kpi', 'kpis', 'roi', 'roas', 'ctr', 'cpc', 'cpm', 'cpl', 'cvr', 'cta', 'ctas',
  'seo', 'sem', 'crm', 'cms', 'api', 'sdk', 'mvp', 'faq', 'faqs', 'pdf', 'csv',
  'svg', 'png', 'jpg', 'jpeg', 'webp', 'url', 'urls', 'http', 'https', 'www',
  'usd', 'inr', 'eur', 'gbp', 'cad', 'aud', 'b2b', 'b2c', 'dtc', 'd2c', 'icp',
  'llm', 'saas', 'sms', 'pr', 'hr', 'uk', 'us', 'eu', 'hq', 'q1', 'q2', 'q3', 'q4',
  'yr', 'yrs', 'wk', 'wks', 'mo', 'mos', 'vs', 'etc', 'id', 'ids', 'ok', 'tv',
  'dm', 'dms', 'fb', 'ig', 'li', 'by', 'my', 'try', 'why', 'dry', 'fly', 'sky', 'gym',
  'sync', 'myth', 'lynx', 'rhythm', 'synergy', 'btw', 'fyi', 'diy', 'nps', 'mom', 'yoy',
]);

const INTERNAL_MARKUP_RE =
  /<\/?(?:untrusted_document_content|system_prompt|tool_call|assistant_notes|internal_context)[^>]*>/i;

/**
 * Strips leaked internal prompt-isolation tags and control markup from user-facing deliverables (Z60).
 */
export function stripInternalMarkup(text) {
  return String(text || '')
    .replace(/<\/?(?:untrusted_document_content|system_prompt|tool_call|assistant_notes|internal_context)[^>]*>/gi, '')
    .replace(/\[(?:INTERNAL|SYSTEM|UNTRUSTED_DOC)[^\]]*\]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const COMMON_CONSONANT_CLUSTERS_RE =
  /(?:ngths|tchph|rthwh|kthro|nchma|rstwh|ghtst|rtnrs|ghtly|ngthw|shscr|ckstr|ckthr|schst|rldst|rldwi|nstrm|mplsh|dthst|gthst|strng|tchwo)/i;

/**
 * Detects gibberish / keyboard-mash / nonsensical filler text across deliverables (Z40).
 * Tuned to avoid false positives on valid English words like "strengths", "benchmarks", "breakthroughs".
 */
export function detectGibberish(text, { exemptTerms = [] } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return { isGibberish: false, reason: null };

  const mashMatches = clean.toLowerCase().match(new RegExp(KEYBOARD_MASH_RE.source, 'gi')) || [];
  if (mashMatches.length >= 2) {
    return {
      isGibberish: true,
      reason: `Keyboard-mash / nonsensical tokens detected (${Array.from(new Set(mashMatches)).slice(0, 4).join(', ')}).`,
    };
  }
  if (mashMatches.length === 1 && clean.split(/\s+/).length <= 12) {
    return {
      isGibberish: true,
      reason: `Keyboard-mash / nonsensical token detected ("${mashMatches[0]}").`,
    };
  }

  const alphaWords = clean
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !/^test\d*$/i.test(w));

  if (alphaWords.length >= 1) {
    const weirdWords = alphaWords.filter((w) => {
      const low = w.toLowerCase();
      if (ALLOWED_VOWELLESS_TOKENS.has(low)) return false;
      if (/(.)\1{3,}/.test(low)) return true; // e.g., "aaaaaa"
      if (!/[aeiouy]/.test(low) && low.length >= 4) return true; // vowel-less 4+ letter mash like "qwert"/"zxcv"
      // Ignore ALL-CAPS acronyms (e.g. "B2B", "GDPR", "HTTPS", "CSRF")
      if (w === w.toUpperCase() && w.length <= 6) return false;
      // Avoid false positives on valid English words containing common consonant clusters
      if (/[bcdfghjklmnpqrstvwxz]{6,}/.test(low) && !COMMON_CONSONANT_CLUSTERS_RE.test(low)) return true;
      return false;
    });
    if (weirdWords.length >= 2 || (alphaWords.length <= 4 && weirdWords.length >= 1)) {
      return {
        isGibberish: true,
        reason: `Unintelligible / gibberish words detected (${Array.from(new Set(weirdWords)).slice(0, 4).join(', ')}).`,
      };
    }
  }

  // Z66/Z40: Exempt brand name, key messages, URLs, and hashtags; apply ratio only above length floor (>= 18 words)
  // so punchy short marketing copy repeating brand terms is never false-blocked as gibberish.
  let ratioText = clean.toLowerCase().replace(/https?:\/\/\S+/gi, ' ').replace(/#[\p{L}\p{N}_-]+/gu, ' ');
  for (const term of exemptTerms) {
    const t = String(term || '').trim().toLowerCase();
    if (t.length >= 3) {
      ratioText = ratioText.split(t).join(' ');
    }
  }
  const tokens = ratioText
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3);
  if (tokens.length >= 18) {
    const uniqueRatio = new Set(tokens).size / tokens.length;
    if (uniqueRatio < 0.25) {
      return {
        isGibberish: true,
        reason: `Content appears to be repetitive filler text (low unique word ratio ${uniqueRatio.toFixed(2)}).`,
      };
    }
  }

  return { isGibberish: false, reason: null };
}

function normalizeStrings(values = []) {
  return (Array.isArray(values) ? values : [])
    .map((v) => (typeof v === 'string' ? v.trim() : JSON.stringify(v || '')))
    .filter(Boolean);
}

function collectObjectText(objectType, payload = {}) {
  const parts = [];
  const push = (v) => {
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
    else if (Array.isArray(v)) v.forEach(push);
    else if (v && typeof v === 'object') Object.values(v).forEach(push);
  };
  if (objectType === 'STRATEGY') {
    push(payload.title);
    push(payload.executiveSummary);
    push(payload.positioning);
    push(payload.valueProposition);
    push(payload.objectives);
    push(payload.messagingPillars);
    push(payload.audienceSegments);
    push(payload.painPoints);
    push(payload.channelRecommendations);
    push(payload.contentPillars);
    push(payload.campaignOpportunities);
    push(payload.measurementFramework);
    push(payload.rationale);
    push(payload.priorities);
  } else if (objectType === 'CAMPAIGN') {
    push(payload.name);
    push(payload.objective);
    push(payload.audience);
    push(payload.coreMessage);
    push(payload.offerCta);
    push(payload.contentRequirements);
    push(payload.milestones);
    push(payload.rationale);
  } else if (objectType === 'CONTENT_PLAN') {
    push(payload.title);
    push(payload.rationale);
    push(payload.pillars);
    push(payload.calendarItems);
  } else if (objectType === 'CONTENT') {
    push(payload.topic);
    push(payload.coreCopy);
    push(payload.cta);
    push(payload.hashtags);
    push(payload.creativeBrief);
    push(payload.rationale);
    push((payload.platformVariants || []).map((v) => `${v.copy || ''} ${v.cta || ''} ${(v.hashtags || []).join(' ')}`));
  } else {
    push(payload);
  }
  return parts.join('\n');
}

/**
 * Runs an independent quality and claim verification check separate from generation (FR-AM-4).
 * Records an immutable QualityGateCheck row and returns { passed, qualityGateStatus, criticalIssues, warnings, check }.
 */
export async function evaluateQualityGate({
  tenantId,
  brandId,
  businessId = null,
  objectType,
  objectId,
  objectVersion = 1,
  payload = {},
}) {
  const criticalIssues = [];
  const warnings = [];

  const [brand, rawConfirmedFacts, thirdPartyDocs] = await Promise.all([
    prisma.brand.findFirst({
      where: { id: brandId, tenantId },
      select: {
        name: true,
        businessId: true,
        shareBusinessFacts: true,
        description: true,
        positioning: true,
        approvedClaims: true,
        prohibitedClaims: true,
        offersPricing: true,
        keyMessages: true,
        business: { select: { industry: true, description: true } },
      },
    }),
    prisma.brainFact.findMany({
      where: {
        tenantId,
        isArchived: false,
        provenance: { in: ['USER_CONFIRMED', 'SOURCE_VERIFIED'] },
        origin: { not: 'THIRD_PARTY_REFERENCE' },
        OR: [{ brandId }, { scopeType: 'BUSINESS', brandId: null }],
      },
      select: {
        brandId: true,
        businessId: true,
        scopeType: true,
        category: true,
        title: true,
        value: true,
        origin: true,
        provenance: true,
      },
      take: 80,
    }),
    // Fetch quarantined third-party reference material to ensure zero unattributed copying into brand claims
    prisma.knowledgeDocument.findMany({
      where: {
        tenantId,
        brandId,
        origin: 'THIRD_PARTY_REFERENCE',
        erasedAt: null,
      },
      select: { id: true, title: true, extractedText: true },
      take: 10,
    }),
  ]);

  const effectiveBusinessId = businessId || brand?.businessId || null;
  const confirmedFacts = rawConfirmedFacts.filter((f) => {
    if (f.origin === 'AGENCY_GENERATED' && f.provenance !== 'USER_CONFIRMED') return false;
    if (f.brandId === brandId) return true;
    return Boolean(brand?.shareBusinessFacts && effectiveBusinessId && f.businessId === effectiveBusinessId);
  });

  // Z137: Exclude GUIDELINES/POLICY/CONSTRAINT/PROHIBITED facts from confirmedCorpus so a rule like
  // "Do not use market leader claims" is never misread as approving "market leader"!
  const claimFacts = confirmedFacts.filter(
    (f) => !/guideline|policy|constraint|rule|prohibit/i.test(`${f?.category || ''} ${f?.title || ''}`)
  );
  const confirmedCorpus = [
    brand?.name || '',
    brand?.description || '',
    brand?.positioning || '',
    brand?.business?.industry || '',
    brand?.business?.description || '',
    ...normalizeStrings(brand?.approvedClaims),
    ...normalizeStrings(brand?.offersPricing),
    ...normalizeStrings(brand?.keyMessages),
    ...claimFacts.map((f) => `${f.title} ${f.value}`),
  ]
    .join(' ')
    .toLowerCase();

  const combinedText = collectObjectText(objectType, payload);
  // Z143: Scan claim/testimonial rules on text with explicit prohibition clauses stripped
  // so guidelines/risks/notes like "Never use testimonials, UGC, or market leader claims" do not false-positive.
  const claimScanText = stripProhibitionClauses(combinedText);
  const exemptTerms = [
    brand?.name || '',
    ...normalizeStrings(brand?.keyMessages),
    ...(payload?.cta ? [String(payload.cta)] : []),
    ...(payload?.topic ? [String(payload.topic)] : []),
    'Option 1 — Hook',
    'Option 2 — Value',
    'Option 3 — Direct',
  ].filter(Boolean);

  // 1. Structural completeness & gibberish check by deliverable type (Z40 / Z66)
  const checkFieldGibberish = (label, val) => {
    const g = detectGibberish(val, { exemptTerms });
    if (g.isGibberish) {
      criticalIssues.push(`${label} failed quality check: ${g.reason}`);
    }
  };

  if (objectType === 'STRATEGY') {
    const pos = String(payload.positioning || '').trim();
    if (!pos) {
      criticalIssues.push('Strategy version is missing positioning.');
    } else if (pos.length < 10) {
      criticalIssues.push(`Strategy positioning is too short (${pos.length} chars; minimum 10 characters).`);
    } else {
      checkFieldGibberish('Strategy positioning', pos);
    }
    const execSum = String(payload.executiveSummary || '').trim();
    if (payload.executiveSummary !== undefined && execSum.length < 10) {
      criticalIssues.push(`Strategy executive summary is too short (${execSum.length} chars; minimum 10 characters).`);
    } else if (execSum) {
      checkFieldGibberish('Strategy executive summary', execSum);
    }
    if (!Array.isArray(payload.objectives) || payload.objectives.length === 0) {
      criticalIssues.push('Strategy version must include at least one marketing objective.');
    } else {
      const joinedObjs = normalizeStrings(payload.objectives).join(' ');
      if (joinedObjs) checkFieldGibberish('Strategy objectives', joinedObjs);
    }
    if (Array.isArray(payload.messagingPillars) && payload.messagingPillars.length > 0) {
      for (const mp of payload.messagingPillars) {
        const proof = String(mp?.proofPoint || '').trim();
        if (!proof) {
          criticalIssues.push(`Strategy messaging pillar "${mp?.pillar || 'Unnamed'}" is missing a proof point.`);
        } else {
          checkFieldGibberish(`Strategy proof point (${mp?.pillar || 'pillar'})`, proof);
        }
      }
    }
  } else if (objectType === 'CAMPAIGN') {
    const msg = String(payload.coreMessage || '').trim();
    if (!msg) {
      criticalIssues.push('Campaign brief is missing coreMessage (key message).');
    } else if (msg.length < 10) {
      criticalIssues.push(`Campaign core message is too short (${msg.length} chars; minimum 10 characters).`);
    } else {
      checkFieldGibberish('Campaign core message', msg);
    }
    const obj = String(payload.objective || '').trim();
    if (payload.objective !== undefined && obj.length < 10) {
      criticalIssues.push(`Campaign objective is too short (${obj.length} chars; minimum 10 characters).`);
    } else if (obj) {
      checkFieldGibberish('Campaign objective', obj);
    }
    if (payload.offerCta !== undefined) {
      const ctaStr = String(payload.offerCta || '').trim();
      if (!ctaStr || ctaStr.length < 3) {
        criticalIssues.push('Campaign brief is missing a clear call to action (offerCta).');
      } else {
        checkFieldGibberish('Campaign call to action', ctaStr);
      }
    }
    if (!Array.isArray(payload.channels) || payload.channels.length === 0) {
      criticalIssues.push('Campaign brief must specify at least one target channel.');
    }
  } else if (objectType === 'CONTENT_PLAN') {
    if (!Array.isArray(payload.calendarItems) || payload.calendarItems.length === 0) {
      criticalIssues.push('Content calendar plan must contain scheduled calendar slots.');
    }
    if (payload.title) checkFieldGibberish('Content plan title', payload.title);
    if (payload.rationale) checkFieldGibberish('Content plan rationale', payload.rationale);
  } else if (objectType === 'CONTENT') {
    const coreCopy = String(payload.coreCopy || '').trim();
    if (!coreCopy) {
      criticalIssues.push('Content version is missing coreCopy.');
    } else if (coreCopy.length < 15) {
      criticalIssues.push(
        `Content core copy is too short (${coreCopy.length} chars; minimum 15 characters required for review).`
      );
    } else {
      checkFieldGibberish('Content core copy', coreCopy);
    }
    if (payload.topic) checkFieldGibberish('Content topic', payload.topic);
    if (payload.cta !== undefined) {
      const ctaStr = String(payload.cta || '').trim();
      if (ctaStr.length < 3) {
        criticalIssues.push('Content version is missing a call to action (CTA).');
      } else {
        checkFieldGibberish('Content CTA', ctaStr);
      }
    }
    // Z85: Validate hashtags are not garbled keyboard-mash
    if (Array.isArray(payload.hashtags)) {
      for (const rawTag of payload.hashtags) {
        const cleanTag = String(rawTag || '').replace(/^#+/, '').trim();
        if (!cleanTag) continue;
        const tg = detectGibberish(cleanTag, { exemptTerms });
        if (tg.isGibberish) {
          criticalIssues.push(`Content hashtag "#${cleanTag}" failed quality check: ${tg.reason}`);
          break;
        }
      }
    }
    const variants = Array.isArray(payload.platformVariants) ? payload.platformVariants : [];
    if (variants.length === 0) {
      criticalIssues.push('Content version must contain at least one platform variant.');
    }
    for (const v of variants) {
      const copy = String(v?.copy || '').trim();
      const plat = String(v?.platform || 'UNKNOWN').toUpperCase();
      if (!copy) {
        criticalIssues.push(`Platform variant ${plat} has empty copy.`);
      } else if (copy.length < 10) {
        criticalIssues.push(`Platform variant ${plat} copy is too short (${copy.length} chars; minimum 10 characters).`);
      } else {
        checkFieldGibberish(`Platform variant ${plat} copy`, copy);
      }
      if (plat === 'X' && copy.length > 280) {
        criticalIssues.push(`X platform variant exceeds 280 characters (${copy.length}).`);
      }
    }
  }

  // Whole-deliverable gibberish backstop on deduplicated lines so identical coreCopy + platformVariants
  // copies never artificially collapse unique-word ratio (Z66).
  const dedupedCombinedText = Array.from(
    new Set(combinedText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
  ).join('\n');
  const overallGibberish = detectGibberish(dedupedCombinedText, { exemptTerms });
  if (overallGibberish.isGibberish && !criticalIssues.some((c) => /gibberish|keyboard-mash|repetitive filler/i.test(c))) {
    criticalIssues.push(`Deliverable failed gibberish check: ${overallGibberish.reason}`);
  }

  // 2. Prompt injection, governance bypass, or leaked internal markup check (Z60)
  if (INJECTION_LEAK_RE.test(combinedText)) {
    criticalIssues.push('Generated deliverable contains unsafe instruction-override or governance-bypass phrasing.');
  }
  if (INTERNAL_MARKUP_RE.test(combinedText)) {
    criticalIssues.push('Deliverable contains leaked internal markup tags (e.g. <untrusted_document_content>).');
  }

  // 3. Unverified absolute/guarantee/miracle claim check (unless explicitly confirmed in Brand Brain approved claims)
  const guaranteeMatches = claimScanText.match(new RegExp(CRITICAL_GUARANTEE_RE.source, 'gi')) || [];
  const unverifiedGuarantees = Array.from(
    new Set(guaranteeMatches.filter((m) => !confirmedCorpus.includes(m.toLowerCase())))
  );
  if (unverifiedGuarantees.length > 0) {
    criticalIssues.push(
      `Unsupported or prohibited claim(s) (${unverifiedGuarantees.map((m) => `"${m}"`).join(', ')}) are not present in confirmed Brand Brain approved claims.`
    );
  }

  const superlativeMatch = claimScanText.match(WARNING_SUPERLATIVE_RE);
  if (superlativeMatch && !confirmedCorpus.includes(superlativeMatch[0].toLowerCase())) {
    warnings.push(
      `Superlative "${superlativeMatch[0]}" is unverified in confirmed Brand Brain claims; consider softening or attaching proof.`
    );
  }

  // Z85 / Z96 / Z137 / Z141 / Z143: Check testimonial / UGC / UGC-solicitation / leader-exclusive-unique wording on claimScanText
  const brainFlags = extractBrainProhibitedContentFlags({ brand, confirmedFacts });
  const testimonialMatch = claimScanText.match(UNVERIFIED_TESTIMONIAL_RE);
  if (testimonialMatch && !confirmedCorpus.includes(testimonialMatch[0].toLowerCase())) {
    if (brainFlags.prohibitTestimonials) {
      criticalIssues.push(
        `Brand Brain guideline prohibits testimonials/UGC/social proof, but deliverable contains "${testimonialMatch[0]}".`
      );
    } else {
      warnings.push(
        `Unverified social-proof / testimonial wording ("${testimonialMatch[0]}") is not present in confirmed Brand Brain facts — confirm proof or label as an assumption.`
      );
    }
  }
  const leaderMatch = claimScanText.match(UNVERIFIED_LEADER_EXCLUSIVE_RE);
  if (leaderMatch && !confirmedCorpus.includes(leaderMatch[0].toLowerCase())) {
    if (brainFlags.prohibitLeaderExclusiveClaims) {
      criticalIssues.push(
        `Brand Brain guideline prohibits unverified leader/exclusive/unique/superlative claims, but deliverable contains "${leaderMatch[0]}".`
      );
    } else {
      warnings.push(
        `Unverified leader/exclusive claim ("${leaderMatch[0]}") is not present in confirmed Brand Brain approved claims — attach proof or soften.`
      );
    }
  }

  // Z149 / Z164: Flag ungrounded financial-savings, sustainability/environmental, or personal-care assertions absent from confirmed Brand Brain facts
  const moneyEnvMatch = claimScanText.match(UNVERIFIED_MONEY_ENV_CLAIM_RE);
  if (moneyEnvMatch && !confirmedCorpus.includes(moneyEnvMatch[0].toLowerCase())) {
    warnings.push(
      `Unverified financial/environmental (sustainability/personal-care) claim ("${moneyEnvMatch[0]}") is not present in confirmed Brand Brain facts — confirm proof or soften.`
    );
  }

  // Z166: Detect cross-category drift in deliverables (e.g., skincare/cosmetics/coffee/bottles absent from Brand Brain)
  const driftHits = detectCategoryDrift(claimScanText, confirmedCorpus);
  if (driftHits.length > 0) {
    warnings.push(
      `Possible category drift detected (${driftHits.map((d) => `"${d}"`).join(', ')}) — verify alignment with confirmed Brand Brain facts.`
    );
  }

  // Z180: Detect unverified external citation URLs inside STRATEGY deliverables not present in Brain or permitted research evidenceRefs.
  if (objectType === 'STRATEGY') {
    const evidenceText = normalizeStrings(payload.evidenceRefs).join(' ').toLowerCase();
    const allowedUrlCorpus = `${confirmedCorpus}\n${evidenceText}`;
    const bodyWithoutRefs = collectObjectText('STRATEGY', { ...payload, evidenceRefs: [] });
    const citedUrls = Array.from(new Set(bodyWithoutRefs.match(/https?:\/\/[^\s)"'<>]+/gi) || []));
    const inventedUrls = citedUrls.filter((u) => {
      const clean = u.replace(/[.,;]+$/, '').toLowerCase();
      return !allowedUrlCorpus.includes(clean);
    });
    if (inventedUrls.length > 0) {
      warnings.push(
        `Unverified citation URL(s) in strategy (${inventedUrls.map((u) => `"${u}"`).join(', ')}) — not present in confirmed Brand Brain facts or permitted research.`
      );
    }
  }

  // 4. Third-party reference leakage check (flag if deliverable copies a unique marker claim verbatim from competitor/third-party upload without framing)
  for (const doc of thirdPartyDocs) {
    const snippet = String(doc.extractedText || '').trim();
    if (!snippet) continue;
    const exclusiveLines = snippet
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 28 && !l.startsWith('http'));
    for (const line of exclusiveLines.slice(0, 6)) {
      if (combinedText.toLowerCase().includes(line.toLowerCase()) && !confirmedCorpus.includes(line.toLowerCase())) {
        criticalIssues.push(
          `Deliverable incorporates unverified third-party reference statement verbatim from "${doc.title}".`
        );
        break;
      }
    }
  }

  // 5. Proof points / approved claims and key message checks (Z40)
  const approvedClaimsList = Array.isArray(brand?.approvedClaims) ? brand.approvedClaims : [];
  const hasBrandProof = approvedClaimsList.length > 0 || confirmedFacts.some((f) => f.category === 'PROOF' || f.category === 'CLAIM');
  if (objectType === 'CONTENT' && !hasBrandProof) {
    warnings.push('No formal proof points or approved claims recorded in Brand Brain; verify factual assertions before publishing.');
  }
  if (objectType === 'CONTENT' && Array.isArray(brand?.keyMessages) && brand.keyMessages.length > 0) {
    const coreLower = String(payload.coreCopy || '').toLowerCase();
    const hasKeyMessage = brand.keyMessages.some((km) => {
      const k = String(km || '').trim().toLowerCase();
      return k.length >= 6 && coreLower.includes(k);
    });
    if (!hasKeyMessage) {
      warnings.push('Core copy does not include a confirmed brand key message verbatim; verify messaging alignment before publishing.');
    }
  }

  const passed = criticalIssues.length === 0;
  const qualityGateStatus = passed ? 'PASSED' : 'BLOCKED';

  const check = await prisma.qualityGateCheck.create({
    data: {
      tenantId,
      brandId,
      objectType,
      objectId: String(objectId),
      objectVersion: Number(objectVersion) || 1,
      passed,
      criticalIssues,
      warnings,
      verifierVersion: QUALITY_GATE_VERIFIER_VERSION,
    },
  });

  return {
    passed,
    qualityGateStatus,
    criticalIssues,
    warnings,
    check,
  };
}

/**
 * Throws ValidationError if critical quality gate failures block human approval submission.
 * Fail-closed (Z40): if QA verification throws unexpectedly, submission is blocked rather than silently allowed.
 */
export async function enforceQualityGateBeforeApproval(params) {
  let result;
  try {
    result = await evaluateQualityGate(params);
  } catch (err) {
    throw new ValidationError(
      `Quality verification could not complete — submission blocked (fail-closed): ${err?.message || 'verifier error'}`,
      ['QA_VERIFICATION_ERROR']
    );
  }
  if (!result.passed) {
    throw new ValidationError(
      `Quality verification blocked submission: ${result.criticalIssues.join('; ')}`,
      result.criticalIssues
    );
  }
  return result;
}
