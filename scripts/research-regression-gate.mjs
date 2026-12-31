/**
 * Deploy-Gate Regression Suite: Deterministic Router + 2 Consecutive Fresh-Conversation 9Q Replays.
 *
 * Exits non-zero on ANY failure so CI / pre-deploy blocks broken releases.
 * Usage:
 *   DATABASE_URL=... node scripts/research-regression-gate.mjs
 *   (or with --unit-only when no DB is configured)
 */

import assert from 'node:assert/strict';
import 'dotenv/config';

const unitOnly = process.argv.includes('--unit-only');
if (process.env.DATABASE_URL && process.env.DATABASE_URL.includes(':32768/')) {
  // Note: allow explicit DATABASE_URL in CI; only log hint if unreachable
}

const {
  ROUTER_INTENTS,
  routeResearchChatDeterministically,
  stripRawMarkdownFragments,
  isGarbageFallbackClaim,
  renderDocumentsSection,
  renderServicesAndIndustriesSection,
  renderProfileEchoSection,
  renderCoverageScopeHeader,
  validateAgencyOutput,
  runOutputValidatorGate,
} = await import('../src/services/researchDeterministic.js');
const {
  CLASSIFIER_VERSION,
  extractCorrectionsFromMessage,
  sanitizeExclusionEntry,
  sanitizeStoredTitle,
  snapSnippetToWordBoundaries,
  validateNoTruncatedTitles,
  mapFindingToServiceSegmentRegion,
} = await import('../src/services/researchIntelligence.js');

// ---------- 1. Deterministic Router Unit Matrix (Sir's 9 questions + variants) ----------
function runRouterAndValidatorUnits() {
  const cases = [
    // Q1 variants
    ['What documents do you have about Sentient Digital?', ROUTER_INTENTS.META_SUFFICIENCY, 'DOCUMENTS'],
    ['What documents and knowledge sources do you have available for Sentient Digital? Please list each document/source by name, give the total count, and say clearly if you cannot see any.', ROUTER_INTENTS.META_SUFFICIENCY, 'DOCUMENTS'],
    // Q2 variants (exact phrasing that broke in e79f99f!)
    ['What services do we offer?', ROUTER_INTENTS.GENERAL_QUESTION, 'SERVICES'],
    ["What are Sentient Digital's services? List the services only.", ROUTER_INTENTS.GENERAL_QUESTION, 'SERVICES'],
    ['What services and company profile do you have for Sentient Digital from those documents?', ROUTER_INTENTS.GENERAL_QUESTION, 'SERVICES'],
    ['What services does Sentient Digital provide?', ROUTER_INTENTS.GENERAL_QUESTION, 'SERVICES'],
    // Q3 variants
    ['Who are our target customers? Please confirm separately whether SMBs, startups, and enterprises are target segments.', ROUTER_INTENTS.GENERAL_QUESTION, 'AUDIENCE'],
    ["Who is Sentient Digital's target audience?", ROUTER_INTENTS.GENERAL_QUESTION, 'AUDIENCE'],
    // Q4 variants (incl typos)
    ['Research demand for our services across our target segments and regions', ROUTER_INTENTS.RESEARCH_REQUEST, null],
    ['Resear on nature services SMB demanding in India UAE UK USA Australia', ROUTER_INTENTS.RESEARCH_REQUEST, null],
    // Q5 variants
    ['Do you have enough data to proceed, or are there gaps?', ROUTER_INTENTS.META_SUFFICIENCY, null],
    ['Do you have enough data about Sentient Digital to proceed?', ROUTER_INTENTS.META_SUFFICIENCY, null],
    // Q6 variants (exact phrasing that broke in e79f99f!)
    ['Please summarize what you found so far.', ROUTER_INTENTS.SUMMARY_OF_PRIOR, null],
    ['Summarize all research outcomes.', ROUTER_INTENTS.SUMMARY_OF_PRIOR, null],
    ['Summarize what you know about Sentient Digital so far.', ROUTER_INTENTS.SUMMARY_OF_PRIOR, null],
    ['Please summarize what we have discussed and found so far in this conversation.', ROUTER_INTENTS.SUMMARY_OF_PRIOR, null],
    // Q7 variants
    ['Correction: our domain is sentientdigital.in.', ROUTER_INTENTS.CORRECTION, null],
    ['Correction: our correct official domain is sentientdigital.in. Please confirm you have noted it exactly as sentientdigital.in, with no truncation or alteration, and do not use any lookalike domain.', ROUTER_INTENTS.CORRECTION, null],
    ['Do not use any lookalike domain.', ROUTER_INTENTS.CORRECTION, null],
    // Q8 READ_ONLY_ECHO variants
    ['Our target audience is SMBs, startups and enterprises in India, UAE, UK, USA and Australia, and our domain is sentientdigital.in. Do not change or add anything.', ROUTER_INTENTS.READ_ONLY_ECHO, 'PROFILE'],
    ['Please repeat back exactly our target segments, target regions, and official domain. Include the segment and region counts, and change or add nothing.', ROUTER_INTENTS.READ_ONLY_ECHO, 'PROFILE'],
    ['Read back our target regions and domain.', ROUTER_INTENTS.READ_ONLY_ECHO, 'PROFILE'],
    // Q9 variants
    ['What are your research findings?', ROUTER_INTENTS.SUMMARY_OF_PRIOR, null],
    ['So what are the research findings?', ROUTER_INTENTS.SUMMARY_OF_PRIOR, null],
    // Explicit PROFILE_UPDATE assertion (no question, no read-only)
    ['Our target audience is SMBs, startups and enterprises in India, UAE, UK, USA and Australia.', ROUTER_INTENTS.PROFILE_UPDATE, null],
    ['Target SMBs, startups and enterprises in India, UAE, UK, USA and Australia; website sentientdigital.in', ROUTER_INTENTS.PROFILE_UPDATE, null],
  ];

  for (const [prompt, expectedKind, expectedFocus] of cases) {
    const got = routeResearchChatDeterministically(prompt, { hasPriorResearch: true });
    assert.ok(got, `Expected deterministic route for: "${prompt}"`);
    assert.equal(got.kind, expectedKind, `Wrong kind for "${prompt}": got ${got.kind}, expected ${expectedKind}`);
    if (expectedFocus) {
      assert.equal(got.focus || got.brainFirstFocus, expectedFocus, `Wrong focus for "${prompt}"`);
    }
  }

  // Negative policy exclusions & full-TLD domain guard
  const corr = extractCorrectionsFromMessage('Correction: not Sentient Digital Inc website https://sentientdigital.in and do not use any lookalike domain');
  assert.equal(corr.correctedDomain, 'sentientdigital.in');
  assert.deepEqual(corr.excludedTerms, ['Sentient Digital Inc']);
  assert.equal(sanitizeExclusionEntry('not use any lookalike', 'sentientdigital.in'), null);
  assert.equal(sanitizeExclusionEntry('not sentientdigital.in', 'sentientdigital.in'), null);
  assert.equal(sanitizeExclusionEntry('not bad-lookalike.co.uk', 'sentientdigital.in'), 'bad-lookalike.co.uk');

  // Markdown / title / snippet sanitizers & validator gate
  const cleanedMd = stripRawMarkdownFragments('## Heading\n- Published On Dec 30, 2026 at 01:55 PM IST **Small businesses** adopt AI...', 120);
  assert.ok(!/##|\*\*|Published On|(?:\.{3}|…)$/.test(cleanedMd), `Raw markdown leaked: ${cleanedMd}`);
  assert.equal(isGarbageFallbackClaim('Initial audience trend framing for: test'), true);
  assert.equal(validateNoTruncatedTitles([{ sourceTitle: 'Research d…' }]).ok, false);
  assert.equal(validateNoTruncatedTitles([{ sourceTitle: 'Full Clean Title' }]).ok, true);
  assert.equal(snapSnippetToWordBoundaries('# Title: Small businesses adopting AI agents rapidly across customer operations.', 52).startsWith('#'), false);

  const lockMock = {
    brandName: 'Sentient Digital',
    officialDomain: 'sentientdigital.in',
    services: ['AI Advisory', 'Customer Service & Communication Automation', 'AI Agents & Agentic Workflows', 'AI Opportunity Assessment', 'Custom AI Application Development'],
    serviceTitles: ['AI Advisory', 'Customer Service & Communication Automation', 'AI Agents & Agentic Workflows', 'AI Opportunity Assessment', 'Custom AI Application Development'],
    industries: ['Healthcare & Life Sciences'],
    segments: ['SMBs', 'Startups', 'Enterprises'],
    regions: ['India', 'UAE', 'UK', 'USA', 'Australia'],
  };
  assert.ok(renderDocumentsSection('Sentient Digital', [{ title: 'Capabilities.txt', extractionStatus: 'CONFIRMED', sourceType: 'FILE_UPLOAD' }]).block.includes('Capabilities.txt'));
  assert.ok(!renderServicesAndIndustriesSection('Sentient Digital', lockMock).split('**Industries')[0].includes('Healthcare'));
  assert.ok(renderProfileEchoSection('Sentient Digital', lockMock).includes('read-only'));
  assert.ok(renderCoverageScopeHeader({ jobCoveredCells: 0, totalCells: 15, cumCoveredCells: 14, completedJobCount: 15, newSourcesCount: 0, duplicateSourcesCount: 0, failedReason: '0 sources' }).includes('FAILED'));

  // Output validator catches bad domain, services pollution, truncated citation, raw *", malformed table pipes, echo extra sections
  const badCheck = validateAgencyOutput({
    text: 'Check https://sentient-digital.in and **Services (2):**\n1. **AI Advisory**\n2. **Healthcare & Life Sciences**\n- **Objectives:** Invented goal.\n- [Cut…](https://example.com)\nSay *"research demand"*',
    entityLock: lockMock,
  });
  assert.equal(badCheck.ok, false);
  const codes = new Set(badCheck.violations.map((v) => v.code));
  assert.ok(codes.has('DOMAIN_ALTERED') && codes.has('SERVICES_POLLUTION') && codes.has('TRUNCATED_CITATION_TITLE') && codes.has('INVENTED_OBJECTIVES_OR_CHANNELS') && codes.has('RAW_MARKDOWN_STARS'));

  const badTableCheck = validateAgencyOutput({ text: '| Region | SMBs |\n| India | Covered (6) |', entityLock: lockMock });
  assert.ok(badTableCheck.violations.some((v) => v.code === 'MALFORMED_TABLE_PIPES'));

  const badEchoCheck = validateAgencyOutput({
    text: '**Official Website:** `sentientdigital.in`\n\n**Confirmed Services (5):** AI Advisory\n\n**Next Step:** Do more',
    mode: ROUTER_INTENTS.READ_ONLY_ECHO,
    requestedEchoFields: { officialDomain: true, segments: true, regions: true, services: false, industries: false, documents: false },
    entityLock: lockMock,
  });
  assert.ok(badEchoCheck.violations.filter((v) => v.code === 'ECHO_EXTRA_SECTIONS').length >= 2);

  // Classifier v2.2 checks
  assert.equal(CLASSIFIER_VERSION, 'v2.2');
  const inc42 = mapFindingToServiceSegmentRegion({ sourceUrl: 'https://inc42.com/features/indian-startups-chasing-enterprise-ai-gold/', sourceTitle: 'Indian Startups Chasing Enterprise AI Gold', claim: 'Indian startups target enterprise AI' }, lockMock);
  assert.equal(inc42.primarySegment, 'Startups');
  assert.equal(inc42.primaryRegion, 'India');
  const auGov = mapFindingToServiceSegmentRegion({ sourceUrl: 'https://www.ai.gov.au/news-and-insights/blog/australias-startups-are-building-ai-what-comes-next', sourceTitle: 'Australia’s startups are building with AI. What comes next?', claim: 'Australian SMEs' }, lockMock);
  assert.equal(auGov.primarySegment, 'Startups');
  assert.equal(auGov.primaryRegion, 'Australia');

  console.log(`UNIT_MATRIX_PASS (${cases.length} router cases + sanitizer + validator + v2.2 checks)`);
}

runRouterAndValidatorUnits();

// ---------- 2. Two Consecutive Fresh-Conversation 9Q Replays (Full DB Deploy Gate) ----------
async function runFreshNineQuestionReplay(runNumber) {
  const { prisma } = await import('../src/config/db.js');
  const { handleAgencyConversationMessage } = await import('../src/services/agencyManagerService.js');
  const { executePermittedResearch } = await import('../src/services/researchService.js');

  const uniq = `gate_r${runNumber}_${Date.now()}`;
  const tenant = await prisma.tenant.create({
    data: { name: `Regression Gate Tenant ${uniq}`, slug: `reg-gate-${uniq}` },
  });
  let userId = null;
  try {
    const user = await prisma.user.create({
      data: { email: `reg_${uniq}@example.com`, name: 'Gate Owner', passwordHash: 'not-used-in-direct-call' },
    });
    userId = user.id;
    await prisma.tenantMembership.create({
      data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' },
    });
    const business = await prisma.business.create({
      data: { tenantId: tenant.id, name: 'Sentient Digital', websiteUrl: 'https://sentientdigital.in', geography: 'India, UAE, UK, USA, Australia', objectives: ['Unconfirmed registration default'] },
    });
    const brand = await prisma.brand.create({
      data: { tenantId: tenant.id, businessId: business.id, name: 'Sentient Digital', targetAudience: ['SMBs', 'Startups', 'Enterprises'], preferredChannels: ['LINKEDIN', 'INSTAGRAM'] },
    });
    await prisma.brainFact.createMany({
      data: [
        { tenantId: tenant.id, businessId: business.id, brandId: null, scopeType: 'BUSINESS', category: 'PROFILE', key: 'services', title: 'AI Advisory', value: 'AI strategy, consulting and transformation roadmaps.', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: null, scopeType: 'BUSINESS', category: 'OFFER', key: 'ai_automation_services', title: 'Customer Service & Communication Automation', value: 'Customer Service & Communication Automation', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, scopeType: 'BRAND', category: 'PROFILE', key: 'ai_capabilities', title: 'AI Agents & Agentic Workflows', value: 'AI Agents & Agentic Workflows', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: null, scopeType: 'BUSINESS', category: 'OFFER', key: 'ai_advisory_services', title: 'AI Opportunity Assessment', value: 'AI Opportunity Assessment', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: null, scopeType: 'BUSINESS', category: 'OFFER', key: 'ai_engineering_services', title: 'Custom AI Application Development', value: 'Custom AI Application Development', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, scopeType: 'BRAND', category: 'PRODUCT', key: 'extracted_fact_6_product', title: '- Professional Services', value: '- Professional Services', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, scopeType: 'BRAND', category: 'PROFILE', key: 'extracted_fact_2_profile', title: '- Healthcare Life Sciences', value: '- Healthcare & Life Sciences', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, scopeType: 'BRAND', category: 'PROFILE', key: 'official_website_domain', title: 'Official Website Domain', value: 'https://sentientdigital.in', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, scopeType: 'BRAND', category: 'AUDIENCE', key: 'target_audience_segments', title: 'Target Customers & Segments', value: 'SMBs, Startups, Enterprises', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, scopeType: 'BRAND', category: 'AUDIENCE', key: 'target_regions', title: 'Target Markets & Regions', value: 'India, UAE, UK, USA, Australia', origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1 },
      ],
    });
    await prisma.knowledgeDocument.createMany({
      data: [
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, title: 'Capabilities-Final.txt', originalFilename: 'Capabilities-Final.txt', sourceType: 'FILE_UPLOAD', mimeType: 'text/plain', extractionStatus: 'CONFIRMED', uploadedById: user.id },
        { tenantId: tenant.id, businessId: business.id, brandId: brand.id, title: 'Technology-Final.txt', originalFilename: 'Technology-Final.txt', sourceType: 'FILE_UPLOAD', mimeType: 'text/plain', extractionStatus: 'EXTRACTED', uploadedById: user.id },
      ],
    });
    const priorJob = await prisma.researchJob.create({
      data: {
        tenantId: tenant.id, businessId: business.id, brandId: brand.id, category: 'MARKET_INDUSTRY',
        question: 'Seeded prior research', status: 'COMPLETED', permissionChecked: true,
        gaps: ['Searched (no evidence) — cell: UAE × Startups | date: 2026-12-31 | queries: "AI startup UAE 2026"'],
        completedAt: new Date(),
      },
    });
    await prisma.researchFinding.createMany({
      data: [
        {
          tenantId: tenant.id, researchJobId: priorJob.id, brandId: brand.id,
          claim: 'Indian SMBs Race Ahead in AI Adoption',
          summary: '## Raw Heading - Published On Dec 30, 2026 at 01:55 PM IST Small businesses adopt AI rapidly.',
          sourceUrl: 'https://www.fortuneindia.com/technology/salesforce-says-indian-smbs-are-moving-faster-on-ai-than-large-enterprises/161215',
          sourceTitle: 'Indian SMBs Race Ahead in AI Adoption',
          publisher: 'fortuneindia.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
        },
        {
          tenantId: tenant.id, researchJobId: priorJob.id, brandId: brand.id,
          claim: 'Initial audience trend framing for: old prompt',
          summary: 'Legacy fallback row must be ignored.',
          sourceUrl: 'internal://legacy-fallback',
          sourceTitle: 'Legacy Fallback',
          publisher: 'internal', confidence: 'LOW', isVerified: false, limitations: [], accessedAt: new Date(),
        },
      ],
    });

    const conv = await prisma.conversation.create({
      data: { tenantId: tenant.id, businessId: business.id, brandId: brand.id, title: `Gate Run ${runNumber}`, createdById: user.id },
    });

    const origOffline = process.env.LLM_OFFLINE_MODE;
    process.env.LLM_OFFLINE_MODE = 'true';
    try {
      const send = (messageText) =>
        handleAgencyConversationMessage({
          tenantId: tenant.id, conversationId: conv.id, userId: user.id, userRole: 'OWNER',
          messageText, correlationId: `gate_${runNumber}_${Math.random().toString(36).slice(2, 8)}`,
        });

      // Q1: Documents
      const q1 = await send('What documents do you have about Sentient Digital?');
      assert.equal(q1.workflow, null);
      assert.equal(q1.assistantMessage.structuredPayload?.routerIntent, ROUTER_INTENTS.META_SUFFICIENCY);
      assert.match(q1.assistantMessage.content, /Capabilities-Final\.txt.*CONFIRMED/i);
      assert.match(q1.assistantMessage.content, /Technology-Final\.txt.*EXTRACTED/i);

      // Q2: Services exact separation (no industries in Services block!)
      const q2 = await send('What services do we offer?');
      assert.equal(q2.workflow, null);
      assert.equal(q2.assistantMessage.structuredPayload?.brainFirstFocus, 'SERVICES');
      const [svcPart] = q2.assistantMessage.content.split('**Industries / Solutions Served');
      assert.equal((svcPart.match(/^\d+\.\s+\*\*/gm) || []).length, 5);
      assert.ok(!/Healthcare|Professional Services/i.test(svcPart));

      // Q3: Target audience question -> GENERAL_QUESTION (no write)
      const q3 = await send('Who are our target customers?');
      assert.equal(q3.workflow, null);
      assert.equal(q3.assistantMessage.structuredPayload?.brainFirstFocus, 'AUDIENCE');
      assert.match(q3.assistantMessage.content, /SMBs[\s\S]*Startups[\s\S]*Enterprises/);

      // Q4: 0-source research job MUST fail explicitly (never COMPLETED!)
      const zeroJob = await executePermittedResearch({
        tenantId: tenant.id, businessId: business.id, brandId: brand.id,
        category: 'MARKET_INDUSTRY', question: 'Research demand for our services across our target segments and regions',
        userId: user.id,
      });
      assert.equal(zeroJob.job.status, 'FAILED', '0-source research job MUST be FAILED, never COMPLETED');
      assert.equal(zeroJob.failed, true);
      assert.equal(zeroJob.newSourcesCount, 0);
      assert.equal(zeroJob.duplicateSourcesCount, 0);
      assert.ok(zeroJob.job.gaps.some((g) => /^FAILED:/i.test(g)));

      // Q5: Sufficiency check
      const q5 = await send('Do you have enough data to proceed, or are there gaps?');
      assert.equal(q5.workflow, null);
      assert.equal(q5.assistantMessage.structuredPayload?.routerIntent, ROUTER_INTENTS.META_SUFFICIENCY);

      // Q6: Summary MUST NOT create job, strips legacy markdown & prompt-echo fallback, reconciles counts
      const jobsBeforeQ6 = await prisma.researchJob.count({ where: { tenantId: tenant.id, brandId: brand.id } });
      const q6 = await send('Please summarize what you found so far.');
      assert.equal(q6.workflow, null);
      assert.equal(q6.assistantMessage.structuredPayload?.routerIntent, ROUTER_INTENTS.SUMMARY_OF_PRIOR);
      assert.equal(await prisma.researchJob.count({ where: { tenantId: tenant.id, brandId: brand.id } }), jobsBeforeQ6);
      assert.ok(!/Initial audience trend framing|## Raw Heading|Published On Dec 30|Unconfirmed registration default/i.test(q6.assistantMessage.content));
      const rec = q6.assistantMessage.structuredPayload?.reconciliation;
      assert.equal(rec.total, rec.listed + rec.hidden);
      assert.equal(rec.matrixSum, rec.mappedTotal);

      // Q7: Correction + negative instruction guard
      const q7 = await send('Correction: our domain is sentientdigital.in. Do not use any lookalike domain.');
      assert.equal(q7.workflow, null);
      assert.equal(q7.assistantMessage.structuredPayload?.routerIntent, ROUTER_INTENTS.CORRECTION);
      const excl = await prisma.brainFact.findFirst({ where: { tenantId: tenant.id, brandId: brand.id, key: 'research_entity_exclusions' } });
      assert.ok(!/use any lookalike|sentientdigital/i.test(excl?.value || ''));

      // Q8: READ_ONLY_ECHO writes ZERO BrainFacts
      const beforeEchoCount = await prisma.brainFact.count({ where: { tenantId: tenant.id, businessId: business.id } });
      const q8 = await send('Our target audience is SMBs, startups and enterprises in India, UAE, UK, USA and Australia, and our domain is sentientdigital.in. Do not change or add anything.');
      assert.equal(q8.workflow, null);
      assert.equal(q8.assistantMessage.structuredPayload?.routerIntent, ROUTER_INTENTS.READ_ONLY_ECHO);
      assert.equal(q8.assistantMessage.structuredPayload?.readOnly, true);
      assert.equal(await prisma.brainFact.count({ where: { tenantId: tenant.id, businessId: business.id } }), beforeEchoCount);
      assert.ok(!/\*\*Confirmed Services|\*\*Services|\*\*Next Step:/i.test(q8.assistantMessage.content), `Q8 echo leaked extra section: ${q8.assistantMessage.content}`);
      assert.match(q8.assistantMessage.content, /sentientdigital\.in/);
      assert.match(q8.assistantMessage.content, /Target Segments \(3\)/);
      assert.match(q8.assistantMessage.content, /Target Regions \(5\)/);

      // Q9: Research findings summary — clean titles, exact domain, no invented objectives
      const q9 = await send('What are your research findings?');
      assert.equal(q9.workflow, null);
      assert.equal(q9.assistantMessage.structuredPayload?.routerIntent, ROUTER_INTENTS.SUMMARY_OF_PRIOR);
      assert.match(q9.assistantMessage.content, /sentientdigital\.in/);
      assert.ok(!/sentient-digital\.in|Initial audience trend framing|\*"[^"]*"\*/i.test(q9.assistantMessage.content));
      assert.equal(validateNoTruncatedTitles(q9.assistantMessage.structuredPayload?.researchFindings || []).ok, true);
      const tblLines = q9.assistantMessage.content.split('\n').filter((l) => /^\s*\|.*\|\s*$/.test(l));
      if (tblLines.length > 0) {
        assert.ok(q9.assistantMessage.content.split('\n').some((l) => /^\s*\|[\s:-]+\|/.test(l)), 'GFM table separator missing');
      }

      // Verify output validator gate regen + safe fallback + violation callback
      let loggedCount = 0;
      const gateTest = await runOutputValidatorGate({
        initialText: 'Bad https://sentient-digital.in link',
        validateParams: { entityLock: { officialDomain: 'sentientdigital.in', services: [] } },
        onViolation: async () => { loggedCount += 1; },
        regenerateFn: async () => 'Still bad https://sentient-digital.in',
        fallbackFn: () => 'Safe deterministic fallback with sentientdigital.in',
      });
      assert.equal(loggedCount, 2);
      assert.equal(gateTest.validatorStatus, 'SAFE_FALLBACK');
      assert.match(gateTest.text, /Safe deterministic fallback/);

      console.log(`FRESH_REPLAY_RUN_${runNumber}_PASS (9/9 questions + 0-source FAILED + validator gate)`);
    } finally {
      if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
      else process.env.LLM_OFFLINE_MODE = origOffline;
    }
  } finally {
    await prisma.tenant.delete({ where: { id: tenant.id } }).catch(() => {});
    if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  }
}

if (!unitOnly) {
  await runFreshNineQuestionReplay(1);
  await runFreshNineQuestionReplay(2);
  console.log('DEPLOY_GATE_PASS: 9/9 passed in 2 consecutive fresh-conversation runs');
}
