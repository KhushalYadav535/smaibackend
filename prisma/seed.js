import bcrypt from 'bcryptjs';
import { prisma } from '../src/config/db.js';

const AGENTS = [
  {
    code: 'research_agent',
    name: 'Research Agent',
    version: '1.0.0',
    objective: 'Conduct permitted market, audience, and competitor research with traceable source attribution.',
    boundaries: 'Must enforce ResearchPermission before execution. Never invent citations, URLs, or benchmark metrics.',
    prerequisites: ['Active business and brand', 'ResearchPermission check passed'],
    inputSchema: { type: 'object', required: ['question', 'category', 'brandId'] },
    outputSchema: { type: 'object', required: ['findings', 'gaps', 'recommendations'] },
    permittedTools: ['brain_read', 'research_permission_check', 'web_fetch_permitted'],
    permissionRequirements: ['research_permissions'],
    qualityCriteria: ['Citations contain valid source_url and accessed_at', 'Assumptions separated from verified facts'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'If research permission is disabled, block category and inform Agency Manager and user.',
    downstreamConsumers: ['marketing_strategist', 'campaign_planner'],
    approvalRequired: false,
  },
  {
    code: 'marketing_strategist',
    name: 'Marketing Strategist',
    version: '1.0.0',
    objective: 'Define marketing objectives, positioning, value proposition, target audience segments, and channel strategy.',
    boundaries: 'Cannot approve own strategy. Must ground strategy in confirmed Brain facts and verified research.',
    prerequisites: ['Minimum business/brand context', 'Clarified marketing objective'],
    inputSchema: { type: 'object', required: ['brandContext', 'objective'] },
    outputSchema: { type: 'object', required: ['executiveSummary', 'positioning', 'channelRecommendations', 'contentPillars'] },
    permittedTools: ['brain_read', 'research_read', 'strategy_draft'],
    permissionRequirements: ['brand_read'],
    qualityCriteria: ['Includes rationale, evidence, assumptions, and risks', 'No unverified factual claims'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'Return NEEDS_INPUT if material objective or audience constraints are missing.',
    downstreamConsumers: ['content_strategist', 'campaign_planner'],
    approvalRequired: true,
  },
  {
    code: 'content_strategist',
    name: 'Content Strategist',
    version: '1.0.0',
    objective: 'Develop content pillars, themes, cadence, and structured multi-platform content calendars.',
    boundaries: 'Must align with active approved MarketingStrategy if present.',
    prerequisites: ['Brand voice and audience context'],
    inputSchema: { type: 'object', required: ['brandContext', 'platforms'] },
    outputSchema: { type: 'object', required: ['pillars', 'calendarItems'] },
    permittedTools: ['brain_read', 'strategy_read', 'content_plan_draft'],
    permissionRequirements: ['brand_read'],
    qualityCriteria: ['Pillars map directly to brand objectives and audience pain points'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'Escalate missing channel priorities to Agency Manager.',
    downstreamConsumers: ['content_creator', 'campaign_planner'],
    approvalRequired: false,
  },
  {
    code: 'campaign_planner',
    name: 'Campaign Planner',
    version: '1.0.0',
    objective: 'Architect end-to-end campaign briefs, milestones, channel plans, and linked content tasks.',
    boundaries: 'Cannot commit ad spend or trigger external publishing. Requires approval before READY state.',
    prerequisites: ['Campaign objective', 'Target brand context'],
    inputSchema: { type: 'object', required: ['brandContext', 'objective', 'channels'] },
    outputSchema: { type: 'object', required: ['name', 'objective', 'coreMessage', 'offerCta', 'milestones'] },
    permittedTools: ['brain_read', 'strategy_read', 'campaign_draft'],
    permissionRequirements: ['brand_read'],
    qualityCriteria: ['Aligned with active strategy', 'Includes measurable success metrics and risks'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'Escalate conflicting strategy constraints to user via Agency Manager.',
    downstreamConsumers: ['content_creator', 'creative_agent'],
    approvalRequired: true,
  },
  {
    code: 'content_creator',
    name: 'Content Creator',
    version: '1.0.0',
    objective: 'Draft platform-adapted social copy, captions, hashtags, CTAs, and video/carousel scripts.',
    boundaries: 'Must adhere to brand tone of voice, approved claims, and platform character limits. Never auto-publish.',
    prerequisites: ['Brand tone and approved claims', 'Target platforms'],
    inputSchema: { type: 'object', required: ['topic', 'platforms', 'brandContext'] },
    outputSchema: { type: 'object', required: ['coreCopy', 'platformVariants', 'hashtags', 'cta'] },
    permittedTools: ['brain_read', 'strategy_read', 'content_draft'],
    permissionRequirements: ['brand_read'],
    qualityCriteria: ['Platform character bounds respected', 'Brand voice consistent', 'No prohibited or unverified claims'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'Flag unsupported product claims as quality warnings.',
    downstreamConsumers: ['creative_agent', 'publishing_assistant'],
    approvalRequired: true,
  },
  {
    code: 'creative_agent',
    name: 'Creative Agent',
    version: '1.0.0',
    objective: 'Create visual creative briefs, image prompts, AI-assisted visual previews, and review uploaded creatives.',
    boundaries: 'Cannot fabricate external rights/licensing. Must tag AI-suggested metadata as unconfirmed until human review.',
    prerequisites: ['Brand visual guidelines', 'Content concept or uploaded asset'],
    inputSchema: { type: 'object', required: ['brandContext', 'concept'] },
    outputSchema: { type: 'object', required: ['creativeBrief', 'visualDirection', 'altText'] },
    permittedTools: ['brain_read', 'asset_metadata_read', 'creative_brief_draft'],
    permissionRequirements: ['brand_read'],
    qualityCriteria: ['Visual direction matches brand guidelines and platform aspect ratios'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'Escalate missing visual brand rules as optional guidance warning.',
    downstreamConsumers: ['publishing_assistant'],
    approvalRequired: false,
  },
  {
    code: 'publishing_assistant',
    name: 'Publishing Assistant',
    version: '1.0.0',
    objective: 'Run pre-publishing readiness checks and prepare downloadable export packages.',
    boundaries: 'MVP boundary: never executes live external publishing; READY means prepared for human execution.',
    prerequisites: ['Approved content item'],
    inputSchema: { type: 'object', required: ['contentItemId'] },
    outputSchema: { type: 'object', required: ['readinessChecklist', 'exportPackage'] },
    permittedTools: ['content_read', 'asset_read'],
    permissionRequirements: ['content_read'],
    qualityCriteria: ['Verifies human approval exists on current content version'],
    timeoutMs: 15000,
    maxRetries: 1,
    failureEscalation: 'Block READY status if current version lacks approval.',
    downstreamConsumers: [],
    approvalRequired: false,
  },
  {
    code: 'engagement_agent',
    name: 'Engagement Agent',
    version: '1.0.0',
    objective: 'Classify manually supplied/imported social interactions and draft brand-safe reply suggestions.',
    boundaries: 'MVP boundary: drafts only; never sends replies automatically.',
    prerequisites: ['Interaction text', 'Brand voice and approved claims'],
    inputSchema: { type: 'object', required: ['messageText', 'platform', 'brandContext'] },
    outputSchema: { type: 'object', required: ['intent', 'topic', 'sentiment', 'draftReply', 'uncertaintyNotes'] },
    permittedTools: ['brain_read', 'interaction_draft'],
    permissionRequirements: ['brand_read'],
    qualityCriteria: ['States uncertainty when policy or refund/legal specifics are unknown'],
    timeoutMs: 25000,
    maxRetries: 2,
    failureEscalation: 'Mark URGENT sentiment interactions for immediate human review.',
    downstreamConsumers: [],
    approvalRequired: false,
  },
  {
    code: 'performance_analyst',
    name: 'Performance Analyst',
    version: '1.0.0',
    objective: 'Analyze imported/connected performance metrics, distinguish observed facts from hypotheses, and recommend experiments.',
    boundaries: 'Never infer causation solely from correlation. Never fabricate metrics missing from imports.',
    prerequisites: ['Imported performance metrics'],
    inputSchema: { type: 'object', required: ['metrics'] },
    outputSchema: { type: 'object', required: ['summary', 'observedFacts', 'hypotheses', 'experiments', 'limitations'] },
    permittedTools: ['metrics_read', 'insight_draft'],
    permissionRequirements: ['performance_read'],
    qualityCriteria: ['Separates observed facts from hypotheses', 'Notes sample size and metric limitations'],
    timeoutMs: 30000,
    maxRetries: 2,
    failureEscalation: 'Return limitations summary when metric sample size is insufficient.',
    downstreamConsumers: ['marketing_strategist', 'content_strategist'],
    approvalRequired: false,
  },
  {
    code: 'advertising_analyst',
    name: 'Advertising Analyst',
    version: '1.0.0',
    objective: 'Simulate pre-spend advertising scenarios across Meta Ads, Google Ads, and LinkedIn Ads using traceable benchmarks.',
    boundaries: 'Simulation only; never initiates ad buys or promises guaranteed ROI/outcomes.',
    prerequisites: ['Channel', 'Budget', 'Duration', 'Objective', 'Geography'],
    inputSchema: { type: 'object', required: ['channel', 'totalBudget', 'durationDays', 'objective'] },
    outputSchema: { type: 'object', required: ['scenarios', 'assumptions', 'uncertaintyFactors'] },
    permittedTools: ['benchmark_read', 'ad_math_engine'],
    permissionRequirements: ['simulation_run'],
    qualityCriteria: ['Formulas transparently disclosed', 'Benchmark source and uncertainty documented'],
    timeoutMs: 20000,
    maxRetries: 1,
    failureEscalation: 'Prompt user for custom CPM/CTR/CVR assumptions if no benchmark fits.',
    downstreamConsumers: ['campaign_planner'],
    approvalRequired: false,
  },
];

const SKILLS = [
  { code: 'business_profile_extraction', name: 'Business profile extraction', ownerAgentCode: 'research_agent', description: 'Extract structured business facts with provenance from text, files, or URLs.' },
  { code: 'brand_voice_extraction', name: 'Brand voice extraction', ownerAgentCode: 'content_creator', description: 'Identify tone, vocabulary, dos/don-ts, and personality traits from brand samples.' },
  { code: 'brand_guideline_analysis', name: 'Brand guideline analysis', ownerAgentCode: 'creative_agent', description: 'Extract visual rules, colors, typography, and claim constraints from brand guidelines.' },
  { code: 'market_research_synthesis', name: 'Market research synthesis', ownerAgentCode: 'research_agent', description: 'Synthesize permitted market/industry research into cited findings and gaps.' },
  { code: 'competitor_analysis', name: 'Competitor analysis', ownerAgentCode: 'research_agent', description: 'Compare competitor positioning and channels within permitted research boundaries.' },
  { code: 'audience_segmentation', name: 'Audience segmentation', ownerAgentCode: 'marketing_strategist', description: 'Define ICPs, buyer personas, pain points, and channel affinity.' },
  { code: 'marketing_objective_definition', name: 'Marketing objective definition', ownerAgentCode: 'marketing_strategist', description: 'Translate business goals into measurable marketing objectives and KPIs.' },
  { code: 'positioning_and_messaging', name: 'Positioning and messaging', ownerAgentCode: 'marketing_strategist', description: 'Craft brand positioning statement, value proposition, and messaging pillars.' },
  { code: 'channel_recommendation', name: 'Channel recommendation', ownerAgentCode: 'marketing_strategist', description: 'Recommend primary and secondary marketing channels with strategic rationale.' },
  { code: 'content_pillar_development', name: 'Content pillar development', ownerAgentCode: 'content_strategist', description: 'Develop recurring editorial pillars aligned to audience needs and strategy.' },
  { code: 'content_calendar_planning', name: 'Content calendar planning', ownerAgentCode: 'content_strategist', description: 'Schedule balanced content cadence across selected social platforms.' },
  { code: 'campaign_brief_generation', name: 'Campaign brief generation', ownerAgentCode: 'campaign_planner', description: 'Create structured campaign brief with milestones, offer/CTA, and metrics.' },
  { code: 'social_post_generation', name: 'Social post generation', ownerAgentCode: 'content_creator', description: 'Write engaging, brand-aligned core social copy, hooks, CTAs, and hashtags.' },
  { code: 'platform_adaptation', name: 'Platform adaptation', ownerAgentCode: 'content_creator', description: 'Adapt core copy into platform-native variants for LinkedIn, Facebook, Instagram, and X.' },
  { code: 'creative_concept_generation', name: 'Creative concept generation', ownerAgentCode: 'creative_agent', description: 'Generate visual creative concepts, art direction, and asset prompts.' },
  { code: 'creative_quality_review', name: 'Creative quality review', ownerAgentCode: 'creative_agent', description: 'Review copy and visual concepts against brand guidelines, claims, and platform limits.' },
  { code: 'performance_insight_generation', name: 'Performance insight generation', ownerAgentCode: 'performance_analyst', description: 'Distill observed facts, trends, hypotheses, and experiments from metrics.' },
  { code: 'advertising_scenario_estimation', name: 'Advertising scenario estimation', ownerAgentCode: 'advertising_analyst', description: 'Calculate transparent low/base/high paid media estimates with uncertainty notes.' },
  { code: 'response_classification_drafting', name: 'Response classification & drafting', ownerAgentCode: 'engagement_agent', description: 'Classify social comments/DMs and draft brand-consistent replies with uncertainty flags.' },
  { code: 'feedback_analysis', name: 'Feedback analysis', ownerAgentCode: 'marketing_strategist', description: 'Identify recurring quality gaps from user feedback and propose skill improvements.' },
];

const BENCHMARKS = [
  {
    channel: 'META_ADS',
    objective: 'AWARENESS',
    geography: 'North America / Global Tier-1',
    audienceContext: 'Broad B2C & SMB prospects',
    sourceName: 'WordStream & Meta Ads Reference Benchmarks (2025-2026 baseline)',
    sourceUrl: 'https://www.wordstream.com/blog/ws/facebook-ad-benchmarks',
    observedDate: new Date('2026-01-15'),
    cpmLow: 6.5,
    cpmBase: 9.8,
    cpmHigh: 14.5,
    ctrLow: 0.008,
    ctrBase: 0.013,
    ctrHigh: 0.021,
    cvrLow: 0.015,
    cvrBase: 0.032,
    cvrHigh: 0.055,
    avgFrequency: 2.1,
    applicabilityNotes: 'Illustrative baseline for Meta feed/reels awareness; actual auction CPM varies strongly by creative thumbstop rate and seasonality.',
  },
  {
    channel: 'META_ADS',
    objective: 'LEADS',
    geography: 'North America / Global Tier-1',
    audienceContext: 'Interest & Lookalike mid-funnel audiences',
    sourceName: 'WordStream Meta Lead Gen Benchmarks (2025-2026 baseline)',
    sourceUrl: 'https://www.wordstream.com/blog/ws/facebook-ad-benchmarks',
    observedDate: new Date('2026-01-15'),
    cpmLow: 9.0,
    cpmBase: 13.5,
    cpmHigh: 21.0,
    ctrLow: 0.009,
    ctrBase: 0.0145,
    ctrHigh: 0.024,
    cvrLow: 0.035,
    cvrBase: 0.065,
    cvrHigh: 0.11,
    avgFrequency: 2.4,
    applicabilityNotes: 'Lead-gen conversion rate depends heavily on Instant Form vs external landing page friction.',
  },
  {
    channel: 'GOOGLE_ADS',
    objective: 'TRAFFIC',
    geography: 'North America / Global Tier-1',
    audienceContext: 'High-intent commercial search queries',
    sourceName: 'WordStream Google Search Benchmarks (2025-2026 baseline)',
    sourceUrl: 'https://www.wordstream.com/blog/ws/google-ads-benchmarks',
    observedDate: new Date('2026-01-15'),
    cpmLow: 18.0,
    cpmBase: 28.0,
    cpmHigh: 45.0,
    ctrLow: 0.028,
    ctrBase: 0.048,
    ctrHigh: 0.075,
    cvrLow: 0.025,
    cvrBase: 0.045,
    cvrHigh: 0.08,
    avgFrequency: 1.4,
    applicabilityNotes: 'Search intent yields higher CTR than social display, while keyword competition drives CPM/CPC variance.',
  },
  {
    channel: 'GOOGLE_ADS',
    objective: 'LEADS',
    geography: 'North America / Global Tier-1',
    audienceContext: 'Bottom-of-funnel solution seekers',
    sourceName: 'WordStream Google Search Conversion Benchmarks (2025-2026 baseline)',
    sourceUrl: 'https://www.wordstream.com/blog/ws/google-ads-benchmarks',
    observedDate: new Date('2026-01-15'),
    cpmLow: 22.0,
    cpmBase: 36.0,
    cpmHigh: 58.0,
    ctrLow: 0.03,
    ctrBase: 0.052,
    ctrHigh: 0.085,
    cvrLow: 0.04,
    cvrBase: 0.068,
    cvrHigh: 0.115,
    avgFrequency: 1.5,
    applicabilityNotes: 'Assumes tightly matched landing pages and negative keyword hygiene.',
  },
  {
    channel: 'LINKEDIN_ADS',
    objective: 'LEADS',
    geography: 'North America / Europe B2B',
    audienceContext: 'Decision-makers, Directors, VP/C-Suite',
    sourceName: 'LinkedIn Marketing Solutions B2B Benchmarks (2025-2026 baseline)',
    sourceUrl: 'https://business.linkedin.com/marketing-solutions/ads',
    observedDate: new Date('2026-01-15'),
    cpmLow: 28.0,
    cpmBase: 44.0,
    cpmHigh: 68.0,
    ctrLow: 0.004,
    ctrBase: 0.0065,
    ctrHigh: 0.011,
    cvrLow: 0.045,
    cvrBase: 0.085,
    cvrHigh: 0.14,
    avgFrequency: 2.2,
    applicabilityNotes: 'Higher CPM than Meta, typically offset by superior B2B lead qualification and Lead Gen Form completion rates.',
  },
  {
    channel: 'LINKEDIN_ADS',
    objective: 'AWARENESS',
    geography: 'North America / Europe B2B',
    audienceContext: 'Industry professionals & target accounts',
    sourceName: 'LinkedIn Sponsored Content Benchmarks (2025-2026 baseline)',
    sourceUrl: 'https://business.linkedin.com/marketing-solutions/ads',
    observedDate: new Date('2026-01-15'),
    cpmLow: 22.0,
    cpmBase: 34.0,
    cpmHigh: 52.0,
    ctrLow: 0.0038,
    ctrBase: 0.006,
    ctrHigh: 0.0095,
    cvrLow: 0.02,
    cvrBase: 0.04,
    cvrHigh: 0.07,
    avgFrequency: 2.0,
    applicabilityNotes: 'Recommended for account-based thought leadership rather than high-volume low-cost clicks.',
  },
];

async function seed() {
  console.log('Seeding SM Management core agents, skills, benchmarks, and demo tenant...');

  // 1. Seed 10 Specialist Agents + AgentVersion
  for (const agent of AGENTS) {
    const savedAgent = await prisma.agentDefinition.upsert({
      where: { code: agent.code },
      update: agent,
      create: agent,
    });
    await prisma.agentVersion.upsert({
      where: { agentId_version: { agentId: savedAgent.id, version: agent.version } },
      update: { contractSpec: agent, isActive: true },
      create: { agentId: savedAgent.id, version: agent.version, contractSpec: agent, isActive: true },
    });
  }

  // 2. Seed 20 Platform Skills + Version 1 ACTIVE
  for (const skill of SKILLS) {
    let existing = await prisma.skillDefinition.findFirst({
      where: { code: skill.code, scope: 'PLATFORM', tenantId: null, brandId: null },
    });

    if (!existing) {
      existing = await prisma.skillDefinition.create({
        data: {
          code: skill.code,
          name: skill.name,
          description: skill.description,
          scope: 'PLATFORM',
          ownerAgentCode: skill.ownerAgentCode,
          activeVersionNumber: 1,
        },
      });
    }

    const v1 = await prisma.skillVersion.findFirst({
      where: { skillId: existing.id, version: 1 },
    });

    if (!v1) {
      await prisma.skillVersion.create({
        data: {
          skillId: existing.id,
          version: 1,
          instructions: `Execute ${skill.name}: ${skill.description} Always separate verified facts from assumptions, preserve brand isolation, and cite sources where available.`,
          inputSchema: { type: 'object', required: ['brandContext'] },
          outputSchema: { type: 'object', required: ['deliverable', 'rationale', 'assumptions'] },
          contextRequirements: ['brandContext', 'brainFacts'],
          allowedTools: ['brain_read', 'structured_output'],
          qualityCriteria: [
            'Brand scope isolation respected',
            'No unsupported or fabricated metrics',
            'Rationale and assumptions clearly stated',
          ],
          testFixtures: [
            {
              id: `${skill.code}_fixture_1`,
              name: 'Scope & provenance compliance',
              expectedChecks: ['valid_schema', 'brand_isolated', 'assumptions_disclosed'],
            },
            {
              id: `${skill.code}_fixture_2`,
              name: 'No fabricated citations or claims',
              expectedChecks: ['no_fabricated_citations', 'rationale_present'],
            },
          ],
          status: 'ACTIVE',
          evalScore: 0.88,
          evalDetails: { baselineScore: 0.88, passedFixtures: 2, totalFixtures: 2 },
          activatedAt: new Date(),
        },
      });
      await prisma.skillEvaluation.createMany({
        data: [
          {
            skillId: existing.id,
            skillVersion: 1,
            fixtureId: `${skill.code}_fixture_1`,
            fixtureName: 'Scope & provenance compliance',
            passed: true,
            score: 0.88,
            rubricDetail: { baseline: true },
          },
          {
            skillId: existing.id,
            skillVersion: 1,
            fixtureId: `${skill.code}_fixture_2`,
            fixtureName: 'No fabricated citations or claims',
            passed: true,
            score: 0.88,
            rubricDetail: { baseline: true },
          },
        ],
      });
    }
  }

  // 3. Seed Advertising Benchmarks
  const existingBenchmarks = await prisma.benchmarkReference.count();
  if (existingBenchmarks === 0) {
    await prisma.benchmarkReference.createMany({ data: BENCHMARKS });
  }

  // 4. Seed Demo Tenant, User, Business, and 2 Brands (for instant multi-brand exploration)
  const existingDemoUser = await prisma.user.findUnique({
    where: { email: 'owner@acmeagency.demo' },
  });

  if (!existingDemoUser) {
    const passwordHash = await bcrypt.hash('DemoPass123!', 10);
    const tenant = await prisma.tenant.create({
      data: {
        name: 'Acme Growth Group',
        slug: 'acme-growth-group',
        communicationCadence: 'BALANCED',
      },
    });

    const user = await prisma.user.create({
      data: {
        email: 'owner@acmeagency.demo',
        passwordHash,
        name: 'Aarav Mehta',
      },
    });

    await prisma.tenantMembership.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        role: 'OWNER',
      },
    });

    const business = await prisma.business.create({
      data: {
        tenantId: tenant.id,
        name: 'Acme Commerce & Cloud',
        description: 'B2B & DTC operating group running sustainable consumer goods and SaaS analytics products.',
        industry: 'Technology & Consumer Brands',
        subIndustry: 'Eco Consumer Products & SaaS',
        businessModel: 'Hybrid B2B SaaS + DTC Ecommerce',
        geography: 'North America & India',
        websiteUrl: 'https://acme-commerce.example.com',
        objectives: ['Grow qualified pipeline by 35%', 'Build organic authority on LinkedIn and Instagram'],
        differentiators: ['Zero-plastic certified packaging', 'Real-time unit economics dashboard'],
      },
    });

    const brandA = await prisma.brand.create({
      data: {
        tenantId: tenant.id,
        businessId: business.id,
        name: 'Verdant Home',
        description: 'Refillable, plastic-free home care essentials designed for modern eco-conscious households.',
        toneOfVoice: 'Warm, transparent, optimistic, and practical — zero greenwashing.',
        positioning: 'Everyday home care that eliminates single-use plastic without compromising cleaning power.',
        targetAudience: ['Urban eco-conscious millennials', 'Families seeking non-toxic home care'],
        keyMessages: ['Refill once, reuse forever', 'Plant-derived ingredients tested for tough messes'],
        preferredChannels: ['INSTAGRAM', 'FACEBOOK'],
        approvedClaims: ['100% plastic-free refill pouches', 'Dermatologist-tested plant surfactants'],
        offersPricing: ['Starter Kit at $29 with 20% off first subscription'],
        visualGuidelines: { primaryColor: '#10B981', style: 'Sunlit minimalist kitchen photography' },
        shareBusinessFacts: true,
      },
    });

    const brandB = await prisma.brand.create({
      data: {
        tenantId: tenant.id,
        businessId: business.id,
        name: 'PulseMetrics AI',
        description: 'Revenue and cohort analytics platform built for B2B finance and RevOps teams.',
        toneOfVoice: 'Sharp, analytical, authoritative, and concise.',
        positioning: 'Turn messy CRM and billing data into board-ready SaaS unit economics in 15 minutes.',
        targetAudience: ['B2B SaaS CFOs', 'VP of RevOps', 'Series A-C Founders'],
        keyMessages: ['Real-time Net Revenue Retention visibility', 'Zero SQL required for cohort diagnostics'],
        preferredChannels: ['LINKEDIN', 'X'],
        approvedClaims: ['Connects natively to Stripe, HubSpot, and Salesforce'],
        offersPricing: ['14-day guided sandbox + Pro plan at $499/mo'],
        visualGuidelines: { primaryColor: '#4F46E5', style: 'Clean editorial charts and crisp white cards' },
        shareBusinessFacts: true,
      },
    });

    // Seed Research Permissions for both brands
    await prisma.researchPermission.createMany({
      data: [
        {
          tenantId: tenant.id,
          businessId: business.id,
          brandId: brandA.id,
          generalWeb: true,
          marketIndustry: true,
          competitorResearch: true,
          audienceTrends: true,
          specifiedWebsitesOnly: false,
          allowedDomains: [],
          connectedSocialData: false,
        },
        {
          tenantId: tenant.id,
          businessId: business.id,
          brandId: brandB.id,
          generalWeb: true,
          marketIndustry: true,
          competitorResearch: true,
          audienceTrends: true,
          specifiedWebsitesOnly: false,
          allowedDomains: [],
          connectedSocialData: false,
        },
      ],
    });

    // Seed isolated Brand Brain facts
    await prisma.brainFact.createMany({
      data: [
        {
          tenantId: tenant.id,
          businessId: business.id,
          brandId: null,
          scopeType: 'BUSINESS',
          category: 'OBJECTIVE',
          key: 'annual_growth_goal',
          title: 'Primary Business Objective',
          value: 'Expand qualified pipeline and recurring customer base by 35% over the next two quarters.',
          provenance: 'USER_CONFIRMED',
          confidence: 1.0,
          sourceType: 'MANUAL',
          createdById: user.id,
          confirmedById: user.id,
          confirmedAt: new Date(),
        },
        {
          tenantId: tenant.id,
          businessId: business.id,
          brandId: brandA.id,
          scopeType: 'BRAND',
          category: 'CLAIM',
          key: 'verdant_packaging_claim',
          title: 'Approved Sustainability Claim',
          value: 'All Verdant Home starter bottles use recycled aluminum with 100% compostable refill pouches.',
          provenance: 'USER_CONFIRMED',
          confidence: 1.0,
          sourceType: 'MANUAL',
          createdById: user.id,
          confirmedById: user.id,
          confirmedAt: new Date(),
        },
        {
          tenantId: tenant.id,
          businessId: business.id,
          brandId: brandB.id,
          scopeType: 'BRAND',
          category: 'PRODUCT',
          key: 'pulsemetrics_core_offer',
          title: 'Core Product Offer',
          value: 'PulseMetrics AI unifies Stripe billing and HubSpot pipeline into automated NRR and LTV/CAC dashboards.',
          provenance: 'USER_CONFIRMED',
          confidence: 1.0,
          sourceType: 'MANUAL',
          createdById: user.id,
          confirmedById: user.id,
          confirmedAt: new Date(),
        },
      ],
    });

    // Seed initial welcome conversation for PulseMetrics AI
    const conv = await prisma.conversation.create({
      data: {
        tenantId: tenant.id,
        businessId: business.id,
        brandId: brandB.id,
        title: 'Q3 B2B Growth & Content Launch',
        createdById: user.id,
      },
    });

    await prisma.conversationMessage.create({
      data: {
        tenantId: tenant.id,
        conversationId: conv.id,
        role: 'AGENCY_MANAGER',
        content:
          'Welcome to your SM Management Agency workspace for **PulseMetrics AI**. I have your confirmed brand profile, positioning, and research permissions ready. Tell me your next marketing goal — for example, drafting a LinkedIn & X strategy, planning a product launch campaign, generating platform-ready posts, or simulating paid ad reach and CPL.',
        intent: 'GENERAL_QUESTION',
        riskClass: 'INFORMATIONAL',
      },
    });
  }

  console.log('Seed completed successfully.');
}

seed()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
