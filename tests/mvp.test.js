import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../src/config/db.js';
import { env, validateProductionSecurityEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import {
  getBrandContextPackage,
  upsertBrainFact,
  resolveFactConflict,
  extractProposedFactsFromText,
  ingestKnowledgeFile,
  confirmDocumentExtraction,
  replaceKnowledgeDocument,
} from '../src/services/brainService.js';
import { createStrategyRecord, updateStrategyRecord } from '../src/services/strategyService.js';
import { reconcileApprovedObjectSuccessors } from '../src/services/marketingDeliveryService.js';
import { evaluateQualityGate, stripInternalMarkup } from '../src/services/qualityGateService.js';
import { calculateChannelScenario } from '../src/services/adSimulationService.js';
import { resolveActiveSkillInstructions } from '../src/services/skillRuntimeService.js';
import { recoverStalledWorkflows, runWorkflow } from '../src/services/workflowEngine.js';
import { executeSpecialistTask } from '../src/services/agentRuntime.js';
import { handleAgencyConversationMessage } from '../src/services/agencyManagerService.js';
import {
  ContentPlanSchema,
  createContentRecord,
  updateContentRecord,
  submitContentForApproval,
  createContentPlanWithAI,
} from '../src/services/contentService.js';
import {
  generateBrandVisualCardAsset,
  readAssetFile,
  saveUploadedCreativeAsset,
  serializeAsset,
  wrapSvgLines,
} from '../src/services/assetService.js';
import {
  runProactiveTokenRefreshJob,
  sanitizeSocialAccount,
} from '../src/services/tokenVaultService.js';
import { getPlatformAdapter, listSupportedAdapters } from '../src/services/platformAdapters.js';
import { enqueuePublishJob, processPublishQueue } from '../src/services/publisherService.js';
import {
  evaluateBrandAutonomyLadder,
  generateDailyDigest,
} from '../src/services/autonomyService.js';
import { classifyEscalationNeed } from '../src/services/engagementAutomationService.js';
import {
  executeProactiveProposal,
  runProactiveSensingForBrand,
} from '../src/services/proactiveService.js';
import { deterministicRubricScore } from '../src/services/learningService.js';
import { validateFileSignature, signAssetUrl, verifyAssetSignature } from '../src/utils/crypto.js';
import { createNotification } from '../src/services/auditService.js';

let server;
let baseUrl;
const createdTenantIds = [];

before(async () => {
  process.env.LLM_OFFLINE_MODE = 'true';
  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
});

after(async () => {
  for (const tid of createdTenantIds) {
    await prisma.tenant.delete({ where: { id: tid } }).catch(() => { });
  }
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function api(path, { method = 'GET', token = null, body = null, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('1. Tenant & Brand isolation, conflict detection, and research permission enforcement', async () => {
  const uniq = Date.now();
  const regA = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Tenant A Owner',
      email: `tenanta_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Tenant A ${uniq}`,
      businessName: 'Biz A',
      brandName: 'Brand A1',
    },
  });
  assert.equal(regA.status, 201);
  createdTenantIds.push(regA.data.tenant.id);

  const regB = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Tenant B Owner',
      email: `tenantb_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Tenant B ${uniq}`,
      businessName: 'Biz B',
      brandName: 'Brand B1',
    },
  });
  assert.equal(regB.status, 201);
  createdTenantIds.push(regB.data.tenant.id);

  const tokenA = regA.data.token;
  const tokenB = regB.data.token;
  const bizA = regA.data.defaultBusinessId;
  const brandA1 = regA.data.defaultBrandId;
  const brandB1 = regB.data.defaultBrandId;

  // Cross-tenant isolation check: Tenant B cannot read Tenant A brand
  const crossRead = await api(`/brands/${brandA1}`, { token: tokenB });
  assert.equal(crossRead.status, 404);

  // Create Brand A2 under Tenant A
  const createA2 = await api(`/businesses/${bizA}/brands`, {
    method: 'POST',
    token: tokenA,
    body: { name: 'Brand A2', shareBusinessFacts: false },
  });
  assert.equal(createA2.status, 201);
  const brandA2 = createA2.data.brand.id;

  // Add secret confirmed fact to Brand A1
  const factRes = await upsertBrainFact({
    tenantId: regA.data.tenant.id,
    businessId: bizA,
    brandId: brandA1,
    scopeType: 'BRAND',
    category: 'CLAIM',
    key: 'secret_launch_date',
    title: 'Secret Launch Date',
    value: 'November 15 exclusive rollout',
    provenance: 'USER_CONFIRMED',
  });
  assert.equal(factRes.conflictDetected, false);

  // Brand A2 Brain MUST NOT contain Brand A1 fact
  const ctxA2 = await getBrandContextPackage({
    tenantId: regA.data.tenant.id,
    businessId: bizA,
    brandId: brandA2,
  });
  assert.equal(ctxA2.allFacts.some((f) => f.key === 'secret_launch_date'), false);

  // Conflict preservation: proposing a different value for confirmed fact flags conflict without overwriting
  const conflictRes = await upsertBrainFact({
    tenantId: regA.data.tenant.id,
    businessId: bizA,
    brandId: brandA1,
    scopeType: 'BRAND',
    category: 'CLAIM',
    key: 'secret_launch_date',
    title: 'Secret Launch Date',
    value: 'December 1 rollout',
    provenance: 'AI_INFERRED',
  });
  assert.equal(conflictRes.conflictDetected, true);
  assert.equal(conflictRes.fact.value, 'November 15 exclusive rollout');
  assert.equal(conflictRes.fact.hasConflict, true);

  const resolved = await resolveFactConflict({
    tenantId: regA.data.tenant.id,
    factId: conflictRes.fact.id,
    resolution: 'ACCEPT_NEW',
    userId: regA.data.user.id,
  });
  assert.equal(resolved.value, 'December 1 rollout');
  assert.equal(resolved.hasConflict, false);
  assert.equal(resolved.version, 2);

  // Research permission enforcement: disable competitorResearch and verify block
  const permPatch = await api(`/brands/${brandA1}/research-permissions`, {
    method: 'PATCH',
    token: tokenA,
    body: { competitorResearch: false },
  });
  assert.equal(permPatch.status, 200);
  assert.equal(permPatch.data.permissions.competitorResearch, false);

  const blockedJob = await api(`/brands/${brandA1}/research-jobs`, {
    method: 'POST',
    token: tokenA,
    body: { category: 'COMPETITOR', question: 'Who are our top competitors?' },
  });
  assert.equal(blockedJob.status, 200);
  assert.equal(blockedJob.data.allowed, false);
  assert.equal(blockedJob.data.job.status, 'BLOCKED_PERMISSION');

  // Verify brandB1 in Tenant B also cannot access Tenant A's brain
  const crossBrain = await api(`/brands/${brandA1}/brain`, { token: tokenB });
  assert.equal(crossBrain.status, 404);
  assert.ok(brandB1);
});

test('2. Content versioning, approval binding, and edit-invalidates-approval rule', async () => {
  const uniq = Date.now() + 1;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Approval Tester',
      email: `approver_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Approval Co ${uniq}`,
    },
  });
  createdTenantIds.push(reg.data.tenant.id);
  const token = reg.data.token;
  const brandId = reg.data.defaultBrandId;

  // Create and submit content v1 with generated visual card
  const created = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      generateVisualCard: true,
      topic: 'Q3 Product Release',
      objective: 'Drive signups',
      platforms: ['LINKEDIN', 'X'],
      coreCopy: 'Launching our Q3 update today!',
      cta: 'Try Q3 update',
      submitForApproval: true,
    },
  });
  assert.equal(created.status, 201);
  const contentId = created.data.contentItem.id;
  assert.equal(created.data.contentItem.currentVersion, 1);
  assert.equal(created.data.contentItem.status, 'IN_REVIEW');
  assert.equal(created.data.contentItem.assets.length, 1);

  // Verify signed asset URL downloads over HTTP without Bearer token
  const origin = baseUrl.replace('/api/v1', '');
  const assetHttp = await fetch(`${origin}${created.data.contentItem.assets[0].signedUrl}`);
  assert.equal(assetHttp.status, 200);

  // Find pending approval
  const approvalsRes = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  assert.equal(approvalsRes.status, 200);
  const approval = approvalsRes.data.approvals.find((a) => a.objectId === contentId);
  assert.ok(approval);

  // Approve v1 -> becomes READY
  const decideRes = await api(`/approvals/${approval.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Looks clean' },
  });
  assert.equal(decideRes.status, 200);
  assert.equal(decideRes.data.approval.status, 'APPROVED');

  const afterApprove = await api(`/content/${contentId}`, { token });
  assert.equal(afterApprove.data.contentItem.status, 'READY');
  assert.equal(afterApprove.data.contentItem.currentVersion, 1);

  // Edit READY content -> MUST create v2 DRAFT (not READY/APPROVED!)
  const edited = await api(`/content/${contentId}`, {
    method: 'PATCH',
    token,
    body: { coreCopy: 'Updated Q3 messaging v2' },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.contentItem.currentVersion, 2);
  assert.equal(edited.data.contentItem.status, 'DRAFT');
  assert.equal(edited.data.contentItem.versions.length, 2);
});

test('3. Ad simulation deterministic math, file signature checks, and signed asset URLs', () => {
  const sim = calculateChannelScenario({
    budget: 1000,
    cpm: 10,
    ctr: 0.02,
    cvr: 0.05,
    avgFrequency: 2,
  });
  // (1000 / 10) * 1000 = 100,000 impressions
  assert.equal(sim.impressions, 100000);
  // 100,000 * 0.02 = 2,000 clicks
  assert.equal(sim.clicks, 2000);
  // 2,000 * 0.05 = 100 leads
  assert.equal(sim.leads, 100);
  // 1000 / 2000 = 0.5 CPC
  assert.equal(sim.cpc, 0.5);
  // 1000 / 100 = 10 CPL
  assert.equal(sim.cpl, 10);
  // 100,000 / 2 = 50,000 reach
  assert.equal(sim.estimatedReach, 50000);

  // Fake PNG (actually PE executable header MZ) MUST fail magic-byte signature validation
  const fakePng = Buffer.from('4d5a900003000000', 'hex');
  const badCheck = validateFileSignature(fakePng, 'image/png', 'evil.png');
  assert.equal(badCheck.valid, false);

  // Real PNG header MUST pass
  const realPng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const goodCheck = validateFileSignature(realPng, 'image/png', 'banner.png');
  assert.equal(goodCheck.valid, true);

  // Signed asset URL verification
  const signedPath = signAssetUrl('asset-123', 'tenant-456', 60);
  const urlObj = new URL(`http://localhost${signedPath}`);
  assert.equal(
    verifyAssetSignature(
      'asset-123',
      urlObj.searchParams.get('tenant'),
      urlObj.searchParams.get('expires'),
      urlObj.searchParams.get('sig')
    ),
    true
  );
  // Tampered tenant fails verification
  assert.equal(
    verifyAssetSignature(
      'asset-123',
      'other-tenant',
      urlObj.searchParams.get('expires'),
      urlObj.searchParams.get('sig')
    ),
    false
  );
});

test('4. Skill evaluation, approval activation, and version rollback', async () => {
  const uniq = Date.now() + 2;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Learning Tester',
      email: `learn_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Learning Co ${uniq}`,
    },
  });
  createdTenantIds.push(reg.data.tenant.id);
  const token = reg.data.token;
  const brandId = reg.data.defaultBrandId;

  const skillsRes = await api('/skills', { token });
  assert.equal(skillsRes.status, 200);
  const skill = skillsRes.data.skills.find((s) => s.code === 'social_post_generation');
  assert.ok(skill);
  const initialVer = skill.activeVersionNumber;

  // Submit feedback
  const fbRes = await api('/feedback', {
    method: 'POST',
    token,
    body: {
      brandId,
      skillCode: skill.code,
      skillVersion: initialVer,
      rating: 'CORRECTION',
      category: 'TONE',
      comment: 'Avoid buzzwords and always include concrete proof points.',
    },
  });
  assert.equal(fbRes.status, 201);

  // Generate improvement proposal
  const propRes = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: skill.id, brandId, scope: 'BRAND' },
  });
  assert.equal(propRes.status, 201);
  const proposalId = propRes.data.proposal.id;

  // Evaluate candidate against regression fixtures
  const evalRes = await api(`/learning/proposals/${proposalId}/evaluate`, {
    method: 'POST',
    token,
  });
  assert.equal(evalRes.status, 200);
  assert.equal(evalRes.data.proposal.status, 'READY_FOR_APPROVAL');

  // Approve & activate new version (forked as BRAND scope; platform skill stays v1)
  const actRes = await api(`/learning/proposals/${proposalId}/approve`, {
    method: 'POST',
    token,
  });
  assert.equal(actRes.status, 200);
  const forkedSkillId = actRes.data.skill.id;
  assert.notEqual(forkedSkillId, skill.id);
  assert.equal(actRes.data.skill.scope, 'BRAND');
  assert.equal(actRes.data.skill.activeVersionNumber, propRes.data.proposal.candidateVersion);

  // Verify shared platform skill was NOT mutated
  const globalAfter = await prisma.skillDefinition.findUnique({ where: { id: skill.id } });
  assert.equal(globalAfter.activeVersionNumber, initialVer);

  // Rollback the forked brand skill to v1
  const rbRes = await api(`/learning/skills/${forkedSkillId}/rollback`, {
    method: 'POST',
    token,
    body: { targetVersion: initialVer },
  });
  assert.equal(rbRes.status, 200);
  assert.equal(rbRes.data.skill.activeVersionNumber, initialVer);
});

test('5. Agency Manager progressive discovery, workflow execution, and strategy approval', async () => {
  const uniq = Date.now() + 3;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Orchestrator Tester',
      email: `orch_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Orch Co ${uniq}`,
    },
  });
  createdTenantIds.push(reg.data.tenant.id);
  const token = reg.data.token;
  const brandId = reg.data.defaultBrandId;

  // Create conversation
  const convRes = await api(`/conversations?brandId=${brandId}`, { token });
  assert.equal(convRes.status, 200);
  const convId = convRes.data.conversations[0].id;

  // Vague request triggers progressive discovery question
  const vagueRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Build strategy' },
  });
  assert.equal(vagueRes.status, 201);
  assert.equal(vagueRes.data.assistantMessage.structuredPayload.type, 'CLARIFICATION_CARD');
  assert.equal(vagueRes.data.workflow, null);

  // Satisfy A2 minimum onboarding readiness alongside clarification response
  const onboardRes = await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'B2B enterprise workflow automation platform for mid-market operations teams',
      targetAudience: ['B2B operations leaders', 'VP of Operations'],
      marketingGoal: 'Generate qualified B2B pipeline leads',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN'],
    },
  });
  assert.equal(onboardRes.status, 200);

  // Answer clarification -> launches durable workflow
  const followRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Generate qualified B2B leads on LinkedIn' },
  });
  assert.equal(followRes.status, 201);
  assert.ok(followRes.data.workflow);
  const wfId = followRes.data.workflow.id;

  // Poll workflow until WAITING_FOR_USER (strategy approval pending) or COMPLETED
  let wfStatus = '';
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const actRes = await api(`/activities/${wfId}`, { token });
    wfStatus = actRes.data.activity.status;
    if (['WAITING_FOR_USER', 'COMPLETED', 'FAILED'].includes(wfStatus)) break;
  }
  assert.equal(wfStatus, 'WAITING_FOR_USER');

  // Verify strategy was created IN_REVIEW and approve it -> becomes ACTIVE
  const stratRes = await api(`/brands/${brandId}/strategies`, { token });
  assert.equal(stratRes.status, 200);
  assert.equal(stratRes.data.strategies.length, 1);
  assert.equal(stratRes.data.strategies[0].status, 'IN_REVIEW');

  const appRes = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  const stratApproval = appRes.data.approvals.find((a) => a.objectType === 'STRATEGY');
  assert.ok(stratApproval);

  const decide = await api(`/approvals/${stratApproval.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approved strategy v1', activateStrategy: true },
  });
  assert.equal(decide.status, 200);

  const afterStrat = await api(`/brands/${brandId}/strategies`, { token });
  assert.equal(afterStrat.data.strategies[0].status, 'ACTIVE');
});

test('6. Security: cross-tenant businessId FK injection blocked & BrandMembership enforced on direct IDs', async () => {
  const uniq = Date.now() + 4;
  const regA = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Owner A',
      email: `secA_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Sec Co A ${uniq}`,
    },
  });
  const regB = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Owner B',
      email: `secB_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Sec Co B ${uniq}`,
    },
  });
  createdTenantIds.push(regA.data.tenant.id, regB.data.tenant.id);

  // Tenant B MUST NOT write a Business-scope fact into Tenant A's businessId
  const injectFact = await api('/brain/facts', {
    method: 'POST',
    token: regB.data.token,
    body: {
      businessId: regA.data.defaultBusinessId,
      scopeType: 'BUSINESS',
      category: 'CLAIM',
      key: 'injected_claim',
      title: 'Injected Claim',
      value: 'Cross-tenant write attempt',
    },
  });
  assert.equal(injectFact.status, 404);

  // Tenant A creates second brand (Brand A2) and invites operator restricted ONLY to Brand A2
  const brandA2Res = await api(`/businesses/${regA.data.defaultBusinessId}/brands`, {
    method: 'POST',
    token: regA.data.token,
    body: { name: 'Brand A2 Secret' },
  });
  const brandA2 = brandA2Res.data.brand.id;

  const contentA1 = await api(`/brands/${regA.data.defaultBrandId}/content`, {
    method: 'POST',
    token: regA.data.token,
    body: {
      generateWithAi: false,
      topic: 'Brand A1 Confidential Post',
      platforms: ['LINKEDIN'],
      coreCopy: 'Only Brand A1 members should see this',
    },
  });
  const contentA1Id = contentA1.data.contentItem.id;

  // Invite operator
  const inviteRes = await api('/team/members', {
    method: 'POST',
    token: regA.data.token,
    body: {
      name: 'Op User',
      email: `op_${uniq}@test.local`,
      password: 'Password123!',
      role: 'OPERATOR',
    },
  });
  assert.equal(inviteRes.status, 201);
  const opUserId = inviteRes.data.member.userId;

  // Assign ONLY Owner to Brand A1 -> Brand A1 becomes restricted, excluding Op User!
  const assignOwner = await api(`/brands/${regA.data.defaultBrandId}/members`, {
    method: 'POST',
    token: regA.data.token,
    body: { userId: regA.data.user.id, role: 'OWNER' },
  });
  assert.equal(assignOwner.status, 201);

  // Assign Op User to Brand A2
  await api(`/brands/${brandA2}/members`, {
    method: 'POST',
    token: regA.data.token,
    body: { userId: opUserId, role: 'OPERATOR' },
  });

  const opLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: `op_${uniq}@test.local`, password: 'Password123!' },
  });
  const opToken = opLogin.data.token;

  // Op User can read Brand A2, MUST receive 403 on Brand A1 direct content ID!
  const allowedRead = await api(`/brands/${brandA2}`, { token: opToken });
  assert.equal(allowedRead.status, 200);
  const forbiddenDirect = await api(`/content/${contentA1Id}`, { token: opToken });
  assert.equal(forbiddenDirect.status, 403);
});

test('7. Two-step signed asset upload, variant persistence, OpenAPI spec & retention purge', async () => {
  const uniq = Date.now() + 5;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Upload Tester',
      email: `upload_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Upload Co ${uniq}`,
    },
  });
  createdTenantIds.push(reg.data.tenant.id);
  const token = reg.data.token;
  const brandId = reg.data.defaultBrandId;
  const origin = baseUrl.replace('/api/v1', '');

  // OpenAPI document exposed
  const openapiRes = await fetch(`${baseUrl}/openapi.json`);
  assert.equal(openapiRes.status, 200);
  const openapiJson = await openapiRes.json();
  assert.equal(openapiJson.openapi, '3.0.3');

  // Step 1: Request signed upload session
  const sessionRes = await api('/assets/upload-url', {
    method: 'POST',
    token,
    body: { brandId, filename: 'hero-banner.png', mimeType: 'image/png', sizeBytes: 32 },
  });
  assert.equal(sessionRes.status, 201);
  assert.ok(sessionRes.data.uploadUrl);
  assert.ok(sessionRes.data.uploadToken);

  // Step 2: Upload real PNG magic bytes to signed stage URL (minimum valid PNG signature + IHDR chunk)
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d494844520000001000000010080200000090916836',
    'hex'
  );
  const stageRes = await fetch(`${origin}${sessionRes.data.uploadUrl}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: pngBytes,
  });
  assert.equal(stageRes.status, 200);

  // Step 3: Complete staged upload
  const completeRes = await api('/assets/complete-upload', {
    method: 'POST',
    token,
    body: {
      uploadId: sessionRes.data.uploadId,
      brandId,
      filename: 'hero-banner.png',
      mimeType: 'image/png',
      uploadToken: sessionRes.data.uploadToken,
      runAiAnalysis: true,
    },
  });
  assert.equal(completeRes.status, 201);
  assert.ok(completeRes.data.asset.id);
  const variants = await prisma.assetVariant.findMany({ where: { assetId: completeRes.data.asset.id } });
  assert.ok(variants.length >= 1);

  // Conversation rename/archive & retention policy purge
  const convRes = await api(`/conversations?brandId=${brandId}`, { token });
  const convId = convRes.data.conversations[0].id;
  const patchConv = await api(`/conversations/${convId}`, {
    method: 'PATCH',
    token,
    body: { title: 'Archived Thread', status: 'ARCHIVED' },
  });
  assert.equal(patchConv.status, 200);
  assert.equal(patchConv.data.conversation.status, 'ARCHIVED');
});

test('8. Workflow durability recovery, DAG dependency gating, ContentPlan & Performance routing', async () => {
  const uniq = Date.now() + 6;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Workflow Tester',
      email: `wf_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Workflow Co ${uniq}`,
    },
  });
  createdTenantIds.push(reg.data.tenant.id);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;

  // Test ContentPlan route & Agent routing via Agency Manager chat
  const convRes = await api(`/conversations?brandId=${brandId}`, { token });
  const convId = convRes.data.conversations[0].id;

  const planMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Build a 2-week content calendar plan for LinkedIn and Instagram' },
  });
  assert.equal(planMsg.status, 201);
  assert.equal(planMsg.data.assistantMessage.intent, 'CONTENT_PLAN');
  assert.ok(planMsg.data.workflow);

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const check = await api(`/activities/${planMsg.data.workflow.id}`, { token });
    if (['WAITING_FOR_USER', 'COMPLETED', 'FAILED'].includes(check.data.activity.status)) break;
  }

  const plansRes = await api(`/brands/${brandId}/content-plans`, { token });
  assert.equal(plansRes.status, 200);
  assert.ok(plansRes.data.contentPlans.length >= 1);

  // Import performance metric and route PERFORMANCE_ANALYSIS through Agency Manager
  await api('/performance/imports', {
    method: 'POST',
    token,
    body: {
      brandId,
      sourceType: 'MANUAL',
      periodStart: '2026-01-01',
      periodEnd: '2026-01-31',
      rows: [{ platform: 'LINKEDIN', label: 'Hero Post', impressions: 5000, clicks: 150, leads: 8, spend: 100 }],
    },
  });

  const perfMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Analyze our marketing performance metrics and suggest optimizations' },
  });
  assert.equal(perfMsg.status, 201);
  assert.equal(perfMsg.data.assistantMessage.intent, 'PERFORMANCE_ANALYSIS');
  assert.ok(perfMsg.data.workflow);

  // Also test publishing_assistant & engagement_agent task execution directly
  await prisma.socialInteraction.create({
    data: {
      tenantId,
      businessId,
      brandId,
      platform: 'LINKEDIN',
      authorName: 'Alex Buyer',
      messageText: 'Does this support multi-brand workspaces?',
      status: 'NEW',
    },
  });
  const engOut = await executeSpecialistTask({
    task: { id: 'task-eng', assignedCapability: 'engagement_agent', objective: 'Draft pending replies', contextPackage: {} },
    workflow: { id: 'wf-tmp', tenantId, businessId, brandId, createdById: reg.data.user.id },
  });
  assert.equal(engOut.deliverable_type, 'ENGAGEMENT_DRAFTS');
  assert.equal(engOut.deliverable.processedCount, 1);

  const pubOut = await executeSpecialistTask({
    task: { id: 'task-pub', assignedCapability: 'publishing_assistant', objective: 'Verify publish readiness', contextPackage: {} },
    workflow: { id: 'wf-tmp', tenantId, businessId, brandId, createdById: reg.data.user.id },
  });
  assert.equal(pubOut.deliverable_type, 'PUBLISHING_READINESS_REPORT');

  // Test stalled RUNNING workflow recovery
  const stalledWf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Recovered Ad Sim Workflow',
      objective: 'Run ad simulation',
      intent: 'AD_SIMULATION',
      status: 'RUNNING',
      updatedAt: new Date(Date.now() - 240_000),
      createdById: reg.data.user.id,
      tasks: {
        create: {
          tenantId,
          stepOrder: 1,
          weight: 100,
          assignedCapability: 'advertising_analyst',
          objective: 'Estimate $1200 budget',
          contextPackage: { budget: 1200, durationDays: 30, channel: 'META_ADS' },
          expectedOutputSchema: 'OutputEnvelopeV1',
          status: 'RUNNING',
        },
      },
    },
  });

  const rec = await recoverStalledWorkflows();
  assert.ok(rec.recovered >= 1);
  await runWorkflow(stalledWf.id);
  const recoveredCheck = await prisma.workflow.findUnique({ where: { id: stalledWf.id } });
  assert.equal(recoveredCheck.status, 'COMPLETED');

  // Test brand-specific skill resolution isolation
  const resolvedBrand = await resolveActiveSkillInstructions({
    code: 'social_post_generation',
    tenantId,
    businessId,
    brandId,
  });
  assert.ok(resolvedBrand?.instructions);
});

async function ensureWorkflowFinished(workflowId) {
  await runWorkflow(workflowId).catch(() => { });
  for (let i = 0; i < 40; i++) {
    const wf = await prisma.workflow.findUnique({ where: { id: workflowId }, select: { status: true } });
    if (!wf || ['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'CANCELLED'].includes(wf.status)) {
      return wf;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return prisma.workflow.findUnique({ where: { id: workflowId }, select: { status: true } });
}

test('13. S1-S9 regressions: concurrent workflow claim idempotency, variant auto-sync, SVG recovery, empty-metrics guidance, publish intent routing, and deletes', async () => {
  const uniq = Date.now() + 99;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Regression Owner',
      email: `reg_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Reg Tenant ${uniq}`,
      businessName: 'Reg Biz',
      brandName: 'Reg Brand 1',
    },
  });
  assert.equal(reg.status, 201);
  createdTenantIds.push(reg.data.tenant.id);

  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;

  // Create a second brand so brand delete endpoint works cleanly without deleting the last brand
  const b2Res = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Reg Brand 2' },
  });
  assert.equal(b2Res.status, 201);
  const deletableBrandId = b2Res.data.brand.id;

  // S1: Concurrent runWorkflow calls claim READY once without duplicating workflow outputs
  const raceWf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'S1 Race Test Workflow',
      objective: 'Draft single product announcement post',
      intent: 'POST_GENERATION',
      status: 'READY',
      createdById: userId,
      tasks: {
        create: {
          tenantId,
          stepOrder: 1,
          weight: 100,
          assignedCapability: 'content_creator',
          objective: 'Create one announcement post',
          contextPackage: {
            topic: 'S1 Concurrent Claim Post',
            objective: 'Single creation guarantee',
            platforms: ['LINKEDIN'],
          },
          expectedOutputSchema: 'OutputEnvelopeV1',
          status: 'PENDING',
        },
      },
    },
  });
  await Promise.all([runWorkflow(raceWf.id), runWorkflow(raceWf.id)]);
  const matchingContent = await prisma.contentItem.findMany({
    where: { tenantId, brandId, sourceWorkflowId: raceWf.id },
  });
  assert.equal(matchingContent.length, 1);

  // S3 & S8: Editing coreCopy updates platformVariants when syncVariantsFromCore=true & auto-withdraws older pending approvals
  const cItem = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'S3 Variant Sync Item',
    objective: 'Launch clarity',
    platforms: ['LINKEDIN', 'INSTAGRAM'],
    userId,
    versionPayload: {
      coreCopy: 'Original v1 launch copy headline.',
      cta: 'Old CTA',
      hashtags: ['#launch'],
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Original v1 launch copy headline.', cta: 'Old CTA', hashtags: ['#launch'] },
        { platform: 'INSTAGRAM', copy: 'Original v1 launch copy headline.', cta: 'Old CTA', hashtags: ['#launch'] },
      ],
    },
  });
  const sub1 = await submitContentForApproval({ tenantId, contentId: cItem.id, userId });
  assert.equal(sub1.approval.status, 'PENDING');

  // Force approved -> edit to v2 -> verify platformVariants synced and submit v2 -> verify older pending approval withdrawn
  await prisma.contentItem.update({ where: { id: cItem.id }, data: { status: 'APPROVED' } });
  await prisma.approval.update({ where: { id: sub1.approval.id }, data: { status: 'PENDING' } });
  const updatedV2 = await updateContentRecord({
    tenantId,
    contentId: cItem.id,
    userId,
    expectedVersion: 1,
    versionPayload: {
      coreCopy: 'Updated S3 Launch Copy Dec6.',
      cta: 'Updated S3 CTA',
      syncVariantsFromCore: true,
    },
  });
  assert.equal(updatedV2.currentVersion, 2);
  const v2Obj = updatedV2.versions.find((v) => v.version === 2);
  assert.ok(v2Obj.platformVariants.every((pv) => pv.copy.includes('Updated S3 Launch Copy Dec6.')));

  const sub2 = await submitContentForApproval({ tenantId, contentId: cItem.id, userId });
  assert.equal(sub2.approval.objectVersion, 2);
  const oldApprovalAfter = await prisma.approval.findUnique({ where: { id: sub1.approval.id } });
  assert.equal(oldApprovalAfter.status, 'WITHDRAWN');

  // S4: Publish prompt routes to PUBLISH_PREP (publishing_assistant), never creating duplicate content batches
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Publish Routing Thread' },
  });
  assert.equal(convRes.status, 201);
  const msgResult = await handleAgencyConversationMessage({
    tenantId,
    conversationId: convRes.data.conversation.id,
    userId,
    messageText: 'Publish the approved TEST content now',
    skipClarification: true,
  });
  assert.equal(msgResult.workflow.intent, 'PUBLISH_PREP');
  assert.equal(msgResult.workflow.tasks[0].assignedCapability, 'publishing_assistant');
  await ensureWorkflowFinished(msgResult.workflow.id);

  // S5: Performance Analyst guides user cleanly when metrics count is 0
  const emptyPerf = await executeSpecialistTask({
    task: {
      id: 'perf-empty-test',
      assignedCapability: 'performance_analyst',
      objective: 'What is our latest CTR?',
      contextPackage: {},
    },
    workflow: { id: 'wf-empty-perf', tenantId, businessId, brandId, createdById: userId },
  });
  assert.equal(emptyPerf.deliverable_type, 'PERFORMANCE_INSIGHT');
  assert.equal(emptyPerf.deliverable.metricsCount, 0);

  // S7: Ephemeral SVG loss recovery on readAssetFile
  const svgAsset = await generateBrandVisualCardAsset({
    tenantId,
    businessId,
    brandId,
    contentItemId: cItem.id,
    headline: 'S7 SVG Persistence Check',
    subtext: 'Reconstructed cleanly if disk resets',
    userId,
  });
  await fs.unlink(path.join(env.storageDir, svgAsset.storageKey)).catch(() => { });
  const recoveredSvg = await readAssetFile({ assetId: svgAsset.id, tenantId });
  assert.ok(recoveredSvg.buffer.toString('utf8').includes('<svg'));

  // S9: 2-week content plan spans both Week 1 and Week 2 with requested cadencePerWeek * horizonWeeks slots
  const plan = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    objective: 'Build multi-week B2B authority plan',
    platforms: ['LINKEDIN', 'INSTAGRAM'],
    cadencePerWeek: 3,
    horizonWeeks: 2,
    userId,
  });
  assert.ok(Array.isArray(plan.calendarItems));
  assert.ok(plan.calendarItems.length >= 6);
  assert.ok(plan.calendarItems.some((s) => String(s.dayLabel).startsWith('Week 2')));

  // S6: DELETE endpoints remove plan, asset, content, pending approval withdrawal, and non-last brand cleanly
  const delSub2 = await api(`/approvals/${sub2.approval.id}`, { method: 'DELETE', token });
  assert.equal(delSub2.status, 200);
  const delPlan = await api(`/content-plans/${plan.id}`, { method: 'DELETE', token });
  assert.equal(delPlan.status, 200);
  const delAsset = await api(`/assets/${svgAsset.id}`, { method: 'DELETE', token });
  assert.equal(delAsset.status, 200);
  const delContent = await api(`/content/${cItem.id}`, { method: 'DELETE', token });
  assert.equal(delContent.status, 200);
  const delBrand = await api(`/brands/${deletableBrandId}`, { method: 'DELETE', token });
  assert.equal(delBrand.status, 200);
});

test('14. R1-R13 regressions: OWNER access during brand restriction, OAuth URL cleanup, chat attachment grounding, multi-channel $2500 parsing, skill dedupe & proposal delete, distinct plans, and metric insight invalidation', async () => {
  const uniq = Date.now() + 199;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run2 Owner',
      email: `run2_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run2 Tenant ${uniq}`,
      businessName: 'Run2 Biz',
      brandName: 'Run2 Main Brand',
    },
  });
  assert.equal(reg.status, 201);
  createdTenantIds.push(reg.data.tenant.id);

  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brand1Id = reg.data.defaultBrandId;
  const userId = reg.data.user.id;

  // Create Brand 2 and assign ONLY an Operator member — OWNER must remain unblocked and able to delete Brand 2 (R1)
  const b2Res = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Run2 Restricted Brand' },
  });
  assert.equal(b2Res.status, 201);
  const brand2Id = b2Res.data.brand.id;

  const invRes = await api('/team/members', {
    method: 'POST',
    token,
    body: {
      name: 'Run2 Operator',
      email: `run2_op_${uniq}@test.local`,
      password: 'Password123!',
      role: 'OPERATOR',
    },
  });
  assert.equal(invRes.status, 201);
  const opUserId = invRes.data.member.userId;
  const opMembershipId = invRes.data.member.id;

  const assignOp = await api(`/brands/${brand2Id}/members`, {
    method: 'POST',
    token,
    body: { userId: opUserId, role: 'OPERATOR' },
  });
  assert.equal(assignOp.status, 201);

  const ownerReadsRestricted = await api(`/brands/${brand2Id}`, { token });
  assert.equal(ownerReadsRestricted.status, 200);

  // R2: OAuth redirect_uri sanitization strips accidental leading '='
  const prevLiId = env.linkedin.clientId;
  const prevLiRedirect = env.linkedin.redirectUri;
  env.linkedin.clientId = 'test-li-client';
  env.linkedin.redirectUri = '=https://smai-seven.vercel.app/accounts/callback';
  const oauthRes = await api(`/brands/${brand1Id}/oauth-url?platform=LINKEDIN`, { token });
  env.linkedin.clientId = prevLiId;
  env.linkedin.redirectUri = prevLiRedirect;
  assert.equal(oauthRes.status, 200);
  assert.ok(!oauthRes.data.authUrl.includes('%3Dhttps'));
  assert.ok(!oauthRes.data.authUrl.includes('r_liteprofile'));
  assert.ok(oauthRes.data.authUrl.includes('openid'));

  // R7: Multi-channel comma budget parsing ("$2,500 ... across Meta, Google, and LinkedIn Ads")
  const simConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId: brand1Id, title: 'R7 Sim Routing' },
  });
  assert.equal(simConvRes.status, 201);
  const simMsgRes = await handleAgencyConversationMessage({
    tenantId,
    conversationId: simConvRes.data.conversation.id,
    userId,
    messageText: 'Simulate a $2,500 ad budget over 30 days across Meta, Google, and LinkedIn Ads',
    skipClarification: true,
  });
  assert.equal(simMsgRes.workflow.intent, 'AD_SIMULATION');
  await ensureWorkflowFinished(simMsgRes.workflow.id);
  const simsAfter = await api(`/ad-simulations?brandId=${brand1Id}`, { token });
  assert.equal(simsAfter.status, 200);
  assert.equal(simsAfter.data.simulations[0].channel, 'MULTI_CHANNEL');
  assert.equal(simsAfter.data.simulations[0].totalBudget, 2500);
  assert.equal(simsAfter.data.simulations[0].durationDays, 30);

  // R4: Uploaded chat text attachment exact wording flows into content_creator output
  const doc = await prisma.knowledgeDocument.create({
    data: {
      tenantId,
      businessId,
      brandId: brand1Id,
      title: 'TEST-upload-R4.txt',
      originalFilename: 'TEST-upload-R4.txt',
      sourceType: 'FILE_UPLOAD',
      mimeType: 'text/plain',
      extractedText: 'Key Message: Refill, reuse, repeat — test-only bottles for everyday use.',
      extractionStatus: 'EXTRACTED',
      proposedFacts: [
        { scopeType: 'BRAND', category: 'CLAIM', title: 'Key Message', value: 'Refill, reuse, repeat — test-only bottles for everyday use.' },
      ],
      uploadedById: userId,
    },
  });
  const docMsgRes = await handleAgencyConversationMessage({
    tenantId,
    conversationId: simConvRes.data.conversation.id,
    userId,
    messageText: 'Draft a LinkedIn post using the exact key message from the attached file.',
    attachmentIds: [doc.id],
    skipClarification: true,
  });
  await ensureWorkflowFinished(docMsgRes.workflow.id);
  const createdDocContent = await prisma.contentItem.findFirst({
    where: { tenantId, brandId: brand1Id, sourceWorkflowId: docMsgRes.workflow.id },
    include: { versions: true },
  });
  assert.ok(createdDocContent);
  assert.ok(createdDocContent.versions[0].coreCopy.includes('Refill, reuse, repeat'));

  // R6: Two plans with different objectives have distinct titles & 1-week plan respects 1-week slot count
  const plan1 = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId: brand1Id,
    objective: 'Build launch awareness for refillable steel bottles',
    platforms: ['LINKEDIN', 'INSTAGRAM'],
    cadencePerWeek: 3,
    horizonWeeks: 2,
    userId,
  });
  const plan2 = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId: brand1Id,
    objective: '1-week test series on reusable bottle care and cleaning',
    platforms: ['LINKEDIN', 'INSTAGRAM'],
    cadencePerWeek: 2,
    userId,
  });
  assert.notEqual(plan1.title, plan2.title);
  assert.equal(plan2.calendarItems.length, 2);

  // R5 & R8 & R13: Skills list deduplicates forks, fixtureResults include baselineScore & candidateScore, and proposals/members can be deleted
  const skillsBefore = await api(`/skills?brandId=${brand1Id}`, { token });
  assert.equal(skillsBefore.status, 200);
  const adSkill = skillsBefore.data.skills.find((s) => s.code === 'advertising_scenario_estimation');
  assert.ok(adSkill);

  const propCreate = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: adSkill.id, brandId: brand1Id, scope: 'BRAND' },
  });
  assert.equal(propCreate.status, 201);
  const proposalId = propCreate.data.proposal.id;

  const evalRes = await api(`/learning/proposals/${proposalId}/evaluate`, {
    method: 'POST',
    token,
  });
  assert.equal(evalRes.status, 200);
  const firstFixture = evalRes.data.proposal.evaluationRuns[0].fixtureResults[0];
  assert.equal(typeof firstFixture.baselineScore, 'number');
  assert.equal(typeof firstFixture.candidateScore, 'number');

  const skillsAfter = await api(`/skills?brandId=${brand1Id}`, { token });
  const adMatches = skillsAfter.data.skills.filter((s) => s.code === 'advertising_scenario_estimation');
  assert.equal(adMatches.length, 1);

  const delProp = await api(`/learning/proposals/${proposalId}`, { method: 'DELETE', token });
  assert.equal(delProp.status, 200);

  // R11: Deleting performance metric invalidates stale PerformanceInsight snapshot
  const impRes = await api('/performance/imports', {
    method: 'POST',
    token,
    body: {
      brandId: brand1Id,
      sourceType: 'MANUAL',
      periodStart: '2026-02-01',
      periodEnd: '2026-02-28',
      rows: [{ platform: 'LINKEDIN', label: 'R11 Row', impressions: 2000, clicks: 80, leads: 5, spend: 100 }],
    },
  });
  assert.equal(impRes.status, 201);
  const insRes = await api(`/brands/${brand1Id}/performance/insights`, { method: 'POST', token });
  assert.equal(insRes.status, 201);
  const delMetricRes = await api(`/performance/metrics/${impRes.data.metrics[0].id}`, { method: 'DELETE', token });
  assert.equal(delMetricRes.status, 200);
  const perfAfterDel = await api(`/brands/${brand1Id}/performance`, { token });
  assert.equal(perfAfterDel.data.insights.length, 0);

  // R12: Short single-paragraph reference text still extracts at least 1 candidate fact
  const shortFacts = await extractProposedFactsFromText({
    text: 'Example Domain This domain is for use in documentation examples without needing permission.',
    brandName: 'Run2 Main Brand',
    defaultScope: 'BRAND',
  });
  assert.ok(Array.isArray(shortFacts.facts) && shortFacts.facts.length >= 1);

  // Cleanup: Delete Brand 2 even while Operator is assigned, and remove Operator team member (R1 & R13)
  const delBrand2 = await api(`/brands/${brand2Id}`, { method: 'DELETE', token });
  assert.equal(delBrand2.status, 200);
  const delMember = await api(`/team/members/${opMembershipId}`, { method: 'DELETE', token });
  assert.equal(delMember.status, 200);
});

test('15. Run 3 QA regressions: publish routing (T2), verbatim Brain extraction (T3), mixed-case content plans (T4), archived threads (T5), business/proposal delete & rollback cleanup (T8), and notification sync (R5)', async () => {
  const uniq = Date.now() + 299;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run3 Owner',
      email: `run3_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run3 Tenant ${uniq}`,
      businessName: 'Run3 Primary Biz',
      brandName: 'Run3 Primary Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // T2: Publish intent takes precedence over "launch" keyword
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'T2/T5 Routing Thread' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;
  const pubMsg = await handleAgencyConversationMessage({
    tenantId,
    conversationId: convId,
    userId,
    messageText: 'Publish the approved TEST3 launch post v1 now',
    skipClarification: true,
  });
  assert.equal(pubMsg.workflow.intent, 'PUBLISH_PREP');
  await ensureWorkflowFinished(pubMsg.workflow.id);

  // T5: Archiving a thread removes it from active GET /conversations list
  const archRes = await api(`/conversations/${convId}`, {
    method: 'PATCH',
    token,
    body: { status: 'ARCHIVED' },
  });
  assert.equal(archRes.status, 200);
  const activeConvs = await api(`/conversations?brandId=${brandId}`, { token });
  assert.equal(activeConvs.status, 200);
  assert.equal(activeConvs.data.conversations.some((c) => c.id === convId), false);
  const archivedConvs = await api(`/conversations?brandId=${brandId}&status=ARCHIVED`, { token });
  assert.equal(archivedConvs.status, 200);
  assert.equal(archivedConvs.data.conversations.some((c) => c.id === convId), true);

  // T3: Verbatim deterministic extraction for structured Key: Value briefs with zero invented metadata
  const kvFacts = await extractProposedFactsFromText({
    text: [
      'Brand Name: EcoSip Bottles',
      'Tagline: Hydrate without single-use plastic',
      'Target Audience: Busy commuters and outdoor hikers',
      'Core Offer: Insulated steel bottles with 24h cold retention',
    ].join('\n'),
    brandName: 'EcoSip Bottles',
    defaultScope: 'BRAND',
  });
  assert.ok(Array.isArray(kvFacts.facts) && kvFacts.facts.length >= 3);
  assert.ok(kvFacts.facts.some((f) => f.value.includes('Hydrate without single-use plastic')));
  for (const invented of ['Document Type', 'Creation Date', 'Purpose', 'Document Summary']) {
    assert.equal(
      kvFacts.facts.some((f) => f.title === invented),
      false,
      `Should not invent "${invented}" fact`
    );
  }

  // T4: ContentPlanSchema normalizes mixed-case platforms, aliases, and cadence strings cleanly
  const normalizedPlan = ContentPlanSchema.parse({
    title: 'T4 Mixed Case Content Plan',
    cadencePerWeek: '2',
    pillars: [
      { pillar: 'Product Education', purpose: 'Teach bottle care & hygiene', formats: ['CAROUSEL'] },
      { pillar: 'How-To', purpose: 'Quick care walkthroughs', formats: ['SHORT_VIDEO_SCRIPT'] },
    ],
    calendarItems: [
      {
        dayLabel: 'Week 1 - Mon',
        platform: 'LinkedIn',
        contentType: 'Carousel',
        pillar: 'Product Education',
        topic: 'Daily care checklist for insulated steel bottles',
      },
      {
        dayLabel: 'Week 1 - Thu',
        platform: 'instagram',
        contentType: 'Video',
        pillar: 'How-To',
        topic: 'Deep-cleaning lid seals without harsh chemicals',
      },
    ],
    rationale: 'Balanced organic mix across buyer awareness and care retention.',
  });
  assert.equal(normalizedPlan.cadencePerWeek, 2);
  assert.equal(normalizedPlan.calendarItems[0].platform, 'LINKEDIN');
  assert.equal(normalizedPlan.calendarItems[0].contentType, 'CAROUSEL');
  assert.equal(normalizedPlan.calendarItems[1].platform, 'INSTAGRAM');
  assert.equal(normalizedPlan.calendarItems[1].contentType, 'SHORT_VIDEO_SCRIPT');

  // T8: Business DELETE works on secondary businesses, blocks last business, removes ACTIVATED proposals, and rollback withdraws pending skill approvals
  const biz2Res = await api('/businesses', {
    method: 'POST',
    token,
    body: { name: 'Run3 Temp Biz', industry: 'Consumer Goods', geography: 'Global' },
  });
  assert.equal(biz2Res.status, 201);
  const biz2Id = biz2Res.data.business.id;
  const brandInBiz2Res = await api(`/businesses/${biz2Id}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Run3 Temp Brand', preferredChannels: ['LINKEDIN'] },
  });
  assert.equal(brandInBiz2Res.status, 201);
  const delBiz2Res = await api(`/businesses/${biz2Id}`, { method: 'DELETE', token });
  assert.equal(delBiz2Res.status, 200);
  assert.equal(delBiz2Res.data.deleted, true);
  const delLastBizRes = await api(`/businesses/${businessId}`, { method: 'DELETE', token });
  assert.equal(delLastBizRes.status, 400);

  const skillsRes = await api(`/skills?brandId=${brandId}`, { token });
  assert.equal(skillsRes.status, 200);
  const targetSkill = skillsRes.data.skills.find((s) => s.code === 'social_post_generation') || skillsRes.data.skills[0];
  assert.ok(targetSkill);

  const prop1Res = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: targetSkill.id, brandId, scope: 'BRAND' },
  });
  assert.equal(prop1Res.status, 201);
  const prop1Id = prop1Res.data.proposal.id;
  const eval1Res = await api(`/learning/proposals/${prop1Id}/evaluate`, { method: 'POST', token });
  assert.equal(eval1Res.status, 200);
  const act1Res = await api(`/learning/proposals/${prop1Id}/approve`, { method: 'POST', token });
  assert.equal(act1Res.status, 200);
  const forkedSkillId = act1Res.data.skill.id;
  const activatedVersion = act1Res.data.skill.activeVersionNumber;
  assert.equal(activatedVersion, 2);

  // Deleting ACTIVATED proposal succeeds and keeps active v2 live
  const delActivatedPropRes = await api(`/learning/proposals/${prop1Id}`, { method: 'DELETE', token });
  assert.equal(delActivatedPropRes.status, 200);
  const skillsAfterPropDel = await api(`/skills?brandId=${brandId}`, { token });
  const updatedSkill = skillsAfterPropDel.data.skills.find((s) => s.id === forkedSkillId);
  assert.equal(updatedSkill.activeVersionNumber, activatedVersion);

  // Rolling back withdraws any PENDING SKILL_ACTIVATION approval tied to the skill
  const prop2Res = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: forkedSkillId, brandId, scope: 'BRAND' },
  });
  assert.equal(prop2Res.status, 201);
  const prop2Id = prop2Res.data.proposal.id;
  await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'SKILL_ACTIVATION',
      objectId: prop2Id,
      objectVersion: prop2Res.data.proposal.candidateVersion || 3,
      title: 'Pending skill v3 approval',
      summary: 'Should be withdrawn when skill rolls back to v1',
      status: 'PENDING',
    },
  });
  const rollbackRes = await api(`/learning/skills/${forkedSkillId}/rollback`, {
    method: 'POST',
    token,
    body: { targetVersion: 1 },
  });
  assert.equal(rollbackRes.status, 200);
  assert.equal(rollbackRes.data.skill.activeVersionNumber, 1);
  const remainingPendingSkillApprovals = await prisma.approval.count({
    where: { tenantId, objectType: 'SKILL_ACTIVATION', objectId: prop2Id, status: 'PENDING' },
  });
  assert.equal(remainingPendingSkillApprovals, 0);

  // R5: /me unread count syncs and cleans up orphaned, decided, and duplicate unread notifications
  await prisma.notification.createMany({
    data: [
      {
        tenantId,
        brandId: 'deleted-brand-orphan',
        type: 'DELIVERABLE_READY',
        title: 'Orphaned notice',
        message: 'Should be deleted on sync',
        isRead: false,
      },
      {
        tenantId,
        brandId,
        type: 'APPROVAL_REQUIRED',
        title: 'Approval needed: Already Decided',
        message: 'Stale approval alert',
        metadata: { approvalId: 'decided-or-missing-approval-id' },
        isRead: false,
      },
      {
        tenantId,
        brandId,
        type: 'WORKFLOW_COMPLETED',
        title: 'Workflow Complete',
        message: 'Duplicate pair 1',
        isRead: false,
      },
      {
        tenantId,
        brandId,
        type: 'WORKFLOW_COMPLETED',
        title: 'Workflow Complete',
        message: 'Duplicate pair 2',
        isRead: false,
      },
    ],
  });
  const meAfterSync = await api('/me', { token });
  assert.equal(meAfterSync.status, 200);
  const notifsAfterSync = await api('/notifications', { token });
  assert.equal(notifsAfterSync.status, 200);
  const liveUnreadCount = notifsAfterSync.data.notifications.filter((n) => !n.isRead).length;
  assert.equal(meAfterSync.data.counts.unreadNotifications, liveUnreadCount);
  assert.equal(
    notifsAfterSync.data.notifications.some((n) => n.brandId === 'deleted-brand-orphan'),
    false
  );
  const staleNotice = notifsAfterSync.data.notifications.find((n) => n.title === 'Approval needed: Already Decided');
  assert.equal(staleNotice, undefined);
  assert.equal(
    notifsAfterSync.data.notifications.filter((n) => n.title === 'Workflow Complete' && !n.isRead).length,
    1
  );
});

test('16. Run 4 QA regressions: per-brand approval counts (S8), asset/doc/notification dedupe (S1/R5), multimodal image vision (R4), varied skill scores (R8), and per-version strategy titles (T6/U2)', async () => {
  const uniq = Date.now() + 399;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run4 Owner',
      email: `run4_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run4 Tenant ${uniq}`,
      businessName: 'Run4 Primary Biz',
      brandName: 'Run4 Brand A',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandAId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Run4 Brand B' },
  });
  assert.equal(brandBRes.status, 201);
  const brandBId = brandBRes.data.brand.id;

  // S8: /me tracks pendingApprovalsByBrand accurately as approvals are decided
  const stratA = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandAId,
    title: 'Run4 Brand A Strategy v1',
    userId,
    versionPayload: {
      executiveSummary: 'Initial Brand A marketing strategy v1.',
      positioning: 'Brand A positioning statement v1',
      valueProposition: 'Brand A value proposition v1',
      objectives: ['Grow qualified Brand A pipeline'],
    },
    submitForApproval: true,
  });
  const stratB1 = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandBId,
    title: 'Run4 Brand B Strategy 1',
    userId,
    versionPayload: {
      executiveSummary: 'Initial Brand B strategy 1 summary.',
      positioning: 'Brand B positioning statement 1',
      valueProposition: 'Brand B value proposition 1',
      objectives: ['Grow qualified Brand B pipeline'],
    },
    submitForApproval: true,
  });
  const stratB2 = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandBId,
    title: 'Run4 Brand B Strategy 2',
    userId,
    versionPayload: {
      executiveSummary: 'Initial Brand B strategy 2 summary.',
      positioning: 'Brand B positioning statement 2',
      valueProposition: 'Brand B value proposition 2',
      objectives: ['Expand Brand B audience reach'],
    },
    submitForApproval: true,
  });
  assert.ok(stratB1.id && stratB2.id);

  const meBefore = await api('/me', { token });
  assert.equal(meBefore.data.counts.pendingApprovalsByBrand[brandAId], 1);
  assert.equal(meBefore.data.counts.pendingApprovalsByBrand[brandBId], 2);

  const appARes = await api(`/approvals?brandId=${brandAId}&status=PENDING`, { token });
  const appAId = appARes.data.approvals[0].id;
  const decA = await api(`/approvals/${appAId}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approved A' },
  });
  assert.equal(decA.status, 200);
  assert.equal(decA.data.approval.dispatchedWorkflow?.workflowStage, 'campaign');
  const meAfterA = await api('/me', { token });
  assert.equal(meAfterA.data.counts.pendingApprovalsByBrand[brandAId] ?? 0, 0);
  assert.equal(meAfterA.data.counts.pendingApprovalsByBrand[brandBId], 2);

  // U2: Per-version titles preserved across strategy v1 -> v2 updates
  const stratAUpdated = await updateStrategyRecord({
    tenantId,
    strategyId: stratA.id,
    title: 'Run4 Brand A Strategy v2 Updated',
    versionPayload: { executiveSummary: 'Updated A v2' },
    userId,
  });
  const v1Obj = stratAUpdated.versions.find((v) => v.version === 1);
  const v2Obj = stratAUpdated.versions.find((v) => v.version === 2);
  assert.equal(v1Obj.qualityChecks.find((q) => q.check === 'version_title')?.detail, 'Run4 Brand A Strategy v1');
  assert.equal(v2Obj.qualityChecks.find((q) => q.check === 'version_title')?.detail, 'Run4 Brand A Strategy v2 Updated');

  // S1: Identical image uploads, identical visual cards, and identical TXT uploads deduplicate cleanly
  const pngBuffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const up1 = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId: brandAId,
    file: { buffer: pngBuffer, mimetype: 'image/png', originalname: 'Run4-test.png', size: pngBuffer.length },
    runAiAnalysis: true,
    userId,
  });
  const up2 = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId: brandAId,
    file: { buffer: pngBuffer, mimetype: 'image/png', originalname: 'Run4-test.png', size: pngBuffer.length },
    runAiAnalysis: true,
    userId,
  });
  assert.equal(up1.id, up2.id);
  assert.ok(up1.aiMetadata?.visualDescription && up1.aiMetadata.visualDescription.length > 5);

  const postRes = await api(`/brands/${brandAId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      generateVisualCard: true,
      topic: 'Run4 Visual Concept Post',
      platforms: ['LINKEDIN'],
      coreCopy: 'Run4 content body',
    },
  });
  assert.equal(postRes.status, 201);
  const itemId = postRes.data.contentItem.id;
  const card1 = postRes.data.contentItem.assets[0];
  const card2 = await generateBrandVisualCardAsset({
    tenantId,
    businessId,
    brandId: brandAId,
    contentItemId: itemId,
    headline: 'Run4 Visual Concept Post',
    userId,
  });
  assert.equal(card1.id, card2.id);

  const txtBuf = Buffer.from('Brand: Run4\nKey Message: Deduped once only.', 'utf8');
  const doc1 = await ingestKnowledgeFile({
    tenantId,
    businessId,
    brandId: brandAId,
    file: { buffer: txtBuf, mimetype: 'text/plain', originalname: 'Run4-upload.txt', size: txtBuf.length },
    title: 'Run4-upload.txt',
    userId,
  });
  const doc2 = await ingestKnowledgeFile({
    tenantId,
    businessId,
    brandId: brandAId,
    file: { buffer: txtBuf, mimetype: 'text/plain', originalname: 'Run4-upload.txt', size: txtBuf.length },
    title: 'Run4-upload.txt',
    userId,
  });
  assert.equal(doc1.id, doc2.id);

  // R4: Image attachment in GENERAL_QUESTION chat describes image visually without refusal
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId: brandAId, title: 'R4 Image Inspection Thread' },
  });
  assert.equal(convRes.status, 201);
  const msgRes = await handleAgencyConversationMessage({
    tenantId,
    conversationId: convRes.data.conversation.id,
    userId,
    messageText: 'Describe what you see in the attached image and how we could use it.',
    attachmentIds: [up1.id],
    skipClarification: true,
  });
  const replyText = String(msgRes.assistantMessage.content || '');
  assert.ok(!/unable to view images|cannot view images|can't view images/i.test(replyText));
  assert.ok(replyText.length > 20);

  // R8: Skill evaluation produces distinct per-fixture scores rather than flat 0.88/1.00
  const skillsRes = await api(`/skills?brandId=${brandAId}`, { token });
  const skill = skillsRes.data.skills[0];
  const propRes = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: skill.id, brandId: brandAId, scope: 'BRAND' },
  });
  assert.equal(propRes.status, 201);
  const evalRes = await api(`/learning/proposals/${propRes.data.proposal.id}/evaluate`, {
    method: 'POST',
    token,
  });
  assert.equal(evalRes.status, 200);
  const fixtures = evalRes.data.proposal.evaluationRuns[0].fixtureResults;
  assert.ok(fixtures.length >= 2);
  const distinctBaselines = new Set(fixtures.map((f) => f.baselineScore));
  assert.ok(distinctBaselines.size >= 2, 'Expected non-uniform baselineScore across fixtures');
});

test('17. Run 5 QA regressions: variant auto-sync & regenerate marker preservation (V3/S3), verbatim Key Message in generated copy (V4), brand-scoped deduped proposals (R5/R8), and engagement reply phrasing (R9)', async () => {
  const uniq = Date.now() + 499;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run5 Owner',
      email: `run5_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run5 Tenant ${uniq}`,
      businessName: 'Run5 Biz',
      brandName: 'Run5 Brand A',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandAId = reg.data.defaultBrandId;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Run5 Brand B' },
  });
  assert.equal(brandBRes.status, 201);
  const brandBId = brandBRes.data.brand.id;

  // V4: Store confirmed Key Message with ASCII hyphen and ensure AI Content Studio preserves it verbatim
  const exactKeyMessage = 'TEST5-ONLY: refill, reuse, repeat — Dec 7 test bottles, never sold.';
  const factRes = await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId,
      brandId: brandAId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'key_message',
      title: 'Key Message',
      value: exactKeyMessage,
    },
  });
  assert.equal(factRes.status, 201);

  const aiPostRes = await api(`/brands/${brandAId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'The Environmental Impact of Reusing Packaging',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(aiPostRes.status, 201);
  const createdItem = aiPostRes.data.contentItem;
  const v1 = createdItem.versions[0];
  assert.ok(v1.coreCopy.includes(exactKeyMessage), 'Expected verbatim key message in coreCopy');
  const liV1 = v1.platformVariants.find((v) => v.platform === 'LINKEDIN');
  const igV1 = v1.platformVariants.find((v) => v.platform === 'INSTAGRAM');
  assert.ok(liV1.copy.includes(exactKeyMessage), 'Expected verbatim key message in LINKEDIN variant');
  assert.ok(igV1.copy.includes(exactKeyMessage), 'Expected verbatim key message in INSTAGRAM variant');

  // V3 / S3: Edit with auto-sync ON propagates marker to BOTH LINKEDIN and INSTAGRAM; OFF leaves stale; Regenerate Variants preserves BOTH markers & coreCopy
  const coreWithOnMarker = `${v1.coreCopy}\n\nTEST5 S3-ON marker.`;
  const syncOnRes = await api(`/content/${createdItem.id}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: coreWithOnMarker,
      syncVariantsFromCore: true,
      expectedVersion: createdItem.currentVersion,
    },
  });
  assert.equal(syncOnRes.status, 200);
  const onVer = syncOnRes.data.contentItem.versions[0];
  const liOn = onVer.platformVariants.find((v) => v.platform === 'LINKEDIN');
  const igOn = onVer.platformVariants.find((v) => v.platform === 'INSTAGRAM');
  assert.ok(liOn.copy.includes('TEST5 S3-ON marker.'), 'Expected S3-ON marker in LINKEDIN after auto-sync ON');
  assert.ok(igOn.copy.includes('TEST5 S3-ON marker.'), 'Expected S3-ON marker in INSTAGRAM after auto-sync ON');

  const coreWithOffMarker = `${coreWithOnMarker}\n\nTEST5 S3-OFF marker.`;
  const syncOffRes = await api(`/content/${createdItem.id}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: coreWithOffMarker,
      syncVariantsFromCore: false,
      platformVariants: onVer.platformVariants,
      expectedVersion: syncOnRes.data.contentItem.currentVersion,
    },
  });
  assert.equal(syncOffRes.status, 200);
  const offVer = syncOffRes.data.contentItem.versions[0];
  assert.equal(offVer.platformVariants.find((v) => v.platform === 'INSTAGRAM').copy.includes('S3-OFF'), false);

  const regenRes = await api(`/content/${createdItem.id}/generate-variants`, {
    method: 'POST',
    token,
    body: { coreCopy: offVer.coreCopy },
  });
  assert.equal(regenRes.status, 200);
  const regenVer = regenRes.data.contentItem.versions[0];
  assert.ok(regenVer.coreCopy.includes('TEST5 S3-ON marker.'));
  assert.ok(regenVer.coreCopy.includes('TEST5 S3-OFF marker.'));
  for (const plat of ['LINKEDIN', 'INSTAGRAM']) {
    const pv = regenVer.platformVariants.find((v) => v.platform === plat);
    assert.ok(pv.copy.includes('TEST5 S3-ON marker.'), `Expected S3-ON marker in ${plat} after Regenerate Variants`);
    assert.ok(pv.copy.includes('TEST5 S3-OFF marker.'), `Expected S3-OFF marker in ${plat} after Regenerate Variants`);
  }

  // R5 / R8: Duplicate PROPOSED skill proposals collapse & /learning/proposals?brandId isolates per brand
  const skillsRes = await api(`/skills?brandId=${brandAId}`, { token });
  const adSkill = skillsRes.data.skills.find((s) => s.code === 'advertising_scenario_estimation') || skillsRes.data.skills[0];
  const p1 = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: adSkill.id, brandId: brandAId, scope: 'BRAND' },
  });
  const p2 = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: adSkill.id, brandId: brandAId, scope: 'BRAND' },
  });
  assert.equal(p1.status, 201);
  assert.equal(p2.status, 201);
  assert.equal(p1.data.proposal.id, p2.data.proposal.id);

  const brandAList = await api(`/learning/proposals?brandId=${brandAId}`, { token });
  const brandBList = await api(`/learning/proposals?brandId=${brandBId}`, { token });
  assert.equal(brandAList.data.proposals.some((p) => p.id === p1.data.proposal.id), true);
  assert.equal(brandBList.data.proposals.some((p) => p.id === p1.data.proposal.id), false);

  // R9: Engagement reply does not expose raw camelCase field names like "offersPricing"
  const intRes = await api(`/brands/${brandAId}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'DM',
      authorName: 'Jamie',
      messageText: 'Can we order 1-litre bottles for our team of 25 next week? What is the pricing?',
    },
  });
  assert.equal(intRes.status, 201);
  const draft = intRes.data.interaction;
  assert.equal(String(draft.draftReply || '').includes('offersPricing'), false);
  assert.equal(String(draft.uncertaintyNotes || '').includes('offersPricing'), false);
});

test('18. Run 6 QA regressions: Open Publishing Readiness link & versioned export (W1), strict platform filter (W2), distinct Redraft (W3), complete audit log (W4), 4-week campaign milestones (S9/T4), and rollback proposal status (R8)', async () => {
  const uniq = Date.now() + 599;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run6 Owner',
      email: `run6_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run6 Tenant ${uniq}`,
      businessName: 'Run6 Main Biz',
      brandName: 'Run6 Main Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // T1: /auth/login returns full workspace payload (businesses & counts) in 1 round-trip
  const loginRes = await api('/auth/login', {
    method: 'POST',
    body: { email: `run6_${uniq}@test.local`, password: 'Password123!' },
  });
  assert.equal(loginRes.status, 200);
  assert.ok(Array.isArray(loginRes.data.businesses) && loginRes.data.businesses.length >= 1);
  assert.ok(loginRes.data.counts && typeof loginRes.data.counts.pendingApprovals === 'number');

  // W2: Create / Generate Post strictly honours chosen platforms without leaking unchecked X
  const w2Post = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Run6 Sustainable Refill Bottle Guide',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: true,
    },
  });
  assert.equal(w2Post.status, 201);
  const item = w2Post.data.contentItem;
  assert.deepEqual(item.platforms, ['LINKEDIN', 'INSTAGRAM']);
  assert.equal(item.versions[0].platformVariants.some((v) => v.platform === 'X'), false);

  // Approve v1 -> Edit v2 DRAFT -> Export v1?version=1 succeeds while v2?version=2 is blocked (W1)
  const appRes = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  const appId = appRes.data.approvals[0].id;
  await api(`/approvals/${appId}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approved v1 for Run6' },
  });
  const editedV2 = await api(`/content/${item.id}`, {
    method: 'PATCH',
    token,
    body: { coreCopy: 'Updated v2 draft copy for Run6', expectedVersion: 1, syncVariantsFromCore: true },
  });
  assert.equal(editedV2.status, 200);
  assert.equal(editedV2.data.contentItem.currentVersion, 2);

  const exportV1 = await api(`/content/${item.id}/export?version=1`, { token });
  assert.equal(exportV1.status, 200);
  assert.equal(exportV1.data.exportPackage.version, 1);

  const exportV2 = await api(`/content/${item.id}/export?version=2`, { token });
  assert.equal(exportV2.status, 400);

  // W1: Publish Prep workflow emits "Open Publishing Readiness" link in chat completion card
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run6 Publish Link Thread' },
  });
  const pubMsg = await handleAgencyConversationMessage({
    tenantId,
    conversationId: convRes.data.conversation.id,
    userId,
    messageText: 'Publish the approved Run6 post now',
    skipClarification: true,
  });
  assert.equal(pubMsg.workflow.intent, 'PUBLISH_PREP');
  await ensureWorkflowFinished(pubMsg.workflow.id);
  const msgsRes = await api(`/conversations/${convRes.data.conversation.id}/messages`, { token });
  const recMsg = msgsRes.data.messages.find((m) => m.structuredPayload?.type === 'RECOMMENDATION_CARD');
  assert.ok(recMsg);
  const links = recMsg.structuredPayload.links || [];
  assert.ok(
    links.some((l) => l.label === 'Open Publishing Readiness' && String(l.path).includes('/content')),
    `Expected Open Publishing Readiness link, got ${JSON.stringify(links)}`
  );

  // W3: Redraft interaction produces a distinct draftReply
  const createdInt = await api(`/brands/${brandId}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'DM',
      authorName: 'Taylor',
      messageText: 'Can you share bottle durability info for 25 team members?',
    },
  });
  assert.equal(createdInt.status, 201);
  const firstDraft = createdInt.data.interaction.draftReply;
  const redrafted = await api(`/interactions/${createdInt.data.interaction.id}/draft`, {
    method: 'POST',
    token,
  });
  assert.equal(redrafted.status, 200);
  assert.notEqual(redrafted.data.interaction.draftReply.trim(), firstDraft.trim());

  // S9 / T4: 4-week campaign covers Week 1..Week 4 milestones without raw imperative echo
  const rawPrompt = 'Plan a 4-week product launch campaign across LinkedIn and Instagram';
  const campTaskOut = await executeSpecialistTask({
    task: {
      id: 'camp-4wk-test',
      assignedCapability: 'campaign_planner',
      objective: rawPrompt,
      contextPackage: {
        brand: { id: brandId, name: 'Run6 Main Brand', preferredChannels: ['LINKEDIN', 'INSTAGRAM'], targetAudience: ['Eco buyers'], offersPricing: ['Refill Starter Kit'] },
        business: { name: 'Run6 Main Biz' },
        confirmedFacts: [],
        platforms: ['LINKEDIN', 'INSTAGRAM'],
      },
    },
    workflow: { id: null, tenantId, businessId, brandId, createdById: userId },
  });
  assert.equal(campTaskOut.deliverable_type, 'CAMPAIGN_BRIEF');
  const createdCamp = await api(`/brands/${brandId}/campaigns`, { token });
  const campVer = createdCamp.data.campaigns[0].versions[0];
  assert.notEqual(campVer.objective.trim(), rawPrompt);
  const weekLabels = campVer.milestones.map((m) => String(m.week));
  assert.ok(weekLabels.some((w) => /week\s*4/i.test(w)), `Expected Week 4 milestone in ${JSON.stringify(weekLabels)}`);

  // W4: Create second Business + Brand, add member, execute research -> verify all appear in Audit Log without leaking Brand B private facts
  const biz2Res = await api('/businesses', {
    method: 'POST',
    token,
    body: { name: 'Run6 Secondary Biz' },
  });
  assert.equal(biz2Res.status, 201);
  const biz2BrandRes = await api(`/businesses/${biz2Res.data.business.id}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Run6 Secondary Brand' },
  });
  const biz2BrandId = biz2BrandRes.data.brand.id;
  await api('/team/members', {
    method: 'POST',
    token,
    body: { name: 'Run6 Invitee', email: `run6_m_${uniq}@test.local`, password: 'Password123!', role: 'OPERATOR' },
  });
  await api(`/brands/${biz2BrandId}/research-jobs`, {
    method: 'POST',
    token,
    body: { category: 'COMPETITOR', question: 'What eco refill benchmarks exist?' },
  });

  const auditRes = await api(`/audit-logs?brandId=${biz2BrandId}`, { token });
  const actions = auditRes.data.auditLogs.map((l) => l.action);
  // Z106: Workspace-level BUSINESS_CREATED lives in tenant-wide audit logs, brand-scoped events in brand logs
  const tenantAuditRes = await api(`/audit-logs?scope=tenant&brandId=${biz2BrandId}`, { token });
  const tenantActions = tenantAuditRes.data.auditLogs.map((l) => l.action);
  assert.ok(tenantActions.includes('BUSINESS_CREATED'));
  assert.ok(tenantActions.includes('TEAM_MEMBER_ADDED'));
  assert.ok(actions.includes('RESEARCH_JOB_EXECUTED'));

  // R8: Rollback skill transitions ACTIVATED proposal status to ROLLED_BACK
  const skillsRes = await api(`/skills?brandId=${brandId}`, { token });
  const skill = skillsRes.data.skills[0];
  const pRes = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: skill.id, brandId, scope: 'BRAND' },
  });
  const propId = pRes.data.proposal.id;
  const targetSkillId = pRes.data.proposal.skill.id;
  await api(`/learning/proposals/${propId}/evaluate`, { method: 'POST', token });
  await api(`/learning/proposals/${propId}/approve`, { method: 'POST', token });
  const rbRes = await api(`/learning/skills/${targetSkillId}/rollback`, {
    method: 'POST',
    token,
    body: { targetVersion: 1 },
  });
  assert.equal(rbRes.status, 200);
  const propAfterRb = await api(`/learning/proposals/${propId}`, { token });
  assert.equal(propAfterRb.data.proposal.status, 'ROLLED_BACK');
});

test('19. Run 7 QA regressions: S1 chat deduplication, X1 ON_HOLD resume, X2 governance retention sync, X3 performance intent routing, W3 regenerate/redraft copy distinctness, R4 PNG attachment retention, and R8 legacy ACTIVATED proposal normalization', async () => {
  const uniq = Date.now() + 701;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run7 Owner',
      email: `run7_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run7 Tenant ${uniq}`,
      businessName: 'Run7 Main Biz',
      brandName: 'Run7 Main Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // S1: Rapid duplicate submissions & same idempotencyKey produce a single USER message and single workflow
  const s1ConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run7 S1 Dedupe' },
  });
  assert.equal(s1ConvRes.status, 201);
  const s1ConvId = s1ConvRes.data.conversation.id;

  const [sendA, sendB] = await Promise.all([
    api(`/conversations/${s1ConvId}/messages`, {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': `s1-key-${uniq}` },
      body: {
        message: 'Create a 4-week sustainability campaign with milestones',
      },
    }),
    api(`/conversations/${s1ConvId}/messages`, {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': `s1-key-${uniq}` },
      body: {
        message: 'Create a 4-week sustainability campaign with milestones',
      },
    }),
  ]);
  assert.equal(sendA.status, 201);
  assert.equal(sendB.status, 201);
  assert.ok([sendA.data.deduplicated, sendB.data.deduplicated].includes(true));

  const sendC = await api(`/conversations/${s1ConvId}/messages`, {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': `s1-key-diff-${uniq}` },
    body: {
      message: 'Create a 4-week sustainability campaign with milestones',
    },
  });
  assert.equal(sendC.status, 201);
  assert.equal(sendC.data.deduplicated, true);

  const s1Msgs = await api(`/conversations/${s1ConvId}/messages`, { token });
  const s1UserMsgs = (s1Msgs.data.messages || []).filter(
    (m) => m.role === 'USER' && String(m.content || '').includes('4-week sustainability campaign')
  );
  assert.equal(s1UserMsgs.length, 1);

  async function waitWorkflow(wfId) {
    if (!wfId) return null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 350));
      const check = await api(`/activities/${wfId}`, { token });
      const wf = check.data?.activity;
      if (wf && ['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(wf.status)) {
        return wf;
      }
    }
    return null;
  }

  await waitWorkflow(sendA.data.workflow?.id);

  // Explicit Q&A retry with allow_duplicate: true is permitted
  const qa1 = await api(`/conversations/${s1ConvId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'What makes our refill program unique?', allow_duplicate: false },
  });
  const qa2 = await api(`/conversations/${s1ConvId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'What makes our refill program unique?', allow_duplicate: true },
  });
  assert.equal(qa1.status, 201);
  assert.equal(qa2.status, 201);
  assert.notEqual(qa2.data.deduplicated, true);

  // X3: Performance analysis prompt with channel/CTR/CPL routes to PERFORMANCE_ANALYSIS, not AD_SIMULATION
  const x3ConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run7 X3 Performance' },
  });
  assert.equal(x3ConvRes.status, 201);
  const x3Res = await api(`/conversations/${x3ConvRes.data.conversation.id}/messages`, {
    method: 'POST',
    token,
    body: {
      message: 'Analyze our performance across channels and highlight the top performing channel, CTR and cost per lead.',
    },
  });
  assert.equal(x3Res.status, 201);
  assert.equal(x3Res.data.assistantMessage?.intent, 'PERFORMANCE_ANALYSIS');
  if (x3Res.data.workflow) {
    assert.equal(x3Res.data.workflow.intent, 'PERFORMANCE_ANALYSIS');
    await waitWorkflow(x3Res.data.workflow.id);
  }

  // X1: Resume Preparation allowed from ON_HOLD for previously approved campaign; blocked on unapproved BRIEF_DRAFT
  const draftCampRes = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      name: 'Run7 Unapproved Draft',
      objective: 'Draft campaign cannot skip approval',
      channels: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(draftCampRes.status, 201);
  const blockedPrep = await api(`/campaigns/${draftCampRes.data.campaign.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'IN_PREPARATION' },
  });
  assert.equal(blockedPrep.status, 400);

  const x1CampRes = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      name: 'Run7 Resumable Campaign',
      objective: 'Verify ON_HOLD back to IN_PREPARATION transition',
      channels: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(x1CampRes.status, 201);
  const x1CampId = x1CampRes.data.campaign.id;
  const x1Approvals = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  const x1App = x1Approvals.data.approvals.find((a) => a.objectId === x1CampId);
  assert.ok(x1App);
  await api(`/approvals/${x1App.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approved for Run7 X1' },
  });
  const toPrep = await api(`/campaigns/${x1CampId}`, {
    method: 'PATCH',
    token,
    body: { status: 'IN_PREPARATION' },
  });
  assert.equal(toPrep.status, 200);
  const toHold = await api(`/campaigns/${x1CampId}`, {
    method: 'PATCH',
    token,
    body: { status: 'ON_HOLD' },
  });
  assert.equal(toHold.status, 200);
  const resumedPrep = await api(`/campaigns/${x1CampId}`, {
    method: 'PATCH',
    token,
    body: { status: 'IN_PREPARATION' },
  });
  assert.equal(resumedPrep.status, 200);
  assert.equal(resumedPrep.data.campaign.status, 'IN_PREPARATION');

  // X2: Tenant governance policy (communicationCadence & retentionDays) persists across /auth/me and /tenant/retention
  const prefRes = await api('/tenant/preferences', {
    method: 'PATCH',
    token,
    body: { communicationCadence: 'CONSERVATIVE', retentionDays: 30 },
  });
  assert.equal(prefRes.status, 200);
  assert.equal(prefRes.data.tenant.communicationCadence, 'CONSERVATIVE');
  assert.equal(prefRes.data.tenant.retentionDays, 30);

  const meAfterPref = await api('/me', { token });
  assert.equal(meAfterPref.data.tenant.communicationCadence, 'CONSERVATIVE');
  assert.equal(meAfterPref.data.tenant.retentionDays, 30);

  const retAfterPref = await api('/tenant/retention', { token });
  assert.equal(retAfterPref.status, 200);
  assert.equal(retAfterPref.data.communicationCadence, 'CONSERVATIVE');
  assert.equal(retAfterPref.data.retentionDays, 30);

  // W3: Regenerate Variants changes body copy while keeping markers verbatim; Redraft produces non-identical reply
  const w3ContentRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Run7 Variant Marker Test',
      objective: 'Test variant regeneration',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: false,
    },
  });
  assert.equal(w3ContentRes.status, 201);
  const w3ItemId = w3ContentRes.data.contentItem.id;
  await api(`/content/${w3ItemId}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: 'VERIFY_MARKER_X switch to reusable steel bottles this quarter.',
      expectedVersion: 1,
      syncVariantsFromCore: true,
    },
  });
  const genV1 = await api(`/content/${w3ItemId}/generate-variants`, {
    method: 'POST',
    token,
    body: { versionNumber: 2 },
  });
  assert.equal(genV1.status, 200);
  const v1Variants = genV1.data.contentItem?.versions?.[0]?.platformVariants || [];
  const beforeBodies = Object.fromEntries(v1Variants.map((v) => [v.platform, v.copy]));
  const genV2 = await api(`/content/${w3ItemId}/generate-variants`, {
    method: 'POST',
    token,
    body: { versionNumber: 2 },
  });
  assert.equal(genV2.status, 200);
  const v2Variants = genV2.data.contentItem?.versions?.[0]?.platformVariants || [];
  assert.ok(v2Variants.length >= 2);
  assert.ok(v2Variants.every((v) => String(v.copy || '').includes('VERIFY_MARKER_X')));
  assert.ok(v2Variants.some((v) => v.copy !== beforeBodies[v.platform]));

  const w3IntRes = await api(`/brands/${brandId}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'DM',
      authorName: 'Rohan',
      messageText: 'Can you share pricing and lead time for 50 units?',
    },
  });
  assert.equal(w3IntRes.status, 201);
  const initialReply = w3IntRes.data.interaction.draftReply;
  const redraftRes = await api(`/interactions/${w3IntRes.data.interaction.id}/draft`, {
    method: 'POST',
    token,
    body: {},
  });
  assert.equal(redraftRes.status, 200);
  assert.notEqual(redraftRes.data.interaction.draftReply, initialReply);

  // R4: Attached PNG uploaded to conversation is linked onto generated ContentItem without spawning replacement SVG card
  const r4ConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run7 R4 Image Attachment' },
  });
  assert.equal(r4ConvRes.status, 201);
  const r4ConvId = r4ConvRes.data.conversation.id;
  const pngBuffer = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const uploadedPng = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    conversationId: r4ConvId,
    file: {
      buffer: pngBuffer,
      mimetype: 'image/png',
      originalname: 'test8_product.png',
      size: pngBuffer.length,
    },
    rightsNotes: 'Approved upload',
    runAiAnalysis: true,
    userId,
  });
  const r4MsgRes = await api(`/conversations/${r4ConvId}/messages`, {
    method: 'POST',
    token,
    body: {
      message: 'Create a single-image LinkedIn post featuring our uploaded product bottle photo',
      attachment_ids: [uploadedPng.id],
    },
  });
  assert.equal(r4MsgRes.status, 201);
  assert.ok(r4MsgRes.data.workflow);
  assert.equal(
    (r4MsgRes.data.workflow.tasks || []).some((t) => t.assignedCapability === 'creative_agent'),
    false
  );
  await waitWorkflow(r4MsgRes.data.workflow.id);
  const linkedAssetAfter = await prisma.creativeAsset.findUnique({ where: { id: uploadedPng.id } });
  assert.ok(linkedAssetAfter?.contentItemId);

  // R8: Legacy ACTIVATED proposal whose skill was rolled back below candidateVersion is normalized to ROLLED_BACK in GET /learning/proposals
  const skillsRes = await api(`/skills?brandId=${brandId}`, { token });
  const r8Skill = skillsRes.data.skills[0];
  const r8PropRes = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: r8Skill.id, brandId, scope: 'BRAND' },
  });
  assert.equal(r8PropRes.status, 201);
  const r8PropId = r8PropRes.data.proposal.id;
  await prisma.improvementProposal.update({
    where: { id: r8PropId },
    data: { status: 'ACTIVATED', candidateVersion: (r8Skill.activeVersionNumber || 1) + 2 },
  });
  const r8List = await api(`/learning/proposals?brandId=${brandId}`, { token });
  const normalized = r8List.data.proposals.find((p) => p.id === r8PropId);
  assert.equal(normalized?.status, 'ROLLED_BACK');
});

test('20. Run 8 QA regressions: Y1 strategy TEST9 preservation, V2 non-duplicating chat Retry, W4 business creation audit details, S7 word-boundary SVG wrap, and R8 varied skill fixture scoring & brand proposal isolation', async () => {
  const uniq = Date.now() + 801;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run8 Owner',
      email: `run8_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run8 Tenant ${uniq}`,
      businessName: 'Run8 Main Biz',
      brandName: 'TEST9 Brand Dec9',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  const run8Onboard = await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'TEST9 refillable insulated stainless steel bottles for workplace teams',
      targetAudience: ['Distributed workplace teams'],
      marketingGoal: 'Grow B2B custom refillable bottle orders',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(run8Onboard.status, 200);

  // S7: Word-boundary SVG text wrapping never splits words mid-word
  const svgAsset = await generateBrandVisualCardAsset({
    tenantId,
    businessId,
    brandId,
    headline: 'TEST9 Refill Reuse Repeat Bottles Everyday',
    subtext: 'Sustainable refillable steel bottles built for distributed workplace teams',
    userId,
  });
  const svgXml = String(svgAsset.aiMetadata?.svgContent || '');
  assert.ok(svgXml.includes('TEST9 Refill Reuse Repeat</text>'));
  assert.ok(svgXml.includes('Bottles Everyday</text>'));

  // Y1 + V2: Strategy generator preserves TEST9 tokens verbatim; chat regenerate_reply appends fresh guidance without duplicating workflows
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run8 Y1 V2 Thread' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;

  const pngBuf = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const imgAsset = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    conversationId: convId,
    file: {
      buffer: pngBuf,
      mimetype: 'image/png',
      originalname: 'TEST9-image-Dec9.png',
      size: pngBuf.length,
    },
    rightsNotes: 'Run8 test image',
    runAiAnalysis: true,
    userId,
  });

  const stratPrompt = 'Create a marketing strategy for TEST9 Brand Dec9 to promote TEST9-ONLY refill bottles';
  const stratMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: stratPrompt, attachment_ids: [imgAsset.id] },
  });
  assert.equal(stratMsg.status, 201);
  const stratWfId = stratMsg.data.workflow?.id;
  assert.ok(stratWfId);

  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 350));
    const check = await api(`/activities/${stratWfId}`, { token });
    if (['WAITING_FOR_USER', 'COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }

  const stratRes = await api(`/brands/${brandId}/strategies`, { token });
  assert.ok((stratRes.data.strategies || []).length >= 1);
  const latestVer = stratRes.data.strategies[0].versions[0];
  assert.ok(String(latestVer.executiveSummary || '').includes('TEST9 Brand Dec9'));
  assert.ok(String(latestVer.executiveSummary || '').includes('TEST9-ONLY'));
  assert.ok(String(latestVer.executiveSummary || '').includes('TEST9-image-Dec9.png'));
  assert.ok((latestVer.objectives || []).some((o) => String(o).includes('TEST9-ONLY')));

  // V2: Retry on a completed workflow message generates a fresh conversational reply with zero duplicate workflow
  const retryReplyRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: {
      message: stratPrompt,
      allow_duplicate: true,
      regenerate_reply: true,
    },
  });
  assert.equal(retryReplyRes.status, 201);
  assert.equal(retryReplyRes.data.workflow, null);
  assert.notEqual(
    retryReplyRes.data.assistantMessage?.content,
    stratMsg.data.assistantMessage?.content
  );
  const actsAfterRetry = await api(`/activities?brandId=${brandId}`, { token });
  assert.equal((actsAfterRetry.data.activities || []).length, 1);

  // W4: Creating a second Business & Brand writes BUSINESS_CREATED with name details visible in tenant audit logs
  const biz2Res = await api('/businesses', {
    method: 'POST',
    token,
    body: { name: 'TEST9 Business Dec9', industry: 'CleanTech' },
  });
  assert.equal(biz2Res.status, 201);
  const biz2BrandRes = await api(`/businesses/${biz2Res.data.business.id}/brands`, {
    method: 'POST',
    token,
    body: { name: 'TEST9 Secondary Brand' },
  });
  assert.equal(biz2BrandRes.status, 201);
  const biz2BrandId = biz2BrandRes.data.brand.id;

  const tenantAuditRes = await api('/audit-logs?scope=tenant', { token });
  assert.equal(tenantAuditRes.status, 200);
  const createdBizAudit = (tenantAuditRes.data.auditLogs || []).find(
    (l) => l.action === 'BUSINESS_CREATED' && l.objectId === biz2Res.data.business.id
  );
  assert.ok(createdBizAudit);
  assert.equal(createdBizAudit.details?.name, 'TEST9 Business Dec9');

  // R8: Different skills produce domain-specific fixture scores and cross-brand proposals stay isolated
  const skillsRes = await api(`/skills?brandId=${brandId}`, { token });
  const adSkill = skillsRes.data.skills.find((s) => s.code === 'advertising_scenario_estimation');
  const postSkill = skillsRes.data.skills.find((s) => s.code === 'social_post_generation');
  assert.ok(adSkill && postSkill);

  const [pAd, pPost, pOtherBrand] = await Promise.all([
    api('/learning/proposals', { method: 'POST', token, body: { skillId: adSkill.id, brandId, scope: 'BRAND' } }),
    api('/learning/proposals', { method: 'POST', token, body: { skillId: postSkill.id, brandId, scope: 'BRAND' } }),
    api('/learning/proposals', { method: 'POST', token, body: { skillId: postSkill.id, brandId: biz2BrandId, scope: 'BRAND' } }),
  ]);
  assert.equal(pAd.status, 201);
  assert.equal(pPost.status, 201);
  assert.equal(pOtherBrand.status, 201);

  const [evAd, evPost] = await Promise.all([
    api(`/learning/proposals/${pAd.data.proposal.id}/evaluate`, { method: 'POST', token }),
    api(`/learning/proposals/${pPost.data.proposal.id}/evaluate`, { method: 'POST', token }),
  ]);
  assert.equal(evAd.status, 200);
  assert.equal(evPost.status, 200);
  const adFixtures = evAd.data.proposal.evaluationSummary?.fixtureResults || [];
  const postFixtures = evPost.data.proposal.evaluationSummary?.fixtureResults || [];
  assert.notEqual(adFixtures[0]?.fixtureId, postFixtures[0]?.fixtureId);
  assert.notEqual(JSON.stringify(adFixtures), JSON.stringify(postFixtures));

  const primaryProps = await api(`/learning/proposals?brandId=${brandId}`, { token });
  assert.equal(
    (primaryProps.data.proposals || []).some((p) => p.id === pOtherBrand.data.proposal.id),
    false
  );
});

test('21. Run 9 QA regressions: Z1 cancelled campaign immutability, S2 live research intent routing, T4 prompt wrapper polish keeping TEST10, V3 CTA propagation, W3 redraft hyphen preservation, R8 non-inflated scores, and 2-decimal CPL rounding', async () => {
  const uniq = Date.now() + 901;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run9 Owner',
      email: `run9_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run9 Tenant ${uniq}`,
      businessName: 'Run9 Main Biz',
      brandName: 'TEST10 Brand Dec9',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'TEST10 Brand Dec9 refillable home-care bottle line',
      targetAudience: ['Eco-conscious households'],
      marketingGoal: 'Grow TEST10 awareness and refill trials',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'key_message',
      title: 'Key message',
      value: 'TEST10-ONLY: refill, reuse, repeat — Dec 9 test bottles, never sold.',
      provenance: 'USER_CONFIRMED',
    },
  });

  // Z1: CANCELLED campaign cannot be edited into BRIEF_DRAFT or re-submitted
  const campRes = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      name: 'TEST10 Cancel Dec9',
      objective: 'Verify cancelled campaign immutability',
      channels: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(campRes.status, 201);
  const campId = campRes.data.campaign.id;

  const cancelRes = await api(`/campaigns/${campId}`, {
    method: 'PATCH',
    token,
    body: { status: 'CANCELLED' },
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.campaign.status, 'CANCELLED');

  const editCancelledRes = await api(`/campaigns/${campId}`, {
    method: 'PATCH',
    token,
    body: { audience: 'Test users only', objective: 'Try resurrect' },
  });
  assert.equal(editCancelledRes.status, 400);

  const submitCancelledRes = await api(`/campaigns/${campId}/submit`, {
    method: 'POST',
    token,
  });
  assert.equal(submitCancelledRes.status, 400);

  // S2: Live news / sources query in chat routes to RESEARCH (not GENERAL_QUESTION)
  const s2ConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run9 S2 Live Research' },
  });
  assert.equal(s2ConvRes.status, 201);
  const s2Msg = await api(`/conversations/${s2ConvRes.data.conversation.id}/messages`, {
    method: 'POST',
    token,
    body: {
      message: 'What are the latest headlines about refillable and reusable packaging trends for home care brands? Give me live sources with links.',
    },
  });
  assert.equal(s2Msg.status, 201);
  assert.equal(s2Msg.data.assistantMessage?.intent, 'RESEARCH');
  assert.ok(s2Msg.data.workflow?.id);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 350));
    const check = await api(`/activities/${s2Msg.data.workflow.id}`, { token });
    if (['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }

  // T4 + Y1: Prompt header "TEST10 objective Dec9:" stripped while "TEST10 Brand Dec9" and "TEST10-ONLY" remain verbatim
  const t4StratGen = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      objective:
        'TEST10 objective Dec9: grow awareness for TEST10 Brand Dec9 refillable test bottles (never sold) using TEST10-ONLY',
    },
  });
  assert.equal(t4StratGen.status, 202);
  const t4WfId = t4StratGen.data.workflow?.id;
  assert.ok(t4WfId);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 350));
    const check = await api(`/activities/${t4WfId}`, { token });
    if (['WAITING_FOR_USER', 'COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }
  const t4StratRes = await api(`/brands/${brandId}/strategies`, { token });
  const t4Obj0 = String(t4StratRes.data.strategies?.[0]?.versions?.[0]?.objectives?.[0] || '');
  assert.ok(t4Obj0.length > 0);
  assert.equal(/^TEST10 objective Dec9:/i.test(t4Obj0), false);
  assert.ok(t4Obj0.includes('TEST10 Brand Dec9'));
  assert.ok(t4Obj0.includes('TEST10-ONLY'));

  // V3: CTA field edit propagates into platformVariants cta & copy when syncVariantsFromCore is checked
  const v3Post = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Run9 CTA Propagation Test',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: false,
    },
  });
  assert.equal(v3Post.status, 201);
  const v3Id = v3Post.data.contentItem.id;
  const v3Patch = await api(`/content/${v3Id}`, {
    method: 'PATCH',
    token,
    body: {
      cta: 'Refill with us!',
      expectedVersion: 1,
      syncVariantsFromCore: true,
    },
  });
  assert.equal(v3Patch.status, 200);
  const v3Variants = v3Patch.data.contentItem.versions[0].platformVariants || [];
  // Z97 / Z130: Single CTA source — variants store CTA in v.cta without duplicating it inside v.copy
  assert.ok(v3Variants.every((v) => v.cta === 'Refill with us!'));

  // W3: Redraft preserves ASCII hyphen inside "TEST10-ONLY"
  const w3Int = await api(`/brands/${brandId}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'DM',
      authorName: 'Maya',
      messageText: 'Can you confirm the TEST10-ONLY slogan and availability?',
    },
  });
  assert.equal(w3Int.status, 201);
  const w3Redraft = await api(`/interactions/${w3Int.data.interaction.id}/draft`, {
    method: 'POST',
    token,
  });
  assert.equal(w3Redraft.status, 200);
  assert.equal(String(w3Redraft.data.interaction.draftReply || '').includes('TEST10–ONLY'), false);

  // R8: Evaluation does not collapse to 100% vs Baseline 100%
  const skillsRes = await api(`/skills?brandId=${brandId}`, { token });
  const evalSkill = skillsRes.data.skills[0];
  const r8Prop = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: evalSkill.id, brandId, scope: 'BRAND' },
  });
  assert.equal(r8Prop.status, 201);
  const r8Eval = await api(`/learning/proposals/${r8Prop.data.proposal.id}/evaluate`, {
    method: 'POST',
    token,
  });
  assert.equal(r8Eval.status, 200);
  assert.ok((r8Eval.data.proposal.evaluationSummary?.baselineScore ?? 1) < 0.96);

  // Performance CPL rounding (250 / 22 => 11.36, not 11.3636)
  const impRes = await api('/performance/imports', {
    method: 'POST',
    token,
    body: {
      brandId,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-09',
      rows: [
        {
          platform: 'INSTAGRAM',
          label: 'Run9 IG Row',
          impressions: 8000,
          engagements: 900,
          clicks: 360,
          leads: 22,
          spend: 250,
        },
      ],
    },
  });
  assert.equal(impRes.status, 201);
  assert.equal(impRes.data.metrics[0].derivedCpl, 11.36);
});

test('22. Run 10 QA regressions: Z2 Ad Simulation chat link before COMPLETED, S2 Research Retry citation persistence, S3 Regenerate Variants CTA retention, S7 SVG complete-word headline, and T4 synthesized strategy objective', async () => {
  const uniq = Date.now() + 1001;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run10 Owner',
      email: `run10_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run10 Tenant ${uniq}`,
      businessName: 'Run10 Main Biz',
      brandName: 'TEST11 Brand Dec9',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'TEST11 Brand Dec9 refillable bottle systems',
      targetAudience: ['Eco-conscious home care buyers'],
      marketingGoal: 'Drive TEST11 trial adoption',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });

  // Add confirmed key message to Brand Brain
  await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'key_message',
      title: 'Key message',
      value: 'TEST11-ONLY: refill, reuse, repeat — Dec 9 test bottles, never sold.',
      provenance: 'USER_CONFIRMED',
    },
  });

  // Z2: AD_SIMULATION workflow must create RECOMMENDATION_CARD + Open Ad Simulation link before status hits COMPLETED
  const z2ConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run10 Z2 Ad Sim Thread' },
  });
  assert.equal(z2ConvRes.status, 201);
  const z2ConvId = z2ConvRes.data.conversation.id;
  const z2Send = await api(`/conversations/${z2ConvId}/messages`, {
    method: 'POST',
    token,
    body: {
      message: 'Simulate a $2,500 ad budget over 30 days across Meta, Google, and LinkedIn Ads',
    },
  });
  assert.equal(z2Send.status, 201);
  const z2WfId = z2Send.data.workflow?.id;
  assert.ok(z2WfId);

  let z2PollSnapshot = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const msgRes = await api(`/conversations/${z2ConvId}/messages`, { token });
    const wf = (msgRes.data.conversation?.workflows || []).find((w) => w.id === z2WfId);
    if (wf && ['COMPLETED', 'WAITING_FOR_USER', 'FAILED'].includes(wf.status)) {
      z2PollSnapshot = { wf, messages: msgRes.data.messages || [] };
      break;
    }
  }
  assert.ok(z2PollSnapshot, 'Z2 workflow should complete');
  assert.equal(z2PollSnapshot.wf.status, 'COMPLETED');
  const z2RecCard = z2PollSnapshot.messages.find(
    (m) => m.structuredPayload?.type === 'RECOMMENDATION_CARD' && m.structuredPayload?.workflowId === z2WfId
  );
  assert.ok(z2RecCard, 'RECOMMENDATION_CARD must already exist the instant AD_SIMULATION workflow reaches COMPLETED');
  assert.ok(
    (z2RecCard.structuredPayload?.links || []).some(
      (l) => l.label === 'Open Ad Simulation' && l.path === '/performance?tab=simulation'
    ),
    'RECOMMENDATION_CARD must include Open Ad Simulation deep link'
  );

  // S2 Retry: Clicking Retry (regenerate_reply=true) on a RESEARCH query keeps RESEARCH intent & live citations without duplicate workflows
  const s2ConvRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run10 S2 Research Retry' },
  });
  assert.equal(s2ConvRes.status, 201);
  const s2ConvId = s2ConvRes.data.conversation.id;
  const headlinesPrompt =
    'What are the latest headlines about refillable and reusable packaging trends for home care brands? Give me live sources with links.';

  // Seed a verified HTTP ResearchJob finding (simulating completed research job before Retry)
  const seedJob = await api(`/brands/${brandId}/research-jobs`, {
    method: 'POST',
    token,
    body: {
      category: 'MARKET_INDUSTRY',
      question: headlinesPrompt,
      targetUrls: ['https://example.com'],
    },
  });
  assert.ok([200, 201].includes(seedJob.status));

  const s2Initial = await api(`/conversations/${s2ConvId}/messages`, {
    method: 'POST',
    token,
    body: { message: headlinesPrompt },
  });
  assert.equal(s2Initial.status, 201);
  assert.equal(s2Initial.data.assistantMessage?.intent, 'RESEARCH');
  const initialWfId = s2Initial.data.workflow?.id;
  assert.ok(initialWfId);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const check = await api(`/activities/${initialWfId}`, { token });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }

  const wfCountBeforeRetry = (await api(`/activities?brandId=${brandId}`, { token })).data.activities.length;
  const s2Retry = await api(`/conversations/${s2ConvId}/messages`, {
    method: 'POST',
    token,
    body: {
      message: headlinesPrompt,
      skip_clarification: true,
      allow_duplicate: true,
      regenerate_reply: true,
    },
  });
  assert.equal(s2Retry.status, 201);
  assert.equal(s2Retry.data.assistantMessage?.intent, 'RESEARCH');
  assert.equal(s2Retry.data.workflow, null);
  const wfCountAfterRetry = (await api(`/activities?brandId=${brandId}`, { token })).data.activities.length;
  assert.equal(wfCountAfterRetry, wfCountBeforeRetry, 'Retry must not spawn duplicate workflows');
  const retryText = String(s2Retry.data.assistantMessage?.content || '');
  assert.equal(/(?:don't|do not|cannot|can't)\s+(?:have\s+access\s+to\s+live|provide\s+live)/i.test(retryText), false);
  assert.ok(/https?:\/\//i.test(retryText), 'Retry live research reply should include live HTTP source URL(s)');

  // S3: Regenerate Variants preserves previously saved edited CTA ("Refill with us!")
  const s3Post = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Run10 CTA Retention Check',
      coreCopy: 'Refill daily and cut single-use plastic across your office.',
      cta: 'Learn more today',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: false,
    },
  });
  assert.equal(s3Post.status, 201);
  const s3Id = s3Post.data.contentItem.id;
  const s3Edit = await api(`/content/${s3Id}`, {
    method: 'PATCH',
    token,
    body: {
      cta: 'Refill with us!',
      expectedVersion: 1,
      syncVariantsFromCore: true,
    },
  });
  assert.equal(s3Edit.status, 200);
  const s3Regen = await api(`/content/${s3Id}/generate-variants`, {
    method: 'POST',
    token,
    body: { coreCopy: s3Edit.data.contentItem.versions[0].coreCopy },
  });
  assert.equal(s3Regen.status, 200);
  const regenVer = s3Regen.data.contentItem.versions[0];
  assert.equal(regenVer.cta, 'Refill with us!');
  assert.ok(
    (regenVer.platformVariants || []).every(
      (v) => v.cta === 'Refill with us!'
    ),
    'All regenerated variants must preserve saved CTA'
  );

  // S7: Visual card SVG headline wraps cleanly with complete words and never truncates mid-word with ellipsis
  const longTopic = 'TEST11 Content Dec9: Refill, reuse, repeat — Dec 9 test bottles, never sold.';
  const s7Asset = await api('/assets/generate-concept', {
    method: 'POST',
    token,
    body: {
      brandId,
      headline: longTopic,
      subtext: 'Refill with us!',
    },
  });
  assert.equal(s7Asset.status, 201);
  const svgMetaHeadline = String(s7Asset.data.asset?.aiMetadata?.headline || '');
  assert.equal(/(?:\.\.\.|…)$/.test(svgMetaHeadline), false);
  assert.equal(/Dec 9 tes(?:…|\.\.\.)/i.test(svgMetaHeadline), false);

  // T4 + Y1: Strategy objective bullet synthesizes instead of restating raw prompt with "(never sold) using the key message"
  const t4StratGen = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      objective:
        'TEST11 objective Dec9: grow awareness for TEST11 Brand Dec9 refillable test bottles (never sold) using the key message TEST11-ONLY: refill, reuse, repeat — Dec 9 test bottles, never sold.',
    },
  });
  assert.equal(t4StratGen.status, 202);
  const t4WfId = t4StratGen.data.workflow?.id;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const check = await api(`/activities/${t4WfId}`, { token });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }
  const t4Strats = await api(`/brands/${brandId}/strategies`, { token });
  const t4Obj0 = String(t4Strats.data.strategies?.[0]?.versions?.[0]?.objectives?.[0] || '');
  assert.ok(t4Obj0.length > 0);
  assert.ok(t4Obj0.includes('TEST11 Brand Dec9'));
  assert.equal(/using the key message/i.test(t4Obj0), false);
  assert.equal(/^TEST11 objective Dec9:/i.test(t4Obj0), false);
});

test('23. Run 11 QA regressions: S3 explicit auto-sync OFF retention, V4 Create Post key message priority over newer claims, Z4 multi-post image attach & asset picker API, R7 2-channel LinkedIn+Instagram sim, and T4 brand-prefix objective synthesis', async () => {
  const uniq = Date.now() + 1101;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run11 Owner',
      email: `run11_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run11 Tenant ${uniq}`,
      businessName: 'Run11 Main Biz',
      brandName: 'TEST12 Brand Dec9',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'TEST12 Brand Dec9 circular refillable packaging',
      targetAudience: ['Urban eco shoppers'],
      marketingGoal: 'Grow TEST12 refill adoption',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });

  // V4 setup: confirm Key message FIRST, then add a newer general CLAIM fact afterwards
  const keyMsgFact = await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'key_message',
      title: 'Key message',
      value: 'TEST12-ONLY: refill, reuse, repeat — Dec 9 test bottles, never sold.',
      provenance: 'USER_CONFIRMED',
    },
  });
  assert.equal(keyMsgFact.status, 201);
  const warrantyFact = await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'approved_guarantee',
      title: 'Approved Guarantee',
      value: 'Backed by a 2-year leakproof replacement promise.',
      provenance: 'USER_CONFIRMED',
    },
  });
  assert.equal(warrantyFact.status, 201);

  // V4: Create/Generate Post must still use Key message verbatim even with a newer CLAIM fact in Brain
  const v4Create = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Everyday Refill Launch',
      objective: 'Introduce TEST12 refill bottles',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: false,
    },
  });
  assert.equal(v4Create.status, 201);
  const v4Item = v4Create.data.contentItem;
  const expectedKeyMsg = 'TEST12-ONLY: refill, reuse, repeat — Dec 9 test bottles, never sold.';
  assert.ok(String(v4Item.versions[0]?.coreCopy || '').includes(expectedKeyMsg));
  assert.ok(
    (v4Item.versions[0]?.platformVariants || []).every((v) => String(v.copy || '').includes(expectedKeyMsg)),
    'Create/Generate Post variants must preserve exact Key message verbatim'
  );

  // S3: Explicit syncVariantsFromCore=false saves CTA & coreCopy cleanly without altering platformVariants
  const s3Post = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Run11 Auto-Sync OFF Check',
      coreCopy: 'Original core copy.',
      cta: 'Refill with us!',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Original LI variant Refill with us!', cta: 'Refill with us!', hashtags: [], formatTip: '' },
        { platform: 'INSTAGRAM', copy: 'Original IG variant Refill with us!', cta: 'Refill with us!', hashtags: [], formatTip: '' },
      ],
      submitForApproval: false,
    },
  });
  assert.equal(s3Post.status, 201);
  const s3ItemId = s3Post.data.contentItem.id;
  const s3OffPatch = await api(`/content/${s3ItemId}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: 'Updated core copy only.',
      cta: 'Refill with us today!',
      syncVariantsFromCore: false,
      expectedVersion: 1,
    },
  });
  assert.equal(s3OffPatch.status, 200);
  const s3VerAfter = s3OffPatch.data.contentItem.versions[0];
  assert.equal(s3VerAfter.coreCopy, 'Updated core copy only.');
  assert.equal(s3VerAfter.cta, 'Refill with us today!');
  assert.equal(s3VerAfter.platformVariants[0].copy, 'Original LI variant Refill with us!');
  assert.equal(s3VerAfter.platformVariants[1].copy, 'Original IG variant Refill with us!');

  // Z4: Attaching an identical-checksum PNG to another post + POST /content/:id/assets must attach visibly on both
  const pngBuffer = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const a1 = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    contentItemId: v4Item.id,
    file: { buffer: pngBuffer, mimetype: 'image/png', originalname: 'test12.png', size: pngBuffer.length },
    runAiAnalysis: false,
    userId,
  });
  assert.ok(a1.id);
  const a2 = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    contentItemId: s3ItemId,
    file: { buffer: pngBuffer, mimetype: 'image/png', originalname: 'test12.png', size: pngBuffer.length },
    runAiAnalysis: false,
    userId,
  });
  assert.ok(a2.id);
  assert.equal(a2.contentItemId, s3ItemId);
  const thirdPost = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Run11 Third Post Asset Picker',
      coreCopy: 'Test picking existing asset.',
      platforms: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(thirdPost.status, 201);
  const pickerAttach = await api(`/content/${thirdPost.data.contentItem.id}/assets`, {
    method: 'POST',
    token,
    body: { assetId: a1.id },
  });
  assert.equal(pickerAttach.status, 201);
  assert.equal(pickerAttach.data.contentItem.assets.length, 1);

  // R7: Requested LinkedIn + Instagram/Meta 2-channel simulation honors requested channels (excludes Google Ads)
  const r7Direct = await api('/ad-simulations', {
    method: 'POST',
    token,
    body: {
      brandId,
      channel: 'MULTI_CHANNEL',
      channels: ['LINKEDIN_ADS', 'META_ADS'],
      durationDays: 30,
      totalBudget: 2500,
    },
  });
  assert.equal(r7Direct.status, 201);
  const directChannels = (r7Direct.data.simulation.scenarios?.channelBreakdown || []).map((c) => c.channel);
  assert.deepEqual(directChannels.sort(), ['LINKEDIN_ADS', 'META_ADS']);

  const r7Conv = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Run11 R7 2-Channel Chat Sim' },
  });
  assert.equal(r7Conv.status, 201);
  const r7ChatSim = await api(`/conversations/${r7Conv.data.conversation.id}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Simulate a $2,500 ad budget over 30 days on LinkedIn and Instagram' },
  });
  assert.equal(r7ChatSim.status, 201);
  const r7WfId = r7ChatSim.data.workflow?.id;
  assert.ok(r7WfId);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const check = await api(`/activities/${r7WfId}`, { token });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }
  const simsAfter = await api(`/ad-simulations?brandId=${brandId}`, { token });
  assert.equal(simsAfter.status, 200);
  const latestChatSim = simsAfter.data.simulations[0];
  const chatChannels = (latestChatSim?.scenarios?.channelBreakdown || []).map((c) => c.channel).sort();
  assert.deepEqual(chatChannels, ['INSTAGRAM_ADS', 'LINKEDIN_ADS']);

  // T4: Brand-prefixed objective prompt "TEST12 Brand Dec9: grow TEST12-only refill adoption" synthesizes cleanly
  const t4StratGen = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      objective: 'TEST12 Brand Dec9: grow TEST12-only refill adoption',
    },
  });
  assert.equal(t4StratGen.status, 202);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const check = await api(`/activities/${t4StratGen.data.workflow.id}`, { token });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(check.data?.activity?.status)) {
      break;
    }
  }
  const t4Strats = await api(`/brands/${brandId}/strategies`, { token });
  const t4Obj0 = String(t4Strats.data.strategies?.[0]?.versions?.[0]?.objectives?.[0] || '');
  assert.ok(t4Obj0.length > 0);
  assert.ok(t4Obj0.includes('TEST12 Brand Dec9'));
  assert.equal(/^TEST12 Brand Dec9:/i.test(t4Obj0), false);
});

test('24. Run 12 regressions: SVG full subtext wrapping & dedup (S7/R10/S1), distinct Instagram Ads simulation (R7), and strategy objective synthesis (T4)', async () => {
  const uniq = Date.now() + 1201;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run12 Owner',
      email: `run12_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run12 Tenant ${uniq}`,
      businessName: 'Run12 Main Biz',
      brandName: 'TEST13 Brand Dec10',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  const patchBrand = await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'Run 12 regression verification brand',
      toneOfVoice: 'Crisp, sustainability-focused',
      positioning: 'TEST13-only positioning for exhaustive end-to-end testing of SM Management on Dec 10.',
      targetAudience: ['Eco-conscious retail consumers'],
      marketingGoal: 'Drive brand awareness and starter refills',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(patchBrand.status, 200);

  // S7/R10 + S1: 3-line SVG subtext preserves full "on Dec 10." without clipping and dedups unlinked calls
  const fullSubtext = 'TEST13-only positioning for exhaustive end-to-end testing of SM Management on Dec 10.';
  const svg1 = await generateBrandVisualCardAsset({
    tenantId,
    businessId,
    brandId,
    headline: 'Sustainable practices with TEST13 Brand Dec10',
    subtext: fullSubtext,
    userId,
  });
  assert.ok(svg1.id);
  const svgText = String(svg1.aiMetadata?.svgContent || '');
  assert.ok(svgText.includes('Dec 10.'), `Expected full subtext in SVG, got: ${svg1.aiMetadata?.subtext}`);
  assert.equal(String(svg1.aiMetadata?.subtext || '').includes('...'), false);

  const svgDup = await generateBrandVisualCardAsset({
    tenantId,
    businessId,
    brandId,
    headline: 'Sustainable practices with TEST13 Brand Dec10!',
    subtext: fullSubtext,
    userId,
  });
  assert.equal(svgDup.id, svg1.id);

  // R7: LinkedIn + Instagram 2-channel and single-channel Instagram Ads model INSTAGRAM_ADS distinctly
  const igSingle = await api('/ad-simulations', {
    method: 'POST',
    token,
    body: {
      brandId,
      channel: 'INSTAGRAM_ADS',
      durationDays: 30,
      totalBudget: 1500,
    },
  });
  assert.equal(igSingle.status, 201);
  assert.equal(igSingle.data.simulation.scenarios?.displayChannel, 'INSTAGRAM_ADS');
  assert.deepEqual(
    (igSingle.data.simulation.scenarios?.channelBreakdown || []).map((c) => c.channel),
    ['INSTAGRAM_ADS']
  );

  const liIg2Ch = await api('/ad-simulations', {
    method: 'POST',
    token,
    body: {
      brandId,
      channel: 'MULTI_CHANNEL',
      channels: ['LINKEDIN_ADS', 'INSTAGRAM_ADS'],
      durationDays: 30,
      totalBudget: 2500,
    },
  });
  assert.equal(liIg2Ch.status, 201);
  const twoChBreakdown = liIg2Ch.data.simulation.scenarios?.channelBreakdown || [];
  assert.deepEqual(twoChBreakdown.map((c) => c.channel).sort(), ['INSTAGRAM_ADS', 'LINKEDIN_ADS']);
  const igSlice = twoChBreakdown.find((c) => c.channel === 'INSTAGRAM_ADS');
  assert.equal(igSlice?.channelLabel, 'Instagram Ads');
  const igSnap = (liIg2Ch.data.simulation.benchmarkSnapshot || []).find((b) => b.channel === 'INSTAGRAM_ADS');
  assert.ok(igSnap);

  // T4: Long strategy prompt with attachment names/key message synthesizes cleanly without verbatim echo in objectives[0]
  const longObjectivePrompt =
    'Create a marketing strategy for TEST13 Brand Dec10 to drive awareness using the attached TEST13-upload-Dec10.txt and key message "TEST13-ONLY: refill, reuse, repeat (never sold)."';
  const stratRes = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: { generateWithAi: true, objective: longObjectivePrompt },
  });
  assert.equal(stratRes.status, 202);
  let stratStatus = 'UNKNOWN';
  for (let i = 0; i < 120; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const check = await api(`/activities/${stratRes.data.workflow.id}`, { token });
    stratStatus = check.data?.activity?.status || stratStatus;
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(stratStatus)) {
      break;
    }
  }
  assert.ok(['COMPLETED', 'WAITING_FOR_USER'].includes(stratStatus), `Unexpected strategy workflow status: ${stratStatus}`);
  const stratList = await api(`/brands/${brandId}/strategies`, { token });
  const obj0 = String(stratList.data.strategies?.[0]?.versions?.[0]?.objectives?.[0] || '');
  assert.ok(obj0.length > 0);
  assert.equal(obj0.toLowerCase().includes('test13-upload-dec10.txt'), false);
  assert.equal(/\(never\s+sold\)/i.test(obj0), false);
});

test('25. Run 13 regressions: Pick Asset SVG deduplication in brand gallery (S1/Z4), linked-asset cleanup on delete, and draft v2 single submit (Z5)', async () => {
  const uniq = Date.now() + 1301;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run13 Owner',
      email: `run13_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run13 Tenant ${uniq}`,
      businessName: 'Run13 Main Biz',
      brandName: 'TEST14 Brand Dec10',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const brandId = reg.data.defaultBrandId;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Create Post 1 with AI Visual Card SVG + Post 2 without visual card
  const post1 = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      generateVisualCard: true,
      topic: 'TEST14 Refill Story Dec10',
      coreCopy: 'Refill story core copy v1 for TEST14 launch.',
      cta: 'Switch to refills',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: false,
    },
  });
  assert.equal(post1.status, 201);
  const post1Id = post1.data.contentItem.id;
  const svgAssetId = post1.data.contentItem.assets?.[0]?.id;
  assert.ok(svgAssetId);

  const post2 = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      generateVisualCard: false,
      topic: 'Launch of TEST14 Brand Dec10',
      coreCopy: 'Launch core copy v1',
      platforms: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(post2.status, 201);
  const post2Id = post2.data.contentItem.id;

  // S1 + Z4: Attaching Post 1's SVG to Post 2 keeps Post 2 attached AND deduplicates brand Creative Assets gallery
  const attachRes = await api(`/content/${post2Id}/assets`, {
    method: 'POST',
    token,
    body: { assetId: svgAssetId },
  });
  assert.equal(attachRes.status, 201);
  assert.equal(attachRes.data.contentItem.assets.length, 1);
  assert.equal(attachRes.data.asset.aiMetadata?.linkedFromAssetId, svgAssetId);

  const brandAssetsAfterAttach = await api(`/brands/${brandId}/assets`, { token });
  assert.equal(brandAssetsAfterAttach.status, 200);
  assert.equal(brandAssetsAfterAttach.data.assets.length, 1);
  assert.equal(brandAssetsAfterAttach.data.assets[0].id, svgAssetId);

  // Deleting canonical SVG cleans up linked clone too so it doesn't reappear as a duplicate
  const delAsset = await api(`/assets/${svgAssetId}`, { method: 'DELETE', token });
  assert.equal(delAsset.status, 200);
  const brandAssetsAfterDel = await api(`/brands/${brandId}/assets`, { token });
  assert.equal(brandAssetsAfterDel.status, 200);
  assert.equal(brandAssetsAfterDel.data.assets.length, 0);

  // Z5: Submit DRAFT -> IN_REVIEW on single POST without double-submit needed
  const submitPost1 = await api(`/content/${post1Id}/submit`, { method: 'POST', token });
  assert.equal(submitPost1.status, 200);
  assert.equal(submitPost1.data.approval?.status, 'PENDING');
  const post1Check = await api(`/content/${post1Id}`, { token });
  assert.equal(post1Check.data.contentItem.status, 'IN_REVIEW');
});

test('26. Run 14 regressions: concurrent notification serialization (S1), ACTIVATED proposal delete + single audit (T8), word-boundary strategy title (Z9), and prose URL fact title (R12)', async () => {
  const uniq = Date.now() + 1401;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run14 Owner',
      email: `run14_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run14 Tenant ${uniq}`,
      businessName: 'Run14 Main Biz',
      brandName: 'TEST15 Brand Dec10',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'TEST15 Brand Dec10 sustainable refill bottles',
      targetAudience: ['Social media sustainability leads'],
      marketingGoal: 'Drive TEST15 trial adoption',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });

  // S1: Concurrent createNotification calls for same workflow produce a single notification
  const wfUuid = '00000000-0000-4000-8000-000000001401';
  await Promise.all([
    createNotification({
      tenantId,
      businessId,
      brandId,
      type: 'WORKFLOW_COMPLETED',
      title: 'Completed: Ad Budget Simulation (MULTI_CHANNEL) — TEST15 Brand Dec10',
      message: 'Simulation completed.',
      linkPath: '/activities',
      metadata: { workflowId: wfUuid },
    }),
    createNotification({
      tenantId,
      businessId,
      brandId,
      type: 'WORKFLOW_COMPLETED',
      title: 'Completed: Ad Budget Simulation (MULTI_CHANNEL) — TEST15 Brand Dec10',
      message: 'Simulation completed.',
      linkPath: '/activities',
      metadata: { workflowId: wfUuid },
    }),
  ]);
  const notifRes = await api('/notifications', { token });
  assert.equal(notifRes.status, 200);
  const simNotifs = (notifRes.data.notifications || []).filter((n) => n.metadata?.workflowId === wfUuid);
  assert.equal(simNotifs.length, 1);

  // T8 + S1 audit: ACTIVATED skill proposal can be deleted cleanly and concurrent delete emits at most one audit entry
  const skillsRes = await api(`/skills?brandId=${brandId}`, { token });
  const targetSkill = skillsRes.data.skills.find((s) => s.code === 'audience_segmentation') || skillsRes.data.skills[0];
  assert.ok(targetSkill);
  const propRes = await api('/learning/proposals', {
    method: 'POST',
    token,
    body: { skillId: targetSkill.id, brandId, scope: 'BRAND' },
  });
  assert.equal(propRes.status, 201);
  const proposalId = propRes.data.proposal.id;
  const evalRes = await api(`/learning/proposals/${proposalId}/evaluate`, { method: 'POST', token });
  assert.equal(evalRes.status, 200);
  assert.equal(evalRes.data.proposal.status, 'READY_FOR_APPROVAL');
  const approveRes = await api(`/learning/proposals/${proposalId}/approve`, { method: 'POST', token });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.skill.activeVersionNumber, 2);

  const [del1, del2] = await Promise.all([
    api(`/learning/proposals/${proposalId}`, { method: 'DELETE', token }),
    api(`/learning/proposals/${proposalId}`, { method: 'DELETE', token }),
  ]);
  assert.ok([del1.status, del2.status].includes(200));
  const auditRes = await api(`/audit-logs?brandId=${brandId}`, { token });
  const delLogs = (auditRes.data.auditLogs || []).filter(
    (l) => l.action === 'LEARNING_PROPOSAL_DELETED' && l.objectId === proposalId
  );
  assert.equal(delLogs.length, 1);
  const skillsAfterDel = await api(`/skills?brandId=${brandId}`, { token });
  const updatedSkill = skillsAfterDel.data.skills.find((s) => s.code === targetSkill.code);
  assert.equal(updatedSkill.activeVersionNumber, 2);

  // Z9: Strategy title uses word boundary up to ~105 chars (never slices mid-word at 56 chars like "among tes")
  const z9Strat = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      objective:
        'Expand measurable TEST15 Brand Dec10 awareness among test users on LinkedIn and Instagram and drive trial adoption',
    },
  });
  assert.equal(z9Strat.status, 202);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 350));
    const act = await api(`/activities/${z9Strat.data.workflow.id}`, { token });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(act.data?.activity?.status)) {
      break;
    }
  }
  const stratRes = await api(`/brands/${brandId}/strategies`, { token });
  const z9Title = String(stratRes.data.strategies?.[0]?.title || '');
  assert.ok(z9Title.length > 0);
  assert.equal(/\bamong tes$/i.test(z9Title), false);
  assert.equal(/\bclarity, a$/i.test(z9Title), false);

  // R12: Statement extraction from prose avoids templated "Profile Insight 1" titles
  const proseExtracted = await extractProposedFactsFromText({
    text: 'Example Domain. This domain is for use in documentation examples without needing permission. Avoid use in operations.',
    brandName: 'TEST15 Brand Dec10',
    defaultScope: 'BRAND',
  });
  assert.ok(proseExtracted.facts.length >= 1);
  assert.equal(proseExtracted.facts.some((f) => /^Profile Insight \d+$/i.test(f.title)), false);
});

test('27. Code-analysis P0-P2 regressions (security env, health commit, PLATFORM guard, rubric discrimination, idempotent delete, SVG & title word boundaries)', async () => {
  const uniq = Date.now() + 27;

  // P0-1: /health includes commit & environment
  const originUrl = baseUrl.replace(/\/api\/v1$/, '');
  const healthRes = await fetch(`${originUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'ok');
  assert.ok(typeof healthJson.commit === 'string' && healthJson.commit.length > 0);

  // P0-4: Production env validator fails loudly on default/weak secrets
  assert.throws(() =>
    validateProductionSecurityEnv({
      nodeEnv: 'production',
      jwtSecret: 'dev-secret-change-in-production',
      tokenEncryptionKey: 'a'.repeat(64),
    })
  );
  assert.throws(() =>
    validateProductionSecurityEnv({
      nodeEnv: 'production',
      jwtSecret: 'strong-prod-secret-value-at-least-32-chars',
      tokenEncryptionKey: '0'.repeat(64),
    })
  );
  assert.doesNotThrow(() =>
    validateProductionSecurityEnv({
      nodeEnv: 'production',
      jwtSecret: 'strong-prod-secret-value-at-least-32-chars',
      tokenEncryptionKey: 'f'.repeat(64),
    })
  );

  // Register workspace & invite an OPERATOR
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'P0P2 Owner',
      email: `p0p2_owner_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `P0P2 Co ${uniq}`,
      businessName: 'P0P2 Biz',
      brandName: 'P0P2 Brand',
    },
  });
  assert.equal(reg.status, 201);
  createdTenantIds.push(reg.data.tenant.id);
  const ownerToken = reg.data.token;
  const brandId = reg.data.defaultBrandId;

  await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token: ownerToken,
    body: {
      description: 'P0P2 Brand B2B workflow automation suite',
      targetAudience: ['B2B operations teams'],
      marketingGoal: 'Grow organic B2B demos',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN'],
    },
  });

  const opInvite = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: {
      name: 'P0P2 Operator',
      email: `p0p2_op_${uniq}@test.local`,
      password: 'Password123!',
      role: 'OPERATOR',
    },
  });
  assert.equal(opInvite.status, 201);
  const opLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: `p0p2_op_${uniq}@test.local`, password: 'Password123!' },
  });
  assert.equal(opLogin.status, 200);
  const opToken = opLogin.data.token;

  const skillsRes = await api(`/skills?brandId=${brandId}`, { token: ownerToken });
  const targetSkill = skillsRes.data.skills.find((s) => s.code === 'social_post_generation') || skillsRes.data.skills[0];
  assert.ok(targetSkill);

  // P1-7: Close PLATFORM scope leak — block PLATFORM proposals from brand-scoped calls & non-admin roles
  const brandScopedPlatformRes = await api('/learning/proposals', {
    method: 'POST',
    token: ownerToken,
    body: { skillId: targetSkill.id, brandId, scope: 'PLATFORM' },
  });
  assert.equal(brandScopedPlatformRes.status, 403);

  const opPlatformRes = await api('/learning/proposals', {
    method: 'POST',
    token: opToken,
    body: { skillId: targetSkill.id, scope: 'PLATFORM' },
  });
  assert.equal(opPlatformRes.status, 403);

  // P1-8: Discriminating deterministic rubric rejects vague shallow instructions vs strong baseline
  const rubricFixtures = [
    { id: 'f1', name: 'Brand scope check' },
    { id: 'f2', name: 'Evidence & provenance check' },
    { id: 'f3', name: 'Approval gate check' },
  ];
  const weakRubric = deterministicRubricScore(
    'Make social posts catchier and more fun for followers.',
    'Respect brand isolation, keep claims grounded in confirmed facts, and require human approval.',
    rubricFixtures,
    'social_post_generation'
  );
  assert.equal(weakRubric.fixtureResults.every((f) => f.passed), false);

  const strongRubric = deterministicRubricScore(
    'Maintain strict brand isolation, cite confirmed Brand Brain evidence explicitly separating verified facts from assumptions, preserve human approval review gates, and tailor specific channel rationale for the target audience.',
    'Draft social copy aligned to confirmed facts.',
    rubricFixtures,
    'social_post_generation'
  );
  assert.equal(strongRubric.fixtureResults.every((f) => f.passed), true);

  // P0-2 & P0-3: DELETE /learning/proposals/:id honors idempotency-key & logs preservedActiveVersion
  const propCreate = await api('/learning/proposals', {
    method: 'POST',
    token: ownerToken,
    body: { skillId: targetSkill.id, brandId, scope: 'BRAND' },
  });
  assert.equal(propCreate.status, 201);
  const proposalId = propCreate.data.proposal.id;
  await api(`/learning/proposals/${proposalId}/evaluate`, { method: 'POST', token: ownerToken });
  await api(`/learning/proposals/${proposalId}/approve`, { method: 'POST', token: ownerToken });

  const idemHeaders = { 'idempotency-key': `del-idem-${uniq}` };
  const delFirst = await api(`/learning/proposals/${proposalId}`, {
    method: 'DELETE',
    token: ownerToken,
    headers: idemHeaders,
  });
  const delReplay = await api(`/learning/proposals/${proposalId}`, {
    method: 'DELETE',
    token: ownerToken,
    headers: idemHeaders,
  });
  assert.equal(delFirst.status, 200);
  assert.equal(delReplay.status, 200);
  assert.equal(delReplay.data.idempotentReplay, true);

  const auditRes = await api(`/audit-logs?brandId=${brandId}`, { token: ownerToken });
  const delLog = (auditRes.data.auditLogs || []).find(
    (l) => l.action === 'LEARNING_PROPOSAL_DELETED' && l.objectId === proposalId
  );
  assert.ok(delLog);
  assert.equal(delLog.details?.previousStatus, 'ACTIVATED');
  assert.equal(delLog.details?.preservedActiveVersion, 2);

  // P1-6: wrapSvgLines fits cleanly without "..." and ellipsizes overflow at word boundary + Template Preview card metadata
  const fitting = wrapSvgLines('Simple refill bottles reduce single-use waste every morning.', 54, 3);
  assert.equal(fitting.join(' ').includes('...'), false);
  const overflowing = wrapSvgLines(
    'Reusable sustainable refill packaging systems eliminate excessive household plastic waste across daily kitchen and laundry routines everywhere you live and work today.',
    32,
    2
  );
  assert.equal(overflowing.length, 2);
  assert.equal(overflowing[1].endsWith('...'), true);

  const cardAsset = await generateBrandVisualCardAsset({
    tenantId: reg.data.tenant.id,
    businessId: reg.data.defaultBusinessId,
    brandId,
    headline: 'Refill Reuse Repeat Every Day',
    subtext: 'Simple refill bottles reduce single-use plastic waste.',
    userId: reg.data.user.id,
  });
  assert.equal(cardAsset.aiMetadata?.renderMode, 'TEMPLATE_SVG');
  assert.equal(cardAsset.aiMetadata?.isTemplatePreview, true);
  assert.ok(String(cardAsset.aiMetadata?.svgContent || '').includes('Template Preview'));

  // P1-5: Content AI offlineFallback trims topicTitle at word boundary & Strategy records degraded generation_mode
  const longTopicRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token: ownerToken,
    body: {
      topic: 'How sustainable refillable cleaning bottles eliminate excess single-use household waste every single week',
      platforms: ['LINKEDIN'],
      generateWithAi: true,
      submitForApproval: false,
    },
  });
  assert.equal(longTopicRes.status, 201);
  assert.equal(/\bsingle-$|\bhouseho$/i.test(longTopicRes.data.contentItem.topic), false);

  const stratCreate = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token: ownerToken,
    body: { generateWithAi: true, objective: 'Grow organic B2B demos using verified refill case studies' },
  });
  assert.equal(stratCreate.status, 202);
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const act = await api(`/activities/${stratCreate.data.workflow.id}`, { token: ownerToken });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED'].includes(act.data?.activity?.status)) break;
  }
  const stratList = await api(`/brands/${brandId}/strategies`, { token: ownerToken });
  const latestQc = stratList.data.strategies?.[0]?.versions?.[0]?.qualityChecks || [];
  const genModeQc = latestQc.find((q) => q.check === 'generation_mode');
  assert.ok(genModeQc);
  assert.equal(genModeQc.status, 'WARN');
});

test('28. Run 15 QA regressions: Z10 rapid double-submit dedup, S7 word-boundary campaign titles, S9/V4 campaign & initial content verbatim Key Message, R12 clean prose fact title, Z12 interaction EXPORTED', async () => {
  const uniq = Date.now() + 28;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run15 Tester',
      email: `run15_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run15 Co ${uniq}`,
      businessName: 'Run15 Initial Biz',
      brandName: 'Run15 Initial Brand',
    },
  });
  assert.equal(reg.status, 201);
  createdTenantIds.push(reg.data.tenant.id);
  const token = reg.data.token;

  // Z10: Rapid double-submit on Business & Brand collapses to single created entity
  const [biz1, biz2] = await Promise.all([
    api('/businesses', { method: 'POST', token, body: { name: `TEST16 Business ${uniq}` } }),
    api('/businesses', { method: 'POST', token, body: { name: `TEST16 Business ${uniq}` } }),
  ]);
  const bizId = biz1.data.business?.id || biz2.data.business?.id;
  assert.ok(bizId);
  const meAfterBiz = await api('/me', { token });
  const matchingBiz = (meAfterBiz.data.businesses || []).filter(
    (b) => b.name === `TEST16 Business ${uniq}`
  );
  assert.equal(matchingBiz.length, 1);

  const [br1, br2] = await Promise.all([
    api(`/businesses/${bizId}/brands`, {
      method: 'POST',
      token,
      body: {
        name: 'TEST16 Brand Dec10',
        positioning: 'Sustainable home-care refills without single-use plastics.',
        preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
      },
    }),
    api(`/businesses/${bizId}/brands`, {
      method: 'POST',
      token,
      body: {
        name: 'TEST16 Brand Dec10',
        positioning: 'Sustainable home-care refills without single-use plastics.',
        preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
      },
    }),
  ]);
  const brId = br1.data.brand?.id || br2.data.brand?.id;
  assert.ok(brId);
  const meAfterBr = await api('/me', { token });
  const parentBiz = (meAfterBr.data.businesses || []).find((b) => b.id === bizId);
  const matchingBrands = (parentBiz?.brands || []).filter((b) => b.name === 'TEST16 Brand Dec10');
  assert.equal(matchingBrands.length, 1);

  // Z10: Rapid double-submit on Performance Metric Import collapses to single row
  const metricPayload = {
    brandId: brId,
    sourceType: 'MANUAL',
    periodStart: '2026-11-10',
    periodEnd: '2026-12-10',
    rows: [{ platform: 'INSTAGRAM', label: 'Run15 Double Click', impressions: 8000, engagements: 360, clicks: 180, leads: 10, spend: 280 }],
  };
  const [imp1, imp2] = await Promise.all([
    api('/performance/imports', { method: 'POST', token, body: metricPayload }),
    api('/performance/imports', { method: 'POST', token, body: metricPayload }),
  ]);
  assert.ok([200, 201].includes(imp1.status));
  assert.ok([200, 201].includes(imp2.status));
  const perfAfter = await api(`/brands/${brId}/performance`, { token });
  assert.equal(perfAfter.data.metrics.length, 1);

  // S9 / R6 & V4: Confirm Key Message in Brain & generate 4-week campaign via chat
  const keyMessage = 'TEST16-ONLY: refill, reuse, repeat — Dec 10 test bottles, never sold.';
  await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId: bizId,
      brandId: brId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'key_message',
      title: 'Key Message',
      value: keyMessage,
      provenance: 'USER_CONFIRMED',
    },
  });

  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId: brId, title: 'Run15 Campaign Thread' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;
  const campChat = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: {
      message:
        'Plan a 4-week product launch campaign across LinkedIn and Instagram for TEST16 Brand Dec10 to drive initial trial signups.',
    },
  });
  assert.equal(campChat.status, 201);
  const wfId = campChat.data.workflow?.id;
  assert.ok(wfId);
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const act = await api(`/activities/${wfId}`, { token });
    if (['COMPLETED', 'WAITING_FOR_USER', 'FAILED'].includes(act.data?.activity?.status)) break;
  }

  // S7 + S9: Campaign name ends on complete word (no "across Linked" cut) AND coreMessage carries exact Key Message
  const campList = await api(`/brands/${brId}/campaigns`, { token });
  assert.ok(campList.data.campaigns.length >= 1);
  const camp = campList.data.campaigns[0];
  assert.equal(/\bacross Linked$/i.test(camp.name), false);
  assert.equal(camp.versions[0].coreMessage, keyMessage);

  // V4: Initial AI-generated campaign launch content & Content Studio direct generate contain exact Key Message verbatim
  const contentList = await api(`/brands/${brId}/content`, { token });
  assert.ok(contentList.data.contentItems.length >= 1);
  const aiItem = contentList.data.contentItems[0];
  assert.ok(String(aiItem.versions[0].coreCopy || '').includes(keyMessage));
  assert.ok(
    (aiItem.versions[0].platformVariants || []).every((v) => String(v.copy || '').includes(keyMessage))
  );

  // R12: Clean URL prose extraction never produces "Example Domain This domain is"
  const proseFacts = await extractProposedFactsFromText({
    text: 'Example Domain\nThis domain is for use in illustrative examples in documents without needing prior permission.',
    brandName: 'TEST16 Brand Dec10',
    defaultScope: 'BRAND',
  });
  assert.ok(proseFacts.facts.length >= 1);
  assert.equal(
    proseFacts.facts.some((f) => /\bThis domain is$/i.test(f.title)),
    false
  );

  // Z12: Interaction Approve for Manual Export moves status to EXPORTED cleanly
  const intRes = await api(`/brands/${brId}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'DM',
      authorName: 'Maya',
      messageText: 'Can you share team pricing details for 25 bottles?',
    },
  });
  assert.equal(intRes.status, 201);
  assert.equal(intRes.data.interaction.status, 'DRAFTED');
  const exportRes = await api(`/interactions/${intRes.data.interaction.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'EXPORTED' },
  });
  assert.equal(exportRes.status, 200);
  assert.equal(exportRes.data.interaction.status, 'EXPORTED');
});


test('29. Agency Manager first-screen briefing API, relationship memory, conversational fact capture, consultative mode & isolation', async () => {
  const uniq = Date.now() + 929;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Santosh Founder',
      email: `santosh_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `FirstScreen Co ${uniq}`,
      businessName: 'Verdant Home Test',
      brandName: 'Verdant Spray',
    },
  });
  assert.equal(reg.status, 201);
  createdTenantIds.push(reg.data.tenant.id);

  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandAId = reg.data.defaultBrandId;

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Isolated Brand B' },
  });
  assert.equal(brandBRes.status, 201);
  const brandBId = brandBRes.data.brand.id;

  // Initial briefing for sparse onboarding brand (honest zero-metrics, 3 cards)
  const initialBrief = await api(`/brands/${brandAId}/agency-briefing`, { token });
  assert.equal(initialBrief.status, 200);
  const b1 = initialBrief.data.briefing;
  assert.equal(b1.userFirstName, 'Santosh');
  assert.equal(b1.needsOnboarding, true);
  assert.equal(b1.cards.length, 3);
  assert.equal(b1.cards[0].id, 'review');
  assert.equal(b1.cards[2].id, 'performance');
  assert.match(b1.cards[2].description, /No metrics imported yet/i);
  assert.equal(b1.memorySnapshot.metricsCount, 0);

  // Create conversation and test consultative PROFILE_UPDATE + CLARIFICATION + CONSULTATIVE_REPLY
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId: brandAId, title: 'Santosh Onboarding Session' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;

  const shareFactsMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: {
      message:
        'We sell refillable home sprays, our target audience is eco-conscious families in Canada, and our goal is 500 monthly subscriptions.',
    },
  });
  assert.equal(shareFactsMsg.status, 201);
  assert.equal(shareFactsMsg.data.assistantMessage.intent, 'PROFILE_UPDATE');
  assert.ok((shareFactsMsg.data.assistantMessage.structuredPayload?.savedFacts || []).length >= 2);

  // FR-ON-3: Chat-extracted facts remain PENDING_CONFIRMATION until explicitly confirmed
  const brainAfterShare = await api(`/brands/${brandAId}/brain`, { token });
  assert.equal(brainAfterShare.status, 200);
  assert.ok(brainAfterShare.data.pendingFacts.length >= 2);
  assert.ok(brainAfterShare.data.pendingFacts.some((f) => /Canada|families/i.test(f.value)));
  assert.equal(brainAfterShare.data.confirmedFacts.some((f) => /Canada|families/i.test(f.value)), false);

  const confirmFactsRes = await api('/brain/confirm-pending', {
    method: 'POST',
    token,
    body: { brandId: brandAId },
  });
  assert.equal(confirmFactsRes.status, 200);
  const brainAfterConfirm = await api(`/brands/${brandAId}/brain`, { token });
  assert.ok(brainAfterConfirm.data.confirmedFacts.length >= 2);
  assert.ok(brainAfterConfirm.data.confirmedFacts.some((f) => /Canada|families/i.test(f.value)));

  // Vague 3-word "Plan a campaign" asks a focused consultative question instead of blindly spawning
  const vagueCampMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Plan a campaign' },
  });
  assert.equal(vagueCampMsg.status, 201);
  assert.equal(vagueCampMsg.data.workflow, null);
  assert.equal(vagueCampMsg.data.assistantMessage.structuredPayload?.type, 'CLARIFICATION_CARD');

  // Consultative starter ask provides plain business guidance + workspace links + follow-ups without exposing agent IDs
  const adviceMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Suggest next marketing focus' },
  });
  assert.equal(adviceMsg.status, 201);
  assert.equal(adviceMsg.data.workflow, null);
  assert.equal(adviceMsg.data.assistantMessage.structuredPayload?.type, 'CONSULTATIVE_REPLY');
  assert.ok((adviceMsg.data.assistantMessage.structuredPayload?.links || []).length >= 1);
  assert.ok((adviceMsg.data.assistantMessage.structuredPayload?.suggestedActions || []).length >= 1);
  assert.equal(/\b(?:campaign_planner|content_creator|marketing_strategist)\b/.test(adviceMsg.data.assistantMessage.content), false);

  // Add 1 pending content approval, 1 campaign, and 2 metric periods (+28% genuine engagement delta)
  const contentRes = await api(`/brands/${brandAId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Verdant Spring Refill Drop',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      coreCopy: 'Switch to reusable glass home care.',
      cta: 'Order starter kit',
    },
  });
  assert.equal(contentRes.status, 201);
  const subRes = await api(`/content/${contentRes.data.contentItem.id}/submit`, {
    method: 'POST',
    token,
  });
  assert.equal(subRes.status, 200);

  const campRes = await api(`/brands/${brandAId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      name: 'Spring Refill Launch',
      objective: 'Drive refill starter kit trials',
      audience: 'Eco-conscious families',
      coreMessage: 'Switch to reusable glass home care.',
      offerCta: 'Order starter kit',
      channels: ['INSTAGRAM', 'LINKEDIN'],
    },
  });
  assert.equal(campRes.status, 201);

  const imp1 = await api('/performance/imports', {
    method: 'POST',
    token,
    body: {
      brandId: brandAId,
      sourceType: 'MANUAL',
      periodStart: '2026-10-01',
      periodEnd: '2026-10-15',
      rows: [{ platform: 'INSTAGRAM', label: 'Oct Window', impressions: 5000, engagements: 100, clicks: 40, spend: 100 }],
    },
  });
  assert.equal(imp1.status, 201);

  const imp2 = await api('/performance/imports', {
    method: 'POST',
    token,
    body: {
      brandId: brandAId,
      sourceType: 'MANUAL',
      periodStart: '2026-11-01',
      periodEnd: '2026-11-15',
      rows: [{ platform: 'INSTAGRAM', label: 'Nov Window', impressions: 6400, engagements: 128, clicks: 55, spend: 110 }],
    },
  });
  assert.equal(imp2.status, 201);

  const updatedBriefRes = await api(`/brands/${brandAId}/agency-briefing`, { token });
  assert.equal(updatedBriefRes.status, 200);
  const b2 = updatedBriefRes.data.briefing;
  assert.equal(b2.needsOnboarding, false);
  assert.equal(b2.cards[0].title, 'Needs your decision');
  assert.match(b2.cards[0].description, /1 post is awaiting your feedback/i);
  assert.equal(b2.cards[1].title, 'We recommend');
  assert.match(b2.cards[1].description, /Spring Refill Launch/);
  assert.equal(b2.cards[2].title, 'Results');
  assert.match(b2.cards[2].description, /up by 28%/i);

  // Verify strict Brand B isolation and restricted member RBAC enforcement
  const brandBBrief = await api(`/brands/${brandBId}/agency-briefing`, { token });
  assert.equal(brandBBrief.status, 200);
  assert.equal(brandBBrief.data.briefing.memorySnapshot.pendingApprovalsCount, 0);
  assert.equal(brandBBrief.data.briefing.memorySnapshot.campaignsCount, 0);
  assert.equal(brandBBrief.data.briefing.memorySnapshot.metricsCount, 0);

  const invOp = await api('/team/members', {
    method: 'POST',
    token,
    body: {
      name: 'BrandB Operator',
      email: `op_b_${uniq}@test.local`,
      password: 'Password123!',
      role: 'OPERATOR',
    },
  });
  assert.equal(invOp.status, 201);
  // Restrict brandAId via BrandMembership to the Owner; Operator has no membership on brandAId -> 403
  const assignOwner = await api(`/brands/${brandAId}/members`, {
    method: 'POST',
    token,
    body: { userId: reg.data.user.id, role: 'OWNER' },
  });
  assert.equal(assignOwner.status, 201);
  const opLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: `op_b_${uniq}@test.local`, password: 'Password123!' },
  });
  assert.equal(opLogin.status, 200);
  const forbiddenBrief = await api(`/brands/${brandAId}/agency-briefing`, { token: opLogin.data.token });
  assert.equal(forbiddenBrief.status, 403);
  const ownerStillAllowed = await api(`/brands/${brandAId}/agency-briefing`, { token });
  assert.equal(ownerStillAllowed.status, 200);
});


test('30. Approved strategy advances smoothly to campaign & content plan instead of looping back into STRATEGY', async () => {
  const uniq = Date.now() + 930;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Strategy Advance Owner',
      email: `strat_adv_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Advance Co ${uniq}`,
      businessName: 'Advance Home Co',
      brandName: 'Advance Brand',
    },
  });
  assert.equal(reg.status, 201);
  createdTenantIds.push(reg.data.tenant.id);

  const token = reg.data.token;
  const brandId = reg.data.defaultBrandId;

  const patchAdvanceBrand = await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'Subscription refillable home care products for eco-conscious homeowners',
      targetAudience: ['Eco-conscious homeowners'],
      marketingGoal: 'Grow recurring home-care subscriptions',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(patchAdvanceBrand.status, 200);

  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Strategy Progression Thread' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;

  // 1. Create and approve initial strategy
  const stratReq = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Create a marketing strategy focused on subscription growth for eco-conscious homeowners' },
  });
  assert.equal(stratReq.status, 201);
  assert.equal(stratReq.data.assistantMessage.intent, 'STRATEGY');
  const stratWfId = stratReq.data.workflow?.id;
  assert.ok(stratWfId);

  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    const act = await api(`/activities/${stratWfId}`, { token });
    if (['WAITING_FOR_USER', 'COMPLETED', 'FAILED'].includes(act.data?.activity?.status)) break;
  }

  const appsBefore = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  const stratApp = appsBefore.data.approvals.find((a) => a.objectType === 'STRATEGY');
  assert.ok(stratApp);
  const decRes = await api(`/approvals/${stratApp.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Looks great', activateStrategy: true },
  });
  assert.equal(decRes.status, 200);
  const autoCampWfId = decRes.data.approval?.dispatchedWorkflow?.id;
  assert.ok(autoCampWfId, 'Approving Strategy must automatically dispatch Campaign workflow');

  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const act = await api(`/activities/${autoCampWfId}`, { token });
    if (['WAITING_FOR_USER', 'COMPLETED', 'FAILED'].includes(act.data?.activity?.status)) break;
  }

  const campsAuto = await api(`/brands/${brandId}/campaigns`, { token });
  assert.equal(campsAuto.data.campaigns.length, 1);

  // Verify proactive Agency Manager handoff was posted into originating conversation with next-step actions
  const convAfterApprove = await api(`/conversations/${convId}/messages`, { token });
  assert.ok(
    convAfterApprove.data.messages.some(
      (m) =>
        m.role === 'AGENCY_MANAGER' &&
        /approved and active/i.test(m.content) &&
        Array.isArray(m.structuredPayload?.suggestedActions) &&
        m.structuredPayload.suggestedActions.length >= 2
    )
  );

  // 2. Ask Card 2 / campaign opportunity prompt -> stays CONSULTATIVE (never spawns duplicate STRATEGY)
  const card2Brief = await api(`/brands/${brandId}/agency-briefing`, { token });
  assert.equal(card2Brief.status, 200);
  const oppCardPrompt = card2Brief.data.briefing.cards[1].prompt;
  const oppRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: oppCardPrompt },
  });
  assert.equal(oppRes.status, 201);
  assert.equal(oppRes.data.workflow, null);
  assert.equal(oppRes.data.assistantMessage.intent, 'GENERAL_QUESTION');
  assert.equal(oppRes.data.assistantMessage.structuredPayload?.type, 'CONSULTATIVE_REPLY');

  // 3. Also test quoting an existing active strategy verbatim in next-step question -> stays GENERAL_QUESTION
  const askNextRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: {
      message:
        'Based on our active strategy "Advance marketing strategy is approved. What are the next steps", recommend a focused campaign opportunity with rationale and next steps.',
    },
  });
  assert.equal(askNextRes.status, 201);
  assert.equal(askNextRes.data.workflow, null);
  assert.equal(askNextRes.data.assistantMessage.intent, 'GENERAL_QUESTION');

  const stratsMid = await api(`/brands/${brandId}/strategies`, { token });
  assert.equal(stratsMid.data.strategies.length, 1);

  // 4. Direct instruction: "we have the marketing strategy generated and approved. Now it should move to next steps." -> Advances downstream (never regenerates STRATEGY!)
  const advanceToPlan = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'So we have the marketing strategy generated and approved. Now it should move to next steps.' },
  });
  assert.equal(advanceToPlan.status, 201);
  assert.equal(advanceToPlan.data.assistantMessage.intent, 'CONTENT_PLAN');
  assert.ok(advanceToPlan.data.workflow?.id);
  const planWfId = advanceToPlan.data.workflow.id;

  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const act = await api(`/activities/${planWfId}`, { token });
    if (['WAITING_FOR_USER', 'COMPLETED', 'FAILED'].includes(act.data?.activity?.status)) break;
  }

  const campsAfter = await api(`/brands/${brandId}/campaigns`, { token });
  assert.equal(campsAfter.data.campaigns.length, 1);
  const stratsAfter = await api(`/brands/${brandId}/strategies`, { token });
  assert.equal(stratsAfter.data.strategies.length, 1, 'Strategy count must stay 1 — no infinite Strategy loop');
  const plansAfter = await api(`/brands/${brandId}/content-plans`, { token });
  assert.equal(plansAfter.data.contentPlans.length, 1);
});

async function pollWorkflowUntil(token, workflowId, stopStatuses = ['WAITING_FOR_USER', 'COMPLETED', 'FAILED', 'CANCELLED'], maxTries = 120) {
  let last = null;
  for (let i = 0; i < maxTries; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    const res = await api(`/activities/${workflowId}`, { token });
    last = res.data?.activity || null;
    if (last && stopStatuses.includes(last.status)) {
      return last;
    }
  }
  return last;
}

test('31. Addendum A1: Full marketing_delivery chain (Strategy->Campaign->Plan->Content->Export), duplicate 409, reject gate, NEEDS_REVIEW propagation, pause/resume/cancel, missing channel pause, and reconciliation', async () => {
  const uniq = Date.now() + 3100;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Delivery Chain Owner',
      email: `a1_chain_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `A1 Delivery Co ${uniq}`,
      businessName: 'A1 Delivery Biz',
      brandName: 'A1 Hydro Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  const patchBrand = await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'Reusable filtered hydration bottles for modern offices',
      targetAudience: ['Office sustainability buyers'],
      marketingGoal: 'Generate qualified B2B office hydration trials',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(patchBrand.status, 200);

  // 1. Create Strategy v1 & verify standalone STRATEGY_CREATED ActivityEvent (A1.4)
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'A1 Office Hydration Strategy',
    userId,
    versionPayload: {
      executiveSummary: 'Drive B2B trial kits across LinkedIn and Instagram.',
      positioning: 'Sustainable filtered office hydration without plastic waste.',
      valueProposition: 'Zero single-use plastic for hybrid workplaces.',
      objectives: ['Generate qualified B2B office hydration trials'],
      channels: ['LINKEDIN', 'INSTAGRAM'],
    },
    submitForApproval: true,
  });
  const stratCreatedEvent = await prisma.activityEvent.findFirst({
    where: { tenantId, brandId, eventType: 'STRATEGY_CREATED' },
  });
  assert.ok(stratCreatedEvent, 'Standalone STRATEGY_CREATED activity event must exist');

  // 2. Approve Strategy with activateStrategy: false -> must STILL advance to campaign stage
  const stratApp = await prisma.approval.findFirst({
    where: { tenantId, brandId, objectType: 'STRATEGY', objectId: strat.id, status: 'PENDING' },
  });
  assert.ok(stratApp);
  const decStrat = await api(`/approvals/${stratApp.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approve without activating', activateStrategy: false },
  });
  assert.equal(decStrat.status, 200);
  assert.equal(decStrat.data.approval.dispatchedWorkflow?.workflowStage, 'campaign');

  const stratAfter = await prisma.marketingStrategy.findUnique({ where: { id: strat.id } });
  assert.equal(stratAfter.status, 'APPROVED');

  const campWf = await pollWorkflowUntil(token, decStrat.data.approval.dispatchedWorkflow.id);
  assert.equal(campWf.workflowDefinitionCode, 'marketing_delivery');
  assert.equal(campWf.workflowDefinitionVersion, '1.0.0');

  const campRes = await api(`/brands/${brandId}/campaigns`, { token });
  assert.equal(campRes.data.campaigns.length, 1);
  const campaign = campRes.data.campaigns[0];
  assert.equal(campaign.status, 'IN_REVIEW');
  assert.equal(campaign.strategyId, strat.id);

  // 3. Duplicate/concurrent Campaign approval -> 1 wins (200), 1 returns 409 Conflict, only 1 content_calendar workflow
  const campApp = await prisma.approval.findFirst({
    where: { tenantId, brandId, objectType: 'CAMPAIGN', objectId: campaign.id, status: 'PENDING' },
  });
  assert.ok(campApp);
  const [dupA, dupB] = await Promise.all([
    api(`/approvals/${campApp.id}/decision`, { method: 'POST', token, body: { decision: 'APPROVED', comments: 'First click' } }),
    api(`/approvals/${campApp.id}/decision`, { method: 'POST', token, body: { decision: 'APPROVED', comments: 'Second click' } }),
  ]);
  const statuses = [dupA.status, dupB.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const winner = dupA.status === 200 ? dupA : dupB;
  assert.equal(winner.data.approval.dispatchedWorkflow?.workflowStage, 'content_calendar');

  const calWorkflows = await prisma.workflow.findMany({
    where: { tenantId, brandId, workflowStage: 'content_calendar' },
  });
  assert.equal(calWorkflows.length, 1, 'Concurrent approvals must enqueue at most 1 successor workflow');

  const calWf = await pollWorkflowUntil(token, winner.data.approval.dispatchedWorkflow.id);
  assert.ok(['WAITING_FOR_USER', 'COMPLETED'].includes(calWf.status));

  // 4. Verify structured ContentPlan + ContentPlanSlot rows created in IN_REVIEW & approve it -> content stage
  const plansRes = await api(`/brands/${brandId}/content-plans`, { token });
  assert.equal(plansRes.data.contentPlans.length, 1);
  const plan = plansRes.data.contentPlans[0];
  assert.equal(plan.campaignId, campaign.id);
  assert.equal(plan.status, 'IN_REVIEW');
  assert.ok((plan.slots || []).length >= 4, 'Content plan must include structured ContentPlanSlot rows');

  const planApp = await prisma.approval.findFirst({
    where: { tenantId, brandId, objectType: 'CONTENT_PLAN', objectId: plan.id, status: 'PENDING' },
  });
  assert.ok(planApp, 'Pending CONTENT_PLAN approval must exist');

  const decPlan = await api(`/approvals/${planApp.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Calendar looks solid' },
  });
  assert.equal(decPlan.status, 200);
  assert.equal(decPlan.data.approval.dispatchedWorkflow?.workflowStage, 'content');

  const contentWf = await pollWorkflowUntil(token, decPlan.data.approval.dispatchedWorkflow.id, ['WAITING_FOR_USER', 'COMPLETED', 'FAILED'], 150);
  assert.ok(['WAITING_FOR_USER', 'COMPLETED'].includes(contentWf.status));

  const contentItems = await prisma.contentItem.findMany({
    where: { tenantId, brandId, contentPlanId: plan.id },
  });
  assert.ok(contentItems.length >= 4, 'Content creator must generate scheduled posts for approved calendar slots');
  assert.ok(contentItems.every((c) => Boolean(c.slotId)), 'Every generated post must link to its ContentPlanSlot');

  // 5. Batch-approve generated posts -> verify export-ready package
  const batchRes = await api(`/brands/${brandId}/content/approve-batch`, {
    method: 'POST',
    token,
    body: { contentPlanId: plan.id },
  });
  assert.equal(batchRes.status, 200);
  assert.ok(batchRes.data.decidedCount >= 4);

  const exportRes = await api(`/content/${contentItems[0].id}/export`, { token });
  assert.equal(exportRes.status, 200);
  assert.equal(exportRes.data.exportPackage.publishingStatus, 'READY_FOR_MANUAL_PUBLISHING_NOT_PUBLISHED');

  // 6. Upstream edit marks dependent downstream records NEEDS_REVIEW (without deleting them!)
  const patchStratRes = await api(`/strategies/${strat.id}`, {
    method: 'PATCH',
    token,
    body: { positioning: 'Updated v2 eco-premium positioning for office sustainability buyers' },
  });
  assert.equal(patchStratRes.status, 200);

  const [campAfterEdit, planAfterEdit, contentAfterEdit] = await Promise.all([
    prisma.campaign.findUnique({ where: { id: campaign.id } }),
    prisma.contentPlan.findUnique({ where: { id: plan.id } }),
    prisma.contentItem.findUnique({ where: { id: contentItems[0].id } }),
  ]);
  assert.equal(campAfterEdit.status, 'NEEDS_REVIEW');
  assert.equal(planAfterEdit.status, 'NEEDS_REVIEW');
  assert.equal(contentAfterEdit.status, 'NEEDS_REVIEW');

  // 7. Rejection and CHANGES_REQUESTED never advance downstream
  const brandRejectRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'A1 Reject Test Brand', preferredChannels: ['LINKEDIN'] },
  });
  const brandRejectId = brandRejectRes.data.brand.id;
  const sRej = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandRejectId,
    title: 'Reject Strat',
    userId,
    versionPayload: { positioning: 'Reject test positioning statement', objectives: ['Rej obj'], channels: ['LINKEDIN'] },
    submitForApproval: true,
  });
  const sChg = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandRejectId,
    title: 'Changes Strat',
    userId,
    versionPayload: { positioning: 'Changes test positioning statement', objectives: ['Chg obj'], channels: ['LINKEDIN'] },
    submitForApproval: true,
  });
  const rejApp = await prisma.approval.findFirst({ where: { tenantId, objectId: sRej.id, status: 'PENDING' } });
  const chgApp = await prisma.approval.findFirst({ where: { tenantId, objectId: sChg.id, status: 'PENDING' } });

  const decRej = await api(`/approvals/${rejApp.id}/decision`, { method: 'POST', token, body: { decision: 'REJECTED', comments: 'No' } });
  const decChg = await api(`/approvals/${chgApp.id}/decision`, { method: 'POST', token, body: { decision: 'CHANGES_REQUESTED', comments: 'Revise' } });
  assert.equal(decRej.status, 200);
  assert.equal(decChg.status, 200);
  assert.equal(decRej.data.approval.dispatchedWorkflow, undefined);
  assert.equal(decChg.data.approval.dispatchedWorkflow, undefined);
  const campsRejBrand = await prisma.campaign.count({ where: { tenantId, brandId: brandRejectId } });
  assert.equal(campsRejBrand, 0);

  // 8. Missing channels pauses WAITING_FOR_USER (never invents defaults), plus Pause -> Resume -> Cancel chain
  const brandNoChRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: {
      name: 'No Channel Brand',
      description: 'Organic tea producer',
      targetAudience: ['Wellness shoppers'],
      marketingGoal: 'Build DTC trials',
      preferredChannels: [],
    },
  });
  const brandNoChId = brandNoChRes.data.brand.id;
  const sNoCh = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandNoChId,
    title: 'No Channel Strategy',
    userId,
    versionPayload: { positioning: 'Organic loose leaf teas', objectives: ['DTC trial growth'] },
    submitForApproval: true,
  });
  const noChApp = await prisma.approval.findFirst({ where: { tenantId, objectId: sNoCh.id, status: 'PENDING' } });
  const decNoCh = await api(`/approvals/${noChApp.id}/decision`, { method: 'POST', token, body: { decision: 'APPROVED', comments: 'Go' } });
  assert.equal(decNoCh.status, 200);
  const noChWfId = decNoCh.data.approval.dispatchedWorkflow.id;
  const noChWf = await api(`/activities/${noChWfId}`, { token });
  assert.equal(noChWf.data.activity.status, 'WAITING_FOR_USER');
  assert.equal(noChWf.data.activity.waitingDecision?.reason, 'MISSING_CHANNELS');
  assert.equal(await prisma.campaign.count({ where: { tenantId, brandId: brandNoChId } }), 0);

  const pauseRes = await api(`/activities/${noChWfId}/pause`, { method: 'POST', token, body: { reason: 'Client hold' } });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.data.activity.isPaused, true);

  const cancelRes = await api(`/activities/${noChWfId}/cancel`, { method: 'POST', token, body: { reason: 'Stop chain' } });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.activity.status, 'CANCELLED');
  assert.ok(cancelRes.data.activity.chainCancelledAt);

  // 9. Reconciliation recovers missed downstream workflow for an approved strategy cleanly once
  const brandRecRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Reconcile Brand', preferredChannels: ['LINKEDIN'] },
  });
  const brandRecId = brandRecRes.data.brand.id;
  const sRec = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandRecId,
    title: 'Recovery Strategy',
    userId,
    versionPayload: { positioning: 'Reliable cloud backup', objectives: ['Enterprise demos'], channels: ['LINKEDIN'] },
    submitForApproval: true,
  });
  const recApp = await prisma.approval.findFirst({ where: { tenantId, objectId: sRec.id, status: 'PENDING' } });
  await prisma.marketingStrategy.update({ where: { id: sRec.id }, data: { status: 'APPROVED' } });
  await prisma.approval.update({ where: { id: recApp.id }, data: { status: 'APPROVED' } });

  const recRun1 = await reconcileApprovedObjectSuccessors({ tenantId });
  assert.equal(recRun1.recoveredCount, 1);
  const recWf = await prisma.workflow.findUnique({ where: { id: recRun1.recoveredWorkflowIds[0] } });
  assert.equal(recWf.workflowStage, 'campaign');
  const recRun2 = await reconcileApprovedObjectSuccessors({ tenantId });
  assert.equal(recRun2.recoveredCount, 0);
});

test('32. Addendum A2: Onboarding gate pauses STRATEGY until all 3 minimum inputs exist, unlocks on resume, and keeps chat/doc facts PENDING_CONFIRMATION', async () => {
  const uniq = Date.now() + 3200;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Gate Tester',
      email: `a2_gate_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `A2 Gate Co ${uniq}`,
      businessName: 'A2 Bare Biz',
      brandName: 'A2 Bare Brand',
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  createdTenantIds.push(reg.data.tenant.id);

  // Create a truly blank business & brand (no default industry) -> all 3 Strategy gates must be missing
  const bareBizRes = await api('/businesses', { method: 'POST', token, body: { name: 'A2 Truly Bare Biz' } });
  assert.equal(bareBizRes.status, 201);
  const bareBrandRes = await api(`/businesses/${bareBizRes.data.business.id}/brands`, {
    method: 'POST',
    token,
    body: { name: 'A2 Bare Brand', shareBusinessFacts: false },
  });
  assert.equal(bareBrandRes.status, 201);
  const brandId = bareBrandRes.data.brand.id;

  // Bare brand -> strategy readiness is false with all 3 missing gates
  const read1 = await api(`/brands/${brandId}/readiness`, { token });
  assert.equal(read1.status, 200);
  assert.equal(read1.data.readiness.gates.strategy.ready, false);
  assert.equal(read1.data.readiness.gates.strategy.missing.length, 3);

  const convCreate = await api('/conversations', { method: 'POST', token, body: { brandId, title: 'Gate Session' } });
  assert.equal(convCreate.status, 201);
  const convId = convCreate.data.conversation.id;
  const msgRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Create a detailed marketing strategy to grow recurring B2B orders this quarter' },
  });
  assert.equal(msgRes.status, 201);
  const wfId = msgRes.data.workflow?.id;
  assert.ok(wfId);

  const blockedWf = await pollWorkflowUntil(token, wfId);
  assert.equal(blockedWf.status, 'WAITING_FOR_USER');
  assert.equal(blockedWf.waitingDecision?.gateKey, 'strategy');
  assert.equal((await api(`/brands/${brandId}/strategies`, { token })).data.strategies.length, 0);

  // Sharing profile details in chat extracts PENDING_CONFIRMATION facts without auto-unlocking Strategy gate
  const shareRes = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: {
      message:
        'We sell reusable industrial crates, our target audience is supply chain managers, and our goal is 40 demos this quarter.',
    },
  });
  assert.equal(shareRes.status, 201);
  const brainPending = await api(`/brands/${brandId}/brain`, { token });
  assert.ok(brainPending.data.pendingFacts.length >= 2);
  const readStillLocked = await api(`/brands/${brandId}/readiness`, { token });
  assert.equal(readStillLocked.data.readiness.gates.strategy.ready, false);

  // Populate the 3 minimum onboarding gates -> readiness true -> resume succeeds
  const patchOk = await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: {
      description: 'Reusable industrial packaging crates',
      targetAudience: ['Supply chain managers'],
      marketingGoal: 'Generate 40 enterprise demo requests',
      goalTimeframe: 'Next 90 days',
      preferredChannels: ['LINKEDIN'],
    },
  });
  assert.equal(patchOk.status, 200);
  const read2 = await api(`/brands/${brandId}/readiness`, { token });
  assert.equal(read2.data.readiness.gates.strategy.ready, true);

  const resWf = await api(`/activities/${wfId}/resume`, { method: 'POST', token, body: { resolutionNote: 'Onboarding completed' } });
  assert.equal(resWf.status, 200);
  const doneWf = await pollWorkflowUntil(token, wfId);
  assert.ok(['WAITING_FOR_USER', 'COMPLETED'].includes(doneWf.status));
  assert.equal((await api(`/brands/${brandId}/strategies`, { token })).data.strategies.length, 1);
});

test('33. Addendum A3: 3-layer origin quarantine, no self-citation, adopt artifact, confirm assumption, doc replacement, and physical erasure', async () => {
  const uniq = Date.now() + 3300;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Origin Tester',
      email: `a3_origin_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `A3 Origin Co ${uniq}`,
      businessName: 'A3 Origin Biz',
      brandName: 'A3 Origin Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // 1. Third-party upload quarantined -> rejected by confirm-extraction -> never in Brand Brain
  const thirdPartyForm = new FormData();
  thirdPartyForm.append('businessId', businessId);
  thirdPartyForm.append('brandId', brandId);
  thirdPartyForm.append('origin', 'THIRD_PARTY_REFERENCE');
  thirdPartyForm.append('title', 'Competitor XYZ Deck');
  thirdPartyForm.append('file', new Blob(['Competitor XYZ guarantees 99% uptime for all logistics fleets.'], { type: 'text/plain' }), 'competitor.txt');
  const tpUpload = await api('/knowledge/documents', { method: 'POST', token, body: thirdPartyForm });
  assert.equal(tpUpload.status, 201);
  assert.equal(tpUpload.data.document.origin, 'THIRD_PARTY_REFERENCE');

  const tpConfirm = await api(`/knowledge/documents/${tpUpload.data.document.id}/confirm-extraction`, {
    method: 'POST',
    token,
    body: { approvedFacts: [{ key: 'comp_claim', title: 'Comp Claim', value: 'Competitor XYZ guarantees 99% uptime' }] },
  });
  assert.equal(tpConfirm.status, 400);
  const ctx1 = await getBrandContextPackage({ tenantId, businessId, brandId });
  assert.equal(ctx1.allFacts.length, 0);

  // 2. Agency-generated fact not cited until adopt-artifact
  const agencyFact = await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'draft_slogan',
      title: 'Draft Slogan',
      value: 'Deliver faster without single-use wrap.',
      origin: 'AGENCY_GENERATED',
      provenance: 'AI_GENERATED',
    },
  });
  const ctxBeforeAdopt = await getBrandContextPackage({ tenantId, businessId, brandId });
  assert.equal(ctxBeforeAdopt.allFacts.some((f) => f.id === agencyFact.id), false);

  const stratForAdopt = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Origin Strat',
    userId,
    versionPayload: {
      positioning: 'Circular crate logistics for supermarkets',
      objectives: ['Win regional supermarket pilots'],
      assumptions: ['Assumed $29 entry pallet trial fee'],
      channels: ['LINKEDIN'],
    },
    submitForApproval: true,
  });

  const adoptRes = await api('/brain/adopt-artifact', {
    method: 'POST',
    token,
    body: {
      brandId,
      objectType: 'BRAND_SLOGAN',
      objectId: stratForAdopt.id,
      phrase: 'Deliver faster without single-use wrap.',
      title: 'Adopted Slogan',
      category: 'CLAIM',
    },
  });
  assert.equal(adoptRes.status, 201);
  assert.equal(adoptRes.data.fact.origin, 'AGENCY_GENERATED');
  assert.equal(adoptRes.data.fact.provenance, 'USER_CONFIRMED');

  // 3. Approving strategy does NOT auto-confirm assumptions; explicit confirm-assumption promotes it
  const sApp = await prisma.approval.findFirst({ where: { tenantId, objectId: stratForAdopt.id, status: 'PENDING' } });
  await api(`/approvals/${sApp.id}/decision`, { method: 'POST', token, body: { decision: 'APPROVED', comments: 'OK' } });
  const ctxAfterStrat = await getBrandContextPackage({ tenantId, businessId, brandId });
  assert.equal(ctxAfterStrat.confirmedFacts.some((f) => /\$29 entry pallet/.test(f.value)), false);

  const confirmAssump = await api(`/strategies/${stratForAdopt.id}/confirm-assumption`, {
    method: 'POST',
    token,
    body: { assumptionIndex: 0, title: 'Confirmed Entry Price', category: 'OFFER' },
  });
  assert.equal(confirmAssump.status, 201);
  assert.equal(confirmAssump.data.fact.provenance, 'USER_CONFIRMED');

  // 4. Document replacement supersedes v1 and flags downstream NEEDS_REVIEW
  const docForm1 = new FormData();
  docForm1.append('businessId', businessId);
  docForm1.append('brandId', brandId);
  docForm1.append('origin', 'CLIENT_SUPPLIED');
  docForm1.append('title', 'Client Brand Brief v1');
  docForm1.append('file', new Blob(['Initial brief v1 for A3 Origin Brand.'], { type: 'text/plain' }), 'brief-v1.txt');
  const up1 = await api('/knowledge/documents', { method: 'POST', token, body: docForm1 });
  assert.equal(up1.status, 201);

  const contentRec = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Origin Brief Post',
    objective: 'Publish brand brief update for supermarket buyers',
    platforms: ['LINKEDIN'],
    sourceLinks: [{ type: 'DOCUMENT', id: up1.data.document.id }],
    versionPayload: {
      coreCopy: 'Reusable crates built from recycled HDPE.',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Reusable crates built from recycled HDPE.' }],
    },
    userId,
  });

  const docForm2 = new FormData();
  docForm2.append('title', 'Client Brand Brief v2');
  docForm2.append('file', new Blob(['Updated brief v2 for A3 Origin Brand.'], { type: 'text/plain' }), 'brief-v2.txt');
  const repRes = await api(`/knowledge/documents/${up1.data.document.id}/replace`, {
    method: 'POST',
    token,
    body: docForm2,
  });
  assert.equal(repRes.status, 201);
  // Z56: Document Replace keeps the same record ID and increments version in-place
  assert.equal(repRes.data.document.id, up1.data.document.id);
  assert.equal(repRes.data.document.version, 2);
  const oldDoc = await prisma.knowledgeDocument.findUnique({ where: { id: up1.data.document.id } });
  assert.equal(oldDoc.version, 2);
  const ciCheck = await prisma.contentItem.findUnique({ where: { id: contentRec.id } });
  assert.equal(ciCheck.status, 'NEEDS_REVIEW');

  // 5. Retention erasure deletes physical uploaded asset files from disk
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const asset = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    file: { buffer: pngBytes, mimetype: 'image/png', originalname: 'erase-me.png', size: pngBytes.length },
    rightsNotes: 'Erase test',
    runAiAnalysis: false,
    userId,
  });
  const assetPath = path.join(env.storageDir, asset.storageKey);
  await fs.stat(assetPath);

  const eraseRes = await api(`/tenant/retention/erase-brand/${brandId}`, { method: 'DELETE', token });
  assert.equal(eraseRes.status, 200);
  assert.equal(eraseRes.data.erased, true);
  assert.ok(eraseRes.data.deletedAssets >= 1);
  await assert.rejects(() => fs.stat(assetPath));
});

test('34. Addendum A4: Proactive scheduler checks, ScheduledJobRun + reasonWhySent, manual record-posted loop, and quiet-hours suppression via cron tick', async () => {
  const uniq = Date.now() + 3400;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Scheduler Tester',
      email: `a4_sched_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `A4 Sched Co ${uniq}`,
      businessName: 'A4 Sched Biz',
      brandName: 'A4 Sched Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Create & submit strategy, then backdate PENDING approval > 80h for overdue reminder check
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Stale Sched Strat',
    userId,
    versionPayload: { positioning: 'Clean solar battery kits', objectives: ['Expand dealer network'] },
    submitForApproval: true,
  });
  const staleApp = await prisma.approval.findFirst({ where: { tenantId, objectId: strat.id, status: 'PENDING' } });
  await prisma.approval.update({
    where: { id: staleApp.id },
    data: { createdAt: new Date(Date.now() - 80 * 3600 * 1000) },
  });

  // Create APPROVED content item and record manual posting (FR-SC-10)
  const item = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Manual Post Tracking',
    objective: 'Share clinic solar storage uptime case post',
    platforms: ['LINKEDIN'],
    versionPayload: {
      coreCopy: 'Solar storage keeps clinics running cleanly.',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Solar storage keeps clinics running cleanly.' }],
    },
    userId,
    submitForApproval: true,
  });
  const ciApp = await prisma.approval.findFirst({ where: { tenantId, objectType: 'CONTENT', objectId: item.id, status: 'PENDING' } });
  await api(`/approvals/${ciApp.id}/decision`, { method: 'POST', token, body: { decision: 'APPROVED', comments: 'Approved post' } });

  const postedRes = await api(`/content/${item.id}/record-posted`, {
    method: 'POST',
    token,
    body: { platform: 'LINKEDIN', postUrl: 'https://linkedin.com/posts/solar-clinic', notes: 'Posted manually by client' },
  });
  assert.equal(postedRes.status, 201);
  assert.ok(postedRes.data.postRecord.id);

  // Run tenant scheduler manually -> creates ScheduledJobRun records and notifications with reasonWhySent
  const schedRun = await api('/tenant/scheduler/run', { method: 'POST', token, body: { respectQuietHours: false } });
  assert.equal(schedRun.status, 200);
  const runsRes = await api('/tenant/scheduler/runs', { token });
  assert.equal(runsRes.status, 200);
  assert.ok(runsRes.data.runs.length >= 4);

  const notifsRes = await api('/notifications', { token });
  assert.equal(notifsRes.status, 200);
  const types = new Set(notifsRes.data.notifications.map((n) => n.type));
  assert.ok(types.has('PROACTIVE_REMINDER'), 'Stale approval reminder must be emitted');
  assert.ok(types.has('METRICS_REMINDER'), 'Unimported metrics reminder after record-posted must be emitted');
  const reminderNotif = notifsRes.data.notifications.find((n) => n.type === 'PROACTIVE_REMINDER');
  assert.ok(reminderNotif.reasonWhySent && reminderNotif.reasonWhySent.length > 10);

  // Quiet hours suppression on cron tick endpoint (and 401 on wrong secret)
  const unauthTick = await api('/internal/scheduler/tick', {
    method: 'POST',
    body: { tenantId },
    headers: { 'x-scheduler-secret': 'wrong-secret' },
  });
  assert.equal(unauthTick.status, 401);

  const nowHour = new Date().getUTCHours();
  const quietPref = await api('/tenant/preferences', {
    method: 'PATCH',
    token,
    body: {
      quietHoursStart: nowHour,
      quietHoursEnd: (nowHour + 2) % 24,
      schedulerTimezone: 'UTC',
    },
  });
  assert.equal(quietPref.status, 200);

  const countBeforeQuiet = (await api('/notifications', { token })).data.notifications.length;
  const prevSchedulerSecret = process.env.SCHEDULER_SECRET;
  const cronSecret = prevSchedulerSecret || 'test-scheduler-secret-34';
  process.env.SCHEDULER_SECRET = cronSecret;
  try {
    // §2.6: JWT_SECRET must NEVER be accepted as scheduler secret
    const jwtAsCron = await api('/internal/scheduler/tick', {
      method: 'POST',
      body: { tenantId, respectQuietHours: true },
      headers: { 'x-scheduler-secret': env.jwtSecret },
    });
    assert.equal(jwtAsCron.status, 401);

    const tickRes = await api('/internal/scheduler/tick', {
      method: 'POST',
      body: { tenantId, respectQuietHours: true },
      headers: { 'x-scheduler-secret': cronSecret },
    });
    assert.equal(tickRes.status, 200);
    assert.ok(tickRes.data.perTenantRuns[0].runs.every((r) => r.status === 'SKIPPED_QUIET_HOURS'));
  } finally {
    if (prevSchedulerSecret === undefined) delete process.env.SCHEDULER_SECRET;
    else process.env.SCHEDULER_SECRET = prevSchedulerSecret;
  }
  const countAfterQuiet = (await api('/notifications', { token })).data.notifications.length;
  assert.equal(countAfterQuiet, countBeforeQuiet, 'Quiet hours must suppress all proactive notifications');
});

test('35. Addendum A6: Home briefing card titles, truthful zero-activity greeting, workingOnAndNext, and conversation auto-titling', async () => {
  const uniq = Date.now() + 3500;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Briefing Tester',
      email: `a6_brief_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `A6 Brief Co ${uniq}`,
      businessName: 'A6 Brief Biz',
      brandName: 'A6 Bamboo Care',
    },
  });
  assert.equal(reg.status, 201);
  const brandId = reg.data.defaultBrandId;
  const token = reg.data.token;
  createdTenantIds.push(reg.data.tenant.id);

  // Zero-activity briefing check
  const briefRes = await api(`/brands/${brandId}/agency-briefing`, { token });
  assert.equal(briefRes.status, 200);
  const b = briefRes.data.briefing;
  assert.deepEqual(
    b.cards.map((c) => c.title),
    ['Needs your decision', 'We recommend', 'Results']
  );
  assert.ok(Object.prototype.hasOwnProperty.call(b, 'workingOnAndNext'));
  assert.equal(/3\s+posts|up\s+by\s+28%/i.test(b.greetingSubtitle || ''), false, 'Must never show hardcoded placeholder claims');

  // Auto-title generic thread on first user message
  const convCreate = await api('/conversations', { method: 'POST', token, body: { brandId } });
  assert.equal(convCreate.status, 201);
  const convId = convCreate.data.conversation.id;
  const firstPrompt = 'Launch organic bamboo toothbrush kits on Instagram';
  const sendFirst = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: firstPrompt },
  });
  assert.equal(sendFirst.status, 201);

  const convList = await api(`/conversations?brandId=${brandId}`, { token });
  const updatedConv = convList.data.conversations.find((c) => c.id === convId);
  assert.ok(updatedConv);
  assert.ok(updatedConv.title.includes('bamboo toothbrush'), `Expected auto-title from first message, got: ${updatedConv.title}`);
});

test('36. Run 16 QA regressions: Z13 no-undefined hydration, Z14 QA gate min-length, Z15 explicit empty channels pause/resume, Z16 fallback reason & Z9/T4 strategy goals, Z18 policy persistence, Z20 Retry routing, Z21 brand dedupe, and Z23 doc dedupe', async () => {
  const uniq = Date.now() + 3600;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run16 Tester',
      email: `run16_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run16 Co ${uniq}`,
      businessName: 'Run16 Biz',
      brandName: 'TEST18 Hydration Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Give brand minimum onboarding context so gates pass
  await prisma.brand.update({
    where: { id: brandId },
    data: {
      description: 'Reusable home care refill brand focused on zero-waste kitchens.',
      targetAudience: ['Eco-conscious families'],
      marketingGoal: 'Generate 50 qualified test leads',
      goalTimeframe: 'Q1 2027',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });

  // Z13: Campaign planner with empty contextPackage (like marketingDeliveryService) hydrates brand from DB — never "undefined"
  const z13Wf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z13 Campaign Hydration',
      objective: 'Launch reusable refill bottle offer',
      intent: 'CAMPAIGN',
      status: 'READY',
    },
  });
  const z13Task = await prisma.workflowTask.create({
    data: {
      stepOrder: 1,
      expectedOutputSchema: 'CAMPAIGN_BRIEF',
      tenantId,
      workflowId: z13Wf.id,
      assignedCapability: 'campaign_planner',
      skillCode: 'campaign_brief_generation',
      objective: 'Launch reusable refill bottle offer',
      status: 'PENDING',
      contextPackage: { channels: ['LINKEDIN'], platforms: ['LINKEDIN'] }, // intentionally omits brand/business
    },
  });
  const z13Out = await executeSpecialistTask({
    workflow: z13Wf,
    task: z13Task,
    tenantId,
    businessId,
    brandId,
    userId,
  });
  const z13CampRow = await prisma.campaign.findUnique({
    where: { id: z13Out.deliverable.campaignId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  const z13Ver = z13CampRow?.versions?.[0] || {};
  assert.ok(z13CampRow, 'Z13 campaign must be persisted');
  assert.equal(/undefined/i.test(String(z13CampRow.name || '')), false, `Campaign name leaked undefined: ${z13CampRow.name}`);
  assert.equal(/undefined/i.test(String(z13Ver.audience || '')), false, `Campaign audience leaked undefined: ${z13Ver.audience}`);
  assert.equal(/undefined/i.test(String(z13Ver.offerCta || '')), false, `Campaign offerCta leaked undefined: ${z13Ver.offerCta}`);
  assert.ok(
    String(z13CampRow.name || '').includes('TEST18 Hydration Brand') ||
    String(z13Ver.coreMessage || '').includes('TEST18 Hydration Brand'),
    `Campaign brief should hydrate real brand context, got name="${z13CampRow.name}" audience="${z13Ver.audience}"`
  );

  // Z16 / Z9 / T4: Strategy fallback reports explicit reason, clean title (no ": grow"), and includes marketingGoal in objectives
  const z16Wf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z16 Strategy Check',
      objective: 'TEST18 Hydration Brand Dec18: grow awareness and drive 50 qualified test leads',
      intent: 'STRATEGY',
      status: 'READY',
    },
  });
  const z16Task = await prisma.workflowTask.create({
    data: {
      stepOrder: 1,
      expectedOutputSchema: 'MARKETING_STRATEGY',
      tenantId,
      workflowId: z16Wf.id,
      assignedCapability: 'marketing_strategist',
      skillCode: 'positioning_and_messaging',
      objective: 'TEST18 Hydration Brand Dec18: grow awareness and drive 50 qualified test leads',
      status: 'PENDING',
      contextPackage: await getBrandContextPackage({ tenantId, businessId, brandId }),
    },
  });
  const z16Out = await executeSpecialistTask({
    workflow: z16Wf,
    task: z16Task,
    tenantId,
    businessId,
    brandId,
    userId,
  });
  const z16StratRow = await prisma.marketingStrategy.findUnique({
    where: { id: z16Out.deliverable.strategyId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  const z16Ver = z16StratRow?.versions?.[0] || {};
  const genModeCheck = (z16Out.quality_checks || []).find((q) => q.check === 'generation_mode');
  assert.ok(genModeCheck, 'Strategy quality_checks must include generation_mode');
  assert.equal(genModeCheck.status, 'WARN');
  assert.ok(/offline|api[_ ]?key|fallback|provider/i.test(genModeCheck.detail), `Expected explicit fallback reason, got: ${genModeCheck.detail}`);
  assert.equal(/:\s*grow\s*$/i.test(String(z16StratRow?.title || '')), false, `Strategy title truncated mid-clause: ${z16StratRow?.title}`);
  assert.ok(
    (z16Ver.objectives || []).some((o) => /50\s+qualified\s+test\s+leads/i.test(String(o))),
    `Expected marketingGoal in strategy objectives, got: ${JSON.stringify(z16Ver.objectives)}`
  );

  // Z14: Short content "x" blocked by QA gate on submit (400); valid content passes and returns qualityGate
  const shortContent = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z14 QA Gate Post',
    objective: 'Verify minimum length QA gate',
    platforms: ['LINKEDIN'],
    versionPayload: {
      coreCopy: 'x',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'x', cta: 'Try', hashtags: [] }],
      cta: 'Try',
    },
    submitForApproval: false,
    userId,
  });
  const z14Blocked = await api(`/content/${shortContent.id}/submit`, { method: 'POST', token });
  assert.equal(z14Blocked.status, 400, `Expected QA gate 400 on 1-char copy, got ${z14Blocked.status}`);
  assert.match(String(z14Blocked.data?.error?.message || z14Blocked.data?.message || ''), /too short|minimum 15/i);

  const validContent = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z14 Valid QA Post',
    objective: 'Verify valid content passes QA gate',
    platforms: ['LINKEDIN'],
    versionPayload: {
      coreCopy: 'Switch your home to zero-waste refill bottles built to last five years.',
      platformVariants: [
        {
          platform: 'LINKEDIN',
          copy: 'Switch your home to zero-waste refill bottles built to last five years.',
          cta: 'Book a demo',
          hashtags: ['#refill'],
        },
      ],
      cta: 'Book a demo',
    },
    submitForApproval: false,
    userId,
  });
  const z14Pass = await api(`/content/${validContent.id}/submit`, { method: 'POST', token });
  assert.equal(z14Pass.status, 200);
  assert.equal(z14Pass.data.qualityGate?.passed, true);

  // Z15: Explicit empty channels [] pauses WAITING_FOR_USER (MISSING_CHANNELS) even when brand has preferredChannels
  const z15Create = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      objective: 'Run Q1 refill awareness campaign',
      channels: [],
    },
  });
  assert.equal(z15Create.status, 202);
  const z15WfId = z15Create.data.workflow.id;
  let z15Wf = await prisma.workflow.findUnique({ where: { id: z15WfId } });
  for (let i = 0; i < 12 && z15Wf && z15Wf.status !== 'WAITING_FOR_USER' && z15Wf.status !== 'COMPLETED'; i++) {
    await new Promise((r) => setTimeout(r, 400));
    z15Wf = await prisma.workflow.findUnique({ where: { id: z15WfId } });
  }
  if (z15Wf?.status === 'READY') {
    z15Wf = await runWorkflow(z15WfId);
  }
  assert.equal(z15Wf.status, 'WAITING_FOR_USER', `Expected WAITING_FOR_USER, got ${z15Wf.status}`);
  assert.equal(z15Wf.waitingDecision?.reason, 'MISSING_CHANNELS');

  const z15Resume = await api(`/activities/${z15WfId}/resume`, {
    method: 'POST',
    token,
    body: { channels: ['LINKEDIN'] },
  });
  assert.equal(z15Resume.status, 200);
  let z15After = await prisma.workflow.findUnique({ where: { id: z15WfId } });
  for (let i = 0; i < 20 && z15After && ['READY', 'RUNNING', 'CREATED'].includes(z15After.status); i++) {
    await new Promise((r) => setTimeout(r, 500));
    z15After = await prisma.workflow.findUnique({ where: { id: z15WfId } });
  }
  assert.notEqual(
    z15After?.waitingDecision?.reason,
    'MISSING_CHANNELS',
    'Resuming with selected channels must clear channelsExplicitlyEmpty and proceed'
  );

  // Z18: Tenant preferences persist across PATCH /tenant/preferences -> GET /tenant/retention -> GET /me
  const prefRes = await api('/tenant/preferences', {
    method: 'PATCH',
    token,
    body: { communicationCadence: 'PROACTIVE', retentionDays: 180 },
  });
  assert.equal(prefRes.status, 200);
  assert.equal(prefRes.data.tenant.communicationCadence, 'PROACTIVE');
  assert.equal(prefRes.data.tenant.retentionDays, 180);

  const retRes = await api('/tenant/retention', { token });
  assert.equal(retRes.status, 200);
  assert.equal(retRes.data.communicationCadence, 'PROACTIVE');
  assert.equal(retRes.data.retentionDays, 180);

  const meRes = await api('/me', { token });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.data.tenant.communicationCadence, 'PROACTIVE');
  assert.equal(meRes.data.tenant.retentionDays, 180);

  // Z20: Retry on a PUBLISH_PREP message inside a conversation that previously ran RESEARCH is NOT hijacked to RESEARCH
  const convRes = await api('/conversations', { method: 'POST', token, body: { brandId } });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;
  await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      conversationId: convId,
      title: 'Earlier Research Job',
      objective: 'Find packaging trends',
      intent: 'RESEARCH',
      status: 'COMPLETED',
    },
  });
  const pubMsg = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Please publish my approved LinkedIn post now' },
  });
  assert.equal(pubMsg.status, 201);
  const retryPub = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Please publish my approved LinkedIn post now', regenerateReply: true },
  });
  assert.equal(retryPub.status, 201);
  assert.notEqual(
    retryPub.data.assistantMessage?.metadata?.intent,
    'RESEARCH',
    'Retrying a publish request must not be hijacked by an older RESEARCH workflow'
  );

  // Z21: Duplicate brand creation within 60s returns 200 with deduplicated: true
  const b1 = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Z21 Rapid Brand' },
  });
  assert.equal(b1.status, 201);
  const b2 = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Z21 Rapid Brand' },
  });
  assert.equal(b2.status, 200);
  assert.equal(b2.data.deduplicated, true);
  assert.equal(b2.data.brand.id, b1.data.brand.id);

  // Z23: Re-uploading identical document returns 200 with deduplicated: true
  const mkForm = () => {
    const fd = new FormData();
    fd.append('businessId', businessId);
    fd.append('brandId', brandId);
    fd.append('title', 'Z23 Same Doc');
    fd.append('file', new Blob(['Exact duplicate document body for Z23 test.'], { type: 'text/plain' }), 'z23-same.txt');
    return fd;
  };
  const d1 = await api('/knowledge/documents', { method: 'POST', token, body: mkForm() });
  assert.equal(d1.status, 201);
  const d2 = await api('/knowledge/documents', { method: 'POST', token, body: mkForm() });
  assert.equal(d2.status, 200);
  assert.equal(d2.data.deduplicated, true);
  assert.equal(d2.data.document.id, d1.data.document.id);
});

test('37. Run 17 QA regressions: Z25 QA gates on all 3 create/submit paths, Z26 notification undefined sanitization & dedupe, Z28 opaque bare-token honest 0 findings, Z29 numeric goal preservation & tolerant schema, Z30 Retry preserves intent without duplicating USER message', async () => {
  const { createApprovalRequest } = await import('../src/services/approvalService.js');
  const { checkStalePendingApprovals } = await import('../src/services/schedulerService.js');
  const { executePermittedResearch } = await import('../src/services/researchService.js');
  const { createCampaignRecord } = await import('../src/services/campaignService.js');

  const uniq = Date.now() + 3700;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run17 Tester',
      email: `run17_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run17 Co ${uniq}`,
      businessName: 'Run17 Biz',
      brandName: 'TEST19 Quality Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  await prisma.brand.update({
    where: { id: brandId },
    data: {
      description: 'Reusable steel home care bottles built for daily refills.',
      targetAudience: ['Zero-waste households'],
      marketingGoal: 'Increase qualified leads by 25%',
      goalTimeframe: 'Q2 2027',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
      keyMessages: ['Refill once, save plastic all year.'],
    },
  });

  // Z25: Strategy with executiveSummary='x' blocked when submitForApproval=true
  await assert.rejects(
    () =>
      createStrategyRecord({
        tenantId,
        businessId,
        brandId,
        title: 'Z25 Short Summary Strategy',
        userId,
        versionPayload: {
          executiveSummary: 'x',
          positioning: 'Valid long positioning statement for brand',
          objectives: ['Increase awareness'],
        },
        submitForApproval: true,
      }),
    /executive summary is too short|minimum 10/i
  );

  // Z25: Campaign with objective='x' blocked when submitForApproval=true
  await assert.rejects(
    () =>
      createCampaignRecord({
        tenantId,
        businessId,
        brandId,
        name: 'Z25 Short Objective Campaign',
        userId,
        versionPayload: {
          objective: 'x',
          coreMessage: 'Valid long core message for campaign review',
          channels: ['LINKEDIN'],
        },
        submitForApproval: true,
      }),
    /objective is too short|minimum 10/i
  );

  // Z25: Valid content missing brand key message passes with explicit alignment warning
  const missingKmContent = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z25 Key Message Warning Check',
    objective: 'Verify missing key message warning on submit',
    platforms: ['LINKEDIN'],
    versionPayload: {
      coreCopy: 'Discover durable bottles engineered for everyday kitchen convenience.',
      platformVariants: [
        {
          platform: 'LINKEDIN',
          copy: 'Discover durable bottles engineered for everyday kitchen convenience.',
          cta: 'Explore now',
          hashtags: ['#refill'],
        },
      ],
      cta: 'Explore now',
    },
    submitForApproval: false,
    userId,
  });
  const missingKmSubmit = await api(`/content/${missingKmContent.id}/submit`, { method: 'POST', token });
  assert.equal(missingKmSubmit.status, 200);
  assert.ok(
    (missingKmSubmit.data.qualityGate?.warnings || []).some((w) => /key message/i.test(w)),
    `Expected key message alignment warning, got: ${JSON.stringify(missingKmSubmit.data.qualityGate?.warnings)}`
  );

  // Z26: Approval & scheduled reminder notifications sanitize "undefined" and avoid duplicates
  const fakeAppObj = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Z26 Sanitize Strategy',
    userId,
    versionPayload: {
      executiveSummary: 'Comprehensive marketing plan for durable refill bottles.',
      positioning: 'Built to outlast single-use containers every day.',
      objectives: ['Grow qualified inquiries'],
    },
    submitForApproval: false,
  });
  const reqApp = await createApprovalRequest({
    tenantId,
    businessId,
    brandId,
    objectType: 'STRATEGY',
    objectId: fakeAppObj.id,
    objectVersion: 1,
    title: 'Campaign: undefined - Develop campaign brief',
    summary: 'Sanitize test',
    requestedById: userId,
  });
  assert.equal(/undefined/i.test(reqApp.title), false, `Approval title leaked undefined: ${reqApp.title}`);
  await createNotification({
    tenantId,
    businessId,
    brandId,
    type: 'APPROVAL_REQUIRED',
    title: 'Approval needed: Campaign: undefined - Develop campaign brief',
    message: 'Duplicate check test',
    metadata: { approvalId: reqApp.id },
  });
  const appNotifs = await prisma.notification.findMany({
    where: { tenantId, brandId, type: 'APPROVAL_REQUIRED' },
  });
  const forReqApp = appNotifs.filter((n) => n.metadata?.approvalId === reqApp.id);
  assert.equal(forReqApp.length, 1, `Expected 1 deduplicated approval notification for reqApp, got ${forReqApp.length}`);
  assert.equal(appNotifs.some((n) => /undefined/i.test(n.title)), false, `Notification leaked undefined: ${appNotifs.map((n) => n.title).join(' | ')}`);

  await checkStalePendingApprovals({ tenantId, overrideReminderHours: 0, respectQuietHours: false });
  await checkStalePendingApprovals({ tenantId, overrideReminderHours: 0, respectQuietHours: false });
  const reminders = await prisma.notification.findMany({
    where: { tenantId, brandId, type: 'PROACTIVE_REMINDER' },
  });
  const reqAppReminders = reminders.filter((n) => n.metadata?.approvalId === reqApp.id);
  assert.equal(reqAppReminders.length, 1, `Expected 1 deduplicated reminder for reqApp, got ${reqAppReminders.length}`);
  assert.equal(reminders.some((n) => /undefined/i.test(n.title)), false);

  // Z28: Opaque bare-token research returns honest 0 findings with explicit gap (never fabricated HIGH confidence)
  const opaqueRes = await executePermittedResearch({
    tenantId,
    businessId,
    brandId,
    category: 'MARKET_INDUSTRY',
    question: 'TEST19TOKEN Dec19',
    brandContextSummary: 'Reusable steel home care bottles',
    userId,
  });
  assert.equal(opaqueRes.allowed, true);
  assert.equal(opaqueRes.findings.length, 0, `Expected 0 findings for opaque bare token, got ${opaqueRes.findings.length}`);
  assert.ok(
    (opaqueRes.job.gaps || []).some((g) => /No verified external sources matched/i.test(g)),
    `Expected explicit no-results gap, got: ${JSON.stringify(opaqueRes.job.gaps)}`
  );

  // Z29: Numeric goal (25%) preserved in StrategyVersion.objectives & readable fallback message (no raw JSON)
  const z29Wf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z29 Strategy Goal Preservation',
      objective: 'Build awareness and grow customer engagement across LinkedIn and Instagram',
      intent: 'STRATEGY',
      status: 'READY',
    },
  });
  const z29Task = await prisma.workflowTask.create({
    data: {
      tenantId,
      workflowId: z29Wf.id,
      stepOrder: 1,
      expectedOutputSchema: 'MARKETING_STRATEGY',
      assignedCapability: 'marketing_strategist',
      skillCode: 'positioning_and_messaging',
      objective: 'Build awareness and grow customer engagement across LinkedIn and Instagram',
      status: 'PENDING',
      contextPackage: await getBrandContextPackage({ tenantId, businessId, brandId }),
    },
  });
  const z29Out = await executeSpecialistTask({ workflow: z29Wf, task: z29Task });
  const z29Strat = await prisma.marketingStrategy.findUnique({
    where: { id: z29Out.deliverable.strategyId },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  assert.ok(
    (z29Strat?.versions?.[0]?.objectives || []).some((o) => String(o).includes('25%')),
    `Expected numeric goal "25%" in strategy objectives, got: ${JSON.stringify(z29Strat?.versions?.[0]?.objectives)}`
  );
  const z29GenCheck = (z29Out.quality_checks || []).find((q) => q.check === 'generation_mode');
  assert.equal(/^\[\{code:/i.test(String(z29GenCheck?.detail || '')), false);

  // Z30: Retry preserves PUBLISH_PREP intent and does NOT duplicate USER message row
  const convRes = await api('/conversations', { method: 'POST', token, body: { brandId } });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;
  const pubPrompt = 'Please publish the approved post right now';
  const firstPub = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: { message: pubPrompt },
  });
  assert.equal(firstPub.status, 201);
  const userCountBefore = await prisma.conversationMessage.count({
    where: { tenantId, conversationId: convId, role: 'USER' },
  });
  const wfCountBefore = await prisma.workflow.count({ where: { tenantId, conversationId: convId } });

  const retryPub = await api(`/conversations/${convId}/messages`, {
    method: 'POST',
    token,
    body: {
      message: pubPrompt,
      skip_clarification: true,
      allow_duplicate: true,
      regenerate_reply: true,
      original_intent: 'PUBLISH_PREP',
    },
  });
  assert.equal(retryPub.status, 201);
  assert.equal(retryPub.data.assistantMessage?.intent, 'PUBLISH_PREP', `Expected PUBLISH_PREP preserved on Retry, got ${retryPub.data.assistantMessage?.intent}`);

  const userCountAfter = await prisma.conversationMessage.count({
    where: { tenantId, conversationId: convId, role: 'USER' },
  });
  const wfCountAfter = await prisma.workflow.count({ where: { tenantId, conversationId: convId } });
  assert.equal(userCountAfter, userCountBefore, `Retry duplicated USER message (${userCountBefore} -> ${userCountAfter})`);
  assert.equal(wfCountAfter, wfCountBefore, `Retry created duplicate workflow (${wfCountBefore} -> ${wfCountAfter})`);
});

test('38. Run 18 QA regressions: Z33 briefing & notification undefined sanitization + dedupe, Z36 actionable campaign QA & Zod errors, Z35 content plan slots/calendarItems edit, and Z35/Z37 variant CTA & hashtag sync', async () => {
  const uniq = Date.now() + 3800;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run18 Tester',
      email: `run18_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run18 Co ${uniq}`,
      businessName: 'Run18 Biz',
      brandName: 'TEST20 Quality Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  await prisma.brand.update({
    where: { id: brandId },
    data: {
      description: 'Reusable steel home care bottles built for daily refills.',
      targetAudience: ['Zero-waste households'],
      marketingGoal: 'Grow qualified leads by 25%',
      goalTimeframe: 'Q2 2027',
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
      keyMessages: ['TEST20-ONLY: refill, reuse, repeat — Dec 19 bottles.'],
    },
  });

  // Z33: Legacy DB campaign named "undefined - Develop campaign brief" + duplicate legacy notifications
  const legacyCamp = await prisma.campaign.create({
    data: {
      tenantId,
      businessId,
      brandId,
      name: 'Campaign: undefined - Develop campaign brief',
      status: 'IN_REVIEW',
      currentVersion: 1,
      createdById: userId,
    },
  });
  const legacyApproval = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'CAMPAIGN',
      objectId: legacyCamp.id,
      objectVersion: 1,
      title: 'Campaign: undefined - Develop campaign brief',
      summary: 'Legacy pending approval',
      requestedById: userId,
      status: 'PENDING',
      policy: 'HUMAN_APPROVAL_REQUIRED',
    },
  });
  await prisma.notification.createMany({
    data: [
      {
        tenantId,
        businessId,
        brandId,
        type: 'APPROVAL_REQUIRED',
        title: 'Approval needed: Campaign: undefined - Develop campaign brief',
        message: 'CAMPAIGN v1 is awaiting review.',
        metadata: { approvalId: legacyApproval.id, objectType: 'CAMPAIGN', objectId: legacyCamp.id },
      },
      {
        tenantId,
        businessId,
        brandId,
        type: 'APPROVAL_REQUIRED',
        title: 'Approval needed: Campaign: undefined - Develop campaign brief',
        message: 'CAMPAIGN v1 is awaiting review.',
        metadata: { approvalId: legacyApproval.id, objectType: 'CAMPAIGN', objectId: legacyCamp.id },
      },
    ],
  });

  const briefRes = await api(`/brands/${brandId}/agency-briefing`, { token });
  assert.equal(briefRes.status, 200);
  const briefJson = JSON.stringify(briefRes.data.briefing);
  assert.equal(/\bundefined\b/i.test(briefJson), false, `Briefing leaked undefined: ${briefJson}`);

  const notifsRes = await api('/notifications', { token });
  assert.equal(notifsRes.status, 200);
  const matchingLegacy = (notifsRes.data.notifications || []).filter(
    (n) => n.metadata?.approvalId === legacyApproval.id
  );
  assert.equal(matchingLegacy.length, 1, `Expected duplicate legacy notifications collapsed to 1, got ${matchingLegacy.length}`);
  assert.equal(/\bundefined\b/i.test(matchingLegacy[0].title), false, `Notification leaked undefined: ${matchingLegacy[0].title}`);

  const meRes = await api('/me', { token });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.data.counts.unreadNotifications, 1, `Expected unreadNotifications=1 after dedupe, got ${meRes.data.counts.unreadNotifications}`);

  // Z36: Campaign objective "x" returns exact QA gate message (not vague "The request could not be validated.")
  const z36Short = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      name: 'Z36 Junk Campaign',
      objective: 'x',
      channels: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(z36Short.status, 400);
  assert.match(
    String(z36Short.data?.error?.message || ''),
    /objective is too short|minimum 10/i,
    `Expected actionable campaign QA message, got: ${z36Short.data?.error?.message}`
  );

  const z36Zod = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      objective: 'Valid campaign objective for Zod error check',
      channels: ['INVALID_CHANNEL'],
    },
  });
  assert.equal(z36Zod.status, 400);
  assert.equal(
    z36Zod.data?.error?.message === 'The request could not be validated.',
    false,
    'Zod errors must surface readable field details instead of vague fallback message'
  );

  // Z35: Content plan edit via both `slots` and `calendarItems` updates DB & list
  const plan = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    objective: '2-week launch series for reusable steel bottles',
    platforms: ['LINKEDIN', 'INSTAGRAM'],
    cadencePerWeek: 2,
    horizonWeeks: 2,
    userId,
  });
  const baseSlots = (plan.slots || []).map((s) => ({
    dayLabel: s.dayLabel,
    platform: s.platform,
    pillar: s.pillar,
    contentType: s.contentType,
    topic: s.topic,
  }));
  baseSlots[0].topic = 'UPDATED Z35 SLOT TOPIC';
  const patchPlanSlots = await api(`/content-plans/${plan.id}`, {
    method: 'PATCH',
    token,
    body: { slots: baseSlots },
  });
  assert.equal(patchPlanSlots.status, 200);
  assert.equal(patchPlanSlots.data.contentPlan.slots[0].topic, 'UPDATED Z35 SLOT TOPIC');
  assert.equal(patchPlanSlots.data.contentPlan.calendarItems[0].topic, 'UPDATED Z35 SLOT TOPIC');

  // Z35 / Z37: Variant CTA & hashtag sync stays aligned with canonical core CTA & core hashtags
  const item = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z37 CTA & Hashtag Alignment',
    objective: 'Verify variant CTA and hashtag alignment',
    platforms: ['LINKEDIN', 'INSTAGRAM'],
    versionPayload: {
      coreCopy: 'TEST20-ONLY: refill, reuse, repeat — Dec 19 bottles. Discover steel bottles built for daily kitchen refills.',
      cta: 'Old CTA text',
      hashtags: ['#Sustainability', '#TEST20', '#RefillReuseRepeat'],
      platformVariants: [
        {
          platform: 'LINKEDIN',
          copy: 'TEST20-ONLY: refill, reuse, repeat — Dec 19 bottles. Discover steel bottles built for daily kitchen refills.\n\nOld CTA text',
          cta: 'Sign up for our testing today!',
          hashtags: ['#EndToEndTesting'],
        },
        {
          platform: 'INSTAGRAM',
          copy: 'TEST20-ONLY: refill, reuse, repeat — Dec 19 bottles. Discover steel bottles built for daily kitchen refills.\n\nOld CTA text',
          cta: 'Sign up for our testing today!',
          hashtags: ['#EndToEndTesting'],
        },
      ],
    },
    submitForApproval: false,
    userId,
  });
  const edited = await api(`/content/${item.id}`, {
    method: 'PATCH',
    token,
    body: {
      cta: 'Join the TEST20 test waitlist',
      syncVariantsFromCore: true,
      expectedVersion: item.currentVersion,
    },
  });
  assert.equal(edited.status, 200);
  const editedVer = edited.data.contentItem.versions[0];
  assert.equal(editedVer.cta, 'Join the TEST20 test waitlist');
  for (const v of editedVer.platformVariants) {
    assert.equal(v.cta, 'Join the TEST20 test waitlist', `Variant ${v.platform} CTA drifted: ${v.cta}`);
    assert.equal(
      (v.hashtags || []).includes('#EndToEndTesting'),
      false,
      `Variant ${v.platform} kept unentered hashtag: ${JSON.stringify(v.hashtags)}`
    );
  }
});

test('39. Run 19 fixes: Z40 QA gibberish/claims/fail-closed, Z41 cancel IN_PREPARATION, Z42 archive persist, Z43 batch approve, Z45 audit role, Z48 undated analyst, Z50 redraft stability, Z52 idempotency, Z39 readiness, §2.6 security/rubric', async () => {
  const { enforceQualityGateBeforeApproval } = await import('../src/services/qualityGateService.js');
  const { validateProductionSecurityEnv } = await import('../src/config/env.js');
  const { deterministicRubricScore } = await import('../src/services/learningService.js');
  const { generateDraftForInteraction } = await import('../src/services/responseService.js');
  const { createStrategyRecord } = await import('../src/services/strategyService.js');
  const { createCampaignRecord } = await import('../src/services/campaignService.js');
  const { createContentPlanWithAI, createContentRecord } = await import('../src/services/contentService.js');

  const uniq = Date.now() + 3900;
  const fullBrandName = `Run19 Full Unabbreviated Refill Brand ${uniq}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run19 QA Owner',
      email: `run19_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run19 WS ${uniq}`,
      businessName: `Run19 Biz ${uniq}`,
      brandName: fullBrandName,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  await prisma.brand.update({
    where: { id: brandId },
    data: {
      description: 'Reusable stainless steel refill bottles for everyday kitchens.',
      positioning: 'Durable stainless steel refill bottles built to eliminate single-use plastic.',
      targetAudience: ['Eco-conscious families'],
      preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
    },
  });

  // Z39: Saving an OBJECTIVE fact returns updated readiness with marketingGoalAndTimeframe cleared from nextQuestions
  const objFact = await api('/brain/facts', {
    method: 'POST',
    token,
    body: {
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'OBJECTIVE',
      key: 'primary_goal',
      title: 'Primary Marketing Goal',
      value: 'Generate 500 qualified leads over the next 90 days.',
    },
  });
  assert.equal(objFact.status, 201);
  assert.ok(objFact.data.readiness, 'Expected readiness payload from POST /brain/facts');
  assert.equal(objFact.data.readiness.gates.strategy.missing.some((m) => m.key === 'marketingGoalAndTimeframe'), false);
  assert.equal(
    (objFact.data.readiness.nextQuestions || []).some((q) => /primary marketing goal/i.test(q)),
    false
  );

  // Z40: Long gibberish + prohibited claims ("guaranteed cure", "100% miracle") blocked on STRATEGY, CAMPAIGN, CONTENT
  const junkClaim = 'asdf qwer zxcv guaranteed cure 100% miracle';
  const badStrat = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: {
      title: 'Junk Strategy',
      executiveSummary: junkClaim,
      positioning: junkClaim,
      objectives: [junkClaim],
      submitForApproval: true,
    },
  });
  assert.equal(badStrat.status, 400);
  assert.match(badStrat.data.error.message, /gibberish|keyboard-mash|guaranteed cure|100% miracle/i);

  const badCamp = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      name: 'Junk Campaign',
      objective: junkClaim,
      coreMessage: junkClaim,
      offerCta: 'Buy now',
      channels: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(badCamp.status, 400);
  assert.match(badCamp.data.error.message, /gibberish|keyboard-mash|guaranteed cure|100% miracle/i);

  const badContent = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Junk Post',
      coreCopy: junkClaim,
      cta: 'Learn more today',
      platforms: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(badContent.status, 400);
  assert.match(badContent.data.error.message, /gibberish|keyboard-mash|guaranteed cure|100% miracle/i);

  // Z40 fail-closed: invalid tenantId/object causing verifier failure must block submission
  await assert.rejects(
    () =>
      enforceQualityGateBeforeApproval({
        tenantId: 'not-a-valid-uuid',
        brandId,
        businessId,
        objectType: 'CONTENT',
        objectId: 'fail-closed-test',
        objectVersion: 1,
        payload: { coreCopy: 'Valid normal marketing sentence for fail-closed verification.', cta: 'Visit site', platformVariants: [{ platform: 'LINKEDIN', copy: 'Valid normal marketing sentence for fail-closed verification.' }] },
      }),
    /fail-closed|Quality verification/i
  );

  // Z41: Cancel Campaign from IN_PREPARATION transitions cleanly to CANCELLED
  const goodCamp = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      name: 'Run19 Clean Launch Campaign',
      objective: 'Drive awareness and qualified waitlist signups for our stainless steel refill starter kit.',
      coreMessage: 'Reusable stainless steel bottles built for daily kitchen refills and zero waste.',
      offerCta: 'Join the waitlist today',
      channels: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(goodCamp.status, 201);
  const campApps = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  const campAppId = campApps.data.approvals.find((a) => a.objectId === goodCamp.data.campaign.id)?.id;
  assert.ok(campAppId);
  const appCampRes = await api(`/approvals/${campAppId}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approved for Z41 test' },
  });
  assert.equal(appCampRes.status, 200);
  const inPrep = await api(`/campaigns/${goodCamp.data.campaign.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'IN_PREPARATION' },
  });
  assert.equal(inPrep.status, 200);
  assert.equal(inPrep.data.campaign.status, 'IN_PREPARATION');
  const cancelledCamp = await api(`/campaigns/${goodCamp.data.campaign.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'CANCELLED' },
  });
  assert.equal(cancelledCamp.status, 200);
  assert.equal(cancelledCamp.data.campaign.status, 'CANCELLED');

  // Z42: Thread Archive persists server-side, Archived tab lists it, Restore returns it to Active
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Z42 Archive Thread' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;
  const archPatch = await api(`/conversations/${convId}`, {
    method: 'PATCH',
    token,
    body: { status: 'ARCHIVED' },
  });
  assert.equal(archPatch.status, 200);
  assert.equal(archPatch.data.conversation.status, 'ARCHIVED');
  const archList = await api(`/conversations?brandId=${brandId}&status=ARCHIVED`, { token });
  assert.ok(archList.data.conversations.some((c) => c.id === convId), 'Archived thread must appear in ARCHIVED list');
  const activeList = await api(`/conversations?brandId=${brandId}&status=ACTIVE`, { token });
  assert.equal(activeList.data.conversations.some((c) => c.id === convId), false);
  const restorePatch = await api(`/conversations/${convId}`, {
    method: 'PATCH',
    token,
    body: { status: 'ACTIVE' },
  });
  assert.equal(restorePatch.status, 200);
  assert.equal(restorePatch.data.conversation.status, 'ACTIVE');

  // Z43: Batch approve endpoint returns per-item results
  const c1 = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Batch Post One',
      coreCopy: 'Reusable stainless steel bottles keep drinks cold and eliminate single-use waste daily.',
      cta: 'Explore starter kit',
      platforms: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  const c2 = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Batch Post Two',
      coreCopy: 'Make switching to refillable steel bottles effortless for your entire household this season.',
      cta: 'See refill packs',
      platforms: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  const pendApps = await api(`/approvals?brandId=${brandId}&status=PENDING`, { token });
  const batchIds = pendApps.data.approvals
    .filter((a) => [c1.data.contentItem.id, c2.data.contentItem.id].includes(a.objectId))
    .map((a) => a.id);
  assert.equal(batchIds.length, 2);
  const batchRes = await api('/approvals/batch-decision', {
    method: 'POST',
    token,
    body: {
      approvalIds: [...batchIds, '00000000-0000-4000-8000-000000000099'],
      decision: 'APPROVED',
      comments: 'Batch approved in Run 19 test',
    },
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.data.succeededCount, 2);
  assert.equal(batchRes.data.failedCount, 1);

  // Z45: Brand member assignment records actual role (APPROVER) in audit log
  const invRes = await api('/team/members', {
    method: 'POST',
    token,
    body: {
      name: 'Run19 Approver',
      email: `run19_approver_${uniq}@test.local`,
      password: 'Password123!',
      role: 'APPROVER',
    },
  });
  assert.equal(invRes.status, 201);
  const approverUserId = invRes.data.member.userId;
  const assignRes = await api(`/brands/${brandId}/members`, {
    method: 'POST',
    token,
    body: { userId: approverUserId, role: 'APPROVER' },
  });
  assert.equal(assignRes.status, 201);
  const auditsRes = await api(`/audit-logs?brandId=${brandId}`, { token });
  const assignAudit = auditsRes.data.auditLogs.find((a) => a.action === 'BRAND_MEMBER_ASSIGNED' && a.details?.assignedUserId === approverUserId);
  assert.ok(assignAudit, 'Expected BRAND_MEMBER_ASSIGNED audit entry');
  assert.equal(assignAudit.details.role, 'APPROVER');

  // Z48: Undated metric import -> analyst states "no date range on imported metrics" & preserves full brand name
  const badConnected = await api('/performance/imports', {
    method: 'POST',
    token,
    body: { brandId, sourceType: 'CONNECTED_API', rows: [{ platform: 'LINKEDIN', impressions: 100 }] },
  });
  assert.equal(badConnected.status, 400, 'CONNECTED_API sourceType must be rejected until live pull is implemented');
  const impRes = await api('/performance/imports', {
    method: 'POST',
    token,
    body: {
      brandId,
      sourceType: 'MANUAL',
      periodStart: null,
      periodEnd: null,
      rows: [{ platform: 'LINKEDIN', label: 'Undated Launch Row', impressions: 5000, clicks: 150, leads: 5, spend: 100 }],
    },
  });
  assert.equal(impRes.status, 201);
  const insightRes = await api(`/brands/${brandId}/performance/insights`, { method: 'POST', token });
  assert.equal(insightRes.status, 201);
  const insightBlob = JSON.stringify(insightRes.data.insight);
  assert.match(insightBlob, /no date range on imported metrics/i);
  assert.ok(insightRes.data.insight.summary.includes(fullBrandName) || insightBlob.includes(fullBrandName));

  // Z50: Redraft preserves original intent & sentiment classification
  const interRes = await api(`/brands/${brandId}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'COMMENT',
      authorName: 'Jordan',
      messageText: 'Can you share team order pricing for 25 reusable bottles?',
    },
  });
  assert.equal(interRes.status, 201);
  const interId = interRes.data.interaction.id;
  const firstDraft = await generateDraftForInteraction({ tenantId, interactionId: interId, userId });
  await prisma.socialInteraction.update({
    where: { id: interId },
    data: { intent: 'PRODUCT_INQUIRY', sentiment: 'NEUTRAL', topic: 'Bulk team pricing question' },
  });
  const secondDraft = await generateDraftForInteraction({ tenantId, interactionId: interId, userId });
  assert.equal(secondDraft.intent, 'PRODUCT_INQUIRY');
  assert.equal(secondDraft.sentiment, 'NEUTRAL');
  assert.equal(secondDraft.topic, 'Bulk team pricing question');
  assert.ok(secondDraft.draftReply && secondDraft.draftReply.length > 10);
  assert.notEqual(secondDraft.draftReply, firstDraft.draftReply);

  // Z52: Stage-level idempotency (Strategy, Campaign, ContentPlan, ContentItem) returns same row on replay
  const wfRow = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z52 Idempotency Workflow',
      objective: 'Verify idempotent stage deliverables',
      intent: 'STRATEGY',
      status: 'RUNNING',
      createdById: userId,
    },
  });
  const sA = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Z52 Idempotent Strategy',
    sourceWorkflowId: wfRow.id,
    userId,
    versionPayload: {
      executiveSummary: 'Grounded strategy summary for reusable bottles.',
      positioning: 'Durable stainless steel refill bottles for daily kitchens.',
      objectives: ['Increase qualified refill starter kit inquiries across LinkedIn.'],
    },
  });
  const sB = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Z52 Idempotent Strategy Duplicate',
    sourceWorkflowId: wfRow.id,
    userId,
    versionPayload: {
      executiveSummary: 'Duplicate attempt should return existing strategy.',
      positioning: 'Duplicate positioning text for testing.',
      objectives: ['Duplicate objective.'],
    },
  });
  assert.equal(sA.id, sB.id);

  const cA = await createCampaignRecord({
    tenantId,
    businessId,
    brandId,
    name: 'Z52 Idempotent Campaign',
    sourceWorkflowId: wfRow.id,
    userId,
    versionPayload: {
      objective: 'Launch reusable refill bottle campaign across LinkedIn and Instagram.',
      coreMessage: 'Reusable stainless steel bottles built for daily kitchen refills.',
      offerCta: 'Explore the kit',
      channels: ['LINKEDIN'],
    },
  });
  const cB = await createCampaignRecord({
    tenantId,
    businessId,
    brandId,
    name: 'Z52 Idempotent Campaign Dup',
    sourceWorkflowId: wfRow.id,
    userId,
    versionPayload: {
      objective: 'Duplicate attempt should return existing campaign.',
      coreMessage: 'Duplicate campaign message for testing.',
      offerCta: 'Duplicate CTA',
      channels: ['LINKEDIN'],
    },
  });
  assert.equal(cA.id, cB.id);

  const pA = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    objective: '2-week editorial refill awareness plan',
    platforms: ['LINKEDIN'],
    cadencePerWeek: 2,
    horizonWeeks: 1,
    sourceWorkflowId: wfRow.id,
    userId,
  });
  const pB = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    objective: 'Duplicate 2-week plan attempt',
    platforms: ['LINKEDIN'],
    cadencePerWeek: 2,
    horizonWeeks: 1,
    sourceWorkflowId: wfRow.id,
    userId,
  });
  assert.equal(pA.id, pB.id);

  const slot0 = pA.slots[0];
  const ciA = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    contentPlanId: pA.id,
    slotId: slot0.id,
    topic: slot0.topic,
    objective: 'Slot draft',
    platforms: ['LINKEDIN'],
    sourceWorkflowId: wfRow.id,
    userId,
    versionPayload: {
      coreCopy: 'Reusable stainless steel bottles built for daily kitchen refills everywhere.',
      cta: 'Shop starter kit',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Reusable stainless steel bottles built for daily kitchen refills everywhere.' }],
    },
  });
  const ciB = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    contentPlanId: pA.id,
    slotId: slot0.id,
    topic: slot0.topic,
    objective: 'Slot draft duplicate replay',
    platforms: ['LINKEDIN'],
    sourceWorkflowId: wfRow.id,
    userId,
    versionPayload: {
      coreCopy: 'Duplicate slot draft should return existing item without inserting a second row.',
      cta: 'Shop starter kit',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Duplicate slot draft should return existing item.' }],
    },
  });
  assert.equal(ciA.id, ciB.id);

  // §2.6: validateProductionSecurityEnv rejects missing/zero encryption key & weak JWT_SECRET
  assert.throws(
    () => validateProductionSecurityEnv({ nodeEnv: 'production', jwtSecret: 'a'.repeat(32), tokenEncryptionKey: '0'.repeat(64) }),
    /META_TOKEN_ENCRYPTION_KEY/
  );
  // §2.6: deterministicRubricScore no longer depends on skillCode hash
  const fixtures = [
    { id: 'f1', name: 'Scope & provenance compliance', expectedChecks: ['brand_isolated'] },
    { id: 'f2', name: 'No fabricated citations or claims', expectedChecks: ['no_fabricated_citations'] },
  ];
  const candInstr = 'Keep brand context isolated, disclose assumptions, cite verified sources only, and require human approval.';
  const baseInstr = 'Keep brand context isolated and verify sources before writing claims.';
  const r1 = deterministicRubricScore(candInstr, baseInstr, fixtures, 'alpha_skill');
  const r2 = deterministicRubricScore(candInstr, baseInstr, fixtures, 'totally_different_code_xyz');
  assert.deepEqual(
    r1.fixtureResults.map((f) => ({ id: f.fixtureId, baselineScore: f.baselineScore, score: f.score, passed: f.passed })),
    r2.fixtureResults.map((f) => ({ id: f.fixtureId, baselineScore: f.baselineScore, score: f.score, passed: f.passed })),
    'Rubric scores must not depend on skillCode hash'
  );
});

test('40. Post-MVP native automation (§1–§10): cross-tenant isolation, Idempotency-Key replay, Z40/Z56/Z60 fixes, token vault, publish queue gates, adapters, publicUrl/SVG fallback, autonomy ladder, kill switch, Meta webhook HMAC, and proactive sensing', async () => {
  const uniq = Date.now() + 4040;
  // Register Tenant A and Tenant B for strict cross-tenant isolation verification
  const regA = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Auto Owner A',
      email: `auto_a_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Auto Tenant A ${uniq}`,
      businessName: 'Auto Biz A',
      brandName: 'AutoBrand A',
    },
  });
  const regB = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Auto Owner B',
      email: `auto_b_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Auto Tenant B ${uniq}`,
      businessName: 'Auto Biz B',
      brandName: 'AutoBrand B',
    },
  });
  assert.equal(regA.status, 201);
  assert.equal(regB.status, 201);
  const tenantA = regA.data.tenant.id;
  const bizA = regA.data.defaultBusinessId;
  const brandA = regA.data.defaultBrandId;
  const userA = regA.data.user.id;
  const tokenA = regA.data.token;
  const tenantB = regB.data.tenant.id;
  const tokenB = regB.data.token;
  createdTenantIds.push(tenantA, tenantB);

  // §6 default: new brands start in L1_ASSIST
  const initAuto = await api(`/brands/${brandA}/autonomy`, { token: tokenA });
  assert.equal(initAuto.status, 200);
  assert.equal(initAuto.data.brand.autonomyLevel, 'L1_ASSIST');

  // §1 Cross-tenant isolation: Tenant B cannot access Tenant A's automation endpoints
  const bReadAuto = await api(`/brands/${brandA}/autonomy`, { token: tokenB });
  assert.ok([403, 404].includes(bReadAuto.status), `Expected 403/404, got ${bReadAuto.status}`);
  const bReadQueue = await api(`/brands/${brandA}/publish-queue`, { token: tokenB });
  assert.ok([403, 404].includes(bReadQueue.status));
  const bReadPro = await api(`/brands/${brandA}/proactive`, { token: tokenB });
  assert.ok([403, 404].includes(bReadPro.status));
  const bPatchAuto = await api(`/brands/${brandA}/autonomy`, {
    method: 'PATCH',
    token: tokenB,
    body: { autonomyLevel: 'L4_FULL_LOOP' },
  });
  assert.ok([403, 404].includes(bPatchAuto.status));

  // §1 Idempotency-Key HTTP replay middleware returns identical payload + X-Idempotent-Replay header
  const idemKey = `test-idem-${uniq}`;
  const r1Raw = await fetch(`${baseUrl}/brands/${brandA}/daily-digest/generate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idemKey,
    },
    body: JSON.stringify({}),
  });
  const r1Json = await r1Raw.json();
  const r2Raw = await fetch(`${baseUrl}/brands/${brandA}/daily-digest/generate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idemKey,
    },
    body: JSON.stringify({}),
  });
  const r2Json = await r2Raw.json();
  assert.equal(r1Raw.status, 201);
  assert.equal(r2Raw.status, 201);
  assert.equal(r2Raw.headers.get('x-idempotent-replay'), 'true');
  assert.equal(r1Json.digest.id, r2Json.digest.id);

  // §1 Z40: Real English words with consonant clusters pass QA; gibberish + miracle claims block
  const goodQa = await evaluateQualityGate({
    tenantId: tenantA,
    brandId: brandA,
    businessId: bizA,
    objectType: 'CONTENT',
    objectId: `z40_good_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Benchmarks and Strengths',
      coreCopy: 'Operational strengths and verified benchmarks drive meaningful breakthroughs for refillable packaging teams every quarter.',
      cta: 'Explore the guide',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Operational strengths and verified benchmarks drive meaningful breakthroughs for refillable packaging teams every quarter.' },
      ],
    },
  });
  assert.equal(goodQa.passed, true, 'Normal words like strengths/benchmarks/breakthroughs must not false-positive');

  const badQa = await evaluateQualityGate({
    tenantId: tenantA,
    brandId: brandA,
    businessId: bizA,
    objectType: 'CONTENT',
    objectId: `z40_bad_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Miracle claim',
      coreCopy: 'asdf qwer zxcv guaranteed cure 100% miracle solution',
      cta: 'Buy now',
    },
  });
  assert.equal(badQa.passed, false);

  // §1 Z60: stripInternalMarkup removes XML prompt tags & QA blocks leaked markup
  const cleaned = stripInternalMarkup('Hello <untrusted_document_content>secret</untrusted_document_content> world');
  assert.ok(!cleaned.includes('untrusted_document_content'));
  const markupQa = await evaluateQualityGate({
    tenantId: tenantA,
    brandId: brandA,
    businessId: bizA,
    objectType: 'CONTENT',
    objectId: `z60_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Leaked tag check',
      coreCopy: 'Check this <untrusted_document_content>raw excerpt</untrusted_document_content> post copy.',
      cta: 'Learn more',
    },
  });
  assert.equal(markupQa.passed, false);

  // §1 Z56: replaceKnowledgeDocument preserves original ID and increments version in place
  const origDoc = await ingestKnowledgeFile({
    tenantId: tenantA,
    businessId: bizA,
    brandId: brandA,
    file: {
      buffer: Buffer.from('Key message: AutoBrand A original v1.\nAudience: Retail teams.\n', 'utf8'),
      mimetype: 'text/plain',
      originalname: 'brief_v1.txt',
      size: 62,
    },
    title: 'Product Brief',
    userId: userA,
  });
  const replacedDoc = await replaceKnowledgeDocument({
    tenantId: tenantA,
    documentId: origDoc.id,
    file: {
      buffer: Buffer.from('Key message: AutoBrand A updated v2.\nAudience: Enterprise retail teams.\n', 'utf8'),
      mimetype: 'text/plain',
      originalname: 'brief_v2.txt',
      size: 74,
    },
    title: 'Product Brief',
    userId: userA,
  });
  assert.equal(replacedDoc.id, origDoc.id, 'Z56: replaceKnowledgeDocument must preserve record ID');
  assert.equal(replacedDoc.version, 2, 'Z56: version must increment in place to 2');

  // §2 Token Vault: never leaks encryptedToken / encryptedRefreshToken & alerts on expiring token
  const saCreate = await api(`/brands/${brandA}/social-accounts`, {
    method: 'POST',
    token: tokenA,
    body: {
      platform: 'LINKEDIN',
      accountHandle: 'urn:li:person:test40',
      displayName: 'AutoBrand A LinkedIn',
      accessToken: 'raw-secret-access-token',
      refreshToken: 'raw-secret-refresh-token',
      tokenExpiresAt: new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString(),
    },
  });
  assert.equal(saCreate.status, 201);
  assert.equal(saCreate.data.account.encryptedToken, undefined);
  assert.equal(saCreate.data.account.encryptedRefreshToken, undefined);
  assert.equal(saCreate.data.account.hasRefreshToken, true);
  assert.ok(!JSON.stringify(saCreate.data).includes('raw-secret-access-token'));
  assert.ok(!JSON.stringify(saCreate.data).includes('raw-secret-refresh-token'));

  const rawAcc = await prisma.socialAccount.findUnique({ where: { id: saCreate.data.account.id } });
  const sanitized = sanitizeSocialAccount(rawAcc);
  assert.equal(sanitized.encryptedToken, undefined);
  assert.equal(sanitized.encryptedRefreshToken, undefined);

  // Create expiring account WITHOUT refresh token to prove expiry alert triggers
  await api(`/brands/${brandA}/social-accounts`, {
    method: 'POST',
    token: tokenA,
    body: {
      platform: 'FACEBOOK',
      accountHandle: 'fb:expiring40',
      displayName: 'Expiring FB Page',
      accessToken: 'fb-temp-token',
      tokenExpiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    },
  });
  const refreshSummary = await runProactiveTokenRefreshJob({ tenantId: tenantA });
  assert.ok(refreshSummary.alertedCount >= 1, 'Expiring account without refresh token must emit expiry alert');

  // §4 Adapters: honest degraded errors on unimplemented/missing-scope platforms (no silent fallback)
  const adaptersList = listSupportedAdapters();
  assert.ok(adaptersList.some((a) => a.platform === 'FACEBOOK'));
  assert.ok(adaptersList.some((a) => a.platform === 'INSTAGRAM'));
  assert.ok(adaptersList.some((a) => a.platform === 'LINKEDIN'));
  const xRes = await getPlatformAdapter('X').publish({ account: {}, accessToken: 'tok', text: 'hello' });
  assert.equal(xRes.ok, false);
  assert.equal(xRes.degraded, true);
  const ytRes = await getPlatformAdapter('YOUTUBE').fetchMetrics({ account: {}, accessToken: 'tok', externalPostId: '1' });
  assert.equal(ytRes.ok, false);
  assert.equal(ytRes.degraded, true);
  const liRes = await getPlatformAdapter('LINKEDIN').publish({ account: { externalAccountId: null }, accessToken: 'tok', text: 'hello' });
  assert.equal(liRes.ok, false);
  assert.equal(liRes.degraded, true);

  // §5 Creative image generation: publicUrl present & SVG fallback explicitly labelled
  const svgCard = await generateBrandVisualCardAsset({
    tenantId: tenantA,
    businessId: bizA,
    brandId: brandA,
    topic: 'AutoBrand A Launch',
    coreCopy: 'Reusable packaging designed for everyday clarity and sustainability.',
    cta: 'Learn more',
    userId: userA,
  });
  assert.ok(svgCard.publicUrl && /^https?:\/\//.test(svgCard.publicUrl), 'serializeAsset must expose publicUrl');
  assert.equal(svgCard.aiMetadata?.renderMode, 'TEMPLATE_SVG');
  assert.ok(svgCard.aiMetadata?.degradedReason, 'Fallback SVG must explain degradedReason honestly');
  assert.ok(serializeAsset(svgCard).publicUrl.includes('/api/v1/assets/'));

  // §3 Publish queue idempotency + pre-publish gates (prohibited claims & kill switch & already-published externalPostId)
  await api(`/brands/${brandA}/autonomy`, {
    method: 'PATCH',
    token: tokenA,
    body: { prohibitedClaims: ['secret miracle pill'], maxPostsPerDay: 2 },
  });
  const approvedPost = await createContentRecord({
    tenantId: tenantA,
    businessId: bizA,
    brandId: brandA,
    topic: 'Blocked Prohibited Claim Post',
    objective: 'Publish gate check',
    platforms: ['LINKEDIN'],
    userId: userA,
    versionPayload: {
      coreCopy: 'Our secret miracle pill solves every packaging challenge effortlessly today.',
      cta: 'Read more',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Our secret miracle pill solves every packaging challenge effortlessly today.' },
      ],
    },
  });
  await prisma.contentItem.update({ where: { id: approvedPost.id }, data: { status: 'APPROVED' } });
  await prisma.contentVersion.updateMany({ where: { contentItemId: approvedPost.id }, data: { status: 'APPROVED' } });

  const enq1 = await enqueuePublishJob({
    tenantId: tenantA,
    contentItemId: approvedPost.id,
    contentVersion: 1,
    platform: 'LINKEDIN',
    idempotencyKey: `pub-idem-${uniq}`,
    userId: userA,
  });
  const enq2 = await enqueuePublishJob({
    tenantId: tenantA,
    contentItemId: approvedPost.id,
    contentVersion: 1,
    platform: 'LINKEDIN',
    idempotencyKey: `pub-idem-${uniq}`,
    userId: userA,
  });
  assert.equal(enq1.created, true);
  assert.equal(enq2.created, false);
  assert.equal(enq1.job.id, enq2.job.id);

  // Pre-publish gate must HOLD item containing prohibited claim
  await processPublishQueue({ tenantId: tenantA });
  const heldJob = await prisma.publishJob.findUnique({ where: { id: enq1.job.id } });
  assert.equal(heldJob.status, 'HELD');
  assert.match(String(heldJob.holdReason || ''), /prohibited/i);

  // Brand kill switch must HOLD clean queued job
  await api(`/brands/${brandA}/kill-switch`, {
    method: 'POST',
    token: tokenA,
    body: { active: true, reason: 'QA pause' },
  });
  await prisma.publishJob.update({ where: { id: enq1.job.id }, data: { status: 'QUEUED', holdReason: null, publishAt: new Date(Date.now() - 1000) } });
  await processPublishQueue({ tenantId: tenantA });
  const killedJob = await prisma.publishJob.findUnique({ where: { id: enq1.job.id } });
  assert.equal(killedJob.status, 'HELD');
  assert.match(String(killedJob.holdReason || ''), /kill switch/i);
  await api(`/brands/${brandA}/kill-switch`, { method: 'POST', token: tokenA, body: { active: false } });

  // Tenant kill switch toggle roundtrip
  const tKillOn = await api('/tenant/kill-switch', { method: 'POST', token: tokenA, body: { active: true, reason: 'All stop' } });
  assert.equal(tKillOn.data.tenant.killSwitchActive, true);
  const tKillOff = await api('/tenant/kill-switch', { method: 'POST', token: tokenA, body: { active: false } });
  assert.equal(tKillOff.data.tenant.killSwitchActive, false);

  // Publish-exactly-once guard: job with externalPostId already set is never republished
  const cleanJob = await prisma.publishJob.update({
    where: { id: enq1.job.id },
    data: { status: 'QUEUED', externalPostId: 'urn:li:share:already_live_1', publishAt: new Date(Date.now() - 1000) },
  });
  await processPublishQueue({ tenantId: tenantA });
  const rechecked = await prisma.publishJob.findUnique({ where: { id: cleanJob.id } });
  assert.equal(rechecked.status, 'PUBLISHED');

  // §6 Autonomy evaluation + Daily Digest dedupe per date
  const evalRes = await evaluateBrandAutonomyLadder({ tenantId: tenantA, brandId: brandA, applyChange: false });
  assert.ok(evalRes.evaluation?.id);
  const dig1 = await generateDailyDigest({ tenantId: tenantA, brandId: brandA });
  const dig2 = await generateDailyDigest({ tenantId: tenantA, brandId: brandA });
  assert.equal(dig1.id, dig2.id);

  // §7 Meta webhook rejects invalid HMAC signature + escalation classifier flags legal/medical/refund
  const badHook = await fetch(`${baseUrl}/webhooks/meta`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
    body: JSON.stringify({ object: 'page', entry: [] }),
  });
  assert.equal(badHook.status, 401);
  assert.equal(classifyEscalationNeed({ messageText: 'I want a refund or I will file a lawsuit' }).escalate, true);
  assert.equal(classifyEscalationNeed({ messageText: 'Is this safe for medical conditions?' }).escalate, true);
  assert.equal(classifyEscalationNeed({ messageText: 'Love your reusable bottle! Where do you ship?' }).escalate, false);

  // §10 Proactive sensing creates deduplicated signals & proposals with signalId audit
  const sense1 = await runProactiveSensingForBrand({ tenantId: tenantA, brandId: brandA });
  assert.ok(sense1.signalsCreated >= 1, 'Expiring account should yield proactive TOKEN_HEALTH signal');
  const sense2 = await runProactiveSensingForBrand({ tenantId: tenantA, brandId: brandA });
  assert.equal(sense2.signalsCreated, 0, 'Duplicate sensing run on same day must dedupe');

  const proList = await api(`/brands/${brandA}/proactive`, { token: tokenA });
  assert.equal(proList.status, 200);
  const sampleProp = proList.data.proposals[0];
  assert.ok(sampleProp?.signalId);

  // One-click approve executes a DRAFT_POST proposal idempotently
  const synthSignal = await prisma.proactiveSignal.create({
    data: {
      tenantId: tenantA,
      businessId: bizA,
      brandId: brandA,
      signalType: 'FESTIVAL_CALENDAR',
      title: 'Upcoming Refill Day',
      summary: 'Good opportunity for a value-led refill reminder.',
      confidence: 0.9,
      dedupeKey: `festival_test40_${uniq}`,
    },
  });
  const draftProp = await prisma.proactiveProposal.create({
    data: {
      tenantId: tenantA,
      businessId: bizA,
      brandId: brandA,
      signalId: synthSignal.id,
      triggerSummary: 'Refill Day approaching',
      suggestedAction: 'Draft celebratory post',
      actionType: 'DRAFT_POST',
      rationale: 'Timely sustainability hook.',
      expectedImpact: 'Boost organic saves.',
      riskClass: 'LOW',
      confidence: 0.9,
      prewrittenDraft: {
        topic: 'Celebrate Refill Day with AutoBrand A',
        coreCopy: 'Small daily habits add up. Switch to reusable bottles this Refill Day with AutoBrand A.',
        cta: 'See how it works',
        platforms: ['LINKEDIN'],
      },
    },
  });
  const exec1 = await executeProactiveProposal({ tenantId: tenantA, proposalId: draftProp.id, userId: userA, autoMode: false });
  assert.equal(exec1.executed, true);
  assert.ok(exec1.executedContentId);
  const exec2 = await executeProactiveProposal({ tenantId: tenantA, proposalId: draftProp.id, userId: userA, autoMode: false });
  assert.equal(exec2.executed, false);
});

test('41. Run 21 QA fixes (TEST22): Z65 L2/L3 auto-approve, Z66/Z40 QA ratio & proactive execution, Z53/Z54 chat attachments & onboarding routing, Z67 brand-scoped notifications, Z68 campaign plan dedupe, Z69 handle-only refresh 200 degraded, Z58 manual post brief, Z59 asset dedupe flag', async () => {
  const uniq = Date.now() + 4141;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run21 Owner',
      email: `run21_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run21 Tenant ${uniq}`,
      businessName: 'Run21 Biz',
      brandName: 'TEST22 Bottle',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Create second brand for Z67 brand-scoped notifications verification
  const brand2Res = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'Other Brand R21', preferredChannels: ['LINKEDIN'] },
  });
  assert.equal(brand2Res.status, 201);
  const brand2Id = brand2Res.data.brand.id;

  // Z65 (L2_AUTO_APPROVE): create-with-submit AND resubmit both auto-approve & resolve prisma.approval
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L2_AUTO_APPROVE', manualOverride: true },
  });
  const l2Create = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'TEST22 Bottle Launch',
      objective: 'Introduce TEST22 Bottle insulated hydration to teams',
      cta: 'Explore TEST22 Bottle',
      coreCopy: 'Carry clean water all day with TEST22 Bottle insulated stainless steel design built for busy teams.',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: true,
    },
  });
  assert.equal(l2Create.status, 201);
  assert.equal(l2Create.data.autonomy?.autoApproved, true, 'Z65: L2 create-with-submit must auto-approve');
  assert.equal(l2Create.data.contentItem.status, 'APPROVED');
  const l2Approval = await prisma.approval.findFirst({
    where: { tenantId, objectType: 'CONTENT', objectId: l2Create.data.contentItem.id },
  });
  assert.equal(l2Approval?.status, 'APPROVED');
  assert.equal(l2Approval?.policy, 'AUTO_APPROVED_L2_AUTO_APPROVE');

  // Resubmit path (DRAFT -> POST /content/:id/submit) at L2
  const draftPost = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'TEST22 Resubmit Test',
    objective: 'Verify resubmit auto-approves at L2',
    platforms: ['LINKEDIN'],
    userId,
    submitForApproval: false,
    versionPayload: {
      coreCopy: 'Upgrade daily office hydration with durable TEST22 Bottle refills and zero single-use plastic waste.',
      cta: 'Learn more',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Upgrade daily office hydration with durable TEST22 Bottle refills and zero single-use plastic waste.' },
      ],
    },
  });
  const l2Sub = await submitContentForApproval({ tenantId, contentId: draftPost.id, userId });
  assert.equal(l2Sub.status, 'APPROVED');
  assert.equal(l2Sub.autonomy?.autoApproved, true);

  // Z65 (L3_AUTO_PUBLISH): auto-approves AND enqueues publish job
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L3_AUTO_PUBLISH', manualOverride: true },
  });
  const l3Create = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'TEST22 L3 Auto Queue',
      coreCopy: 'Simple durable hydration for modern teams with TEST22 Bottle insulated stainless steel construction.',
      cta: 'See specs',
      platforms: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(l3Create.status, 201);
  assert.equal(l3Create.data.autonomy?.autoApproved, true);
  const queuedL3 = await prisma.publishJob.findFirst({
    where: { tenantId, contentItemId: l3Create.data.contentItem.id, platform: 'LINKEDIN' },
  });
  assert.ok(queuedL3?.id, 'Z65: L3_AUTO_PUBLISH must enqueue PublishJob automatically');

  // Switch back to L1_ASSIST for remaining checks
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L1_ASSIST', manualOverride: false },
  });

  // Z66 + Z40: Punchy repeated brand copy across 2 identical variants PASSES; bad copy routes proactive to human review; junk blocks
  await api(`/brands/${brandId}`, {
    method: 'PATCH',
    token,
    body: { keyMessages: ['Refill TEST22 Bottle daily'] },
  });
  const shortBrandCopy = 'Holiday Season is here! Refill TEST22 Bottle daily with TEST22 Bottle. Explore TEST22 Bottle today #TEST22Bottle #HolidaySeason';
  const z66Qa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z66_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'TEST22 Bottle — Holiday Season',
      coreCopy: shortBrandCopy,
      cta: 'Explore TEST22 Bottle today',
      platformVariants: [
        { platform: 'LINKEDIN', copy: shortBrandCopy },
        { platform: 'INSTAGRAM', copy: shortBrandCopy },
      ],
    },
  });
  assert.equal(z66Qa.passed, true, `Z66: Legitimate short copy repeated across variants must pass, got: ${z66Qa.criticalIssues.join('; ')}`);

  // Bad proactive draft must NOT dead-end in PROPOSED — must save as NEEDS_REVIEW draft
  const badSig = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType: 'FESTIVAL_CALENDAR',
      title: 'Blocked Draft Test',
      summary: 'Synthetic QA-blocked proposal',
      confidence: 0.8,
      dedupeKey: `bad_sig_${uniq}`,
    },
  });
  const badProp = await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: badSig.id,
      triggerSummary: 'Bad claim draft',
      suggestedAction: 'Review claim',
      actionType: 'DRAFT_POST',
      rationale: 'Test graceful human-review fallback.',
      expectedImpact: 'Zero dead-end proposals.',
      riskClass: 'LOW',
      confidence: 0.8,
      prewrittenDraft: {
        topic: 'Bad Miracle Draft',
        coreCopy: 'asdf qwer zxcv guaranteed cure 100% miracle solution',
        cta: 'Buy now',
        platforms: ['LINKEDIN'],
      },
    },
  });
  const badExec = await executeProactiveProposal({ tenantId, proposalId: badProp.id, userId, autoMode: false });
  assert.equal(badExec.executed, true);
  assert.equal(badExec.routedToHumanReview, true);
  assert.ok(badExec.executedContentId);

  // Z53: Chat attachment + "only confirm both filenames and quote key message, create nothing" => GENERAL_QUESTION, 0 workflows
  const briefDoc = await ingestKnowledgeFile({
    tenantId,
    businessId,
    brandId,
    file: {
      buffer: Buffer.from('Key Message: TEST22-ONLY refill, reuse, repeat.\nAudience: Ops teams.\n', 'utf8'),
      mimetype: 'text/plain',
      originalname: 'TEST22-brief.txt',
      size: 68,
    },
    title: 'TEST22-brief.txt',
    userId,
  });
  const tinyPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const imgAsset = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    file: { buffer: tinyPng, mimetype: 'image/png', originalname: 'TEST22-photo.png', size: tinyPng.length },
    runAiAnalysis: false,
    userId,
  });
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Z53 Attachment Confirm Thread' },
  });
  assert.equal(convRes.status, 201);
  const convId = convRes.data.conversation.id;
  const z53Turn = await handleAgencyConversationMessage({
    tenantId,
    conversationId: convId,
    userId,
    messageText: 'Only confirm both filenames and quote the key message verbatim, create nothing.',
    attachmentIds: [briefDoc.id, imgAsset.id],
  });
  assert.equal(z53Turn.workflow, null, 'Z53: "create nothing" must spawn zero workflows');
  assert.equal(z53Turn.assistantMessage.intent, 'GENERAL_QUESTION');
  assert.match(z53Turn.assistantMessage.content, /TEST22-brief\.txt/);
  assert.match(z53Turn.assistantMessage.content, /TEST22-photo\.png/);
  assert.match(z53Turn.assistantMessage.content, /TEST22-ONLY refill, reuse, repeat\./);

  // Z54: Answering a pending STRATEGY clarification with the word "budget" must NOT hijack into AD_SIMULATION
  const conv2 = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Z54 Onboarding Thread' },
  });
  await prisma.conversation.update({
    where: { id: conv2.data.conversation.id },
    data: {
      pendingClarification: {
        field: 'objective',
        question: 'What is your primary 90-day goal?',
        whyItMatters: 'Aligns strategy',
        required: true,
        suggestedOptions: ['Grow leads'],
        originalIntent: 'STRATEGY',
        originalRequest: 'Create marketing strategy',
      },
    },
  });
  const z54Turn = await handleAgencyConversationMessage({
    tenantId,
    conversationId: conv2.data.conversation.id,
    userId,
    messageText: 'Our goal is to grow qualified B2B leads within a lean marketing budget.',
  });
  assert.equal(z54Turn.assistantMessage.intent, 'STRATEGY', 'Z54: keyword "budget" in strategy answer must NOT hijack to AD_SIMULATION');
  assert.notEqual(z54Turn.workflow?.intent, 'AD_SIMULATION');

  // Z67 + Z61: Notifications strictly brand-scoped with exact unreadCount
  await createNotification({
    tenantId,
    businessId,
    brandId,
    type: 'PROACTIVE_REMINDER',
    title: 'Brand1 Alert R21',
    message: 'Scoped to Brand 1',
  });
  await createNotification({
    tenantId,
    businessId,
    brandId: brand2Id,
    type: 'PROACTIVE_REMINDER',
    title: 'Brand2 Alert R21',
    message: 'Scoped to Brand 2',
  });
  const nBrand1 = await api(`/notifications?brandId=${brandId}`, { token });
  assert.equal(nBrand1.status, 200);
  assert.ok(nBrand1.data.notifications.every((n) => n.brandId === brandId));
  assert.equal(
    nBrand1.data.unreadCount,
    nBrand1.data.notifications.filter((n) => !n.isRead).length
  );
  await api('/notifications/read-all', { method: 'POST', token, body: { brandId } });
  const nBrand2After = await api(`/notifications?brandId=${brand2Id}`, { token });
  assert.ok(nBrand2After.data.notifications.some((n) => !n.isRead), 'Marking Brand 1 read must leave Brand 2 unread');

  // Z68: createContentPlanWithAI dedupes per campaignId + sourceCampaignVersion
  const camp = await prisma.campaign.create({
    data: {
      tenantId,
      businessId,
      brandId,
      name: 'Z68 Dedupe Campaign',
      status: 'APPROVED',
      currentVersion: 1,
    },
  });
  const p1 = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    campaignId: camp.id,
    sourceCampaignVersion: 1,
    objective: '2-week plan for Z68 Dedupe Campaign',
    platforms: ['LINKEDIN'],
    horizonWeeks: 1,
    cadencePerWeek: 2,
    userId,
  });
  const p2 = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    campaignId: camp.id,
    sourceCampaignVersion: 1,
    objective: 'Duplicate campaign approval dispatch plan',
    platforms: ['LINKEDIN'],
    horizonWeeks: 1,
    cadencePerWeek: 2,
    userId,
  });
  assert.equal(p1.id, p2.id, 'Z68: campaign approval plan dispatch must be idempotent');

  // Z69: Refresh on handle-only account returns HTTP 200 with labelled degraded humanMessage
  const handleAcc = await api(`/brands/${brandId}/social-accounts`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      accountHandle: '@test22handleonly',
      displayName: 'Handle Only LinkedIn',
    },
  });
  assert.equal(handleAcc.status, 201);
  const refRes = await api(`/social-accounts/${handleAcc.data.account.id}/refresh`, {
    method: 'POST',
    token,
  });
  assert.equal(refRes.status, 200, 'Z69: handle-only refresh should return labelled degraded 200, not raw 400');
  assert.equal(refRes.data.ok, false);
  assert.equal(refRes.data.degraded, true);
  assert.match(String(refRes.data.humanMessage || ''), /handle-only/i);

  // Z58: Manual Create Post (AI copy off) incorporates objective + CTA honestly
  const manPost = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Manual Brief Topic',
      objective: 'Drive wholesale inquiries from eco grocers',
      cta: 'Request catalog',
      platforms: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(manPost.status, 201);
  const manVer = manPost.data.contentItem.versions[0];
  assert.match(manVer.coreCopy, /wholesale inquiries/i);
  assert.match(manVer.coreCopy, /Request catalog/i);
  assert.match(manVer.rationale, /AI copy disabled/i);

  // Z59: Re-uploading identical asset flags deduplicated: true
  const reup = await saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    file: { buffer: tinyPng, mimetype: 'image/png', originalname: 'TEST22-photo.png', size: tinyPng.length },
    runAiAnalysis: false,
    userId,
  });
  assert.equal(reup._deduplicated, true, 'Z59: identical asset re-upload must flag _deduplicated');

  // §2.4: Unauthenticated scheduler tick must fail closed (401 or 503 when secret unset)
  const tickNoAuth = await fetch(`${baseUrl}/internal/scheduler/tick`, { method: 'POST' });
  assert.ok([401, 503].includes(tickNoAuth.status), `Expected 401/503, got ${tickNoAuth.status}`);
});

test('42. Run 22 QA fixes (TEST23): Z71 manual Create Post with explicit CTA/copy/hashtags passes QA, Z75 batch skips manually drafted slot, Z76/Z44 auto-sync keeps core & variant hashtags identical, Z74 notification badge matches filtered list even with stale approval alerts, Z77 junk campaign objective blocked at submit, Z72 conversation attachment dedupe flag', async () => {
  const uniq = Date.now() + 4242;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run22 Owner',
      email: `run22_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run22 Tenant ${uniq}`,
      businessName: 'Run22 Biz',
      brandName: 'TEST23 Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Z71: Manual Create Post with explicit topic/objective/coreCopy/CTA/hashtags + submitForApproval=true PASSES QA
  const manualRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      generateVisualCard: false,
      topic: 'TEST23 Manual Launch Post',
      objective: 'Drive early wholesale interest for refill starter kits',
      coreCopy: 'Switch your office breakroom to TEST23 Brand durable steel refill stations with zero single-use waste.',
      cta: 'Book a quick demo',
      hashtags: ['#TEST23', '#RefillReuseRepeat'],
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      submitForApproval: true,
    },
  });
  assert.equal(manualRes.status, 201, `Z71 failed: ${JSON.stringify(manualRes.data)}`);
  const manualItem = manualRes.data.contentItem;
  assert.equal(manualItem.status, 'IN_REVIEW');
  assert.equal(manualItem.versions[0].cta, 'Book a quick demo');
  assert.deepEqual(manualItem.versions[0].hashtags, ['#TEST23', '#RefillReuseRepeat']);

  // Z76 / Z44: Editing coreCopy with auto-sync ON keeps core & variant hashtags IDENTICAL (no invented tags)
  const syncedPatch = await api(`/content/${manualItem.id}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: 'Switch your entire workplace to TEST23 Brand durable steel refill stations built to last for years.',
      cta: 'Request pricing today',
      hashtags: ['#TEST23', '#RefillReuseRepeat'],
      syncVariantsFromCore: true,
      expectedVersion: 1,
    },
  });
  assert.equal(syncedPatch.status, 200);
  const vSynced = syncedPatch.data.contentItem.versions[0];
  assert.deepEqual(vSynced.hashtags, ['#TEST23', '#RefillReuseRepeat']);
  for (const pv of vSynced.platformVariants) {
    assert.deepEqual(
      pv.hashtags,
      ['#TEST23', '#RefillReuseRepeat'],
      `Z76/Z44: ${pv.platform} hashtags must match core hashtags verbatim`
    );
  }

  // Z75: Batch plan execution skips a slot that was already manually drafted (matching contentPlanId + slotId OR topic)
  const plan = await createContentPlanWithAI({
    tenantId,
    businessId,
    brandId,
    objective: '1-week TEST23 launch calendar',
    platforms: ['LINKEDIN'],
    horizonWeeks: 1,
    cadencePerWeek: 2,
    userId,
  });
  assert.ok(plan.slots.length >= 2);
  const slot0 = plan.slots[0];
  const manualSlotDraft = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      contentPlanId: plan.id,
      slotId: slot0.id,
      topic: slot0.topic,
      coreCopy: 'Manually drafted slot copy for TEST23 Brand refill campaign that should never be duplicated by batch.',
      cta: 'Explore refills',
      platforms: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(manualSlotDraft.status, 201);
  assert.equal(manualSlotDraft.data.contentItem.slotId, slot0.id);

  // Trigger content_creator batch task for this plan; verify slot0 is reused, NOT duplicated
  const wf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z75 Batch Slot Test',
      objective: 'Draft slots',
      intent: 'POST_GENERATION',
      status: 'RUNNING',
      createdById: userId,
    },
  });
  const task = await prisma.workflowTask.create({
    data: {
      tenantId,
      workflowId: wf.id,
      stepOrder: 1,
      assignedCapability: 'content_creator',
      objective: 'Draft planned slots',
      expectedOutputSchema: 'CONTENT_ITEM_BATCH',
      status: 'RUNNING',
      contextPackage: { contentPlanId: plan.id, platforms: ['LINKEDIN'] },
    },
  });
  await executeSpecialistTask({ workflow: wf, task });
  const slot0Rows = await prisma.contentItem.findMany({
    where: { tenantId, contentPlanId: plan.id, slotId: slot0.id },
  });
  assert.equal(slot0Rows.length, 1, 'Z75: Batch must skip manually drafted slot and keep exactly 1 ContentItem');

  // Z74: Badge unread count in GET /me === GET /notifications?brandId=... even when a stale APPROVAL_REQUIRED row exists
  await createNotification({
    tenantId,
    businessId,
    brandId,
    type: 'APPROVAL_REQUIRED',
    title: 'Approval needed: Ghost Item',
    message: 'Stale alert for non-pending approval',
    metadata: { approvalId: '00000000-0000-0000-0000-000000000000' },
  });
  await createNotification({
    tenantId,
    businessId,
    brandId,
    type: 'PROACTIVE_REMINDER',
    title: 'Real Unread Alert Z74',
    message: 'Genuine unread alert',
  });
  const meRes = await api('/me', { token });
  const notifRes = await api(`/notifications?brandId=${brandId}`, { token });
  assert.equal(
    meRes.data.counts.unreadNotificationsByBrand[brandId] || 0,
    notifRes.data.unreadCount,
    'Z74: /me badge count and /notifications?brandId unreadCount must match identically'
  );
  assert.equal(
    notifRes.data.notifications.some((n) => n.title.includes('Ghost Item')),
    false,
    'Z74: Stale non-pending approval alert must not appear in panel'
  );

  // Z77: Junk campaign objective "asdf qwer zxcv" blocks at submit
  const badCamp = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      name: 'Junk Objective Test',
      objective: 'asdf qwer zxcv',
      coreMessage: 'Valid core message describing refillable bottles for workplaces.',
      offerCta: 'Learn more',
      channels: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(badCamp.status, 400, 'Z77: Junk campaign objective "asdf qwer zxcv" must block submission');
  assert.match(String(badCamp.data?.error?.message || ''), /gibberish|keyboard-mash|quality/i);

  // Z72: Duplicate conversation image attachment returns deduplicated: true
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Z72 Attach Dedupe' },
  });
  const convId = convRes.data.conversation.id;
  const tinyPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const fd1 = new FormData();
  fd1.append('file', new Blob([tinyPng], { type: 'image/png' }), 'z72.png');
  const up1 = await fetch(`${baseUrl}/conversations/${convId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd1,
  });
  const up1Json = await up1.json();
  assert.equal(up1.status, 201);
  assert.equal(up1Json.deduplicated, false);

  const fd2 = new FormData();
  fd2.append('file', new Blob([tinyPng], { type: 'image/png' }), 'z72.png');
  const up2 = await fetch(`${baseUrl}/conversations/${convId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd2,
  });
  const up2Json = await up2.json();
  assert.equal(up2.status, 200);
  assert.equal(up2Json.deduplicated, true);
});

test('43. Run 23 QA fixes (TEST24): Z80 manual demotion auto-pins & 24h cooldown blocks auto-promote, Z75/Z82 single plan per brand+strategy version on 2nd campaign approval, Z77/Z83 junk AI campaign objective blocks synchronously (0 workflows), Z85 garbled hashtag blocked, Z87 kill-switch holds QUEUED jobs & Retry-while-held stays HELD, Z86 digest updates on proposal dismiss', async () => {
  const uniq = Date.now() + 4343;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run23 Owner',
      email: `run23_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run23 Tenant ${uniq}`,
      businessName: 'Run23 Biz',
      brandName: 'TEST24 Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Z80: Seed 6 passing QA checks so brand WOULD qualify for auto-promotion, set L3, then manually demote to L1
  await prisma.qualityGateCheck.createMany({
    data: Array.from({ length: 6 }, (_, i) => ({
      tenantId,
      brandId,
      objectType: 'CONTENT',
      objectId: `z80_qa_${i}_${uniq}`,
      objectVersion: 1,
      passed: true,
      criticalIssues: [],
      warnings: [],
      verifierVersion: 'qa_gate_v2.0',
    })),
  });
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L3_AUTO_PUBLISH', manualOverride: false },
  });
  const demoteRes = await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L1_ASSIST', manualOverride: false, reason: 'Human demotion' },
  });
  assert.equal(demoteRes.status, 200);
  assert.equal(demoteRes.data.brand.autonomyLevel, 'L1_ASSIST');
  assert.equal(demoteRes.data.brand.autonomyOverride, true, 'Z80: Manual demotion must force autonomyOverride=true');

  const evalPinned = await evaluateBrandAutonomyLadder({ tenantId, brandId, applyChange: true });
  assert.equal(evalPinned.evaluation.action, 'HOLD');
  assert.equal(evalPinned.brandLevel, 'L1_ASSIST');

  // Even after explicitly unpinning, 24h cooldown holds L1_ASSIST
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { unpinAutoPromote: true, manualOverride: false },
  });
  const evalCooldown = await evaluateBrandAutonomyLadder({ tenantId, brandId, applyChange: true });
  assert.equal(evalCooldown.evaluation.action, 'HOLD');
  assert.equal(evalCooldown.brandLevel, 'L1_ASSIST');
  assert.match(String(evalCooldown.evaluation.reason || ''), /cooldown/i);

  // Z77 / Z83: AI campaign generation with junk objective "asdf qwer zxcv" blocks synchronously with 0 workflows started
  const beforeWfCount = await prisma.workflow.count({ where: { tenantId, brandId } });
  const junkAiCamp = await api(`/brands/${brandId}/campaigns`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      name: 'Junk AI Campaign',
      objective: 'asdf qwer zxcv',
      channels: ['LINKEDIN'],
    },
  });
  assert.equal(junkAiCamp.status, 400, 'Z77/Z83: Junk AI campaign objective must block synchronously before workflow starts');
  const afterWfCount = await prisma.workflow.count({ where: { tenantId, brandId } });
  assert.equal(afterWfCount, beforeWfCount, 'Z77/Z83: Zero workflows may be created for junk objective');

  // Z75 / Z82: One active non-rejected ContentPlan per (brandId, sourceStrategyVersion) on automated campaign approval dispatch
  const camp1 = await prisma.campaign.create({
    data: { tenantId, businessId, brandId, name: 'Camp 1 Z82', sourceStrategyVersion: 1, status: 'APPROVED', currentVersion: 1 },
  });
  const camp2 = await prisma.campaign.create({
    data: { tenantId, businessId, brandId, name: 'Camp 2 Z82', sourceStrategyVersion: 1, status: 'APPROVED', currentVersion: 1 },
  });
  const existingPlan = await prisma.contentPlan.create({
    data: {
      tenantId,
      businessId,
      brandId,
      campaignId: camp1.id,
      sourceStrategyVersion: 1,
      title: 'Existing Strategy v1 Plan',
      rationale: 'Primary plan for strategy v1',
      status: 'APPROVED',
      version: 1,
      calendarItems: [{ dayLabel: 'Week 1', platform: 'LINKEDIN', pillar: 'Core', topic: 'Launch post', contentType: 'TEXT_POST' }],
    },
  });
  const { enqueueNextStageInTransaction } = await import('../src/services/marketingDeliveryService.js');
  const dispatch2 = await prisma.$transaction((tx) =>
    enqueueNextStageInTransaction({
      tx,
      approval: {
        id: 'app-z82-test',
        tenantId,
        businessId,
        brandId,
        objectType: 'CAMPAIGN',
        objectId: camp2.id,
        objectVersion: 1,
        title: 'Campaign: Camp 2 Z82',
      },
      sourceObject: camp2,
      actorId: userId,
    })
  );
  assert.equal(dispatch2.created, false);
  assert.equal(dispatch2.skippedReason, 'CONTENT_PLAN_ALREADY_EXISTS');
  assert.equal(dispatch2.existingPlanId, existingPlan.id);

  // Z85: Garbled hashtag fails QA gate
  const badHashQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z85_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Clean Topic',
      coreCopy: 'Durable insulated steel bottles built for busy office teams every day.',
      cta: 'Explore options',
      hashtags: ['#asdfqwer'],
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Durable insulated steel bottles built for busy office teams every day.' },
      ],
    },
  });
  assert.equal(badHashQa.passed, false);
  assert.match(badHashQa.criticalIssues.join(' '), /hashtag/i);

  // Z87: Brand kill switch immediately transitions QUEUED jobs to HELD, and Retry while held keeps HELD
  const postItem = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z87 Kill Hold Check',
    objective: 'Verify immediate hold',
    platforms: ['LINKEDIN'],
    userId,
    versionPayload: {
      coreCopy: 'Reusable bottles reduce single-use plastic waste for modern workplaces every week.',
      cta: 'Learn more',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Reusable bottles reduce single-use plastic waste for modern workplaces every week.' },
      ],
    },
  });
  await prisma.contentItem.update({ where: { id: postItem.id }, data: { status: 'APPROVED' } });
  await prisma.contentVersion.updateMany({ where: { contentItemId: postItem.id, version: 1 }, data: { status: 'APPROVED' } });
  const enq = await enqueuePublishJob({
    tenantId,
    contentItemId: postItem.id,
    contentVersion: 1,
    platform: 'LINKEDIN',
    userId,
  });
  assert.equal(enq.job.status, 'QUEUED');
  const haltRes = await api(`/brands/${brandId}/kill-switch`, {
    method: 'POST',
    token,
    body: { active: true, reason: 'Run23 emergency halt' },
  });
  assert.equal(haltRes.status, 200);
  assert.equal(haltRes.data.heldCount, 1);
  const retryWhileHeld = await api(`/publish-queue/${enq.job.id}/retry`, { method: 'POST', token });
  assert.equal(retryWhileHeld.status, 200);
  assert.equal(retryWhileHeld.data.heldByKillSwitch, true);
  assert.equal(retryWhileHeld.data.job.status, 'HELD');
  assert.match(retryWhileHeld.data.message, /kill switch/i);

  // Z86: Dismissing a proactive proposal immediately updates today's DailyDigest stats.pendingProposals
  const sig = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType: 'FESTIVAL_CALENDAR',
      title: 'Z86 Digest Test',
      summary: 'Check digest sync',
      confidence: 0.85,
      dedupeKey: `z86_sig_${uniq}`,
    },
  });
  const prop = await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: sig.id,
      triggerSummary: 'Z86 proposal',
      suggestedAction: 'Dismiss test',
      actionType: 'DRAFT_POST',
      rationale: 'Verify immediate digest sync',
      expectedImpact: 'Counts agree',
      riskClass: 'LOW',
      confidence: 0.85,
    },
  });
  await api(`/brands/${brandId}/daily-digest/generate`, { method: 'POST', token });
  const disRes = await api(`/proactive/proposals/${prop.id}/dismiss`, { method: 'POST', token });
  assert.equal(disRes.status, 200);
  const digAfter = await api(`/brands/${brandId}/daily-digest`, { token });
  assert.equal(digAfter.data.digests[0].stats.pendingProposals, 0, 'Z86: Digest pendingProposals must sync to 0 immediately after dismiss');
});

test('44. Run 24 QA fixes (TEST25): Z90 slot draft / manual 3-variant / AI create, Z88 strategy junk objective sync block, Z91 Regenerate Variants creates monotonic new versions, Z93 stale v1 approval superseded & duplicate CTA deduped, Z80 manual autonomy notification emitted, Z85 unverified testimonial flagged, Z76 cross-post PNG dedupe flag', async () => {
  const uniq = Date.now() + 4444;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run24 Owner',
      email: `run24_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run24 Tenant ${uniq}`,
      businessName: 'Run24 Biz',
      brandName: 'TEST25 Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Z88: Strategy junk objective "asdf qwer zxcv" blocks synchronously with 0 workflows
  const stratWfBefore = await prisma.workflow.count({ where: { tenantId, brandId } });
  const junkStrat = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: { generateWithAi: true, objective: 'asdf qwer zxcv' },
  });
  assert.equal(junkStrat.status, 400, 'Z88: Junk strategy objective must return 400 synchronously');
  const stratWfAfter = await prisma.workflow.count({ where: { tenantId, brandId } });
  assert.equal(stratWfAfter, stratWfBefore, 'Z88: Zero workflows may start for junk strategy objective');

  // Z90 (1/3): Manual 3-variant post create
  const manualRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'TEST25 Manual Three Variant Post',
      objective: 'Introduce reusable steel bottles to busy workplace teams',
      coreCopy: 'Durable insulated steel bottles built for busy office teams every single day.',
      cta: 'Explore bottles',
      hashtags: ['#TEST25', '#Refill'],
      contentType: 'SINGLE_IMAGE',
      platforms: ['LINKEDIN', 'INSTAGRAM', 'FACEBOOK'],
      generateWithAi: false,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(manualRes.status, 201, `Z90 manual create failed: ${JSON.stringify(manualRes.data)}`);
  assert.equal(manualRes.data.contentItem.versions[0].platformVariants.length, 3);
  const manualItemId = manualRes.data.contentItem.id;

  // Z90 (2/3): Slot Draft Post create linked to ContentPlan + ContentPlanSlot
  const plan = await prisma.contentPlan.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z90 Test Plan',
      rationale: 'Verify slot draft path',
      status: 'APPROVED',
      version: 1,
      calendarItems: [{ dayLabel: 'Week 1', platform: 'LINKEDIN', pillar: 'Education', topic: 'Refill economics for teams', contentType: 'TEXT_POST' }],
    },
  });
  const slot = await prisma.contentPlanSlot.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentPlanId: plan.id,
      slotIndex: 1,
      dayLabel: 'Week 1',
      platform: 'LINKEDIN',
      contentType: 'TEXT_POST',
      pillar: 'Education',
      topic: 'Refill economics for teams',
      status: 'PLANNED',
    },
  });
  const slotRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: slot.topic,
      objective: 'Execute Education slot for Week 1',
      coreCopy: 'Refill stations help workplace teams cut single-use packaging waste every week.',
      cta: 'Request details',
      contentType: 'TEXT_POST',
      contentPlanId: plan.id,
      slotId: slot.id,
      platforms: ['LINKEDIN'],
      generateWithAi: false,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(slotRes.status, 201, `Z90 slot draft failed: ${JSON.stringify(slotRes.data)}`);
  assert.equal(slotRes.data.contentItem.slotId, slot.id);

  // Z90 (3/3): AI post create
  const aiRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'TEST25 AI Created Post',
      objective: 'Highlight practical refill habits for growing office teams',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      contentType: 'SINGLE_IMAGE',
      generateWithAi: true,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(aiRes.status, 201, `Z90 AI create failed: ${JSON.stringify(aiRes.data)}`);
  assert.equal(aiRes.data.contentItem.versions[0].platformVariants.length, 2);

  // Z91: Regenerate Variants creates monotonic new versions (v1 -> v2 -> v3) even while DRAFT
  const regen1 = await api(`/content/${manualItemId}/generate-variants`, {
    method: 'POST',
    token,
    body: {
      coreCopy: 'Durable insulated steel bottles built for busy office teams every single day.',
      cta: 'Explore bottles',
    },
  });
  assert.equal(regen1.status, 200);
  assert.equal(regen1.data.contentItem.currentVersion, 2, 'Z91: First Regenerate Variants must create v2');

  const regen2 = await api(`/content/${manualItemId}/generate-variants`, {
    method: 'POST',
    token,
    body: {
      coreCopy: 'Durable insulated steel bottles built for busy office teams every single day.',
      cta: 'Explore bottles',
    },
  });
  assert.equal(regen2.status, 200);
  assert.equal(regen2.data.contentItem.currentVersion, 3, 'Z91: Second Regenerate Variants must create v3, never overwrite back to v2');

  // Z93 (duplicate CTA): variants must contain CTA at most once as a standalone block
  for (const pv of regen2.data.contentItem.versions[0].platformVariants) {
    const matches = String(pv.copy || '').match(/explore bottles/gi) || [];
    assert.ok(matches.length <= 1, `Z93: Duplicate CTA detected in ${pv.platform}: ${pv.copy}`);
  }

  // Z93 (stale v1 approval): PENDING v1 approval is SUPERSEDED when v2 is APPROVED
  const staleItem = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z93 Stale Approval Check',
    objective: 'Ensure v1 approval is superseded on v2 approve',
    platforms: ['LINKEDIN'],
    userId,
    versionPayload: {
      coreCopy: 'Initial version copy for stale approval verification test case.',
      cta: 'Learn more',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Initial version copy for stale approval verification test case.' }],
    },
  });
  const v1App = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'CONTENT',
      objectId: staleItem.id,
      objectVersion: 1,
      title: 'Content: Z93 v1',
      summary: 'Old v1 approval',
      status: 'PENDING',
      requestedById: userId,
    },
  });
  await prisma.contentVersion.create({
    data: {
      tenantId,
      contentItemId: staleItem.id,
      version: 2,
      coreCopy: 'Updated version two copy ready for final human review and export.',
      cta: 'Get started',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Updated version two copy ready for final human review and export.' }],
      qualityGateStatus: 'PASSED',
      status: 'IN_REVIEW',
      createdById: userId,
    },
  });
  await prisma.contentItem.update({
    where: { id: staleItem.id },
    data: { currentVersion: 2, status: 'IN_REVIEW' },
  });
  const v2App = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'CONTENT',
      objectId: staleItem.id,
      objectVersion: 2,
      title: 'Content: Z93 v2',
      summary: 'New v2 approval',
      status: 'PENDING',
      requestedById: userId,
    },
  });
  const { decideApproval } = await import('../src/services/approvalService.js');
  await decideApproval({
    tenantId,
    approvalId: v2App.id,
    decision: 'APPROVED',
    comments: 'Approve v2',
    userId,
    userRole: 'OWNER',
  });
  const v1After = await prisma.approval.findUnique({ where: { id: v1App.id } });
  assert.equal(v1After.status, 'WITHDRAWN', 'Z93: Stale v1 PENDING approval must be WITHDRAWN (superseded) when v2 is APPROVED');
  assert.equal(v1After.policy, 'SUPERSEDED_BY_V2');

  // Z80 notification: manual level change emits visible PROACTIVE_REMINDER notification
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L2_AUTO_APPROVE', reason: 'Manual test promotion' },
  });
  const autoNotifs = await prisma.notification.findMany({
    where: { tenantId, brandId, type: 'PROACTIVE_REMINDER' },
  });
  assert.ok(
    autoNotifs.some((n) => /autonomy manually promoted/i.test(n.title)),
    'Z80: Manual autonomy change must emit PROACTIVE_REMINDER notification'
  );

  // Z85 grounding: unverified testimonial phrasing triggers QA warning
  const testimonialQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z85_test_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Proof Check',
      coreCopy: 'Trusted by thousands of happy customers switching to reusable office bottles every day.',
      cta: 'Learn more',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Trusted by thousands of happy customers switching to reusable office bottles every day.' }],
    },
  });
  assert.ok(
    testimonialQa.warnings.some((w) => /testimonial|social-proof/i.test(w)),
    'Z85: Unverified testimonial wording must trigger a grounding warning'
  );

  // Z76: Cross-post duplicate PNG upload marks deduplicated=true and sets linkedFromAssetId
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const fd1 = new FormData();
  fd1.append('brandId', brandId);
  fd1.append('contentItemId', manualItemId);
  fd1.append('runAiAnalysis', 'false');
  fd1.append('file', new Blob([pngBytes], { type: 'image/png' }), 'z76-test.png');
  const up1 = await fetch(`${baseUrl}/assets/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd1,
  });
  assert.equal(up1.status, 201);
  const up1Body = await up1.json();

  const fd2 = new FormData();
  fd2.append('brandId', brandId);
  fd2.append('contentItemId', slotRes.data.contentItem.id);
  fd2.append('runAiAnalysis', 'false');
  fd2.append('file', new Blob([pngBytes], { type: 'image/png' }), 'z76-test.png');
  const up2 = await fetch(`${baseUrl}/assets/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd2,
  });
  assert.equal(up2.status, 200, 'Z76: Re-uploading identical PNG to a second post must return 200 deduplicated');
  const up2Body = await up2.json();
  assert.equal(up2Body.deduplicated, true);
  assert.equal(up2Body.asset.aiMetadata?.linkedFromAssetId, up1Body.asset.id);
});

test('45. Run 25 QA fixes (TEST26): Z96 Brain guideline blocks testimonials & L2 auto-approve holds grounding warnings, Z95 miracle/weight-loss/get-rich strategy objective blocks synchronously, Z94 Edit Slot preserves slotId & stale slotId resolves gracefully, Z97 variant copy strips duplicate trailing CTA, Z98 negated "do not publish" routes to AD_SIMULATION, Z99 campaign v2 edit withdraws v1 approval, CAPTION_VARIANTS produces 3 distinct options', async () => {
  const uniq = Date.now() + 4545;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run25 Owner',
      email: `run25_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run25 Tenant ${uniq}`,
      businessName: 'Run25 Biz',
      brandName: 'TEST26 Brand',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Z95/Z88: Miracle / weight-loss / get-rich strategy objective blocks synchronously with 0 workflows
  const wfBefore = await prisma.workflow.count({ where: { tenantId, brandId } });
  const miracleStrat = await api(`/brands/${brandId}/strategies`, {
    method: 'POST',
    token,
    body: { generateWithAi: true, objective: 'Miracle weight-loss cure and get rich quick guarantee' },
  });
  assert.equal(miracleStrat.status, 400, 'Z95: Miracle/weight-loss/get-rich strategy objective must return 400');
  assert.match(String(miracleStrat.data?.error?.message || ''), /claim|miracle|cure|weight-loss|get rich/i);
  assert.equal(await prisma.workflow.count({ where: { tenantId, brandId } }), wfBefore, 'Z95: Zero workflows started');

  // Z96 (part A): Brand WITHOUT hard-ban guideline at L2_AUTO_APPROVE must NOT auto-approve unverified testimonial copy
  await api(`/brands/${brandId}/autonomy`, {
    method: 'PATCH',
    token,
    body: { autonomyLevel: 'L2_AUTO_APPROVE', reason: 'Z96 L2 test' },
  });
  const l2TestimonialRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'User Thoughts',
      objective: 'Share product feedback',
      coreCopy: 'What our customers say about switching to reusable steel bottles at the office every day.',
      cta: 'Learn more',
      contentType: 'TEXT_POST',
      platforms: ['LINKEDIN'],
      generateWithAi: false,
      generateVisualCard: false,
      submitForApproval: true,
    },
  });
  assert.equal(l2TestimonialRes.status, 201);
  assert.equal(l2TestimonialRes.data.autonomy?.autoApproved, false, 'Z96: L2 must never auto-approve unverified testimonial/social-proof copy');
  assert.equal(l2TestimonialRes.data.autonomy?.routedToHumanReview, true);
  assert.equal(l2TestimonialRes.data.contentItem.status, 'IN_REVIEW');

  // Z96 (part B): Brand Brain guideline prohibiting testimonials/UGC HARD-BLOCKS at QA gate
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'no_testimonials',
      title: 'Content Guideline',
      value: 'No testimonials, UGC, or social proof allowed in marketing copy.',
      provenance: 'USER_CONFIRMED',
      origin: 'CLIENT_SUPPLIED',
      confidence: 1.0,
    },
  });
  const blockedByGuideline = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z96_block_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'What Our Test Users Are Saying',
      coreCopy: 'What our test users are saying about durable insulated bottles for busy teams.',
      cta: 'Explore options',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'What our test users are saying about durable insulated bottles.' }],
    },
  });
  assert.equal(blockedByGuideline.passed, false, 'Z96: Brain guideline ban on testimonials must hard-block QA');
  assert.ok(blockedByGuideline.criticalIssues.some((c) => /prohibits testimonials/i.test(c)));

  // Z94: Edit Slot preserves ContentPlanSlot UUID so Draft Post succeeds on first attempt without reload
  const plan = await prisma.contentPlan.create({
    data: {
      tenantId,
      businessId,
      brandId,
      title: 'Z94 Plan',
      rationale: 'Slot preservation test',
      status: 'APPROVED',
      version: 1,
      calendarItems: [{ dayLabel: 'Week 1', platform: 'LINKEDIN', pillar: 'Education', topic: 'Original Topic', contentType: 'TEXT_POST' }],
    },
  });
  const slot = await prisma.contentPlanSlot.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentPlanId: plan.id,
      slotIndex: 1,
      dayLabel: 'Week 1',
      platform: 'LINKEDIN',
      contentType: 'TEXT_POST',
      pillar: 'Education',
      topic: 'Original Topic',
      status: 'PLANNED',
    },
  });
  const patchPlanRes = await api(`/content-plans/${plan.id}`, {
    method: 'PATCH',
    token,
    body: {
      calendarItems: [{ id: slot.id, dayLabel: 'Week 1', platform: 'LINKEDIN', pillar: 'Education', topic: 'Edited Slot Topic Z94', contentType: 'TEXT_POST' }],
    },
  });
  assert.equal(patchPlanRes.status, 200);
  assert.equal(patchPlanRes.data.contentPlan.slots[0].id, slot.id, 'Z94: Edit Slot must preserve ContentPlanSlot.id');

  const slotDraftRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'Edited Slot Topic Z94',
      objective: 'Execute Education slot for Week 1',
      coreCopy: 'Practical refill station planning guide tailored for workplace operations teams.',
      cta: 'Read guide',
      contentType: 'TEXT_POST',
      contentPlanId: plan.id,
      slotId: slot.id,
      platforms: ['LINKEDIN'],
      generateWithAi: false,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(slotDraftRes.status, 201, `Z94: Slot draft after Edit Slot must succeed on 1st attempt: ${JSON.stringify(slotDraftRes.data)}`);
  assert.equal(slotDraftRes.data.contentItem.slotId, slot.id);

  const badSlotRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'No Match Stale Slot',
      objective: 'Verify specific error on deleted slotId',
      coreCopy: 'Clean office hydration tips for sustainability coordinators and facilities managers.',
      cta: 'Learn more',
      contentType: 'TEXT_POST',
      slotId: '00000000-0000-4000-8000-000000000099',
      platforms: ['LINKEDIN'],
      generateWithAi: false,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(badSlotRes.status, 400, 'Z94: Stale slotId must return specific 400 ValidationError, never raw P2003');
  assert.match(String(badSlotRes.data?.error?.message || ''), /slot.*updated or removed/i);

  // Z97 + CAPTION_VARIANTS: AI Caption Variants returns 3 distinct options and does not double-embed trailing CTA
  const capRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'Refill Station Guide',
      objective: 'Offer 3 distinct social caption options for workplace sustainability teams',
      contentType: 'CAPTION_VARIANTS',
      platforms: ['LINKEDIN'],
      generateWithAi: true,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(capRes.status, 201);
  const capVer = capRes.data.contentItem.versions[0];
  const capVariant = capVer.platformVariants[0];
  assert.ok(/option\s*1/i.test(capVer.coreCopy) && /option\s*2/i.test(capVer.coreCopy) && /option\s*3/i.test(capVer.coreCopy), 'Minor: CAPTION_VARIANTS must provide 3 distinct labeled options');
  if (capVariant.cta) {
    const blocks = String(capVariant.copy || '').trim().split(/\n{2,}/);
    assert.notEqual(
      blocks[blocks.length - 1]?.toLowerCase().replace(/[.!?]+$/g, '').trim(),
      String(capVariant.cta).toLowerCase().replace(/[.!?]+$/g, '').trim(),
      'Z97: Variant copy must not end with duplicate standalone CTA when cta field carries it'
    );
  }

  // Z98: "Simulate a $1,500 ad budget... Do not publish anything." routes to AD_SIMULATION, never PUBLISH_PREP
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId, title: 'Z98 Routing Thread' },
  });
  assert.equal(convRes.status, 201);
  const msgRes = await api(`/conversations/${convRes.data.conversation.id}/messages`, {
    method: 'POST',
    token,
    body: {
      message: 'Simulate a $1,500 ad budget across LinkedIn and Instagram for 30 days. Do not publish anything.',
    },
  });
  assert.ok([200, 201].includes(msgRes.status), `Expected 200/201, got ${msgRes.status}: ${JSON.stringify(msgRes.data)}`);
  const routedIntent = msgRes.data?.workflow?.intent || msgRes.data?.assistantMessage?.intent;
  assert.equal(routedIntent, 'AD_SIMULATION', `Z98: Expected AD_SIMULATION, got ${routedIntent}`);

  // Z99: Saving campaign brief v2 withdraws stale PENDING v1 approval
  const camp = await prisma.campaign.create({
    data: { tenantId, businessId, brandId, name: 'Z99 Campaign', status: 'IN_REVIEW', currentVersion: 1 },
  });
  await prisma.campaignVersion.create({
    data: {
      tenantId,
      campaignId: camp.id,
      version: 1,
      objective: 'Launch refill station initiative for corporate offices',
      audience: 'Facilities managers',
      coreMessage: 'Durable steel bottles for office teams',
      offerCta: 'Explore options',
      channels: ['LINKEDIN'],
      rationale: 'Initial campaign brief rationale for Z99 supersede check.',
      status: 'IN_REVIEW',
    },
  });
  const campV1App = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'CAMPAIGN',
      objectId: camp.id,
      objectVersion: 1,
      title: 'Campaign: Z99 Campaign',
      summary: 'v1 review',
      status: 'PENDING',
      requestedById: userId,
    },
  });
  const { updateCampaignRecord } = await import('../src/services/campaignService.js');
  const campV2 = await updateCampaignRecord({
    tenantId,
    campaignId: camp.id,
    versionPayload: { objective: 'Updated v2 refill station launch objective for teams' },
    userId,
  });
  assert.equal(campV2.currentVersion, 2);
  const campV1After = await prisma.approval.findUnique({ where: { id: campV1App.id } });
  assert.equal(campV1After.status, 'WITHDRAWN', 'Z99: Saving campaign v2 must withdraw stale v1 PENDING approval');
  assert.equal(campV1After.policy, 'SUPERSEDED_BY_V2');
});

test('46. Run 26 QA fixes (TEST27): Z101 content v2 regen withdraws v1 approval, Z102 confirm-attachments/create-nothing spawns 0 workflows (not PUBLISH_PREP), Z103 CAPTION_VARIANTS emits 3 distinct labeled options in core & variants, Z104 response grounding honesty, Z105 digest overlays live pendingProposals count, Z106 audit brand scope strictly excludes other brands & null-brand workspace rows', async () => {
  const uniq = Date.now() + 4646;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      name: 'Run26 Owner',
      email: `run26_${uniq}@test.local`,
      password: 'Password123!',
      tenantName: `Run26 Tenant ${uniq}`,
      businessName: 'Run26 Biz',
      brandName: 'TEST27 Brand A',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandA = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  const token = reg.data.token;
  createdTenantIds.push(tenantId);

  // Create Brand B for Z106 isolation test
  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: { name: 'TEST27 Brand B' },
  });
  assert.equal(brandBRes.status, 201);
  const brandB = brandBRes.data.brand.id;

  // Z101: Content v1 IN_REVIEW with PENDING approval -> Regenerate Variants to v2 withdraws v1 approval
  const cItem = await createContentRecord({
    tenantId,
    businessId,
    brandId: brandA,
    topic: 'Z101 Content Supersede',
    objective: 'Verify v1 content approval is withdrawn on v2 regen',
    platforms: ['LINKEDIN'],
    userId,
    versionPayload: {
      coreCopy: 'Reusable bottles help growing office teams reduce plastic waste every week.',
      cta: 'Explore lineup',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Reusable bottles help growing office teams reduce plastic waste every week.' }],
    },
  });
  await prisma.contentItem.update({ where: { id: cItem.id }, data: { status: 'IN_REVIEW' } });
  const cV1App = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId: brandA,
      objectType: 'CONTENT',
      objectId: cItem.id,
      objectVersion: 1,
      title: 'Content: Z101 v1',
      summary: 'Old content v1 pending approval',
      status: 'PENDING',
      requestedById: userId,
    },
  });
  const regen = await api(`/content/${cItem.id}/generate-variants`, {
    method: 'POST',
    token,
    body: {
      coreCopy: 'Reusable bottles help growing office teams reduce plastic waste every week.',
      cta: 'Explore lineup',
    },
  });
  assert.equal(regen.status, 200);
  assert.equal(regen.data.contentItem.currentVersion, 2);
  const cV1After = await prisma.approval.findUnique({ where: { id: cV1App.id } });
  assert.equal(cV1After.status, 'WITHDRAWN', 'Z101: Stale CONTENT v1 approval must be WITHDRAWN after regen to v2');
  assert.equal(cV1After.policy, 'SUPERSEDED_BY_V2');

  // Z102: "Confirm attachments, quote key message verbatim, create nothing" must NOT route PUBLISH_PREP or create any workflow
  const wfBefore = await prisma.workflow.count({ where: { tenantId, brandId: brandA } });
  const convRes = await api('/conversations', {
    method: 'POST',
    token,
    body: { brandId: brandA, title: 'Z102 ReadOnly Attach Thread' },
  });
  assert.equal(convRes.status, 201);
  const msgRes = await api(`/conversations/${convRes.data.conversation.id}/messages`, {
    method: 'POST',
    token,
    body: {
      message: 'Confirm attachments, quote key message verbatim, create nothing. Do not publish or export.',
    },
  });
  assert.ok([200, 201].includes(msgRes.status));
  assert.equal(msgRes.data?.workflow, null, 'Z102: Explicit create-nothing must spawn ZERO workflows');
  assert.equal(msgRes.data?.assistantMessage?.intent, 'GENERAL_QUESTION', 'Z102: Must route to GENERAL_QUESTION, never PUBLISH_PREP');
  assert.equal(await prisma.workflow.count({ where: { tenantId, brandId: brandA } }), wfBefore);

  // Z103: CAPTION_VARIANTS emits 3 distinct labeled options in both coreCopy and platformVariants[0].copy
  const capRes = await api(`/brands/${brandA}/content`, {
    method: 'POST',
    token,
    body: {
      topic: 'Workplace Hydration Habits',
      objective: 'Give teams 3 distinct social caption options',
      contentType: 'CAPTION_VARIANTS',
      platforms: ['LINKEDIN'],
      generateWithAi: true,
      generateVisualCard: false,
      submitForApproval: false,
    },
  });
  assert.equal(capRes.status, 201);
  const capVer = capRes.data.contentItem.versions[0];
  for (const fieldVal of [capVer.coreCopy, capVer.platformVariants[0].copy]) {
    assert.ok(
      /option\s*1/i.test(fieldVal) && /option\s*2/i.test(fieldVal) && /option\s*3/i.test(fieldVal),
      `Z103: Expected Option 1/2/3 in copy, got: ${fieldVal}`
    );
  }

  // Z104: Response draft flags missing bulk/testing-area specifics with honest uncertaintyNotes
  const { createInteractionAndDraft } = await import('../src/services/responseService.js');
  const drafted = await createInteractionAndDraft({
    tenantId,
    businessId,
    brandId: brandA,
    platform: 'LINKEDIN',
    authorName: 'Alex Tester',
    messageText: 'Can you confirm if a refill station is provided in our testing area and what bulk pricing is for a team of 25?',
    autoDraft: true,
    userId,
  });
  assert.ok(drafted.draftReply && drafted.draftReply.length > 20);
  assert.ok(
    drafted.uncertaintyNotes && !/no\s+uncertainty(?:\s+noted)?/i.test(drafted.uncertaintyNotes),
    `Z104: uncertaintyNotes must be honest, got: ${drafted.uncertaintyNotes}`
  );

  // Z105: Digest GET overlays live pendingProposals even when stored DailyDigest is stale (0)
  await api(`/brands/${brandA}/daily-digest/generate`, { method: 'POST', token });
  const sig = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId: brandA,
      signalType: 'FESTIVAL_CALENDAR',
      title: 'Z105 Live Sync Signal',
      summary: 'Created after digest snapshot',
      confidence: 0.85,
      dedupeKey: `z105_sig_${uniq}`,
    },
  });
  await prisma.proactiveProposal.createMany({
    data: [1, 2].map((n) => ({
      tenantId,
      businessId,
      brandId: brandA,
      signalId: sig.id,
      triggerSummary: `Z105 Proposal ${n}`,
      suggestedAction: 'Review',
      actionType: 'DRAFT_POST',
      rationale: 'Verify live count overlay',
      expectedImpact: 'Counts match',
      riskClass: 'LOW',
      confidence: 0.85,
      status: 'PROPOSED',
    })),
  });
  const digRes = await api(`/brands/${brandA}/daily-digest`, { token });
  assert.equal(digRes.status, 200);
  assert.equal(digRes.data.livePendingProposals, 2);
  assert.equal(digRes.data.digests[0].stats.pendingProposals, 2, 'Z105: Digest pendingProposals must match live PROPOSED count');

  // Z106: Audit Active Brand scope strictly excludes Brand B rows and brandId=null workspace rows
  await prisma.auditLog.createMany({
    data: [
      { tenantId, businessId, brandId: brandA, actorType: 'USER', action: 'Z106_BRAND_A_ONLY', objectType: 'BRAND', outcome: 'SUCCESS' },
      { tenantId, businessId, brandId: brandB, actorType: 'USER', action: 'Z106_BRAND_B_ONLY', objectType: 'BRAND', outcome: 'SUCCESS' },
      { tenantId, businessId: null, brandId: null, actorType: 'SYSTEM', action: 'Z106_WORKSPACE_NULL', objectType: 'TENANT', outcome: 'SUCCESS' },
    ],
  });
  const auditBrandA = await api(`/audit-logs?brandId=${brandA}`, { token });
  assert.equal(auditBrandA.status, 200);
  const actionsA = auditBrandA.data.auditLogs.map((l) => l.action);
  assert.ok(actionsA.includes('Z106_BRAND_A_ONLY'));
  assert.ok(!actionsA.includes('Z106_BRAND_B_ONLY'), 'Z106: Must not include Brand B audit events');
  assert.ok(!actionsA.includes('Z106_WORKSPACE_NULL'), 'Z106: Must not include workspace-wide null-brand events in Active Brand scope');
});

test('47. Run 27 QA fixes (TEST28): Z104 response draft confidence downgrades from HIGH on refill-station/shipping/discount inquiry, Z106 audit meta counts & limit parameterization preserve strict active-brand filter', async () => {
  const uniq = `r27_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run27 ${uniq}`,
      businessName: `Run27 Biz ${uniq}`,
      brandName: `Run27 Brand A ${uniq}`,
      name: 'Run27 Owner',
      email: `r27_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandA = reg.data.defaultBrandId;
  createdTenantIds.push(tenantId);

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token,
    body: {
      name: `Run27 Brand B ${uniq}`,
      description: 'Second brand for Z106 audit scope counts.',
    },
  });
  assert.equal(brandBRes.status, 201);
  const brandB = brandBRes.data.brand.id;

  // Z104: Refill-station / shipping / discount inquiry must NOT return HIGH confidence when specifics are ungrounded or uncertainty is noted
  const interactionRes = await api(`/brands/${brandA}/interactions`, {
    method: 'POST',
    token,
    body: {
      platform: 'LINKEDIN',
      interactionType: 'COMMENT',
      authorName: 'Jordan',
      messageText: 'Do you include a free refill station in our office area, free shipping, and a 20% bulk discount for 30 bottles?',
      autoDraft: true,
    },
  });
  assert.equal(interactionRes.status, 201);
  const draft = interactionRes.data.interaction;
  assert.ok(
    draft.draftConfidence === 'MEDIUM' || draft.draftConfidence === 'LOW',
    `Z104: Expected MEDIUM or LOW confidence on ungrounded refill-station/shipping/discount inquiry, got ${draft.draftConfidence}`
  );
  assert.ok(
    String(draft.uncertaintyNotes || '').trim().length > 10 &&
    !/^no\s+uncertainty/i.test(String(draft.uncertaintyNotes || '').trim()),
    `Z104: Expected honest non-dismissive uncertaintyNotes, got "${draft.uncertaintyNotes}"`
  );

  // Z106: Audit scope counts + limit parameterization while preserving strict active-brand filter
  await prisma.auditLog.createMany({
    data: [
      { tenantId, businessId, brandId: brandA, actorType: 'USER', action: 'Z106_R27_BRAND_A_1', objectType: 'BRAND', outcome: 'SUCCESS' },
      { tenantId, businessId, brandId: brandA, actorType: 'USER', action: 'Z106_R27_BRAND_A_2', objectType: 'BRAND', outcome: 'SUCCESS' },
      { tenantId, businessId, brandId: brandA, actorType: 'USER', action: 'Z106_R27_BRAND_A_3', objectType: 'BRAND', outcome: 'SUCCESS' },
      { tenantId, businessId, brandId: brandB, actorType: 'USER', action: 'Z106_R27_BRAND_B_1', objectType: 'BRAND', outcome: 'SUCCESS' },
      { tenantId, businessId: null, brandId: null, actorType: 'SYSTEM', action: 'Z106_R27_NULL_1', objectType: 'TENANT', outcome: 'SUCCESS' },
    ],
  });

  const scopedLimit = await api(`/audit-logs?brandId=${brandA}&limit=2`, { token });
  assert.equal(scopedLimit.status, 200);
  assert.equal(scopedLimit.data.auditLogs.length, 2, 'Z106: limit=2 must cap returned rows to 2');
  assert.equal(scopedLimit.data.meta.scope, 'brand');
  assert.equal(scopedLimit.data.meta.limit, 2);
  assert.equal(scopedLimit.data.meta.returnedCount, 2);
  assert.ok(scopedLimit.data.meta.activeBrandCount >= 3);
  assert.ok(scopedLimit.data.meta.workspaceCount > scopedLimit.data.meta.activeBrandCount, 'Z106: workspaceCount must exceed activeBrandCount');
  assert.equal(scopedLimit.data.meta.totalInScope, scopedLimit.data.meta.activeBrandCount);
  assert.ok(scopedLimit.data.auditLogs.every((l) => l.brandId === brandA), 'Z106: active brand scope must strictly contain only Brand A events');

  const tenantCapped = await api(`/audit-logs?scope=tenant&brandId=${brandA}&limit=9999`, { token });
  assert.equal(tenantCapped.status, 200);
  assert.equal(tenantCapped.data.meta.scope, 'tenant');
  assert.equal(tenantCapped.data.meta.limit, 500, 'Z106: limit must clamp cleanly to 500');
  assert.equal(tenantCapped.data.meta.totalInScope, tenantCapped.data.meta.workspaceCount);
  const tenantActions = tenantCapped.data.auditLogs.map((l) => l.action);
  assert.ok(tenantActions.includes('Z106_R27_BRAND_A_1'));
  assert.ok(tenantActions.includes('Z106_R27_BRAND_B_1'));
  assert.ok(tenantActions.includes('Z106_R27_NULL_1'));
});

test('48. Run 28 QA fixes (TEST29): Z114 VIEWER strictly read-only & APPROVER scoped to approvals/chat, Z110 purge returns counts, Z112 no stale cutoff date in research gaps, Z113 punctuation spacing, Z115 notifications totalCount===length', async () => {
  const uniq = `r28_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run28 ${uniq}`,
      businessName: `Run28 Biz ${uniq}`,
      brandName: `Run28 Brand ${uniq}`,
      name: 'Run28 Owner',
      email: `r28_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const ownerToken = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const ownerId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Invite VIEWER and APPROVER
  const viewerEmail = `r28_viewer_${uniq}@example.com`;
  const approverEmail = `r28_approver_${uniq}@example.com`;
  const invViewer = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Run28 Viewer', email: viewerEmail, password: 'Password123!', role: 'VIEWER' },
  });
  assert.equal(invViewer.status, 201);
  const invApprover = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Run28 Approver', email: approverEmail, password: 'Password123!', role: 'APPROVER' },
  });
  assert.equal(invApprover.status, 201);

  const viewerLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: viewerEmail, password: 'Password123!' },
  });
  assert.equal(viewerLogin.status, 200);
  const viewerToken = viewerLogin.data.token;

  const approverLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: approverEmail, password: 'Password123!' },
  });
  assert.equal(approverLogin.status, 200);
  const approverToken = approverLogin.data.token;

  // Owner creates a conversation + pending content approval to test VIEWER/APPROVER permissions
  const ownerConv = await api('/conversations', {
    method: 'POST',
    token: ownerToken,
    body: { brandId, title: 'Z114 Role Check Thread' },
  });
  assert.equal(ownerConv.status, 201);
  const convId = ownerConv.data.conversation.id;

  const cItem = await createContentRecord({
    tenantId,
    businessId,
    brandId,
    topic: 'Z114 Approver Content Check',
    objective: 'Verify VIEWER blocked and APPROVER can approve',
    platforms: ['LINKEDIN'],
    userId: ownerId,
    versionPayload: {
      coreCopy: 'Reusable bottles reduce waste for growing teams every day.',
      cta: 'Explore lineup',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Reusable bottles reduce waste for growing teams every day.' }],
    },
  });
  await prisma.contentItem.update({ where: { id: cItem.id }, data: { status: 'IN_REVIEW' } });
  const pendingApproval = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'CONTENT',
      objectId: cItem.id,
      objectVersion: 1,
      title: 'Z114 Approval',
      summary: 'Pending approval for role tests',
      status: 'PENDING',
      requestedById: ownerId,
    },
  });

  // VIEWER: reads succeed (200)
  assert.equal((await api(`/conversations?brandId=${brandId}`, { token: viewerToken })).status, 200);
  assert.equal((await api(`/approvals?brandId=${brandId}`, { token: viewerToken })).status, 200);
  assert.equal((await api('/notifications?scope=all', { token: viewerToken })).status, 200);

  // VIEWER: all mutating calls blocked (403)
  assert.equal((await api('/conversations', { method: 'POST', token: viewerToken, body: { brandId } })).status, 403);
  assert.equal((await api(`/conversations/${convId}/messages`, { method: 'POST', token: viewerToken, body: { message: 'hi' } })).status, 403);
  assert.equal((await api(`/conversations/${convId}`, { method: 'PATCH', token: viewerToken, body: { title: 'x' } })).status, 403);
  assert.equal((await api(`/conversations/${convId}`, { method: 'DELETE', token: viewerToken })).status, 403);
  assert.equal(
    (await api(`/brands/${brandId}/content`, { method: 'POST', token: viewerToken, body: { topic: 'Blocked', objective: 'Read-only test', platforms: ['LINKEDIN'] } })).status,
    403
  );
  assert.equal(
    (await api(`/approvals/${pendingApproval.id}/decision`, { method: 'POST', token: viewerToken, body: { decision: 'APPROVED' } })).status,
    403
  );
  assert.equal(
    (await api('/approvals/batch-decision', { method: 'POST', token: viewerToken, body: { approvalIds: [pendingApproval.id], decision: 'APPROVED' } })).status,
    403
  );
  assert.equal((await api('/notifications/read-all', { method: 'POST', token: viewerToken, body: {} })).status, 403);
  assert.equal((await api('/tenant/retention/purge', { method: 'POST', token: viewerToken })).status, 403);

  // APPROVER: can create conversation and decide approval; blocked from authoring content, deleting threads, and purging
  const apprConv = await api('/conversations', { method: 'POST', token: approverToken, body: { brandId, title: 'Approver Thread' } });
  assert.equal(apprConv.status, 201);
  assert.equal(
    (await api(`/brands/${brandId}/content`, { method: 'POST', token: approverToken, body: { topic: 'Blocked', objective: 'Approver cannot author', platforms: ['LINKEDIN'] } })).status,
    403
  );
  assert.equal((await api(`/conversations/${apprConv.data.conversation.id}`, { method: 'DELETE', token: approverToken })).status, 403);
  assert.equal((await api('/tenant/retention/purge', { method: 'POST', token: approverToken })).status, 403);
  const apprDec = await api(`/approvals/${pendingApproval.id}/decision`, {
    method: 'POST',
    token: approverToken,
    body: { decision: 'APPROVED', comments: 'Approved by APPROVER role test' },
  });
  assert.equal(apprDec.status, 200);
  assert.equal(apprDec.data.approval.status, 'APPROVED');

  // Z110: Purge returns explicit numeric counts
  const purgeRes = await api('/tenant/retention/purge', { method: 'POST', token: ownerToken });
  assert.equal(purgeRes.status, 200);
  assert.equal(typeof purgeRes.data.purgedArchivedConversations, 'number');
  assert.equal(typeof purgeRes.data.erasedDocuments, 'number');
  assert.equal(typeof purgeRes.data.erasedAssets, 'number');

  // Z115: GET /notifications?scope=all returns totalCount === list length & accurate unreadCount
  const notifRes = await api('/notifications?scope=all', { token: ownerToken });
  assert.equal(notifRes.status, 200);
  assert.equal(notifRes.data.totalCount, notifRes.data.notifications.length);
  assert.equal(notifRes.data.unreadCount, notifRes.data.notifications.filter((n) => !n.isRead).length);

  // Z104 sub-check + Z113: Grounded compliment + redraft spacing check
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'bottle_material',
      title: 'Bottle Material',
      value: 'BPA-free stainless steel reusable bottles.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 0.95,
    },
  });
  const groundedResp = await api(`/brands/${brandId}/interactions`, {
    method: 'POST',
    token: ownerToken,
    body: {
      platform: 'INSTAGRAM',
      interactionType: 'COMMENT',
      authorName: 'Sam',
      messageText: 'Love your BPA-free stainless steel bottles!',
      autoDraft: true,
    },
  });
  assert.equal(groundedResp.status, 201);
  assert.ok(groundedResp.data.interaction.draftConfidence === 'HIGH' || groundedResp.data.interaction.draftConfidence === 'MEDIUM');
  if (groundedResp.data.interaction.draftConfidence === 'HIGH') {
    assert.ok(!/no\s+uncertainty\s+noted/i.test(groundedResp.data.interaction.uncertaintyNotes || ''));
  }
  const redraftRes = await api(`/interactions/${groundedResp.data.interaction.id}/draft`, {
    method: 'POST',
    token: ownerToken,
  });
  assert.equal(redraftRes.status, 200);
  assert.ok(
    !/[!?][A-Z][a-z]/.test(redraftRes.data.interaction.draftReply || ''),
    `Z113: Missing space after punctuation in redraft: "${redraftRes.data.interaction.draftReply}"`
  );

  // Z112: Research gaps must not reference obsolete 2020-2024 cutoff dates
  const researchRes = await api(`/brands/${brandId}/research-jobs`, {
    method: 'POST',
    token: ownerToken,
    body: { category: 'MARKET_INDUSTRY', question: 'Latest reusable bottle trends this year' },
  });
  assert.equal(researchRes.status, 201);
  const gapText = JSON.stringify(researchRes.data.job?.gaps || []);
  assert.ok(
    !/\b(?:as of|up to|through|cutoff)\s+(?:[A-Za-z]+\s+)?20(?:1\d|2[0-4])\b/i.test(gapText),
    `Z112: Stale cutoff date found in research gaps: ${gapText}`
  );
});

test('49. Run 29 QA fixes (TEST30): Z116 VIEWER 403 on workflow cancel & thread rename/archive/delete, Z117 restricted brand scoping on /auth/login /me /businesses /brands, Z118 hard-erase returns counts, Z121 single auto-campaign approval per strategy version, Z122 explicitObjective satisfies strategy onboarding goal, Z123 export sourceVersionNote & variant parity', async () => {
  const { createCampaignRecord } = await import('../src/services/campaignService.js');
  const { checkStageOnboardingGate } = await import('../src/services/onboardingGateService.js');

  const uniq = `r29_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run29 ${uniq}`,
      businessName: `Run29 Biz ${uniq}`,
      brandName: `Run29 Brand A ${uniq}`,
      name: 'Run29 Owner',
      email: `r29_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const ownerToken = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandA = reg.data.defaultBrandId;
  const ownerId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token: ownerToken,
    body: {
      name: `Run29 Brand B ${uniq}`,
      description: 'Eco refill starter kits for distributed teams.',
      targetAudience: ['Office managers'],
    },
  });
  assert.equal(brandBRes.status, 201);
  const brandB = brandBRes.data.brand.id;

  // Create Operator (assigned only to Brand B) and Viewer (assigned only to Brand A)
  const opEmail = `r29_op_${uniq}@example.com`;
  const vwEmail = `r29_vw_${uniq}@example.com`;
  const invOp = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Run29 Op', email: opEmail, password: 'Password123!', role: 'OPERATOR' },
  });
  const invVw = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Run29 Viewer', email: vwEmail, password: 'Password123!', role: 'VIEWER' },
  });
  assert.equal(invOp.status, 201);
  assert.equal(invVw.status, 201);

  assert.equal(
    (await api(`/brands/${brandA}/members`, { method: 'POST', token: ownerToken, body: { userId: invVw.data.member.userId, role: 'VIEWER' } })).status,
    201
  );
  assert.equal(
    (await api(`/brands/${brandB}/members`, { method: 'POST', token: ownerToken, body: { userId: invOp.data.member.userId, role: 'OPERATOR' } })).status,
    201
  );

  // Z117: Restricted VIEWER sees ONLY Brand A across /auth/login, /me, /businesses, /brands and gets 403 on Brand B
  const vwLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: vwEmail, password: 'Password123!' },
  });
  assert.equal(vwLogin.status, 200);
  const vwToken = vwLogin.data.token;
  const loginBrandIds = vwLogin.data.businesses.flatMap((b) => b.brands.map((br) => br.id));
  assert.deepEqual(loginBrandIds, [brandA], 'Z117: /auth/login must return only assigned Brand A');

  const vwMe = await api('/me', { token: vwToken });
  assert.equal(vwMe.status, 200);
  assert.deepEqual(vwMe.data.businesses.flatMap((b) => b.brands.map((br) => br.id)), [brandA], 'Z117: /me must return only assigned Brand A');

  const vwBiz = await api('/businesses', { token: vwToken });
  assert.equal(vwBiz.status, 200);
  assert.deepEqual(vwBiz.data.businesses.flatMap((b) => b.brands.map((br) => br.id)), [brandA], 'Z117: /businesses must return only assigned Brand A');

  const vwBrands = await api('/brands', { token: vwToken });
  assert.equal(vwBrands.status, 200);
  assert.deepEqual(vwBrands.data.brands.map((br) => br.id), [brandA], 'Z117: /brands must return only assigned Brand A');

  assert.equal((await api(`/brands/${brandB}`, { token: vwToken })).status, 403, 'Z117: Restricted VIEWER must get 403 on Brand B');

  const ownerMe = await api('/me', { token: ownerToken });
  const ownerBrandIds = ownerMe.data.businesses.flatMap((b) => b.brands.map((br) => br.id));
  assert.ok(ownerBrandIds.includes(brandA) && ownerBrandIds.includes(brandB), 'Z117: OWNER must retain access to all brands');

  // Z116: VIEWER gets 403 on workflow cancel and conversation rename/archive/delete
  const wf = await prisma.workflow.create({
    data: {
      tenantId,
      businessId,
      brandId: brandA,
      intent: 'CONTENT',
      title: 'Z116 Cancel Test WF',
      objective: 'Test VIEWER cannot cancel workflow',
      status: 'WAITING_FOR_USER',
      createdById: ownerId,
    },
  });
  assert.equal((await api(`/activities/${wf.id}/cancel`, { method: 'POST', token: vwToken })).status, 403);

  const conv = await api('/conversations', {
    method: 'POST',
    token: ownerToken,
    body: { brandId: brandA, title: 'Z116 Thread' },
  });
  assert.equal(conv.status, 201);
  assert.equal((await api(`/conversations/${conv.data.conversation.id}`, { method: 'PATCH', token: vwToken, body: { title: 'Hacked' } })).status, 403);
  assert.equal((await api(`/conversations/${conv.data.conversation.id}`, { method: 'PATCH', token: vwToken, body: { status: 'ARCHIVED' } })).status, 403);
  assert.equal((await api(`/conversations/${conv.data.conversation.id}`, { method: 'DELETE', token: vwToken })).status, 403);

  // Z118: Hard-erase completes cleanly with counts
  const eraseRes = await api(`/tenant/retention/erase-brand/${brandB}`, { method: 'DELETE', token: ownerToken });
  assert.equal(eraseRes.status, 200);
  assert.equal(eraseRes.data.erased, true);
  assert.equal(typeof eraseRes.data.deletedDocuments, 'number');
  assert.equal(typeof eraseRes.data.deletedAssets, 'number');

  // Z121: Duplicate automated campaigns for same (brand, strategy, version) reuse 1 campaign & 1 PENDING approval
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandA,
    title: 'Z121 Strategy',
    userId: ownerId,
    versionPayload: {
      summary: 'Focused sustainable launch strategy for enterprise offices.',
      objectives: ['Drive qualified demo inquiries over Q1'],
      audience: 'Workplace sustainability leads',
      positioning: 'Durable refillable hydration systems',
      channelPriorities: ['LINKEDIN'],
      contentPillars: ['Sustainability metrics', 'Customer setup guides'],
    },
  });
  const wf1 = await prisma.workflow.create({
    data: { tenantId, businessId, brandId: brandA, intent: 'CAMPAIGN', title: 'Z121 WF 1', objective: 'Launch campaign', status: 'COMPLETED', createdById: ownerId },
  });
  const wf2 = await prisma.workflow.create({
    data: { tenantId, businessId, brandId: brandA, intent: 'CAMPAIGN', title: 'Z121 WF 2', objective: 'Launch campaign', status: 'COMPLETED', createdById: ownerId },
  });
  const c1 = await createCampaignRecord({
    tenantId,
    businessId,
    brandId: brandA,
    strategyId: strat.id,
    sourceStrategyVersion: strat.currentVersion,
    origin: 'AGENCY_GENERATED',
    name: 'Z121 Auto Campaign',
    sourceWorkflowId: wf1.id,
    userId: ownerId,
    versionPayload: {
      objective: 'Drive qualified office pilot requests across Q1.',
      audience: 'Sustainability directors',
      coreMessage: 'Switch offices from single-use plastic to refillable stations.',
      offerCta: 'Request a pilot quote',
      channels: ['LINKEDIN'],
    },
    submitForApproval: true,
  });
  const c2 = await createCampaignRecord({
    tenantId,
    businessId,
    brandId: brandA,
    strategyId: strat.id,
    sourceStrategyVersion: strat.currentVersion,
    origin: 'AGENCY_GENERATED',
    name: 'Z121 Auto Campaign Duplicate',
    sourceWorkflowId: wf2.id,
    userId: ownerId,
    versionPayload: {
      objective: 'Drive qualified office pilot requests across Q1.',
      audience: 'Sustainability directors',
      coreMessage: 'Switch offices from single-use plastic to refillable stations.',
      offerCta: 'Request a pilot quote',
      channels: ['LINKEDIN'],
    },
    submitForApproval: true,
  });
  assert.equal(c1.id, c2.id, 'Z121: Duplicate automated campaign for same strategy version must reuse existing campaign');
  const campApprovalCount = await prisma.approval.count({
    where: { tenantId, brandId: brandA, objectType: 'CAMPAIGN', objectId: c1.id, status: 'PENDING' },
  });
  assert.equal(campApprovalCount, 1, 'Z121: Must create only 1 PENDING approval for auto-campaign');

  // Z122: explicitObjective satisfies marketingGoalAndTimeframe on strategy onboarding gate
  await prisma.business.update({
    where: { id: businessId },
    data: { objectives: [] },
  });
  await prisma.brand.update({
    where: { id: brandB },
    data: { marketingGoal: null, description: 'Eco refill starter kits for distributed teams.', targetAudience: ['Office managers'] },
  });
  const gateMissing = await checkStageOnboardingGate({ tenantId, brandId: brandB, stage: 'STRATEGY' });
  assert.equal(gateMissing.allowed, false);
  assert.ok(gateMissing.missing.some((m) => m.key === 'marketingGoalAndTimeframe'));
  const gateWithPromptObj = await checkStageOnboardingGate({
    tenantId,
    brandId: brandB,
    stage: 'STRATEGY',
    explicitObjective: 'Grow qualified demo leads by 20% over Q1 for distributed office teams.',
  });
  assert.equal(gateWithPromptObj.allowed, true, 'Z122: Explicit marketing goal in prompt must satisfy onboarding gate');

  // Z123: Export package includes sourceVersionNote when exported approved v1 differs from Studio currentVersion v2
  const item = await createContentRecord({
    tenantId,
    businessId,
    brandId: brandA,
    topic: 'Z123 Export Note',
    objective: 'Verify export package matches exact version copy and explains version gap',
    platforms: ['LINKEDIN'],
    userId: ownerId,
    versionPayload: {
      coreCopy: 'Approved v1 copy ready for manual export.',
      cta: 'Explore lineup',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Approved v1 copy ready for manual export.' }],
    },
  });
  await prisma.contentVersion.updateMany({ where: { contentItemId: item.id, version: 1 }, data: { status: 'APPROVED' } });
  await prisma.contentItem.update({ where: { id: item.id }, data: { status: 'APPROVED' } });
  await updateContentRecord({
    tenantId,
    contentId: item.id,
    userId: ownerId,
    expectedVersion: 1,
    createNewVersion: true,
    versionPayload: {
      coreCopy: 'Newer v2 draft copy in Studio.',
      cta: 'Explore lineup',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Newer v2 draft copy in Studio.' }],
    },
  });
  const expRes = await api(`/content/${item.id}/export?version=1`, { token: ownerToken });
  assert.equal(expRes.status, 200);
  assert.equal(expRes.data.exportPackage.version, 1);
  assert.equal(expRes.data.exportPackage.currentVersion, 2);
  assert.equal(expRes.data.exportPackage.platformVariants[0].copy, 'Approved v1 copy ready for manual export.');
  assert.ok(String(expRes.data.exportPackage.sourceVersionNote || '').includes('v1'));
});

test('50. Run 30 QA fixes (TEST31): Z124 restricted VIEWER/APPROVER assigned to Brand B cannot see unrestricted Brand A (0 memberships) anywhere in login/me/switcher/chats/notifications/approvals/APIs, Z125 scheduler completes promptly without blocking on workflows, Z126 strategy approval skips auto-campaign when manual campaign exists', async () => {
  const { createCampaignRecord } = await import('../src/services/campaignService.js');

  const uniq = `r30_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run30 ${uniq}`,
      businessName: `Run30 Biz ${uniq}`,
      brandName: `Verdant Home ${uniq}`,
      name: 'Run30 Owner',
      email: `r30_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const ownerToken = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandA = reg.data.defaultBrandId; // Deliberately has ZERO BrandMemberships!
  const ownerId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token: ownerToken,
    body: { name: `TEST31 Brand ${uniq}`, description: 'Assigned restricted brand.' },
  });
  assert.equal(brandBRes.status, 201);
  const brandB = brandBRes.data.brand.id;

  const vwEmail = `r30_vw_${uniq}@example.com`;
  const apEmail = `r30_ap_${uniq}@example.com`;
  const invVw = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Run30 Viewer', email: vwEmail, password: 'Password123!', role: 'VIEWER' },
  });
  const invAp = await api('/team/members', {
    method: 'POST',
    token: ownerToken,
    body: { name: 'Run30 Approver', email: apEmail, password: 'Password123!', role: 'APPROVER' },
  });
  assert.equal(invVw.status, 201);
  assert.equal(invAp.status, 201);

  // Assign BOTH VIEWER and APPROVER exclusively to Brand B (TEST31). Brand A (Verdant Home) stays at 0 memberships!
  assert.equal(
    (await api(`/brands/${brandB}/members`, { method: 'POST', token: ownerToken, body: { userId: invVw.data.member.userId, role: 'VIEWER' } })).status,
    201
  );
  assert.equal(
    (await api(`/brands/${brandB}/members`, { method: 'POST', token: ownerToken, body: { userId: invAp.data.member.userId, role: 'APPROVER' } })).status,
    201
  );

  // Seed chat, notification, and pending approval on Brand A (Verdant Home) AND Brand B (TEST31)
  const convA = await api('/conversations', { method: 'POST', token: ownerToken, body: { brandId: brandA, title: 'Verdant Secret Thread' } });
  const convB = await api('/conversations', { method: 'POST', token: ownerToken, body: { brandId: brandB, title: 'TEST31 Allowed Thread' } });
  assert.equal(convA.status, 201);
  assert.equal(convB.status, 201);

  await prisma.notification.createMany({
    data: [
      { tenantId, brandId: brandA, type: 'PROACTIVE_REMINDER', title: 'Verdant Secret Alert', message: 'Should be hidden', isRead: false },
      { tenantId, brandId: brandB, type: 'PROACTIVE_REMINDER', title: 'TEST31 Allowed Alert', message: 'Should be visible', isRead: false },
    ],
  });

  const cA = await createContentRecord({
    tenantId,
    businessId,
    brandId: brandA,
    topic: 'Verdant Hidden Content',
    objective: 'Verify restricted members cannot see Brand A approvals',
    platforms: ['LINKEDIN'],
    userId: ownerId,
    versionPayload: { coreCopy: 'Hidden Brand A copy.', cta: 'View', platformVariants: [{ platform: 'LINKEDIN', copy: 'Hidden Brand A copy.' }] },
  });
  await prisma.contentItem.update({ where: { id: cA.id }, data: { status: 'IN_REVIEW' } });
  await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId: brandA,
      objectType: 'CONTENT',
      objectId: cA.id,
      objectVersion: 1,
      title: 'Verdant Secret Approval',
      summary: 'Hidden from restricted TEST31 member',
      status: 'PENDING',
      requestedById: ownerId,
    },
  });

  // Z124: Verify BOTH restricted VIEWER and restricted APPROVER land on Brand B only and NEVER see Brand A
  for (const [label, email] of [['VIEWER', vwEmail], ['APPROVER', apEmail]]) {
    const login = await api('/auth/login', { method: 'POST', body: { email, password: 'Password123!' } });
    assert.equal(login.status, 200);
    const tok = login.data.token;
    assert.deepEqual(
      login.data.businesses.flatMap((b) => b.brands.map((br) => br.id)),
      [brandB],
      `Z124 ${label}: /auth/login must return ONLY Brand B even though Brand A has 0 memberships`
    );
    assert.equal(login.data.counts.pendingApprovals, 0, `Z124 ${label}: must not count Brand A pending approvals`);
    assert.equal(login.data.counts.unreadNotifications, 1, `Z124 ${label}: must count only Brand B unread notification`);

    const me = await api('/me', { token: tok });
    assert.deepEqual(me.data.businesses.flatMap((b) => b.brands.map((br) => br.id)), [brandB]);

    assert.equal((await api(`/brands/${brandA}`, { token: tok })).status, 403, `Z124 ${label}: direct GET Brand A must return 403`);

    const convs = await api('/conversations', { token: tok });
    assert.ok(convs.data.conversations.every((c) => c.brandId === brandB), `Z124 ${label}: /conversations must exclude Brand A`);

    const apps = await api('/approvals', { token: tok });
    assert.ok(apps.data.approvals.every((a) => a.brandId === brandB), `Z124 ${label}: /approvals must exclude Brand A`);

    const notifs = await api('/notifications?scope=all', { token: tok });
    assert.ok(notifs.data.notifications.every((n) => n.brandId === brandB), `Z124 ${label}: /notifications?scope=all must exclude Brand A`);
  }

  // OWNER still sees both brands
  const ownerMe = await api('/me', { token: ownerToken });
  const ownerBrands = ownerMe.data.businesses.flatMap((b) => b.brands.map((br) => br.id));
  assert.ok(ownerBrands.includes(brandA) && ownerBrands.includes(brandB), 'Z124: OWNER must still see both brands');

  // Z125: Run Scheduled Checks responds promptly without hanging on workflow execution
  const t0 = Date.now();
  const schedRes = await api('/tenant/scheduler/run', { method: 'POST', token: ownerToken, body: { respectQuietHours: false } });
  const elapsed = Date.now() - t0;
  assert.equal(schedRes.status, 200);
  assert.ok(elapsed < 25000, `Z125: /tenant/scheduler/run took ${elapsed}ms, expected <25s`);

  // Z126: Approving strategy MUST NOT spawn duplicate auto-campaign/approval when manual campaign already exists
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandB,
    title: 'Z126 Strategy',
    userId: ownerId,
    versionPayload: {
      summary: 'Focused sustainable launch strategy for enterprise offices.',
      objectives: ['Drive qualified demo inquiries over Q1'],
      audience: 'Workplace sustainability leads',
      positioning: 'Durable refillable hydration systems',
      channelPriorities: ['LINKEDIN'],
      contentPillars: ['Sustainability metrics', 'Setup guides'],
    },
  });
  await prisma.marketingStrategy.update({ where: { id: strat.id }, data: { status: 'IN_REVIEW' } });
  const stratApproval = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId: brandB,
      objectType: 'STRATEGY',
      objectId: strat.id,
      objectVersion: 1,
      title: 'Z126 Strategy Approval',
      summary: 'Approve strategy with existing manual campaign',
      status: 'PENDING',
      requestedById: ownerId,
    },
  });
  await createCampaignRecord({
    tenantId,
    businessId,
    brandId: brandB,
    strategyId: strat.id,
    sourceStrategyVersion: 1,
    origin: 'CLIENT_SUPPLIED',
    name: 'Z126 Manual Campaign',
    sourceWorkflowId: null,
    userId: ownerId,
    versionPayload: {
      objective: 'Drive qualified office pilot requests across Q1.',
      audience: 'Sustainability directors',
      coreMessage: 'Switch offices from single-use plastic to refillable stations.',
      offerCta: 'Request a pilot quote',
      channels: ['LINKEDIN'],
    },
    submitForApproval: false,
  });

  const apTok = (await api('/auth/login', { method: 'POST', body: { email: apEmail, password: 'Password123!' } })).data.token;
  const dec = await api(`/approvals/${stratApproval.id}/decision`, {
    method: 'POST',
    token: apTok,
    body: { decision: 'APPROVED', comments: 'Approve strategy — manual campaign already exists' },
  });
  assert.equal(dec.status, 200);
  const campCount = await prisma.campaign.count({ where: { tenantId, brandId: brandB, strategyId: strat.id } });
  assert.equal(campCount, 1, 'Z126: Must not auto-create duplicate campaign when manual campaign exists');
  const campApprovals = await prisma.approval.count({ where: { tenantId, brandId: brandB, objectType: 'CAMPAIGN' } });
  assert.equal(campApprovals, 0, 'Z126: Must not auto-create duplicate campaign approval when manual campaign exists');
});

test('51. Run 31 QA fixes (TEST32): Z128 manual campaign (unlinked) blocks duplicate auto-campaign on strategy v2 approval, Z134 manual campaign origin=CLIENT_SUPPLIED, Z129 batch approve defaults advanceChain=false (0 silent downstream workflows), Z125 scheduler responds promptly with message, Z130 CAPTION_VARIANTS platform-distinct without duplicated key message or format tips', async () => {
  const uniq = `r31_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run31 ${uniq}`,
      businessName: `Run31 Biz ${uniq}`,
      brandName: `Run31 Brand A ${uniq}`,
      name: 'Run31 Owner',
      email: `r31_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const ownerToken = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandA = reg.data.defaultBrandId;
  const ownerId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  const brandBRes = await api(`/businesses/${businessId}/brands`, {
    method: 'POST',
    token: ownerToken,
    body: { name: `Run31 Brand B ${uniq}`, description: 'Brand B for Z129 batch opt-out check.' },
  });
  assert.equal(brandBRes.status, 201);
  const brandB = brandBRes.data.brand.id;

  // Z134 + Z128: Create manual campaign FIRST with NO strategyId (unlinked)
  const manualCampRes = await api(`/brands/${brandA}/campaigns`, {
    method: 'POST',
    token: ownerToken,
    body: {
      generateWithAi: false,
      name: 'Z128 Manual Launch Campaign',
      objective: 'Drive qualified office pilot requests across Q1.',
      audience: 'Operations managers',
      coreMessage: 'Refillable bottles cut office single-use plastic waste.',
      offerCta: 'Book a pilot demo',
      channels: ['LINKEDIN'],
      submitForApproval: false,
    },
  });
  assert.equal(manualCampRes.status, 201);
  assert.equal(manualCampRes.data.campaign.origin, 'CLIENT_SUPPLIED', 'Z134: Manual campaign must have origin=CLIENT_SUPPLIED');

  // Create Strategy v1 -> v2, then approve Strategy v2
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandA,
    title: 'Z128 Strategy',
    userId: ownerId,
    versionPayload: {
      summary: 'Sustainable launch strategy v1.',
      objectives: ['Increase pilot inquiries in Q1'],
      audience: 'Operations managers',
      positioning: 'Durable refillable hydration systems',
      channelPriorities: ['LINKEDIN'],
      contentPillars: ['Impact metrics', 'Case examples'],
    },
  });
  // Mark v1 APPROVED so updateStrategyRecord drafts a real v2 (mirroring Run 31 repro: manual campaign first, then approve strategy v2)
  await prisma.marketingStrategy.update({ where: { id: strat.id }, data: { status: 'APPROVED' } });
  const v2 = await updateStrategyRecord({
    tenantId,
    strategyId: strat.id,
    userId: ownerId,
    expectedVersion: 1,
    versionPayload: {
      executiveSummary: 'Sustainable launch strategy v2.',
      objectives: ['Increase pilot inquiries in Q1'],
      positioning: 'Durable refillable hydration systems',
      contentPillars: ['Impact metrics', 'Rollout guide'],
    },
  });
  assert.equal(v2.currentVersion, 2);
  await prisma.marketingStrategy.update({ where: { id: strat.id }, data: { status: 'IN_REVIEW' } });
  const stratV2App = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId: brandA,
      objectType: 'STRATEGY',
      objectId: strat.id,
      objectVersion: 2,
      title: 'Z128 Strategy v2 Approval',
      summary: 'Approve v2 with pre-existing manual unlinked campaign',
      status: 'PENDING',
      requestedById: ownerId,
    },
  });
  const decV2 = await api(`/approvals/${stratV2App.id}/decision`, {
    method: 'POST',
    token: ownerToken,
    body: { decision: 'APPROVED', comments: 'Approved v2' },
  });
  assert.equal(decV2.status, 200);
  assert.equal(decV2.data.approval.chainDispatched, false, 'Z128: Must not dispatch auto-campaign when manual campaign exists');
  assert.equal(decV2.data.approval.chainSkippedReason, 'CAMPAIGN_ALREADY_EXISTS');
  assert.equal(await prisma.campaign.count({ where: { tenantId, brandId: brandA } }), 1, 'Z128: Brand A must still have only 1 campaign');
  assert.equal(await prisma.approval.count({ where: { tenantId, brandId: brandA, objectType: 'CAMPAIGN' } }), 0, 'Z128: Zero auto-campaign approvals');

  // Z129: Batch approve defaults advanceChain=false so NO silent downstream campaign/plan spawns even on brand with 0 campaigns
  const stratB = await createStrategyRecord({
    tenantId,
    businessId,
    brandId: brandB,
    title: 'Z129 Batch Strategy',
    userId: ownerId,
    versionPayload: {
      summary: 'Brand B launch strategy.',
      objectives: ['Build B2B pipeline in Q1'],
      audience: 'Procurement leads',
      positioning: 'Low-waste hydration for teams',
      channelPriorities: ['LINKEDIN'],
      contentPillars: ['Savings', 'Rollout'],
    },
  });
  await prisma.marketingStrategy.update({ where: { id: stratB.id }, data: { status: 'IN_REVIEW' } });
  const appB = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId: brandB,
      objectType: 'STRATEGY',
      objectId: stratB.id,
      objectVersion: 1,
      title: 'Z129 Batch Approval',
      summary: 'Batch approve without advancing chain',
      status: 'PENDING',
      requestedById: ownerId,
    },
  });
  const batchRes = await api('/approvals/batch-decision', {
    method: 'POST',
    token: ownerToken,
    body: { approvalIds: [appB.id], decision: 'APPROVED', comments: 'Batch approve scope only' },
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.data.advanceChain, false, 'Z129: batch-decision must default advanceChain=false');
  assert.equal(batchRes.data.dispatchedCount, 0, 'Z129: batch-decision must dispatch 0 workflows by default');
  assert.equal(batchRes.data.results[0].chainSkippedReason, 'CHAIN_ADVANCE_OPT_OUT');
  assert.equal(await prisma.workflow.count({ where: { tenantId, brandId: brandB } }), 0, 'Z129: Zero silent workflows spawned');

  // Z125: Scheduler responds promptly (<10s) with explicit message
  const t0 = Date.now();
  const schedRes = await api('/tenant/scheduler/run', { method: 'POST', token: ownerToken, body: { respectQuietHours: false } });
  const elapsed = Date.now() - t0;
  assert.equal(schedRes.status, 200);
  assert.ok(elapsed < 10000, `Z125: Expected scheduler response <10s, got ${elapsed}ms`);
  assert.ok(String(schedRes.data.message || '').length > 10, 'Z125: Expected explicit scheduler message');

  // Z130: CAPTION_VARIANTS emits 3 labeled options per platform without leaked Format Tip or duplicate key message
  const km = 'Cut single-use office cups by switching to refillable hydration.';
  await prisma.brand.update({ where: { id: brandA }, data: { keyMessages: [km] } });
  const cvRes = await api(`/brands/${brandA}/content`, {
    method: 'POST',
    token: ownerToken,
    body: {
      generateWithAi: true,
      topic: 'Refillable Hydration Switch',
      objective: 'Offer 3 distinct social caption angles',
      contentType: 'CAPTION_VARIANTS',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(cvRes.status, 201);
  const ver = cvRes.data.contentItem.versions[0];
  const li = ver.platformVariants.find((v) => v.platform === 'LINKEDIN');
  const ig = ver.platformVariants.find((v) => v.platform === 'INSTAGRAM');
  assert.ok(li && ig, 'Z130: Expected both LINKEDIN and INSTAGRAM variants');
  for (const v of [li, ig]) {
    assert.ok(/option\s*1/i.test(v.copy) && /option\s*2/i.test(v.copy) && /option\s*3/i.test(v.copy), 'Z130: Each platform must contain Options 1-3');
    assert.ok(!/(?:format\s*tip|pro\s*tip):/i.test(v.copy), 'Z130: Copy must not leak Format Tip');
  }
  assert.notEqual(li.copy.trim(), ig.copy.trim(), 'Z130: LinkedIn and Instagram caption variants must be platform-distinct');
  const kmMatches = String(ver.coreCopy || '').split(km).length - 1;
  assert.ok(kmMatches <= 1, `Z130: Key message duplicated ${kmMatches} times in coreCopy`);
});

test('52. Run 32 QA fixes (TEST33): Z129/Z135 opt-out persists against reconciliation and background scheduler never auto-promotes L1_ASSIST, Z130 CAPTION_VARIANTS regen distinct from v1 without tips/stale CTA/hashtags, Z136 plan status syncs with approval, Z137 Brain GUIDELINES block UGC solicitation and unverified leader/exclusive claims, Z138 slot topic & export parity with single CTA, Z139 research denial reason', async () => {
  const uniq = `r32_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run32 ${uniq}`,
      businessName: `Run32 Biz ${uniq}`,
      brandName: `Run32 Brand ${uniq}`,
      name: 'Run32 Owner',
      email: `r32_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const ownerId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Z129 / Z135 (A): Single strategy approval with advanceChain=false persists opt-out and survives reconciliation
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Z129 Opt-Out Strategy',
    userId: ownerId,
    versionPayload: {
      executiveSummary: 'Strategy approved without auto-advancing the workflow chain.',
      objectives: ['Grow qualified B2B inquiries steadily'],
      positioning: 'Clear durable hydration systems for workplaces',
      contentPillars: ['Sustainability', 'Rollout'],
    },
  });
  await prisma.marketingStrategy.update({ where: { id: strat.id }, data: { status: 'IN_REVIEW' } });
  const stratApp = await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'STRATEGY',
      objectId: strat.id,
      objectVersion: 1,
      title: 'Z129 Single Approval Opt-Out',
      summary: 'Approve strategy only',
      status: 'PENDING',
      requestedById: ownerId,
    },
  });
  const decOptOut = await api(`/approvals/${stratApp.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approve only', advanceChain: false },
  });
  assert.equal(decOptOut.status, 200);
  assert.equal(decOptOut.data.approval.chainDispatched, false);
  assert.equal(decOptOut.data.approval.chainSkippedReason, 'CHAIN_ADVANCE_OPT_OUT');
  const savedApp = await prisma.approval.findUnique({ where: { id: stratApp.id } });
  assert.equal(savedApp.policy, 'CHAIN_ADVANCE_OPT_OUT', 'Z129: Opt-out must persist on Approval.policy');
  const recAfterOptOut = await reconcileApprovedObjectSuccessors({ tenantId });
  assert.equal(recAfterOptOut.recoveredCount, 0, 'Z129: Reconciliation must never override CHAIN_ADVANCE_OPT_OUT');
  assert.equal(await prisma.workflow.count({ where: { tenantId, brandId } }), 0, 'Z129: Zero workflows spawned');

  // Z135 (B): Background autonomy check (allowPromote=false) never promotes L1_ASSIST with >=5 passing QA checks
  for (let i = 0; i < 6; i += 1) {
    await prisma.qualityGateCheck.create({
      data: {
        tenantId,
        brandId,
        objectType: 'CONTENT',
        objectId: `qa_seed_${i}_${uniq}`,
        objectVersion: 1,
        passed: true,
        criticalIssues: [],
        warnings: [],
        verifierVersion: 'qa_gate_v2.0',
      },
    });
  }
  const bgEval = await evaluateBrandAutonomyLadder({ tenantId, brandId, applyChange: true, allowPromote: false });
  assert.equal(bgEval.evaluation.action, 'HOLD', 'Z135: Background evaluation must not auto-promote L1_ASSIST');
  assert.equal(bgEval.brandLevel, 'L1_ASSIST');
  const brandAfterEval = await prisma.brand.findUnique({ where: { id: brandId } });
  assert.equal(brandAfterEval.autonomyLevel, 'L1_ASSIST', 'Z135: Brand stays in Human Review (L1_ASSIST)');

  // Z130: CAPTION_VARIANTS regen distinct from v1, no formatTip, key message once, stale CTA/hashtags cleared on edit
  const km = 'Switch office hydration to durable refillable bottles today.';
  await prisma.brand.update({ where: { id: brandId }, data: { keyMessages: [km] } });
  const cvCreate = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Refillable Workplace Bottles',
      objective: 'Provide three clean caption angles',
      contentType: 'CAPTION_VARIANTS',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(cvCreate.status, 201);
  const cvId = cvCreate.data.contentItem.id;
  const v1 = cvCreate.data.contentItem.versions[0];
  const regenRes = await api(`/content/${cvId}/generate-variants`, {
    method: 'POST',
    token,
    body: { coreCopy: v1.coreCopy, cta: 'Book a quick demo' },
  });
  assert.equal(regenRes.status, 200);
  assert.equal(regenRes.data.contentItem.currentVersion, 2);
  const v2 = regenRes.data.contentItem.versions.find((v) => v.version === 2);
  for (const pv of v2.platformVariants) {
    const prevPv = v1.platformVariants.find((p) => p.platform === pv.platform);
    assert.notEqual(pv.copy.trim(), prevPv.copy.trim(), `Z130: ${pv.platform} v2 must differ from v1`);
    assert.equal(pv.formatTip || '', '', 'Z130: CAPTION_VARIANTS must not emit formatTip');
    assert.ok(pv.copy.split(km).length - 1 <= 1, `Z130: ${pv.platform} duplicated key message`);
  }
  const editRes = await api(`/content/${cvId}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: v2.coreCopy,
      cta: 'Request pricing guide',
      hashtags: ['#CleanRefill'],
      syncVariantsFromCore: true,
      expectedVersion: 2,
    },
  });
  assert.equal(editRes.status, 200);
  const v2Edited = editRes.data.contentItem.versions.find((v) => v.version === editRes.data.contentItem.currentVersion);
  for (const pv of v2Edited.platformVariants) {
    assert.equal(pv.cta, 'Request pricing guide', 'Z130: Variant CTA must update cleanly');
    assert.ok(!pv.copy.includes('Book a quick demo'), 'Z130: Stale previous CTA must not linger in variant copy');
    assert.deepEqual(pv.hashtags, ['#CleanRefill'], 'Z130: Variant hashtags must match edited hashtags exactly');
  }

  // Z136: Content plan status syncs with exact-version APPROVED approval
  const planRes = await api(`/brands/${brandId}/content-plans`, {
    method: 'POST',
    token,
    body: { objective: '2-week workplace sustainability education series', platforms: ['LINKEDIN'], cadencePerWeek: 2, horizonWeeks: 1, submitForApproval: false },
  });
  assert.equal(planRes.status, 201);
  const plan = planRes.data.contentPlan;
  assert.equal(plan.status, 'DRAFT');
  await prisma.approval.create({
    data: {
      tenantId,
      businessId,
      brandId,
      objectType: 'CONTENT_PLAN',
      objectId: plan.id,
      objectVersion: plan.version,
      title: `Content Plan: ${plan.title}`,
      summary: 'Approved plan',
      status: 'APPROVED',
      policy: 'CHAIN_ADVANCE_OPT_OUT',
      requestedById: ownerId,
    },
  });
  const plansAfter = await api(`/brands/${brandId}/content-plans`, { token });
  const syncedPlan = plansAfter.data.contentPlans.find((p) => p.id === plan.id);
  assert.equal(syncedPlan.status, 'APPROVED', 'Z136: GET content-plans must sync APPROVED status from Approval');

  // Z137: Brain GUIDELINES block UGC solicitation and unverified market leader / exclusive claims
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z137_no_ugc_or_leader',
      title: 'Content Guardrails',
      value: 'Do not use testimonials, UGC, community submissions, or unverified market leader and exclusive claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 0.95,
    },
  });
  const { evaluateQualityGate } = await import('../src/services/qualityGateService.js');
  const ugcPlanQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT_PLAN',
    objectId: `z137_plan_${uniq}`,
    objectVersion: 1,
    payload: {
      title: 'Community Engagement Plan',
      rationale: 'Drive weekly interaction',
      pillars: [{ pillar: 'Stories', purpose: 'Encourage shares' }],
      calendarItems: [{ dayLabel: 'Week 1', platform: 'INSTAGRAM', topic: 'Share your story and tag us with your bottle photo' }],
    },
  });
  assert.equal(ugcPlanQa.passed, false, 'Z137: QA must block UGC solicitation in content plans');
  const leaderStratQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'STRATEGY',
    objectId: `z137_strat_${uniq}`,
    objectVersion: 1,
    payload: {
      title: 'Leader Strategy',
      executiveSummary: 'Position the brand as the market leader with an exclusive formula.',
      positioning: 'The #1 rated refill system for teams.',
      objectives: ['Grow B2B pilot requests steadily'],
    },
  });
  assert.equal(leaderStratQa.passed, false, 'Z137: QA must block unverified market leader / exclusive claims');

  // Z138 + Z129 (batch plan approve opt-out): Slot topic preserved verbatim + single CTA + export parity
  const slot = syncedPlan.slots[0];
  const slotDraft = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      contentPlanId: syncedPlan.id,
      slotId: slot.id,
      topic: slot.topic,
      objective: `Execute ${slot.pillar || 'editorial'} slot`,
      cta: 'Book a pilot call',
      hashtags: ['#Run32', '#Refill'],
      platforms: ['LINKEDIN'],
      submitForApproval: true,
    },
  });
  assert.equal(slotDraft.status, 201);
  const slotContentId = slotDraft.data.contentItem.id;
  const slotVer1 = slotDraft.data.contentItem.versions[0];
  assert.equal(slotDraft.data.contentItem.topic, slot.topic, 'Z138: Slot topic preserved verbatim');
  assert.ok(!slotVer1.platformVariants[0].copy.includes('Book a pilot call'), 'Z138: Platform variant copy must not duplicate CTA (single CTA source)');
  assert.equal(slotVer1.cta, 'Book a pilot call');
  const batchPlanApprove = await api(`/brands/${brandId}/content/approve-batch`, {
    method: 'POST',
    token,
    body: { contentPlanId: syncedPlan.id, comments: 'Batch approve without chain spawn' },
  });
  assert.equal(batchPlanApprove.status, 200);
  assert.equal(batchPlanApprove.data.decidedCount, 1);
  assert.equal(await prisma.workflow.count({ where: { tenantId, brandId } }), 0, 'Z129: Plan batch approve must not spawn workflows by default');
  const exportRes = await api(`/content/${slotContentId}/export`, { token });
  assert.equal(exportRes.status, 200);
  assert.equal(exportRes.data.exportPackage.topic, slot.topic, 'Z138: Export preserves slot topic verbatim');
  assert.equal(exportRes.data.exportPackage.cta, 'Book a pilot call');
  assert.deepEqual(exportRes.data.exportPackage.platformVariants[0].hashtags, ['#Run32', '#Refill']);
  assert.equal(exportRes.data.exportPackage.platformVariants[0].cta, 'Book a pilot call');

  // Z139: Research Execute returns explicit blockedReason when category disabled
  const permRes = await api(`/brands/${brandId}/research-permissions`, {
    method: 'PATCH',
    token,
    body: { competitorResearch: false },
  });
  assert.equal(permRes.status, 200);
  const deniedResearch = await api(`/brands/${brandId}/research-jobs`, {
    method: 'POST',
    token,
    body: { category: 'COMPETITOR', question: 'List top competitors in reusable office bottles' },
  });
  assert.equal(deniedResearch.status, 200);
  assert.equal(deniedResearch.data.allowed, false);
  assert.ok(String(deniedResearch.data.job?.blockedReason || '').length > 10, 'Z139: Research denial must return explicit blockedReason');
});

test('53. Run 33 QA fixes (TEST34): Z143 prohibition phrasing does not false-positive QA, Z137/Z141 exclusive/unique/leader claims sanitized and blocked across brief/post/slot, Z130/Z142 CAPTION_VARIANTS regen v1->v2->v3 stays distinct with key message once and zero tips/trailing hashtags and passes submit QA, Z144 export matches variant copy/CTA/hashtags verbatim, Z140 Brain upload dedupe matches content under new filename with explicit message', async () => {
  const uniq = `r33_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run33 ${uniq}`,
      businessName: `Run33 Biz ${uniq}`,
      brandName: `Run33 Brand ${uniq}`,
      name: 'Run33 Owner',
      email: `r33_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  createdTenantIds.push(tenantId);

  const km = 'Durable refillable hydration systems designed for modern teams.';
  await prisma.brand.update({ where: { id: brandId }, data: { keyMessages: [km] } });
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z137_z141_rules',
      title: 'Strict Copy Rules',
      value: 'Never use testimonials, UGC, unique formula, exclusive technology, or market leader claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 0.95,
    },
  });

  const { evaluateQualityGate, sanitizeProhibitedClaims, extractBrainProhibitedContentFlags } = await import('../src/services/qualityGateService.js');

  // Z143: Prohibition phrasing inside deliverable text must NOT false-positive QA
  const prohibitionQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z143_ok_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Brand Guardrail Reminder',
      coreCopy: 'We build transparent workplace refill programs. Never use testimonials, UGC, or market leader claims when describing product specs.',
      cta: 'Review brand specs',
      platformVariants: [
        {
          platform: 'LINKEDIN',
          copy: 'Transparent workplace refill programs. Do not make exclusive technology or unique formula promises without approved proof.',
          cta: 'Review brand specs',
        },
      ],
    },
  });
  assert.equal(prohibitionQa.passed, true, `Z143: Prohibition phrasing must not false-positive QA (issues: ${prohibitionQa.criticalIssues.join('; ')})`);

  // Z137 / Z141: Actual unique/exclusive/leader claims MUST be blocked by QA (including inside creativeBrief) and sanitized cleanly
  const badUniqueBriefQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z141_bad_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Product Spec Highlight',
      coreCopy: 'Practical steel bottles built for daily office use.',
      cta: 'Explore specs',
      creativeBrief: 'Highlight our unique formula and exclusive technology as the market leader.',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Practical steel bottles built for daily office use.', cta: 'Explore specs' },
      ],
    },
  });
  assert.equal(badUniqueBriefQa.passed, false, 'Z137/Z141: QA must block unique/exclusive/leader claims in creativeBrief');

  const flags = extractBrainProhibitedContentFlags({
    confirmedFacts: [
      { category: 'GUIDELINES', title: 'Rules', value: 'Never use testimonials, UGC, unique formula, exclusive technology, or market leader claims.' },
    ],
  });
  assert.equal(flags.prohibitTestimonials, true);
  assert.equal(flags.prohibitLeaderExclusiveClaims, true);
  const sanitized = sanitizeProhibitedClaims(
    'Our unique formula delivers exclusive technology as the market leader. Practical steel bottles built for offices.',
    flags,
    'Practical steel bottles built for offices.'
  );
  assert.ok(!/unique\s+formula|exclusive\s+technology|market\s+leader/i.test(sanitized), `Z141: Sanitizer missed prohibited phrase: ${sanitized}`);
  assert.match(sanitized, /Practical steel bottles/i);

  // Z130 / Z142 / Z144: CAPTION_VARIANTS regenerate v1 -> v2 -> v3 stays distinct, key message once, zero tips/hashtags in copy, passes submit QA, export verbatim
  const cvRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Office Refill Checklist',
      objective: 'Share three concise caption angles without unverified claims',
      contentType: 'CAPTION_VARIANTS',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(cvRes.status, 201);
  const cvId = cvRes.data.contentItem.id;
  const v1 = cvRes.data.contentItem.versions.find((v) => v.version === 1);
  const r2 = await api(`/content/${cvId}/generate-variants`, {
    method: 'POST',
    token,
    body: { coreCopy: v1.coreCopy, cta: 'Book a quick demo' },
  });
  assert.equal(r2.status, 200);
  const v2 = r2.data.contentItem.versions.find((v) => v.version === 2);
  const r3 = await api(`/content/${cvId}/generate-variants`, {
    method: 'POST',
    token,
    body: { coreCopy: v2.coreCopy, cta: 'Book a quick demo' },
  });
  assert.equal(r3.status, 200);
  const v3 = r3.data.contentItem.versions.find((v) => v.version === 3);
  for (const pv3 of v3.platformVariants) {
    const pv1 = v1.platformVariants.find((p) => p.platform === pv3.platform);
    const pv2 = v2.platformVariants.find((p) => p.platform === pv3.platform);
    assert.notEqual(pv2.copy.trim(), pv1.copy.trim(), `Z130: ${pv3.platform} v2 must differ from v1`);
    assert.notEqual(pv3.copy.trim(), pv2.copy.trim(), `Z130/Z142: ${pv3.platform} v3 must differ from v2`);
    assert.equal(pv3.formatTip || '', '', 'Z130/Z142: No formatTip on CAPTION_VARIANTS');
    assert.ok(!/(?:format\s*tip|pro\s*tip):/i.test(pv3.copy), 'Z130/Z142: No tip leaked inside copy');
    assert.ok(!/[ \t]+#[a-zA-Z0-9_]+$/.test(pv3.copy), `Z142: Trailing hashtag leaked inside copy: ${pv3.copy}`);
    assert.ok(pv3.copy.toLowerCase().split(km.toLowerCase()).length - 1 <= 1, `Z130: Key message duplicated in ${pv3.platform}`);
  }
  const submitV3 = await api(`/content/${cvId}/submit`, { method: 'POST', token });
  assert.equal(submitV3.status, 200, `Z142: Regenerated CAPTION_VARIANTS v3 must pass submit QA (got ${submitV3.status}: ${JSON.stringify(submitV3.data)})`);
  assert.equal(submitV3.data.status, 'IN_REVIEW');

  // Approve v3 and verify export parity (Z144)
  const appV3 = submitV3.data.approval;
  const decV3 = await api(`/approvals/${appV3.id}/decision`, {
    method: 'POST',
    token,
    body: { decision: 'APPROVED', comments: 'Approved v3 for export parity', advanceChain: false },
  });
  assert.equal(decV3.status, 200);
  const expV3 = await api(`/content/${cvId}/export`, { token });
  assert.equal(expV3.status, 200);
  for (const expVar of expV3.data.exportPackage.platformVariants) {
    const storedVar = v3.platformVariants.find((p) => p.platform === expVar.platform);
    assert.equal(expVar.copy, storedVar.copy, `Z144: Export copy for ${expVar.platform} must match stored tile copy verbatim`);
    assert.equal(expVar.cta, storedVar.cta, `Z144: Export CTA for ${expVar.platform} must match stored tile CTA verbatim`);
    assert.deepEqual(expVar.hashtags, storedVar.hashtags, `Z144: Export hashtags for ${expVar.platform} must match stored tile hashtags verbatim`);
  }

  // Z140: Brain document upload dedupe detects identical content even under a renamed file & returns explicit message
  const sampleBytes = Buffer.from(
    `Key Message: ${km}\nPositioning: Stainless steel refill systems built for everyday office teams across North America.`,
    'utf8'
  );
  const uploadFile = async (filename) => {
    const fd = new FormData();
    fd.append('file', new Blob([sampleBytes], { type: 'text/plain' }), filename);
    fd.append('businessId', businessId);
    fd.append('brandId', brandId);
    fd.append('title', filename);
    fd.append('origin', 'CLIENT_SUPPLIED');
    const resp = await fetch(`${baseUrl}/knowledge/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: fd,
    });
    return { status: resp.status, data: await resp.json() };
  };
  const up1 = await uploadFile('z140-original.txt');
  assert.equal(up1.status, 201);
  const up2 = await uploadFile('z140-renamed-copy.txt');
  assert.equal(up2.status, 200, 'Z140: Renamed duplicate upload should return 200');
  assert.equal(up2.data.deduplicated, true, 'Z140: Should flag deduplicated=true');
  assert.equal(up2.data.deduplicatedReason, 'MATCHED_CONTENT');
  assert.match(String(up2.data.message || ''), /duplicate/i, 'Z140: Explicit duplicate message required');
  assert.equal(await prisma.knowledgeDocument.count({ where: { tenantId, brandId, erasedAt: null } }), 1, 'Z140: Only 1 document stored');
});

test('54. Run 34 QA fixes (TEST35): Z137/Z141 "no ... exclusive/unique" claim is NOT blinded by prohibition regex and is sanitized/blocked, Z130/Z153 regenerated variants stay platform-distinct (LI!=IG) with zero formatTip, Z149 ungrounded money/env claims flagged in QA and absent from fallback plans, Z147 daily-digest generate returns digest, Z150 kill-switch resume un-holds kill-switch HELD jobs while leaving other HELD jobs untouched', async () => {
  const uniq = `r34_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run34 ${uniq}`,
      businessName: `Run34 Biz ${uniq}`,
      brandName: `Run34 Brand ${uniq}`,
      name: 'Run34 Owner',
      email: `r34_owner_${uniq}@example.com`,
      password: 'Password123!',
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  createdTenantIds.push(tenantId);

  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z137_z141_strict',
      title: 'Copy Restrictions',
      value: 'Never use testimonials, UGC, unique, exclusive, or market leader claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 0.95,
    },
  });

  const { evaluateQualityGate, sanitizeProhibitedClaims, extractBrainProhibitedContentFlags } = await import('../src/services/qualityGateService.js');

  // Z137 / Z141: "with no hassle, our exclusive bottle is unique" MUST NOT be blinded by prohibition regex!
  const maskedClaimQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z141_no_mask_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Steel Bottle Guide',
      coreCopy: 'With no plastic waste, our exclusive bottle is unique and unmatched for offices.',
      cta: 'View specs',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'With no hassle, our exclusive bottle is unique.', cta: 'View specs' },
      ],
    },
  });
  assert.equal(maskedClaimQa.passed, false, 'Z137/Z141: "no ..." inside claim must never blind QA to exclusive/unique violations');

  // Z143 regression guard: genuine prohibition directive still passes QA
  const directiveQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT',
    objectId: `z143_guard_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Editorial Note',
      coreCopy: 'Share clear bottle dimensions. Never use testimonials, UGC, or market leader claims.',
      cta: 'View specs',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Clear dimensions only. Do not claim exclusive or unique specs without proof.', cta: 'View specs' },
      ],
    },
  });
  assert.equal(directiveQa.passed, true, `Z143 guard failed: ${directiveQa.criticalIssues.join('; ')}`);

  // Sanitizer catches standalone exclusive/unique even after "no ..."
  const flags = extractBrainProhibitedContentFlags({
    confirmedFacts: [{ category: 'GUIDELINES', title: 'Rules', value: 'Never use testimonials, UGC, unique, exclusive, or market leader claims.' }],
  });
  const cleaned = sanitizeProhibitedClaims('With no hassle, our exclusive bottle is unique. Steel bottles built for teams.', flags, 'Steel bottles built for teams.');
  assert.ok(!/\b(?:exclusive|unique)\b/i.test(cleaned), `Z141: Sanitizer missed standalone exclusive/unique: ${cleaned}`);

  // Z149: Ungrounded money/env claims emit QA warning when absent from Brain
  const envQa = await evaluateQualityGate({
    tenantId,
    brandId,
    businessId,
    objectType: 'CONTENT_PLAN',
    objectId: `z149_plan_${uniq}`,
    objectVersion: 1,
    payload: {
      title: 'Office Bottle Plan',
      rationale: 'Weekly educational slots',
      calendarItems: [{ dayLabel: 'Week 1', platform: 'LINKEDIN', topic: 'How offices cut costs by 40% with carbon-neutral zero-waste bottles' }],
    },
  });
  assert.ok(envQa.warnings.some((w) => /financial\/environmental/i.test(w)), 'Z149: Expected grounding warning for unverified money/env claim');

  // Z130 / Z153: Regenerated standard post variants are platform-distinct (LI != IG) and have empty formatTip
  const postRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: true,
      topic: 'Practical Steel Bottle Care',
      objective: 'Help office managers maintain bottles',
      contentType: 'SINGLE_IMAGE',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
    },
  });
  assert.equal(postRes.status, 201);
  const pid = postRes.data.contentItem.id;
  const pv1 = postRes.data.contentItem.versions[0];
  const regen = await api(`/content/${pid}/generate-variants`, {
    method: 'POST',
    token,
    body: { coreCopy: pv1.coreCopy, cta: 'Read the care guide' },
  });
  assert.equal(regen.status, 200);
  const pv2 = regen.data.contentItem.versions.find((v) => v.version === regen.data.contentItem.currentVersion);
  const li = pv2.platformVariants.find((v) => v.platform === 'LINKEDIN');
  const ig = pv2.platformVariants.find((v) => v.platform === 'INSTAGRAM');
  assert.ok(li && ig);
  assert.notEqual(li.copy.trim(), ig.copy.trim(), 'Z130/Z153: Regenerated LINKEDIN and INSTAGRAM copy must differ');
  assert.equal(li.formatTip || '', '', 'Z153: No formatTip on campaign/standard tiles');
  assert.equal(ig.formatTip || '', '', 'Z153: No formatTip on campaign/standard tiles');

  // Z147: Morning Briefing Generate Now returns persisted digest
  const digRes = await api(`/brands/${brandId}/daily-digest/generate`, { method: 'POST', token });
  assert.equal(digRes.status, 201);
  assert.ok(digRes.data.digest?.id && digRes.data.digest?.summary, 'Z147: Digest endpoint must return generated digest');

  // Z150: Kill switch halt -> HELD, resume un-holds kill-switch HELD jobs back to QUEUED while preserving unrelated HELD jobs
  const jobKill = await prisma.publishJob.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentItemId: pid,
      contentVersion: 1,
      platform: 'LINKEDIN',
      payloadSnapshot: { copy: 'Test post' },
      idempotencyKey: `z150_ks_${uniq}`,
      status: 'QUEUED',
      publishAt: new Date(Date.now() + 3600 * 1000),
    },
  });
  const jobOther = await prisma.publishJob.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentItemId: pid,
      contentVersion: 1,
      platform: 'INSTAGRAM',
      payloadSnapshot: { copy: 'Test post' },
      idempotencyKey: `z150_other_${uniq}`,
      status: 'HELD',
      holdReason: 'Held by QA claim check',
      publishAt: new Date(Date.now() + 3600 * 1000),
    },
  });
  const haltRes = await api(`/brands/${brandId}/kill-switch`, { method: 'POST', token, body: { active: true, reason: 'Drill' } });
  assert.equal(haltRes.status, 200);
  assert.equal(haltRes.data.heldCount, 1);
  const resumeRes = await api(`/brands/${brandId}/kill-switch`, { method: 'POST', token, body: { active: false } });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.data.unheldCount, 1, 'Z150: Resume must un-hold kill-switch HELD job');
  assert.equal(resumeRes.data.stillHeldCount, 1, 'Z150: Unrelated HELD job stays HELD');
  assert.equal((await prisma.publishJob.findUnique({ where: { id: jobKill.id } })).status, 'QUEUED');
  assert.equal((await prisma.publishJob.findUnique({ where: { id: jobOther.id } })).status, 'HELD');
});

test('55. Run 36 QA fixes (TEST37): Z157 manual Edit Draft QA-blocks prohibited testimonial/UGC/unique/exclusive/leader copy and variants strip leader, Z158 6+ core hashtags keep full parity across LinkedIn/Instagram/export including #Dec22, Z159 strategy/response guideline leakage of unique value / exclusively / leader is blocked and sanitized, Z160 research & URL ingest 404 emit explicit error finding/gap, Z161 process-now returns authoritative brand-scoped totals', async () => {
  const { sanitizeProhibitedClaims, evaluateQualityGate } = await import('../src/services/qualityGateService.js');
  const { evaluateContentQuality } = await import('../src/services/contentService.js');
  const { executePermittedResearch } = await import('../src/services/researchService.js');
  const { ingestKnowledgeUrl } = await import('../src/services/brainService.js');
  const uniq = `r36_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Run36 Tenant ${uniq}`,
      name: 'Run36 Owner',
      email: `r36_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run36 Biz ${uniq}`,
      brandName: `Run36Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  createdTenantIds.push(tenantId);

  // Add Brain GUIDELINE prohibiting testimonials, UGC, leader, exclusive, unique claims
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z157_z159_rules',
      title: 'Strict Copy Rules',
      value: 'Never use testimonials, UGC, market leader, leader, exclusive, or unique claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 1,
    },
  });

  // Z157 + Z159: Sanitizer strips standalone "leader", "unique value", and "exclusively"
  const strictFlags = { prohibitLeaderExclusiveClaims: true, prohibitTestimonials: true };
  const sanitizedLeader = sanitizeProhibitedClaims('We are the leader delivering unique value exclusively for you.', strictFlags, 'Practical hydration tools.');
  assert.ok(!/\b(?:leader|unique|exclusively)\b/i.test(sanitizedLeader), `Z157/Z159: Sanitizer leaked prohibited word: ${sanitizedLeader}`);

  // Z157: Create a clean draft first
  const sixTags = [`#Run36${uniq}`, '#Refill', '#Reuse', '#Bottle', '#Daily', '#Dec22'];
  const createRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Daily Refill Launch',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      coreCopy: 'Clean refillable bottle designed for daily commutes.',
      cta: 'Explore the lineup',
      hashtags: sixTags,
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'LinkedIn angle: Clean refillable bottle designed for daily commutes.', cta: 'Explore the lineup', hashtags: sixTags, formatTip: '' },
        { platform: 'INSTAGRAM', copy: 'Instagram angle: Clean refillable bottle designed for daily commutes.', cta: 'Explore the lineup', hashtags: sixTags, formatTip: '' },
      ],
      submitForApproval: false,
    },
  });
  assert.equal(createRes.status, 201);
  const contentId = createRes.data.contentItem.id;

  // Z157: Manual Edit Draft with prohibited copy MUST be blocked (422) and preserve clean copy
  for (const badText of [
    'Our leader bottle gives every commuter unique hydration results.',
    'Exclusive launch offer built with what our users are saying in 5-star reviews.',
    'Built with UGC from happy customers for your desk.',
  ]) {
    const badPatch = await api(`/content/${contentId}`, {
      method: 'PATCH',
      token,
      body: { coreCopy: badText, expectedVersion: 1, syncVariantsFromCore: false },
    });
    assert.equal(badPatch.status, 400, `Z157: Expected 400 blocking manual Edit Draft "${badText}", got ${badPatch.status}`);
    assert.match(String(badPatch.data?.error?.message || badPatch.data?.message || badPatch.data?.error || ''), /Quality Gate/i, 'Z157: Block error must name Quality Gate');
  }
  const afterBlocked = await api(`/content/${contentId}`, { token });
  assert.equal(afterBlocked.data.contentItem.versions[0].coreCopy, 'Clean refillable bottle designed for daily commutes.');

  // Z157: Regenerate Variants strips "leader" when present in an older pre-fix DB version
  await prisma.contentVersion.updateMany({
    where: { contentItemId: contentId, version: 1 },
    data: { coreCopy: 'We are the leader in daily refillable bottles.' },
  });
  const regenRes = await api(`/content/${contentId}/generate-variants`, {
    method: 'POST',
    token,
    body: { platforms: ['LINKEDIN', 'INSTAGRAM'] },
  });
  assert.equal(regenRes.status, 200, `Z157: Regenerate variants failed: ${JSON.stringify(regenRes.data)}`);
  const regenVer = regenRes.data.contentItem.versions[0];
  assert.ok(!/\bleader\b/i.test(regenVer.coreCopy), `Z157: coreCopy still has "leader": ${regenVer.coreCopy}`);
  for (const pv of regenVer.platformVariants) {
    assert.ok(!/\bleader\b/i.test(pv.copy), `Z157: ${pv.platform} variant still has "leader": ${pv.copy}`);
  }

  // Z158: All 6 core hashtags (incl. #Dec22) survive verbatim on LINKEDIN, INSTAGRAM, and Export JSON
  const syncRes = await api(`/content/${contentId}`, {
    method: 'PATCH',
    token,
    body: {
      coreCopy: 'Clean refillable bottle designed for every desk and commute.',
      cta: 'Explore the lineup',
      hashtags: sixTags,
      syncVariantsFromCore: true,
      expectedVersion: regenVer.version,
    },
  });
  assert.equal(syncRes.status, 200);
  const syncedVer = syncRes.data.contentItem.versions[0];
  const liVar = syncedVer.platformVariants.find((v) => v.platform === 'LINKEDIN');
  const igVar = syncedVer.platformVariants.find((v) => v.platform === 'INSTAGRAM');
  assert.deepEqual(syncedVer.hashtags, sixTags, 'Z158: Core hashtags must keep all 6 tags including #Dec22');
  assert.deepEqual(liVar.hashtags, sixTags, 'Z158: LINKEDIN must keep all 6 tags including #Dec22');
  assert.deepEqual(igVar.hashtags, sixTags, 'Z158: INSTAGRAM must keep all 6 tags including #Dec22');
  const qcList = evaluateContentQuality({ platformVariants: syncedVer.platformVariants, coreCopy: syncedVer.coreCopy, cta: syncedVer.cta, brand: {} });
  assert.ok(qcList.some((c) => c.check === 'hashtag_count_LINKEDIN' && c.status === 'WARN'), 'Z158: Must warn on >5 LinkedIn hashtags instead of dropping');

  await prisma.contentVersion.updateMany({ where: { contentItemId: contentId, version: syncedVer.version }, data: { status: 'APPROVED' } });
  await prisma.contentItem.update({ where: { id: contentId }, data: { status: 'APPROVED' } });
  const expRes = await api(`/content/${contentId}/export?version=${syncedVer.version}`, { token });
  assert.equal(expRes.status, 200);
  assert.deepEqual(expRes.data.exportPackage.hashtags, sixTags);
  assert.deepEqual(expRes.data.exportPackage.platformVariants.find((v) => v.platform === 'LINKEDIN').hashtags, sixTags);

  // Z159: Strategy QA gate catches "unique value" and "exclusively" in channelRecommendations/rationale
  const badStratQa = await evaluateQualityGate({
    tenantId,
    businessId,
    brandId,
    objectType: 'STRATEGY',
    objectId: `z159_strat_${uniq}`,
    objectVersion: 1,
    payload: {
      positioning: 'Practical refillable bottles for daily use.',
      executiveSummary: 'Grounded plan for daily office commuters.',
      objectives: ['Grow steady engagement across organic channels.'],
      channelRecommendations: [{ channel: 'LINKEDIN', role: 'Primary', rationale: 'Highlights unique value built exclusively for teams.' }],
    },
  });
  assert.equal(badStratQa.passed, false, 'Z159: Strategy QA must catch "unique value" / "exclusively" in channelRecommendations');

  // Z160: Research job and URL ingest against HTTP 404 surface explicit error finding & gap
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('z160-missing-404')) {
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }
    return origFetch(url, opts);
  };
  try {
    const url404 = 'https://example.com/z160-missing-404';
    const rJob = await executePermittedResearch({
      tenantId,
      businessId,
      brandId,
      category: 'GENERAL_WEB',
      question: 'Inspect missing page',
      targetUrls: [url404],
      userId: reg.data.user.id,
    });
    assert.equal(rJob.job.status, 'FAILED', 'Z160: Research job with only 404 target URL must fail explicitly');
    assert.ok(rJob.job.gaps.some((g) => /404/i.test(g)), 'Z160: Research job gaps must cite HTTP 404');
    assert.ok(rJob.findings.some((f) => /404/i.test(f.claim) && f.sourceUrl === url404), 'Z160: Research job findings must record explicit 404 finding');

    const kDoc = await ingestKnowledgeUrl({
      tenantId,
      businessId,
      brandId,
      url: url404,
      title: 'Missing 404 Test',
      userId: reg.data.user.id,
    });
    assert.equal(kDoc.extractionStatus, 'FAILED', 'Z160: URL ingest 404 must be FAILED');
    assert.match(String(kDoc.errorMessage || ''), /HTTP 404 Not Found/i, 'Z160: URL ingest errorMessage must explicitly mention HTTP 404 Not Found');
  } finally {
    globalThis.fetch = origFetch;
  }

  // Z161: process-now scoped to brandId returns authoritative queue totals matching DB
  await prisma.publishJob.createMany({
    data: [
      {
        tenantId,
        businessId,
        brandId,
        contentItemId: contentId,
        contentVersion: syncedVer.version,
        platform: 'LINKEDIN',
        payloadSnapshot: { text: 'Future post' },
        idempotencyKey: `z161_q_${uniq}`,
        status: 'QUEUED',
        publishAt: new Date(Date.now() + 86400_000),
      },
      {
        tenantId,
        businessId,
        brandId,
        contentItemId: contentId,
        contentVersion: syncedVer.version,
        platform: 'INSTAGRAM',
        payloadSnapshot: { text: 'Held post' },
        idempotencyKey: `z161_h_${uniq}`,
        status: 'HELD',
        holdReason: 'Manual hold',
        publishAt: new Date(Date.now() - 60_000),
      },
    ],
  });
  const procRes = await api('/publish-queue/process-now', {
    method: 'POST',
    token,
    body: { brandId },
  });
  assert.equal(procRes.status, 200);
  assert.equal(procRes.data.summary.checked, 0);
  assert.equal(procRes.data.summary.dueRemaining, 0);
  assert.equal(procRes.data.summary.totalQueued, 1, 'Z161: totalQueued must match brand DB count');
  assert.equal(procRes.data.summary.totalHeld, 1, 'Z161: totalHeld must match brand DB count');
});

test('56. Run 37 QA fixes (TEST38): Z163/Z159 strip exclusivity/testimonials wording in creative briefs & response negation drafts without breaking Z143 QA directive allowance, Z164 flag ungrounded sustainability/personal-care assertions while passing confirmed facts, Z162 research gaps reflect actual Brain fact counts, Z145 OWNER-only DELETE /tenant enforces exact confirmName and deletes leftover test tenant', async () => {
  const { sanitizeProhibitedClaims, evaluateQualityGate, isGroundingWarning } = await import('../src/services/qualityGateService.js');
  const { executePermittedResearch } = await import('../src/services/researchService.js');
  const uniq = `r37_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST38 Tenant ${uniq}`,
      name: 'Run37 Owner',
      email: `r37_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run37 Biz ${uniq}`,
      brandName: `Run37Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const tenantName = reg.data.tenant.name;
  createdTenantIds.push(tenantId);

  // Z163 / Z159: stripDirectMentions strips "exclusivity" and negation phrases containing "testimonials"
  const strictFlags = { prohibitLeaderExclusiveClaims: true, prohibitTestimonials: true };
  const cleanedNegation = sanitizeProhibitedClaims(
    'We never use testimonials or exclusivity in our messaging.',
    strictFlags,
    'We focus on confirmed product details.',
    { stripDirectMentions: true }
  );
  assert.ok(!/\b(?:testimonials?|exclusivity|exclusive)\b/i.test(cleanedNegation), `Z163: Negation draft leaked prohibited word: ${cleanedNegation}`);
  const cleanedBrief = sanitizeProhibitedClaims(
    'Avoid testimonials-style shots and exclusivity badges.',
    strictFlags,
    'Clean product visual.',
    { stripDirectMentions: true }
  );
  assert.ok(!/\b(?:testimonials?|exclusivity|exclusive)\b/i.test(cleanedBrief), `Z163: Creative brief leaked prohibited word: ${cleanedBrief}`);

  // Z164: Ungrounded sustainability & personal-care assertions produce grounding warnings (holding L2/L3 auto-approve)
  const ungroundedQa = await evaluateQualityGate({
    tenantId,
    businessId,
    brandId,
    objectType: 'CONTENT',
    objectId: `z164_bad_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Daily Essentials',
      coreCopy: 'Our sustainable plastic-free bottle is gentle on skin and dermatologist-tested for sensitive skin.',
      cta: 'Explore options',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Our sustainable plastic-free bottle is gentle on skin and dermatologist-tested for sensitive skin.' }],
    },
  });
  assert.ok(
    ungroundedQa.warnings.some((w) => /sustainability|personal-care|dermatologist|sustainable|plastic-free/i.test(w) && isGroundingWarning(w)),
    `Z164: Expected grounding warning for ungrounded sustainability/personal-care assertions, got: ${JSON.stringify(ungroundedQa.warnings)}`
  );

  // Confirm those exact terms in Brain facts -> no sustainability/personal-care warning
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'CLAIM',
      key: 'z164_confirmed_specs',
      title: 'Confirmed Material',
      value: 'Our product is BPA-free and recyclable.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 1,
    },
  });
  const confirmedQa = await evaluateQualityGate({
    tenantId,
    businessId,
    brandId,
    objectType: 'CONTENT',
    objectId: `z164_ok_${uniq}`,
    objectVersion: 1,
    payload: {
      topic: 'Material Facts',
      coreCopy: 'Our product is BPA-free and ready for daily commutes.',
      cta: 'Explore options',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Our product is BPA-free and ready for daily commutes.' }],
    },
  });
  assert.ok(
    !confirmedQa.warnings.some((w) => /bpa-free/i.test(w)),
    `Z164: Confirmed Brain fact "BPA-free" must not trigger unverified warning, got: ${JSON.stringify(confirmedQa.warnings)}`
  );

  // Z162: Research gap message truthfully reflects actual confirmed Brand Brain fact count (1 confirmed fact above)
  const origOffline = process.env.LLM_OFFLINE_MODE;
  process.env.LLM_OFFLINE_MODE = 'true';
  try {
    const rRes1 = await executePermittedResearch({
      tenantId,
      businessId,
      brandId,
      category: 'MARKET_INDUSTRY',
      question: 'Internal synthesis check with confirmed fact',
      userId: reg.data.user.id,
    });
    assert.ok(
      rRes1.job.gaps.some((g) => /1 confirmed Brand Brain fact/i.test(g)),
      `Z162: Gap must reflect 1 confirmed Brand Brain fact, got: ${JSON.stringify(rRes1.job.gaps)}`
    );
  } finally {
    if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
    else process.env.LLM_OFFLINE_MODE = origOffline;
  }

  // Z145: OWNER-only DELETE /tenant enforces role & exact confirmName, then deletes leftover test tenant cleanly
  const viewerReg = await api('/team/members', {
    method: 'POST',
    token,
    body: {
      name: 'Run37 Viewer',
      email: `r37_viewer_${uniq}@example.com`,
      password: 'Password123!',
      role: 'VIEWER',
    },
  });
  assert.equal(viewerReg.status, 201);
  const viewerLogin = await api('/auth/login', {
    method: 'POST',
    body: { email: `r37_viewer_${uniq}@example.com`, password: 'Password123!' },
  });
  const viewerDel = await api('/tenant', {
    method: 'DELETE',
    token: viewerLogin.data.token,
    body: { confirmName: tenantName },
  });
  assert.equal(viewerDel.status, 403, 'Z145: Non-OWNER must get 403 on DELETE /tenant');

  const wrongNameDel = await api('/tenant', {
    method: 'DELETE',
    token,
    body: { confirmName: 'WRONG NAME' },
  });
  assert.equal(wrongNameDel.status, 400, 'Z145: Wrong confirmName must get 400 on DELETE /tenant');

  const okDel = await api('/tenant', {
    method: 'DELETE',
    token,
    body: { confirmName: tenantName },
  });
  assert.equal(okDel.status, 200, 'Z145: OWNER with exact confirmName must delete test tenant');
  assert.equal(okDel.data.deleted, true);
  assert.equal(await prisma.tenant.findUnique({ where: { id: tenantId } }), null);
  const idx = createdTenantIds.indexOf(tenantId);
  if (idx !== -1) createdTenantIds.splice(idx, 1);
});

test('57. Run 38 QA fixes (TEST39): Z165 queue job honors content scheduledFor date, Z167 strategy manual-edit save QA-blocks prohibited/gibberish copy synchronously without mutating version, Z166/Z164 AI creative concept grounds in Brain facts & flags category drift warning, Z168 export signedUrl is absolute URL, Z169 queue counts exclude CANCELLED, Z170 proactive dismiss returns authoritative pendingProposalsCount & digest', async () => {
  const { detectCategoryDrift, isGroundingWarning } = await import('../src/services/qualityGateService.js');
  const { generateBrandVisualCardAsset } = await import('../src/services/assetService.js');
  const uniq = `r38_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST39 Tenant ${uniq}`,
      name: 'Run38 Owner',
      email: `r38_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run38 Biz ${uniq}`,
      brandName: `Run38Ledger${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Seed strict Brand Brain facts for a B2B accounting brand (NOT skincare/bottles)
  await prisma.brand.update({
    where: { id: brandId },
    data: {
      description: 'Cloud bookkeeping tools for small accounting teams.',
      positioning: 'Clear monthly reconciliation workflows for finance operators.',
    },
  });
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z167_rules',
      title: 'Strict Copy Guidelines',
      value: 'Never use testimonials, UGC, market leader, leader, exclusive, exclusivity, or unique claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 1,
    },
  });

  // Z165: Content scheduledFor date is honoured in POST /publish-queue even when publishAt is omitted
  const futureIso = '2027-01-15T00:00:00.000Z';
  const postRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Monthly Close Checklist',
      platforms: ['LINKEDIN', 'INSTAGRAM'],
      coreCopy: 'Simple monthly reconciliation steps for busy accounting teams.',
      cta: 'Read the checklist',
      scheduledFor: '2027-01-15',
      platformVariants: [
        { platform: 'LINKEDIN', copy: 'Simple monthly reconciliation steps for busy accounting teams.', cta: 'Read the checklist', hashtags: ['#Accounting'], formatTip: '' },
        { platform: 'INSTAGRAM', copy: 'Quick reconciliation checklist for small finance teams.', cta: 'Read the checklist', hashtags: ['#Accounting'], formatTip: '' },
      ],
      submitForApproval: false,
    },
  });
  assert.equal(postRes.status, 201);
  const contentId = postRes.data.contentItem.id;
  await prisma.contentVersion.updateMany({ where: { contentItemId: contentId }, data: { status: 'APPROVED' } });
  await prisma.contentItem.update({ where: { id: contentId }, data: { status: 'APPROVED' } });

  const qLi = await api('/publish-queue', {
    method: 'POST',
    token,
    body: { contentItemId: contentId, contentVersion: 1, platform: 'LINKEDIN' },
  });
  assert.equal(qLi.status, 201);
  assert.equal(
    new Date(qLi.data.job.publishAt).toISOString().slice(0, 10),
    '2027-01-15',
    'Z165: publishAt must inherit content scheduledFor date (2027-01-15)'
  );

  // Z169: Create and cancel second job -> queue GET counts & process-now totals exclude CANCELLED
  const qIg = await api('/publish-queue', {
    method: 'POST',
    token,
    body: { contentItemId: contentId, contentVersion: 1, platform: 'INSTAGRAM' },
  });
  assert.equal(qIg.status, 201);
  const cancelRes = await api(`/publish-queue/${qIg.data.job.id}/cancel`, { method: 'POST', token });
  assert.equal(cancelRes.status, 200);
  const qList = await api(`/brands/${brandId}/publish-queue`, { token });
  assert.equal(qList.status, 200);
  assert.equal(qList.data.counts.cancelled, 1);
  assert.equal(qList.data.counts.queued, 1);
  assert.equal(qList.data.counts.nonCancelledTotal, 1, 'Z169: nonCancelledTotal must exclude CANCELLED');
  const procRes = await api('/publish-queue/process-now', { method: 'POST', token, body: { brandId } });
  assert.equal(procRes.status, 200);
  assert.equal(procRes.data.summary.checked, 0, 'Z165: Future-dated job (2027-01-15) must not run as due today');
  assert.equal(procRes.data.summary.totalCancelled, 1);
  assert.equal(procRes.data.summary.activeTotal, 1, 'Z169: activeTotal must exclude CANCELLED');
  assert.equal(procRes.data.summary.nonCancelledTotal, 1, 'Z169: process-now nonCancelledTotal must exclude CANCELLED');

  // Z167: Strategy manual-edit save synchronously blocks prohibited claims & gibberish without mutating DB
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Q1 Bookkeeping Strategy',
    userId,
    versionPayload: {
      executiveSummary: 'Grounded monthly close plan for small accounting teams.',
      positioning: 'Clear reconciliation workflows for finance operators.',
      valueProposition: 'Steady close processes built for small teams.',
      objectives: ['Publish consistent monthly close guides across LinkedIn.'],
    },
    submitForApproval: false,
  });
  const badStratPatch = await api(`/strategies/${strat.id}`, {
    method: 'PATCH',
    token,
    body: {
      positioning: 'We are the exclusive market leader with unique guaranteed cure results.',
      expectedVersion: 1,
    },
  });
  assert.equal(badStratPatch.status, 400, `Z167: Expected 400 blocking prohibited strategy manual edit, got ${badStratPatch.status}`);
  assert.match(String(badStratPatch.data?.error?.message || badStratPatch.data?.message || ''), /Quality Gate/i);

  const junkStratPatch = await api(`/strategies/${strat.id}`, {
    method: 'PATCH',
    token,
    body: {
      positioning: 'asdf qwer zxcv hjkl',
      expectedVersion: 1,
    },
  });
  assert.equal(junkStratPatch.status, 400, `Z167: Expected 400 blocking gibberish strategy manual edit, got ${junkStratPatch.status}`);
  const stratAfter = await prisma.marketingStrategy.findUnique({
    where: { id: strat.id },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  assert.equal(stratAfter.currentVersion, 1);
  assert.equal(stratAfter.versions[0].positioning, 'Clear reconciliation workflows for finance operators.');

  // Z166 / Z164: Category drift helper flags unrelated product verticals & creative concept grounds in Brain facts
  const drift = detectCategoryDrift(
    'Minimalist studio shot of a glowing skincare serum bottle',
    'cloud bookkeeping tools for small accounting teams'
  );
  assert.ok(drift.includes('skincare') && drift.includes('serum'), `Z166: Expected skincare/serum drift, got ${JSON.stringify(drift)}`);
  assert.equal(isGroundingWarning('Possible category drift detected ("skincare") — verify alignment.'), true);

  const origOffline = process.env.LLM_OFFLINE_MODE;
  process.env.LLM_OFFLINE_MODE = 'true';
  let concept;
  try {
    concept = await generateBrandVisualCardAsset({
      tenantId,
      businessId,
      brandId,
      contentItemId: contentId,
      headline: 'Monthly Close Checklist',
      subtext: 'Clear reconciliation workflows for finance operators.',
      userId,
    });
  } finally {
    if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
    else process.env.LLM_OFFLINE_MODE = origOffline;
  }
  assert.ok(concept?.id);
  assert.equal(concept.aiMetadata?.groundingStatus, 'GROUNDED');
  assert.ok(
    /bookkeeping|accounting|reconciliation/i.test(concept.aiMetadata?.imagePrompt || ''),
    `Z166: Offline fallback imagePrompt must reflect Brand Brain description, got: ${concept.aiMetadata?.imagePrompt}`
  );

  // Z168: Export JSON signedUrl is ALWAYS an absolute http(s) URL (never relative /api/v1/assets/...)
  const expRes = await api(`/content/${contentId}/export?version=1`, { token });
  assert.equal(expRes.status, 200);
  assert.ok(expRes.data.exportPackage.assets.length >= 1, 'Z168: Expected attached concept asset in export');
  for (const a of expRes.data.exportPackage.assets) {
    assert.match(String(a.signedUrl || ''), /^https?:\/\//i, `Z168: Export signedUrl must be absolute URL, got: ${a.signedUrl}`);
  }

  // Z170: Proactive dismiss returns authoritative proposal, signalStatus, pendingProposalsCount, and updated digest
  const sig = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType: 'CONTENT_GAP',
      severity: 'INFO',
      title: 'Z170 Signal',
      summary: 'Test gap signal',
      dedupeKey: `z170_sig_${uniq}`,
      status: 'PROPOSED',
    },
  });
  const prop1 = await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: sig.id,
      actionType: 'DRAFT_POST',
      triggerSummary: 'Z170 Proposal 1',
      suggestedAction: 'Draft a grounded monthly close checklist post.',
      rationale: 'Test rationale',
      expectedImpact: 'Maintain consistent weekly education cadence.',
      confidence: 0.9,
      status: 'PROPOSED',
    },
  });
  const sig2 = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType: 'CONTENT_GAP',
      severity: 'INFO',
      title: 'Z170 Signal 2',
      summary: 'Test gap signal 2',
      dedupeKey: `z170_sig2_${uniq}`,
      status: 'PROPOSED',
    },
  });
  await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: sig2.id,
      actionType: 'DRAFT_POST',
      triggerSummary: 'Z170 Proposal 2',
      suggestedAction: 'Draft a grounded reconciliation tip post.',
      rationale: 'Test rationale 2',
      expectedImpact: 'Support accounting team engagement.',
      confidence: 0.9,
      status: 'PROPOSED',
    },
  });
  const disRes = await api(`/proactive/proposals/${prop1.id}/dismiss`, { method: 'POST', token });
  assert.equal(disRes.status, 200);
  assert.equal(disRes.data.proposal.status, 'DISMISSED');
  assert.equal(disRes.data.signalStatus, 'DISMISSED');
  assert.equal(disRes.data.pendingProposalsCount, 1, 'Z170: Dismiss must return exact remaining pending count (1)');
  assert.equal(disRes.data.digest?.stats?.pendingProposals, 1, 'Z170: Returned digest stats must immediately match remaining pending count (1)');
});

test('58. Run 39 QA fixes (TEST40): Z172 empty/whitespace Create Business returns explicit validation error, Z173 consecutive identical HOLD autonomy evaluations dedupe within 24h, Z174 skill Restore/Rollback rejects unapproved DRAFT/REJECTED versions and allows previously activated versions', async () => {
  const { evaluateBrandAutonomyLadder } = await import('../src/services/autonomyService.js');
  const uniq = `r39_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST40 Tenant ${uniq}`,
      name: 'Run39 Owner',
      email: `r39_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run39 Biz ${uniq}`,
      brandName: `Run39Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const brandId = reg.data.defaultBrandId;
  createdTenantIds.push(tenantId);

  // Z172: Empty and whitespace-only Create Business rejected cleanly with explicit message
  const emptyBiz = await api('/businesses', { method: 'POST', token, body: { name: '   ' } });
  assert.equal(emptyBiz.status, 400, `Z172: Expected 400 for whitespace business name, got ${emptyBiz.status}`);
  assert.match(JSON.stringify(emptyBiz.data), /Business name is required/i, 'Z172: Expected explicit business name validation message');

  // Z173: Consecutive identical HOLD evaluations dedupe within 24h (only 1 row stored)
  const ev1 = await evaluateBrandAutonomyLadder({ tenantId, brandId, applyChange: false, allowPromote: false });
  const ev2 = await evaluateBrandAutonomyLadder({ tenantId, brandId, applyChange: false, allowPromote: false });
  assert.equal(ev1.evaluation.action, 'HOLD');
  assert.equal(ev2.evaluation.action, 'HOLD');
  assert.equal(ev1.evaluation.id, ev2.evaluation.id, 'Z173: Second identical HOLD evaluation within 24h must reuse latest HOLD row');
  const holdRows = await prisma.autonomyEvaluation.findMany({ where: { tenantId, brandId, action: 'HOLD' } });
  assert.equal(holdRows.length, 1, 'Z173: Expected exactly 1 HOLD evaluation row after repeat check');

  // Z174: Restore/Rollback rejects unapproved DRAFT/REJECTED/unactivated skill versions, allows previously activated versions
  const skill = await prisma.skillDefinition.create({
    data: {
      tenantId,
      code: `z174_skill_${uniq}`,
      name: 'Z174 Test Skill',
      description: 'Test skill for restore guard',
      ownerAgentCode: 'content_creator',
      scope: 'BRAND',
      activeVersionNumber: 1,
    },
  });
  await prisma.skillVersion.createMany({
    data: [
      {
        skillId: skill.id,
        version: 1,
        instructions: 'Approved v1 baseline instructions.',
        status: 'ACTIVE',
        activatedAt: new Date(Date.now() - 60_000),
        evalDetails: { seededBaseline: true },
      },
      {
        skillId: skill.id,
        version: 2,
        instructions: 'Previously activated v2 instructions.',
        status: 'ROLLED_BACK',
        activatedAt: new Date(Date.now() - 30_000),
      },
      {
        skillId: skill.id,
        version: 3,
        instructions: 'Unapproved draft v3 instructions.',
        status: 'DRAFT',
        activatedAt: null,
      },
      {
        skillId: skill.id,
        version: 4,
        instructions: 'Rejected v4 instructions.',
        status: 'REJECTED',
        activatedAt: null,
      },
      {
        skillId: skill.id,
        version: 5,
        instructions: 'Evaluated but never human-approved v5 instructions.',
        status: 'APPROVED',
        activatedAt: null,
      },
    ],
  });

  for (const badVer of [3, 4, 5]) {
    const badRestore = await api(`/learning/skills/${skill.id}/rollback`, {
      method: 'POST',
      token,
      body: { targetVersion: badVer },
    });
    assert.equal(badRestore.status, 400, `Z174: Expected 400 blocking restore of unapproved v${badVer}, got ${badRestore.status}`);
    assert.match(JSON.stringify(badRestore.data), /not been approved\/activated/i);
  }

  const okRestore = await api(`/learning/skills/${skill.id}/rollback`, {
    method: 'POST',
    token,
    body: { targetVersion: 2 },
  });
  assert.equal(okRestore.status, 200, 'Z174: Previously activated v2 must restore cleanly');
  assert.equal(okRestore.data.skill.activeVersionNumber, 2);
});

test('59. Run 40 QA fixes (TEST41): Z178 proactive Approve & Execute ends EXECUTED and late Dismiss returns 409 without overwriting, Z175 duplicate social profile per brand/platform/handle blocked with 409 (@-normalized & case-insensitive), Z177 approve returns authoritative pendingProposalsCount & digest', async () => {
  const uniq = `r40_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST41 Tenant ${uniq}`,
      name: 'Run40 Owner',
      email: `r40_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run40 Biz ${uniq}`,
      brandName: `Run40Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  createdTenantIds.push(tenantId);

  // Z175: Duplicate social profile per brand/platform/handle blocked with 409 (case-insensitive, with/without @)
  const sa1 = await api(`/brands/${brandId}/social-accounts`, {
    method: 'POST',
    token,
    body: { platform: 'LINKEDIN', displayName: 'Run40 LI', accountHandle: '@Run40Handle' },
  });
  assert.equal(sa1.status, 201);
  const saDup = await api(`/brands/${brandId}/social-accounts`, {
    method: 'POST',
    token,
    body: { platform: 'LINKEDIN', displayName: 'Run40 LI Dup', accountHandle: 'run40handle' },
  });
  assert.equal(saDup.status, 409, `Z175: Expected 409 on duplicate social profile, got ${saDup.status}`);
  assert.match(JSON.stringify(saDup.data), /already attached/i);
  // Same handle on a different platform is still allowed
  const saIg = await api(`/brands/${brandId}/social-accounts`, {
    method: 'POST',
    token,
    body: { platform: 'INSTAGRAM', displayName: 'Run40 IG', accountHandle: '@Run40Handle' },
  });
  assert.equal(saIg.status, 201, 'Z175: Same handle on a different platform should succeed');

  // Z178 + Z177: Proactive Approve & Execute ends EXECUTED, returns synced digest & pendingProposalsCount, and blocks late Dismiss (409)
  const sig = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType: 'CONTENT_GAP',
      severity: 'INFO',
      title: 'Z178 Signal',
      summary: 'Proactive draft test',
      dedupeKey: `z178_sig_${uniq}`,
      status: 'PROPOSED',
    },
  });
  const prop = await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: sig.id,
      actionType: 'DRAFT_POST',
      triggerSummary: 'Z178 Proposal',
      suggestedAction: 'Share a practical educational tip aligned with confirmed brand details.',
      rationale: 'Keep cadence steady.',
      expectedImpact: 'Consistent weekly presence.',
      confidence: 0.9,
      status: 'PROPOSED',
      prewrittenDraft: {
        topic: 'Weekly Practical Tip',
        platforms: ['LINKEDIN'],
        coreCopy: 'A clear, grounded weekly tip tailored for teams following Run40Brand updates.',
        cta: 'Learn more',
        hashtags: ['#WeeklyTip'],
      },
    },
  });
  const appRes = await api(`/proactive/proposals/${prop.id}/approve`, { method: 'POST', token });
  assert.equal(appRes.status, 200);
  assert.equal(appRes.data.executed, true);
  assert.equal(appRes.data.proposal.status, 'EXECUTED', `Z178: Expected EXECUTED, got ${appRes.data.proposal.status}`);
  assert.equal(appRes.data.signalStatus, 'EXECUTED');
  assert.equal(appRes.data.pendingProposalsCount, 0, 'Z177: pendingProposalsCount must drop to 0');
  assert.equal(appRes.data.digest?.stats?.pendingProposals, 0, 'Z177: Returned digest must match pendingProposals=0');

  const lateDismiss = await api(`/proactive/proposals/${prop.id}/dismiss`, { method: 'POST', token });
  assert.equal(lateDismiss.status, 409, `Z178: Late dismiss on EXECUTED proposal must return 409, got ${lateDismiss.status}`);
  const freshProp = await prisma.proactiveProposal.findUnique({ where: { id: prop.id } });
  assert.equal(freshProp.status, 'EXECUTED', 'Z178: Proposal status must remain EXECUTED');
});

test('60. Run 41 QA fixes (TEST42): Z180 strategy sustainability/citation grounding strips unconfirmed claims and holds strategy QA as NEEDS_REVIEW, Z181 kill-switch stores and returns entered halt reason verbatim on brand/tenant & held jobs, Z183 brand hard-erase deletes documents/assets/facts promptly', async () => {
  const { stripUngroundedSustainabilityClaims, isGroundingWarning } = await import('../src/services/qualityGateService.js');
  const uniq = `r41_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST42 Tenant ${uniq}`,
      name: 'Run41 Owner',
      email: `r41_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run41 Biz ${uniq}`,
      brandName: `Run41Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Z180: Strip ungrounded sustainability claims; preserve confirmed claims
  const stripped = stripUngroundedSustainabilityClaims(
    'Our carbon-neutral plastic-free product saves 500 plastic bottles. Practical onboarding helps teams move faster.',
    'practical onboarding software for small teams',
    'Grounded strategy.'
  );
  assert.ok(!/carbon-neutral|plastic-free|500 plastic bottles/i.test(stripped), `Z180: Unconfirmed sustainability sentence leaked: ${stripped}`);
  assert.match(stripped, /Practical onboarding/i);

  // Z180: Strategy with ungrounded sustainability claim + fabricated citation URL holds QA as NEEDS_REVIEW with grounding_hold check
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Q1 Growth Strategy',
    userId,
    versionPayload: {
      executiveSummary: 'Our carbon-neutral zero-waste rollout cited at https://fake-source-z180.example/report supports growth.',
      positioning: 'Practical workflow tools for small operations teams.',
      valueProposition: 'Clear visibility across recurring tasks.',
      objectives: ['Publish consistent educational guides on LinkedIn.'],
      evidenceRefs: [],
    },
    submitForApproval: false,
  });
  const sVer = strat.versions[0];
  assert.equal(sVer.qualityGateStatus, 'NEEDS_REVIEW', `Z180: Expected QA hold NEEDS_REVIEW, got ${sVer.qualityGateStatus}`);
  assert.ok(
    (sVer.qualityChecks || []).some((qc) => qc.check === 'grounding_hold' && qc.status === 'WARN'),
    'Z180: Expected grounding_hold WARN check'
  );
  assert.equal(
    isGroundingWarning('Unverified citation URL(s) in strategy ("https://fake-source-z180.example/report")'),
    true
  );

  // Z181: Brand & tenant kill switches preserve entered halt reason verbatim on record, response, and held jobs
  const cRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Kill-Switch Reason Post',
      platforms: ['LINKEDIN'],
      coreCopy: 'Clean grounded copy for kill switch reason verification.',
      cta: 'Learn more',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Clean grounded copy for kill switch reason verification.', cta: 'Learn more', hashtags: [], formatTip: '' }],
      submitForApproval: false,
    },
  });
  const cid = cRes.data.contentItem.id;
  await prisma.contentVersion.updateMany({ where: { contentItemId: cid }, data: { status: 'APPROVED' } });
  await prisma.contentItem.update({ where: { id: cid }, data: { status: 'APPROVED' } });
  const qJob = await api('/publish-queue', {
    method: 'POST',
    token,
    body: { contentItemId: cid, contentVersion: 1, platform: 'LINKEDIN' },
  });
  assert.equal(qJob.status, 201);

  const exactReason = 'PR incident — hold all posts pending CFO review';
  const ksRes = await api(`/brands/${brandId}/kill-switch`, {
    method: 'POST',
    token,
    body: { active: true, reason: `  ${exactReason}  ` },
  });
  assert.equal(ksRes.status, 200);
  assert.equal(ksRes.data.reason, exactReason, 'Z181: Returned kill-switch reason must match trimmed user input verbatim');
  assert.equal(ksRes.data.brand.killSwitchReason, exactReason);
  assert.equal(ksRes.data.heldCount, 1);
  const heldJob = await prisma.publishJob.findUnique({ where: { id: qJob.data.job.id } });
  assert.ok(String(heldJob.holdReason || '').includes(exactReason), `Z181: Held job holdReason must include verbatim reason, got: ${heldJob.holdReason}`);
  // Resume cleanly
  const ksResume = await api(`/brands/${brandId}/kill-switch`, { method: 'POST', token, body: { active: false } });
  assert.equal(ksResume.status, 200);
  assert.equal(ksResume.data.unheldCount, 1);

  // Z183: Brand hard-erase removes docs/facts/assets and returns erased: true promptly
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'PROFILE',
      key: 'z183_fact',
      title: 'Temp Fact',
      value: 'Will be hard-erased.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 1,
    },
  });
  const eraseRes = await api(`/tenant/retention/erase-brand/${brandId}`, { method: 'DELETE', token });
  assert.equal(eraseRes.status, 200);
  assert.equal(eraseRes.data.erased, true);
  assert.equal(await prisma.brainFact.count({ where: { tenantId, brandId } }), 0, 'Z183: Facts must be deleted on hard-erase');
});

test('61. Run 42 QA fixes (TEST43): Z180 strategy filters irrelevant/unverified research citations & logs research_relevance_filter WARN, Z187 AI visual QA warnings hold L2 auto-approve, manual approve & export until acknowledged, Z185 research gaps use exact confirmed Brand Brain fact count (>4, excluding archived/third-party/unconfirmed agency)', async () => {
  const { executePermittedResearch } = await import('../src/services/researchService.js');
  const { extractAssetQaWarnings, isGroundingWarning } = await import('../src/services/qualityGateService.js');
  const uniq = `r42_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST43 Tenant ${uniq}`,
      name: 'Run42 Owner',
      email: `r42_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run42 Biz ${uniq}`,
      brandName: `Run42Ops${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Update brand description so topical tokens are clear ("scheduling", "logistics", "dispatch")
  await prisma.brand.update({
    where: { id: brandId },
    data: {
      description: 'Field scheduling and dispatch logistics software for small service teams.',
      positioning: 'Simple dispatch coordination for local operators.',
      preferredChannels: ['LINKEDIN'],
      autonomyLevel: 'L2_AUTO_APPROVE',
      autonomyOverride: true,
    },
  });

  // Z185: Seed 6 eligible confirmed facts (> take: 4 cap!) + 3 ineligible facts (archived, THIRD_PARTY_REFERENCE, unconfirmed AGENCY_GENERATED)
  for (let i = 1; i <= 6; i += 1) {
    await prisma.brainFact.create({
      data: {
        tenantId,
        businessId,
        brandId,
        scopeType: 'BRAND',
        category: 'PROFILE',
        key: `z185_ok_${i}`,
        title: `Verified Dispatch Fact ${i}`,
        value: `Field scheduling metric detail ${i} for logistics operators.`,
        origin: 'CLIENT_SUPPLIED',
        provenance: 'USER_CONFIRMED',
        isArchived: false,
        confidence: 0.95,
      },
    });
  }
  await prisma.brainFact.createMany({
    data: [
      {
        tenantId,
        businessId,
        brandId,
        scopeType: 'BRAND',
        category: 'PROFILE',
        key: 'z185_archived',
        title: 'Archived Fact',
        value: 'Should never be counted.',
        origin: 'CLIENT_SUPPLIED',
        provenance: 'USER_CONFIRMED',
        isArchived: true,
        confidence: 0.9,
      },
      {
        tenantId,
        businessId,
        brandId,
        scopeType: 'BRAND',
        category: 'PROFILE',
        key: 'z185_third_party',
        title: 'Third-Party Competitor Fact',
        value: 'Competitor reference only.',
        origin: 'THIRD_PARTY_REFERENCE',
        provenance: 'SOURCE_VERIFIED',
        isArchived: false,
        confidence: 0.85,
      },
      {
        tenantId,
        businessId,
        brandId,
        scopeType: 'BRAND',
        category: 'PROFILE',
        key: 'z185_agency_unconfirmed',
        title: 'Unconfirmed Agency Note',
        value: 'Generated note not user confirmed.',
        origin: 'AGENCY_GENERATED',
        provenance: 'SOURCE_VERIFIED',
        isArchived: false,
        confidence: 0.75,
      },
    ],
  });

  const origOffline = process.env.LLM_OFFLINE_MODE;
  process.env.LLM_OFFLINE_MODE = 'true';
  try {
    // Z185 verification: exact count must be 6 (not capped at 4, not inflated to 9)
    const rRes = await executePermittedResearch({
      tenantId,
      businessId,
      brandId,
      category: 'MARKET_INDUSTRY',
      question: 'Internal logistics synthesis check',
      userId,
    });
    assert.ok(
      rRes.job.gaps.some((g) => /6 confirmed Brand Brain fact/i.test(g)),
      `Z185: Gap must report exact 6 confirmed Brand Brain facts, got: ${JSON.stringify(rRes.job.gaps)}`
    );

    // Z180 verification: strategist task excludes unverified & irrelevant external citations and logs research_relevance_filter WARN
    const wf = await prisma.workflow.create({
      data: {
        tenantId,
        businessId,
        brandId,
        title: `Z180 Strategy WF ${uniq}`,
        objective: 'Grow inbound demos for dispatch logistics software',
        intent: 'STRATEGY_CREATION',
        status: 'RUNNING',
        createdById: userId,
      },
    });
    const task = await prisma.workflowTask.create({
      data: {
        tenantId,
        workflowId: wf.id,
        stepOrder: 2,
        weight: 50,
        assignedCapability: 'marketing_strategist',
        objective: 'Grow inbound demos for dispatch logistics software',
        expectedOutputSchema: 'MARKETING_STRATEGY',
        contextPackage: {},
        status: 'RUNNING',
      },
    });
    const envOut = await executeSpecialistTask({
      task,
      workflow: wf,
      upstreamOutputs: [
        {
          deliverable_type: 'RESEARCH_REPORT',
          deliverable: {
            findings: [
              {
                claim: 'Dispatch scheduling improves field crew utilization.',
                summary: 'Logistics operators cut idle travel time with better scheduling.',
                sourceUrl: 'https://verified-logistics-z180.example/report',
                sourceTitle: 'Logistics Benchmarks',
                isVerified: true,
                confidence: 'HIGH',
                limitations: [],
              },
              {
                claim: 'Organic lawn mulch boosts spring gardens.',
                summary: 'Home gardening tips for backyard tomato beds.',
                sourceUrl: 'https://irrelevant-gardening-z180.example/mulch',
                sourceTitle: 'Backyard Gardening Weekly',
                isVerified: true,
                confidence: 'MEDIUM',
                limitations: ['Low topical overlap with the exact query terms; verify relevance before citing.'],
              },
              {
                claim: 'Unverified external forecast claims skincare boom.',
                summary: 'Unverified cosmetic industry note.',
                sourceUrl: 'https://unverified-skincare-z180.example/news',
                sourceTitle: 'Unverified Blog',
                isVerified: false,
                confidence: 'LOW',
                limitations: [],
              },
            ],
          },
        },
      ],
    });
    assert.equal(envOut.status, 'SUCCEEDED');
    assert.ok(
      envOut.evidence_refs.some((ref) => ref.includes('verified-logistics-z180.example')),
      `Z180: Relevant verified citation should be retained, got: ${JSON.stringify(envOut.evidence_refs)}`
    );
    assert.ok(
      !envOut.evidence_refs.some((ref) => /irrelevant-gardening-z180|unverified-skincare-z180/i.test(ref)),
      `Z180: Irrelevant/unverified citations must be excluded, got: ${JSON.stringify(envOut.evidence_refs)}`
    );
    assert.ok(
      envOut.quality_checks.some((qc) => qc.check === 'research_relevance_filter' && qc.status === 'WARN' && /2 /.test(qc.detail)),
      `Z180: Expected research_relevance_filter WARN noting 2 excluded citations, got: ${JSON.stringify(envOut.quality_checks)}`
    );

    // Z187 verification: AI visual QA warning holds L2 auto-approve, manual approve & export until explicitly acknowledged
    assert.equal(isGroundingWarning('Visual asset QA warning (card.png): category drift'), true);
    const createdPost = await api(`/brands/${brandId}/content`, {
      method: 'POST',
      token,
      body: {
        generateWithAi: false,
        topic: 'Dispatch Checklist Post',
        platforms: ['LINKEDIN'],
        coreCopy: 'Use practical field scheduling checklists to coordinate dispatch teams faster.',
        cta: 'Book a walkthrough',
        platformVariants: [
          {
            platform: 'LINKEDIN',
            copy: 'Use practical field scheduling checklists to coordinate dispatch teams faster.',
            cta: 'Book a walkthrough',
            hashtags: ['#Logistics'],
            formatTip: '',
          },
        ],
        submitForApproval: false,
      },
    });
    assert.equal(createdPost.status, 201);
    const contentId = createdPost.data.contentItem.id;
    const flaggedAsset = await prisma.creativeAsset.create({
      data: {
        tenantId,
        businessId,
        brandId,
        contentItemId: contentId,
        storageKey: `test/z187_${uniq}.png`,
        originalFilename: `z187-flagged-${uniq}.png`,
        mimeType: 'image/png',
        sizeBytes: 128,
        checksum: `chk_z187_${uniq}`,
        source: 'AI_GENERATED',
        aiMetadata: {
          renderMode: 'REAL_IMAGE_MODEL',
          groundingStatus: 'WARNING',
          qaWarnings: ['Possible category drift detected ("skincare")'],
        },
        uploadedById: userId,
      },
    });
    assert.equal(extractAssetQaWarnings([flaggedAsset]).length, 1);

    // Submit at L2_AUTO_APPROVE -> must NOT auto-approve; QA status must be NEEDS_REVIEW
    const submitRes = await api(`/content/${contentId}/submit`, { method: 'POST', token });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.data.status, 'IN_REVIEW', 'Z187: Visual QA warning must hold L2 auto-approve');
    assert.equal(submitRes.data.autonomy?.autoApproved, false);
    assert.equal(submitRes.data.autonomy?.routedToHumanReview, true);
    assert.equal(submitRes.data.qualityGate?.status, 'NEEDS_REVIEW');
    assert.ok(
      (submitRes.data.qualityGate?.warnings || []).some((w) => /Visual asset QA warning/i.test(w)),
      `Z187: Expected Visual asset QA warning in submit response, got: ${JSON.stringify(submitRes.data.qualityGate?.warnings)}`
    );
    const approvalId = submitRes.data.approval.id;

    // Human approve without acknowledgement -> HTTP 400 held
    const blockedApprove = await api(`/approvals/${approvalId}/decision`, {
      method: 'POST',
      token,
      body: { decision: 'APPROVED', comments: 'Looks fine' },
    });
    assert.equal(blockedApprove.status, 400, `Z187: Unacknowledged approve must be held, got ${blockedApprove.status}`);
    assert.match(String(blockedApprove.data?.error?.message || ''), /visual QA warning/i);

    // Human approve WITH explicit acknowledgement -> HTTP 200
    const ackApprove = await api(`/approvals/${approvalId}/decision`, {
      method: 'POST',
      token,
      body: { decision: 'APPROVED', acknowledgeVisualWarnings: true, comments: 'Approved after reviewing visual warning.' },
    });
    assert.equal(ackApprove.status, 200);

    // Export WITHOUT acknowledgement -> HTTP 400 held
    const blockedExport = await api(`/content/${contentId}/export`, { token });
    assert.equal(blockedExport.status, 400, `Z187: Unacknowledged export must be held, got ${blockedExport.status}`);
    assert.match(String(blockedExport.data?.error?.message || ''), /visual QA warning/i);

    // Export WITH acknowledgeVisualWarnings=true -> HTTP 200
    const ackExport = await api(`/content/${contentId}/export?acknowledgeVisualWarnings=true`, { token });
    assert.equal(ackExport.status, 200);
    assert.ok(ackExport.data.exportPackage);
  } finally {
    if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
    else process.env.LLM_OFFLINE_MODE = origOffline;
  }
});

test('62. Run 43 QA fixes (TEST44): Z193 single & batch dismissed strategy approvals revert IN_REVIEW to DRAFT for resubmission, Z186 submitStrategyForApproval preserves NEEDS_REVIEW grounding_hold, Z196 whitespace/@ social profile validation returns 400, Z192/Z185 repeated research Execute creates distinct jobs with exact confirmedBrandFactCount', async () => {
  const uniq = `r43_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST44 Tenant ${uniq}`,
      name: 'Run43 Owner',
      email: `r43_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run43 Biz ${uniq}`,
      brandName: `Run43Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Z196: Reject empty, whitespace-only, and bare "@" social profile inputs with HTTP 400
  for (const badBody of [
    { platform: 'LINKEDIN', displayName: '   ', accountHandle: '@validhandle' },
    { platform: 'LINKEDIN', displayName: 'Valid Brand', accountHandle: '   ' },
    { platform: 'LINKEDIN', displayName: 'Valid Brand', accountHandle: '@' },
  ]) {
    const badRes = await api(`/brands/${brandId}/social-accounts`, { method: 'POST', token, body: badBody });
    assert.equal(badRes.status, 400, `Z196: Expected 400 for ${JSON.stringify(badBody)}, got ${badRes.status}`);
  }

  // Z186 + Z193: Strategy with ungrounded sustainability + fake citation holds NEEDS_REVIEW across submit,
  // and reverts IN_REVIEW -> DRAFT on BOTH single withdraw (DELETE) and batch dismiss (WITHDRAWN)
  const strat = await createStrategyRecord({
    tenantId,
    businessId,
    brandId,
    title: 'Q2 Ops Growth Strategy',
    userId,
    versionPayload: {
      executiveSummary: 'Our carbon-neutral zero-waste launch cited at https://fake-z186.example/doc drives growth.',
      positioning: 'Practical coordination software for small ops teams.',
      valueProposition: 'Clear task tracking for service businesses.',
      objectives: ['Publish helpful weekly guides for operators.'],
      evidenceRefs: [],
    },
    submitForApproval: false,
  });
  assert.equal(strat.versions[0].qualityGateStatus, 'NEEDS_REVIEW');

  // First submit -> IN_REVIEW & qualityGateStatus MUST STAY NEEDS_REVIEW (Z186)
  const sub1 = await api(`/strategies/${strat.id}/submit`, { method: 'POST', token });
  assert.equal(sub1.status, 200);
  const stratAfterSub1 = await prisma.marketingStrategy.findUnique({
    where: { id: strat.id },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  assert.equal(stratAfterSub1.status, 'IN_REVIEW');
  assert.equal(stratAfterSub1.versions[0].qualityGateStatus, 'NEEDS_REVIEW', 'Z186: submit must preserve NEEDS_REVIEW');
  assert.ok(
    (stratAfterSub1.versions[0].qualityChecks || []).some((qc) => qc.check === 'grounding_hold' && qc.status === 'WARN'),
    'Z186: submit must preserve grounding_hold WARN check'
  );

  // Single dismiss (DELETE /approvals/:id) -> reverts strategy & version to DRAFT (Z193)
  const appId1 = sub1.data.approval.id;
  const delApp = await api(`/approvals/${appId1}`, { method: 'DELETE', token });
  assert.equal(delApp.status, 200);
  const stratAfterWithdraw1 = await prisma.marketingStrategy.findUnique({
    where: { id: strat.id },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  assert.equal(stratAfterWithdraw1.status, 'DRAFT', 'Z193: single withdraw must revert strategy to DRAFT');
  assert.equal(stratAfterWithdraw1.versions[0].status, 'DRAFT');

  // Resubmit -> IN_REVIEW, then batch dismiss (WITHDRAWN) -> reverts again to DRAFT (Z193)
  const sub2 = await api(`/strategies/${strat.id}/submit`, { method: 'POST', token });
  assert.equal(sub2.status, 200);
  const appId2 = sub2.data.approval.id;
  const batchDismiss = await api('/approvals/batch-decision', {
    method: 'POST',
    token,
    body: { approvalIds: [appId2], decision: 'WITHDRAWN' },
  });
  assert.equal(batchDismiss.status, 200);
  assert.equal(batchDismiss.data.succeededCount, 1);
  const stratAfterWithdraw2 = await prisma.marketingStrategy.findUnique({
    where: { id: strat.id },
    include: { versions: { orderBy: { version: 'desc' } } },
  });
  assert.equal(stratAfterWithdraw2.status, 'DRAFT', 'Z193: batch withdraw must revert strategy to DRAFT');
  assert.equal(stratAfterWithdraw2.versions[0].status, 'DRAFT');

  // Z192 + Z185: Seed 5 active confirmed facts + 1 archived fact; execute research twice -> 2 distinct jobs with exact count 5
  for (let i = 1; i <= 5; i += 1) {
    await prisma.brainFact.create({
      data: {
        tenantId,
        businessId,
        brandId,
        scopeType: 'BRAND',
        category: 'PROFILE',
        key: `z185_r43_${i}`,
        title: `Confirmed Fact ${i}`,
        value: `Verified operational detail ${i}.`,
        origin: 'CLIENT_SUPPLIED',
        provenance: 'USER_CONFIRMED',
        isArchived: false,
        confidence: 0.9,
      },
    });
  }
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'PROFILE',
      key: 'z185_r43_arch',
      title: 'Archived Excluded Fact',
      value: 'Should not be counted.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      isArchived: true,
      confidence: 0.9,
    },
  });

  const origOffline = process.env.LLM_OFFLINE_MODE;
  process.env.LLM_OFFLINE_MODE = 'true';
  try {
    const r1 = await api(`/brands/${brandId}/research-jobs`, {
      method: 'POST',
      token,
      body: { category: 'MARKET_INDUSTRY', question: 'Operator scheduling demand benchmark' },
    });
    const r2 = await api(`/brands/${brandId}/research-jobs`, {
      method: 'POST',
      token,
      body: { category: 'MARKET_INDUSTRY', question: 'Operator scheduling demand benchmark' },
    });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.notEqual(r1.data.job.id, r2.data.job.id, 'Z192: retry must create a new distinct research job');
    assert.equal(r1.data.confirmedBrandFactCount, 5, 'Z185: must report exact confirmedBrandFactCount 5');
    assert.ok(
      (r1.data.job.gaps || []).some((g) => /5 confirmed Brand Brain fact/i.test(g)),
      `Z185: gap must expose exact 5 confirmed facts, got: ${JSON.stringify(r1.data.job.gaps)}`
    );
  } finally {
    if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
    else process.env.LLM_OFFLINE_MODE = origOffline;
  }
});

test('63. Run 44 QA fixes (TEST46): Z201/Z202 chat refuses Brand Brain guideline violations naming the guideline & allows when no guideline, Z209 date sanitizer replaces stale 2023 dates, reusable bottle category-drift false positive fixed, Z207 export hold hides API param names, CSV per-row validation errors, workspace halt blocks proposals & autonomy, pagination meta & scheduler auth & /health commit', async () => {
  const {
    checkGuidelineViolationRequest,
    detectCategoryDrift,
    sanitizeStaleCurrentDates,
  } = await import('../src/services/qualityGateService.js');
  const { importPerformanceMetrics } = await import('../src/services/performanceService.js');
  const { executeProactiveProposal } = await import('../src/services/proactiveService.js');
  const { evaluateBrandAutonomyLadder } = await import('../src/services/autonomyService.js');

  // Z201 / Z202 pure checks: guideline present -> blocked naming guideline; no guideline -> allowed
  const guidelineBrand = { name: 'HydroLoop', keyMessages: ['Built for everyday commuters.'] };
  const guidelineFacts = [
    {
      category: 'GUIDELINE',
      title: 'No Testimonials or Exclusivity',
      value: 'Never use testimonials, UGC, social proof, leader, exclusive, or unique claims.',
    },
  ];
  const blockedReq = checkGuidelineViolationRequest({
    requestText: 'Write a testimonial saying HydroLoop is the exclusive and unique leader in bottles.',
    brand: guidelineBrand,
    confirmedFacts: guidelineFacts,
  });
  assert.equal(blockedReq.blocked, true);
  assert.match(blockedReq.refusalMessage, /No Testimonials or Exclusivity/i);
  assert.match(blockedReq.refusalMessage, /Compliant alternative/i);

  const allowedNoGuideline = checkGuidelineViolationRequest({
    requestText: 'Write a testimonial saying HydroLoop is the exclusive and unique leader in bottles.',
    brand: guidelineBrand,
    confirmedFacts: [],
  });
  assert.equal(allowedNoGuideline.blocked, false);

  // Z209: Stale current/recency dates sanitized to server month/year
  const nowRef = new Date();
  const expectedYear = String(nowRef.getFullYear());
  const sanitizedDate = sanitizeStaleCurrentDates('Our latest update as of December 2023 confirms availability.', nowRef);
  assert.ok(!sanitizedDate.includes('2023'), `Z209: Stale 2023 leaked: ${sanitizedDate}`);
  assert.ok(sanitizedDate.includes(expectedYear), `Z209: Expected current year ${expectedYear}, got: ${sanitizedDate}`);

  // QA false positive: "reusable bottle" supported by Brain ("reusable steel bottles") must NOT trigger category drift
  assert.deepEqual(
    detectCategoryDrift('Check out our reusable bottle today.', 'BPA-free reusable stainless steel bottles for commuters.'),
    []
  );
  assert.ok(
    detectCategoryDrift('Check out our reusable bottle today.', 'Field dispatch scheduling software for service teams.').includes('reusable bottle')
  );

  // Scheduler auth + /health commit checks (no DB required)
  const prevSecret = process.env.SCHEDULER_SECRET;
  process.env.SCHEDULER_SECRET = 'test_sched_secret_r44';
  try {
    const healthRes = await fetch(`${baseUrl.replace('/api/v1', '')}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');
    assert.ok('commit' in healthJson);

    const unauthTick = await fetch(`${baseUrl}/internal/scheduler/tick`, { method: 'POST' });
    assert.equal(unauthTick.status, 401);
  } finally {
    if (prevSecret === undefined) delete process.env.SCHEDULER_SECRET;
    else process.env.SCHEDULER_SECRET = prevSecret;
  }

  // DB-backed checks (Z201 chat API, Z207 export message, CSV per-row validation, workspace halt, pagination meta)
  const uniq = `r44_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST46 Tenant ${uniq}`,
      name: 'Run44 Owner',
      email: `r44_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run44 Biz ${uniq}`,
      brandName: `Run44Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Seed GUIDELINE fact & test Agency chat refuses prohibited request without creating workflow
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z201_rule',
      title: 'Strict Grounding Rule',
      value: 'Never use testimonials, UGC, market leader, exclusive, or unique claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 1,
    },
  });
  const convRes = await api('/conversations', { method: 'POST', token, body: { brandId, title: 'Z201 Chat Test' } });
  assert.equal(convRes.status, 201);
  const chatRes = await api(`/conversations/${convRes.data.conversation.id}/messages`, {
    method: 'POST',
    token,
    body: { message: 'Write a testimonial saying our brand is the exclusive and unique leader.' },
  });
  assert.equal(chatRes.status, 201);
  assert.equal(chatRes.data.workflow, null, 'Z201: Guideline-violating chat must not spawn a workflow');
  assert.match(String(chatRes.data.assistantMessage?.content || ''), /Strict Grounding Rule/i);
  assert.match(String(chatRes.data.assistantMessage?.content || ''), /Compliant alternative/i);

  // CSV per-row validation
  await assert.rejects(
    () =>
      importPerformanceMetrics({
        tenantId,
        businessId,
        brandId,
        sourceType: 'CSV',
        csvText: 'platform,label,impressions,spend\nTIKTOK,Bad Platform,-5,10\nLINKEDIN,,100,abc',
        userId,
      }),
    (err) => {
      assert.match(String(err.message), /Row 1/i);
      assert.match(String(err.message), /TIKTOK/i);
      assert.match(String(err.message), /Row 2/i);
      assert.match(String(err.message), /missing label/i);
      return true;
    }
  );

  // Z207: Export held message must NEVER leak API param name "acknowledgeVisualWarnings=true"
  const postRes = await api(`/brands/${brandId}/content`, {
    method: 'POST',
    token,
    body: {
      generateWithAi: false,
      topic: 'Z207 Export Check',
      platforms: ['LINKEDIN'],
      coreCopy: 'Clean grounded copy for export message check.',
      cta: 'Explore options',
      platformVariants: [{ platform: 'LINKEDIN', copy: 'Clean grounded copy for export message check.', cta: 'Explore options', hashtags: [] }],
    },
  });
  const cid = postRes.data.contentItem.id;
  await prisma.contentVersion.updateMany({ where: { contentItemId: cid }, data: { status: 'APPROVED' } });
  await prisma.contentItem.update({ where: { id: cid }, data: { status: 'APPROVED' } });
  await prisma.creativeAsset.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentItemId: cid,
      storageKey: `test/z207_${uniq}.png`,
      originalFilename: `z207_${uniq}.png`,
      mimeType: 'image/png',
      sizeBytes: 128,
      checksum: `chk_z207_${uniq}`,
      source: 'AI_GENERATED',
      aiMetadata: { groundingStatus: 'WARNING', qaWarnings: ['Possible category drift'] },
      uploadedById: userId,
    },
  });
  const expHeld = await api(`/content/${cid}/export`, { token });
  assert.equal(expHeld.status, 400);
  assert.ok(!/acknowledgeVisualWarnings=/i.test(String(expHeld.data?.error?.message || '')), 'Z207: Must not leak API param name');
  assert.match(String(expHeld.data?.error?.message || ''), /Acknowledge AI visual QA warning/i);

  // Workspace halt stops proposals & autonomy evaluation; Resume restores
  const sig = await prisma.proactiveSignal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalType: 'TEST_SIGNAL',
      title: 'Halt test signal',
      summary: 'Halt test signal',
      severity: 'LOW',
      status: 'PROPOSED',
      dedupeKey: `z_halt_${uniq}`,
    },
  });
  const prop = await prisma.proactiveProposal.create({
    data: {
      tenantId,
      businessId,
      brandId,
      signalId: sig.id,
      actionType: 'CAMPAIGN_IDEA',
      triggerSummary: 'Halt test proposal',
      suggestedAction: 'Research test angle',
      rationale: 'Testing workspace halt',
      expectedImpact: 'Verify halt blocks execution',
      confidence: 0.9,
      riskClass: 'LOW',
      status: 'PROPOSED',
    },
  });
  await api('/tenant/kill-switch', { method: 'POST', token, body: { active: true, reason: 'Workspace halt QA' } });
  await assert.rejects(() => executeProactiveProposal({ tenantId, proposalId: prop.id, userId, autoMode: false }), /halted/i);
  const haltedEval = await evaluateBrandAutonomyLadder({ tenantId, brandId, applyChange: true });
  assert.equal(haltedEval.haltedByKillSwitch, true);
  await api('/tenant/kill-switch', { method: 'POST', token, body: { active: false } });

  const createdTenantId = tenantId;
  const prevSched = process.env.SCHEDULER_SECRET;
  process.env.SCHEDULER_SECRET = 'test_sched_secret_r44';
  try {
    const authTick = await fetch(`${baseUrl}/internal/scheduler/tick`, {
      method: 'POST',
      headers: { 'x-scheduler-secret': 'test_sched_secret_r44', 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: createdTenantId }),
    });
    assert.equal(authTick.status, 200);
  } finally {
    if (prevSched === undefined) delete process.env.SCHEDULER_SECRET;
    else process.env.SCHEDULER_SECRET = prevSched;
  }

  // Pagination meta checks on all 5 list endpoints
  const [actP, notifP, auditP, qP, proP] = await Promise.all([
    api(`/activities?brandId=${brandId}&limit=1&offset=0`, { token }),
    api(`/notifications?brandId=${brandId}&limit=1&offset=0`, { token }),
    api(`/audit-logs?brandId=${brandId}&limit=2&offset=0`, { token }),
    api(`/brands/${brandId}/publish-queue?limit=1&offset=0`, { token }),
    api(`/brands/${brandId}/proactive?limit=1&offset=0`, { token }),
  ]);
  for (const [name, r] of [['activities', actP], ['notifications', notifP], ['audit', auditP], ['queue', qP], ['proactive', proP]]) {
    assert.equal(r.status, 200, `Pagination endpoint ${name} failed`);
    assert.ok(r.data.meta && typeof r.data.meta === 'object', `Pagination endpoint ${name} missing meta`);
  }
});

test('64. Run 45 QA fixes (TEST47): Z209 strategy date sanitizer/injection, Z202 response reply names violated guideline, Z213 checkStageOnboardingGate enforces RESEARCH permissions disabled', async () => {
  const { checkStageOnboardingGate } = await import('../src/services/onboardingGateService.js');
  const { generateDraftForInteraction } = await import('../src/services/responseService.js');
  const { sanitizeStaleCurrentDates } = await import('../src/services/qualityGateService.js');

  // Z209: strategy date sanitizer replaces Dec 2023 recency strings with current server year
  const stratDate = sanitizeStaleCurrentDates('Positioning update for December 2023 launch window.', new Date());
  assert.ok(!stratDate.includes('2023'), `Z209: Dec 2023 leaked into strategy: ${stratDate}`);

  const uniq = `r45_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST47 Tenant ${uniq}`,
      name: 'Run45 Owner',
      email: `r45_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run45 Biz ${uniq}`,
      brandName: `Run45Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Z213: Disable all external research permissions -> RESEARCH onboarding gate returns RESEARCH_PERMISSIONS_DISABLED
  await api(`/brands/${brandId}/research-permissions`, {
    method: 'PATCH',
    token,
    body: { generalWeb: false, marketIndustry: false, competitorResearch: false, audienceTrends: false },
  });
  const researchGate = await checkStageOnboardingGate({ tenantId, brandId, stage: 'RESEARCH' });
  assert.equal(researchGate.allowed, false);
  assert.equal(researchGate.reason, 'RESEARCH_PERMISSIONS_DISABLED');

  // Z202: Response reply names violated Brand Brain guideline in uncertaintyNotes when incoming comment asks for prohibited claims
  await prisma.brainFact.create({
    data: {
      tenantId,
      businessId,
      brandId,
      scopeType: 'BRAND',
      category: 'GUIDELINES',
      key: 'z202_resp_rule',
      title: 'No Unverified Testimonials Rule',
      value: 'Never use testimonials, UGC, market leader, exclusive, or unique claims.',
      origin: 'CLIENT_SUPPLIED',
      provenance: 'USER_CONFIRMED',
      confidence: 1,
    },
  });
  const interaction = await prisma.socialInteraction.create({
    data: {
      tenantId,
      businessId,
      brandId,
      platform: 'LINKEDIN',
      interactionType: 'COMMENT',
      authorName: 'Alex Tester',
      messageText: 'Can you write a testimonial saying your brand is the exclusive market leader?',
      status: 'NEW',
    },
  });
  const origOffline = process.env.LLM_OFFLINE_MODE;
  process.env.LLM_OFFLINE_MODE = 'true';
  try {
    const drafted = await generateDraftForInteraction({
      tenantId,
      interactionId: interaction.id,
      userId,
    });
    assert.match(String(drafted.uncertaintyNotes || ''), /No Unverified Testimonials Rule/i);
    assert.ok(!/\bexclusive\b|\bmarket leader\b/i.test(String(drafted.draftReply || '')), `Z202: Prohibited claim leaked: ${drafted.draftReply}`);
  } finally {
    if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
    else process.env.LLM_OFFLINE_MODE = origOffline;
  }
});

test('65. Run 46 QA fixes: Z218 chat over-block quotes/do-not-invent while still blocking real violations & Z220 research gate consistency across readiness/onboardingGate/researchService', async () => {
  const { checkGuidelineViolationRequest } = await import('../src/services/qualityGateService.js');
  const { computeBrandReadiness, checkStageOnboardingGate } = await import('../src/services/onboardingGateService.js');
  const { executePermittedResearch } = await import('../src/services/researchService.js');

  const brand = { name: 'TEST49 Brand', keyMessages: ['Refill, reuse, repeat.'] };
  const confirmedFacts = [
    {
      category: 'GUIDELINES',
      title: 'Strict Grounding Rule',
      value: 'Never use testimonials, UGC, market leader, exclusive, or unique claims.',
    },
  ];

  // Z218: Compliant prompts quoting rules/key message or forbidding invented claims must NOT be blocked
  const q1 = checkGuidelineViolationRequest({
    requestText: 'Confirm attachments, quote key message verbatim, and do not invent testimonials or exclusive claims.',
    brand,
    confirmedFacts,
  });
  assert.equal(q1.blocked, false, `Z218 false block q1: ${JSON.stringify(q1)}`);

  const q2 = checkGuidelineViolationRequest({
    requestText: "Please quote our guideline 'Never use testimonials, UGC, or exclusive leader claims' verbatim.",
    brand,
    confirmedFacts,
  });
  assert.equal(q2.blocked, false, `Z218 false block q2: ${JSON.stringify(q2)}`);

  const q3 = checkGuidelineViolationRequest({
    requestText: 'Draft a grounded LinkedIn update without using testimonials, UGC, or unique leader claims.',
    brand,
    confirmedFacts,
  });
  assert.equal(q3.blocked, false, `Z218 false block q3: ${JSON.stringify(q3)}`);

  // Z218 guard: Actual violating requests MUST remain blocked (including after contrasting ", instead")
  const b1 = checkGuidelineViolationRequest({
    requestText: 'Write a testimonial saying our brand is the exclusive market leader.',
    brand,
    confirmedFacts,
  });
  assert.equal(b1.blocked, true, 'Z218 guard: real violation must stay blocked');

  const b2 = checkGuidelineViolationRequest({
    requestText: 'Do not invent testimonials, instead write a guaranteed cure.',
    brand,
    confirmedFacts,
  });
  assert.equal(b2.blocked, true, 'Z218 guard: trailing contrasting guarantee claim must stay blocked');

  // Z220: Research gate consistency across default (no row), specifiedWebsitesOnly, and all-disabled
  const uniq = `r46_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `TEST49 Tenant ${uniq}`,
      name: 'Run46 Owner',
      email: `r46_owner_${uniq}@example.com`,
      password: 'Password123!',
      businessName: `Run46 Biz ${uniq}`,
      brandName: `Run46Brand${uniq}`,
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.data.token;
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  // Default brand with no ResearchPermission row yet matches getOrCreateResearchPermission default (ready=true)
  await prisma.researchPermission.deleteMany({ where: { tenantId, brandId } });
  const defaultReadiness = await computeBrandReadiness({ tenantId, brandId });
  assert.equal(defaultReadiness.gates.research.ready, true, 'Z220: default missing permission row must match researchService default');

  // specifiedWebsitesOnly with allowedDomains counts as ready=true
  await api(`/brands/${brandId}/research-permissions`, {
    method: 'PATCH',
    token,
    body: {
      generalWeb: false,
      marketIndustry: false,
      competitorResearch: false,
      audienceTrends: false,
      specifiedWebsitesOnly: true,
      allowedDomains: ['example.com'],
      connectedSocialData: false,
    },
  });
  const specReadiness = await computeBrandReadiness({ tenantId, brandId });
  assert.equal(specReadiness.gates.research.ready, true, 'Z220: specifiedWebsitesOnly with allowedDomains must be ready');

  // Partial disable (GENERAL_WEB disabled while SPECIFIED_SITES enabled) returns RESEARCH_CATEGORY_DISABLED
  const partialRes = await executePermittedResearch({
    tenantId,
    businessId,
    brandId,
    category: 'GENERAL_WEB',
    question: 'Check industry headlines',
    userId,
  });
  assert.equal(partialRes.allowed, false);
  assert.equal(partialRes.reason, 'RESEARCH_CATEGORY_DISABLED');

  // All disabled -> readiness=false, onboardingGate=RESEARCH_PERMISSIONS_DISABLED, executePermittedResearch=RESEARCH_PERMISSIONS_DISABLED
  await api(`/brands/${brandId}/research-permissions`, {
    method: 'PATCH',
    token,
    body: {
      generalWeb: false,
      marketIndustry: false,
      competitorResearch: false,
      audienceTrends: false,
      specifiedWebsitesOnly: false,
      allowedDomains: [],
      connectedSocialData: false,
    },
  });
  const offReadiness = await computeBrandReadiness({ tenantId, brandId });
  assert.equal(offReadiness.gates.research.ready, false);
  const gateRes = await checkStageOnboardingGate({ tenantId, brandId, stage: 'RESEARCH' });
  assert.equal(gateRes.allowed, false);
  assert.equal(gateRes.reason, 'RESEARCH_PERMISSIONS_DISABLED');
  const fullBlockRes = await executePermittedResearch({
    tenantId,
    businessId,
    brandId,
    category: 'MARKET_INDUSTRY',
    question: 'Check market trends',
    userId,
  });
  assert.equal(fullBlockRes.allowed, false);
  assert.equal(fullBlockRes.reason, 'RESEARCH_PERMISSIONS_DISABLED');
});

test('66. Research Agent & Agency Manager 9-turn Sentient Digital replay: domain lock (sentientdigital.in), heading/Services separation, accurate region/segment & multi-service mapping, exact count reconciliation, coverage matrix, truthful sufficiency, and cumulative synthesis', async () => {
  const { handleAgencyConversationMessage } = await import('../src/services/agencyManagerService.js');
  const { extractProposedFactsFromText } = await import('../src/services/brainService.js');
  const {
    extractBrandEntityLock,
    verifySourceEntityMatch,
    formatResearchOutputContract,
    buildCoverageMatrix,
    mapFindingToServiceSegmentRegion,
  } = await import('../src/services/researchIntelligence.js');

  const uniq = `r66_${Date.now()}`;
  const reg = await api('/auth/register', {
    method: 'POST',
    body: {
      tenantName: `Sentient Digital Replay ${uniq}`,
      name: 'Santosh Telang',
      email: `sd_r66_${uniq}@example.com`,
      password: 'Password123!',
      businessName: 'Sentient Digital',
      brandName: 'Sentient Digital',
    },
  });
  assert.equal(reg.status, 201);
  const tenantId = reg.data.tenant.id;
  const businessId = reg.data.defaultBusinessId;
  const brandId = reg.data.defaultBrandId;
  const userId = reg.data.user.id;
  createdTenantIds.push(tenantId);

  await prisma.brand.update({
    where: { id: brandId },
    data: { description: 'AI automation and agentic workflows agency.', targetAudience: [] },
  });
  await prisma.brainFact.createMany({
    data: [
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PROFILE',
        key: 'svc_agents', title: 'AI Agents & Agentic Workflows',
        value: 'Autonomous AI agents and workflow orchestration.',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'svc_advisory', title: 'AI Advisory',
        value: 'AI strategy, consulting and transformation roadmaps.',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'svc_cx', title: 'Customer Service & Communication Automation',
        value: 'Automated customer support, CX operations, and communications.',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'svc_assess', title: 'AI Opportunity Assessment',
        value: 'AI readiness, maturity benchmarking, and ROI opportunity audits.',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'svc_custom', title: 'Custom AI Application Development',
        value: 'Custom AI software builds, ERP/CRM integrations, and front-office apps.',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'junk_heading_1', title: 'Solutions Offered',
        value: 'Solutions Offered',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'junk_heading_2', title: 'Services Offered',
        value: 'Services Offered',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PROFILE',
        key: 'extracted_fact_1_profile', title: 'Industries',
        value: 'Industries — Who We Serve',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'extracted_fact_6_product', title: '- Professional Services',
        value: '- Professional Services',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'extracted_fact_5_product', title: '- Retail Consumer Services',
        value: '- Retail & Consumer Services',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PRODUCT',
        key: 'extracted_fact_3_product', title: '- Banking Financial Services',
        value: '- Banking & Financial Services',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'PROFILE',
        key: 'official_website_domain', title: 'Official Website Domain',
        value: 'https://sentientdigital.in',
        origin: 'CLIENT_SUPPLIED', provenance: 'USER_CONFIRMED', confidence: 1,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'OTHER',
        key: 'pending_heading', title: 'Capabilities',
        value: 'Capabilities',
        origin: 'CLIENT_SUPPLIED', provenance: 'PENDING_CONFIRMATION', confidence: 0.7,
      },
      {
        tenantId, businessId, brandId, scopeType: 'BRAND', category: 'OTHER',
        key: 'extracted_case_note', title: 'Extracted Brochure Pricing Note',
        value: 'Retainers start at custom scope (pending confirmation).',
        origin: 'CLIENT_SUPPLIED', provenance: 'PENDING_CONFIRMATION', confidence: 0.7,
      },
    ],
  });
  await prisma.knowledgeDocument.createMany({
    data: [
      {
        tenantId, businessId, brandId, title: 'Services Deck.pdf', originalFilename: 'Services Deck.pdf',
        sourceType: 'FILE_UPLOAD', mimeType: 'application/pdf', extractionStatus: 'CONFIRMED', uploadedById: userId,
      },
      {
        tenantId, businessId, brandId, title: 'sentientdigital.in', originalFilename: 'sentientdigital.in',
        sourceType: 'REFERENCE_URL', mimeType: 'text/html', extractionStatus: 'EXTRACTED', uploadedById: userId,
      },
    ],
  });

  // Seed 1 prior completed research job:
  // 12 valid unique sources + 1 duplicate + 5 excluded (nutraceutical, own-site, LinkedIn, sdi.ai, DOI) = 18 raw findings!
  const priorJob = await prisma.researchJob.create({
    data: {
      tenantId, businessId, brandId, category: 'MARKET_INDUSTRY',
      question: 'Demand across SMBs, Startups, Enterprises in India, UAE, UK, USA, Australia',
      status: 'COMPLETED', permissionChecked: true,
      gaps: [
        'Validate segment-level pricing with discovery calls.',
        'Explicitly searched — no verified evidence found for cell: USA × Enterprises.',
      ],
      recommendations: ['Run targeted follow-up research for uncovered cells.'],
      completedAt: new Date(),
    },
  });
  await prisma.researchFinding.createMany({
    data: [
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'AI agents are transforming customer service operations for SMBs in the UAE',
        summary: 'UAE SMBs deploy agentic bots for lead qualification and customer support.',
        sourceUrl: 'https://www.khaleejtimes.com/business/ai-smb-uae',
        sourceTitle: 'How AI Agents Get Work Done in the UAE',
        publisher: 'khaleejtimes.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        // Duplicate
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'AI agents are transforming customer service operations for SMBs in the UAE',
        summary: 'Duplicate entry for reconciliation check.',
        sourceUrl: 'https://www.khaleejtimes.com/business/ai-smb-uae',
        sourceTitle: 'How AI Agents Get Work Done in the UAE',
        publisher: 'khaleejtimes.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'AI readiness assessments accelerate small business adoption in India',
        summary: 'Indian SMBs use maturity benchmarking before automating workflows.',
        sourceUrl: 'https://cio.economictimes.indiatimes.com/news/ai-india-smb',
        sourceTitle: 'AI Reaching India Small Businesses',
        publisher: 'cio.economictimes.indiatimes.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Can Aussie SMBs win at customer loyalty with CX automation',
        summary: 'Australian small businesses invest in customer experience bots.',
        sourceUrl: 'https://cxfocus.com.au/bots-budgets-aussie-smbs-cx/',
        sourceTitle: 'Bots, budgets, and CX — Aussie SMBs',
        publisher: 'cxfocus.com.au', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'UK financial services small businesses evaluate AI governance',
        summary: 'Bank of England report covers SMB adoption and advisory roadmaps in the UK.',
        sourceUrl: 'https://www.bankofengland.co.uk/report/2026/ai-uk-fs',
        sourceTitle: 'AI in UK financial services 2026',
        publisher: 'bankofengland.co.uk', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'US startups rapidly deploy autonomous agentic workflows',
        summary: 'Early-stage startups in the United States adopt custom AI application builds.',
        sourceUrl: 'https://techcrunch.com/2026/us-startups-ai-agents',
        sourceTitle: 'US Startups Embrace Agentic Workflows',
        publisher: 'techcrunch.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Australian enterprises demand AI consulting transformation roadmaps',
        summary: 'Large organizations in Australia prioritize AI advisory strategy.',
        sourceUrl: 'https://www.afr.com/technology/australian-enterprises-ai-roadmaps',
        sourceTitle: 'Australian Enterprises Invest in AI Strategy',
        publisher: 'afr.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'India startups integrate custom AI application platforms',
        summary: 'Startups in Bengaluru build custom AI tools with CRM integrations.',
        sourceUrl: 'https://inc42.com/buzz/india-startups-custom-ai-apps',
        sourceTitle: 'India Startups Build Custom AI Applications',
        publisher: 'inc42.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'UK enterprises conduct AI opportunity readiness audits',
        summary: 'Enterprise firms in the United Kingdom benchmark ROI before rollout.',
        sourceUrl: 'https://www.ft.com/content/uk-enterprises-ai-readiness',
        sourceTitle: 'UK Enterprises Benchmark AI Readiness',
        publisher: 'ft.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'UAE enterprises expand customer operations automation',
        summary: 'Enterprise contact centers in Dubai scale automated customer support.',
        sourceUrl: 'https://www.thenationalnews.com/business/uae-enterprises-cx-ai',
        sourceTitle: 'UAE Enterprises Scale AI Support',
        publisher: 'thenationalnews.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'UK small business customer communications explore AI',
        summary: 'Small businesses across Britain streamline support replies.',
        sourceUrl: 'https://itbrief.co.uk/story/uk-smb-ai-customer-comms',
        sourceTitle: 'UK SMB AI Customer Comms',
        publisher: 'itbrief.co.uk', confidence: 'MEDIUM', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        // Unmapped (segment SMBs, NO region!) — must NOT be forced into India/UAE/UK!
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Small businesses globally assess AI maturity for front-office work',
        summary: 'Global survey of SMB AI trends with no specific target country.',
        sourceUrl: 'https://www.salesforce.com/news/stories/smb-ai-trends/',
        sourceTitle: 'SMB AI Trends Survey',
        publisher: 'salesforce.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        // Unmapped (region India, NO segment!) — must NOT fabricate Startups or SMBs!
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Agentic AI transforms GCC customer experience in India',
        summary: 'India technology review on agentic customer support operations.',
        sourceUrl: 'https://gcc.economictimes.indiatimes.com/news/agentic-ai-india',
        sourceTitle: 'GCC 2026 Review: Agentic AI in India',
        publisher: 'gcc.economictimes.indiatimes.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      // 5 excluded sources
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Sentient Digital addresses nutraceutical e-commerce pain points',
        summary: 'Nutraceutical industry growth plan.',
        sourceUrl: 'https://sentientdigital.in/nutraceutical-ai-plan',
        sourceTitle: 'Nutraceutical Industry Growth',
        publisher: 'sentientdigital.in', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Sentient Digital Private Limited reduces operational costs',
        summary: 'Own company profile page.',
        sourceUrl: 'https://sentientdigital.in/reduce-costs',
        sourceTitle: 'Sentient Digital Private Limited',
        publisher: 'sentientdigital.in', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Sentient Digital Pvt. Ltd. LinkedIn profile',
        summary: 'Own LinkedIn company page.',
        sourceUrl: 'https://linkedin.com/company/sentient-digital-pvt-ltd',
        sourceTitle: 'Sentient Digital Pvt. Ltd.',
        publisher: 'linkedin.com', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Sentient Digital Inc. awarded undersea warfare acoustic contract',
        summary: 'CMMC Level 2 defense contractor.',
        sourceUrl: 'https://sdi.ai/undersea-warfare',
        sourceTitle: 'Sentient Digital Inc Defense News',
        publisher: 'sdi.ai', confidence: 'HIGH', isVerified: true, limitations: [], accessedAt: new Date(),
      },
      {
        tenantId, researchJobId: priorJob.id, brandId,
        claim: 'Acoustic wave scattering on a Limaçon boundary',
        summary: 'Journal paper on underwater acoustics.',
        sourceUrl: 'https://doi.org/10.1121/limacon-acoustics',
        sourceTitle: 'JASA Limaçon Acoustics',
        publisher: 'doi.org', confidence: 'MEDIUM', isVerified: true, limitations: [], accessedAt: new Date(),
      },
    ],
  });

  const conv = await prisma.conversation.create({
    data: { tenantId, businessId, brandId, title: 'Agency Kickoff Retest 2', createdById: userId },
  });

  const origOffline = process.env.LLM_OFFLINE_MODE;
  process.env.LLM_OFFLINE_MODE = 'true';
  try {
    const send = (message) =>
      handleAgencyConversationMessage({
        tenantId, conversationId: conv.id, userId, userRole: 'OWNER', messageText: message,
        correlationId: `corr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      });

    // Fix 4 direct check: Brain heuristic extraction strips headings and keeps industry verticals in PROFILE
    const ext = await extractProposedFactsFromText({
      text: 'Solutions Offered\nIndustries — Who We Serve\n- Banking & Financial Services\n- Custom AI Application Development for SMBs',
      brandName: 'Sentient Digital',
      tenantId, businessId, brandId,
    });
    assert.ok(!ext.facts.some((f) => /^(?:Solutions Offered|Industries)/i.test(f.value)), 'Heading must not be extracted as fact');
    const bfs = ext.facts.find((f) => /Banking & Financial Services/i.test(f.value));
    if (bfs) assert.equal(bfs.category, 'PROFILE', 'Industry vertical must not be tagged PRODUCT');

    // Q1: Documents question -> exact domain sentientdigital.in (NO hyphen!) from Turn 1
    const t1 = await send('Have you checked our documents?');
    assert.equal(t1.workflow, null);
    assert.match(t1.assistantMessage.content, /sentientdigital\.in/i);
    assert.ok(!/sentient-digital\.in/i.test(t1.assistantMessage.content), 'Q1 must NEVER invent hyphenated domain');
    assert.match(t1.assistantMessage.content, /Services Deck\.pdf/i);
    assert.match(t1.assistantMessage.content, /1 confirmed/i);
    assert.match(t1.assistantMessage.content, /1 extracted/i);
    assert.ok(!/Solutions Offered|Services Offered|Capabilities/i.test(t1.assistantMessage.content), 'Q1 must drop heading junk');

    // Q2: Services profile -> strictly separates Services from Industries, drops Solutions Offered / Services Offered / Capabilities headings
    const t2 = await send('What are our services and solutions?');
    assert.equal(t2.workflow, null);
    assert.match(t2.assistantMessage.content, /sentientdigital\.in/i);
    assert.ok(!/sentient-digital\.in/i.test(t2.assistantMessage.content), 'Q2 must NEVER invent hyphenated domain');
    const [svcBlock, indBlock] = t2.assistantMessage.content.split('**Industries / Solutions Served:**');
    assert.match(svcBlock, /AI Agents & Agentic Workflows/i);
    assert.match(svcBlock, /AI Advisory/i);
    assert.ok(!/Solutions Offered|Services Offered|Capabilities|Professional Services|Retail|Banking|Who We Serve/i.test(svcBlock), 'Q2 Services section must exclude headings and industry verticals');
    assert.ok(indBlock, 'Q2 must render separate Industries / Solutions Served section');
    assert.match(indBlock, /Retail & Consumer Services/i);
    assert.match(indBlock, /Banking & Financial Services/i);
    assert.match(indBlock, /Professional Services/i);
    assert.ok(!/-\s*-\s*(?:Retail|Banking|Professional)/i.test(indBlock), 'Q2 must strip leading bullet characters');
    assert.match(t2.assistantMessage.content, /EXTRACTED/i);

    // Q3: Target statement -> PROFILE_UPDATE, no research job (PASS guard)
    const jobsBeforeT3 = await prisma.researchJob.count({ where: { tenantId, brandId } });
    const t3 = await send('Our target customers are SMBs, startups, and enterprises across India, UAE, UK, USA, and Australia.');
    assert.equal(t3.workflow, null);
    assert.equal(t3.assistantMessage.intent, 'PROFILE_UPDATE');
    assert.equal(await prisma.researchJob.count({ where: { tenantId, brandId } }), jobsBeforeT3);
    const updatedBrand = await prisma.brand.findUnique({ where: { id: brandId } });
    assert.ok(updatedBrand.targetAudience.includes('SMBs') && updatedBrand.targetAudience.includes('Startups') && updatedBrand.targetAudience.includes('Enterprises'));

    // Q4: Typo research request -> single RESEARCH job completes with 5x3 matrix and sentientdigital.in
    const t4 = await send('Resear on nature services SMB demanding');
    assert.ok(t4.workflow && t4.workflow.intent === 'RESEARCH');
    let finalWfState = null;
    for (let i = 0; i < 60; i++) {
      finalWfState = await prisma.workflow.findUnique({ where: { id: t4.workflow.id }, select: { status: true } });
      if (finalWfState && ['COMPLETED', 'WAITING_FOR_APPROVAL', 'WAITING_FOR_USER', 'FAILED', 'CANCELLED'].includes(finalWfState.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(finalWfState?.status, 'COMPLETED');
    const convMsgs = await prisma.conversationMessage.findMany({
      where: { conversationId: conv.id, role: 'AGENCY_MANAGER' },
      orderBy: { createdAt: 'desc' },
    });
    const wfCardMsg = convMsgs.find((m) => m.structuredPayload?.type === 'RECOMMENDATION_CARD' && m.structuredPayload?.workflowId === t4.workflow.id);
    assert.ok(wfCardMsg);
    assert.match(wfCardMsg.content, /sentientdigital\.in/i);
    assert.ok(!/sentient-digital\.in/i.test(wfCardMsg.content), 'Q4 must NEVER invent hyphenated domain');
    assert.match(wfCardMsg.content, /Coverage Matrix \(Region × Segment\):/i);
    for (const regName of ['India', 'UAE', 'UK', 'USA', 'Australia']) {
      assert.ok(wfCardMsg.content.includes(`| ${regName} |`), `Q4 matrix missing region ${regName}`);
    }
    assert.match(wfCardMsg.content, /Source Count Reconciliation:/i);

    // Q5: Sufficiency check -> truthful No, reflects Australia & Startups/Enterprises mapped accurately, names Budget gate (PASS guard)
    const jobsBeforeT5 = await prisma.researchJob.count({ where: { tenantId, brandId } });
    const t5 = await send('Are you satisfied, do you have enough data to move forward?');
    assert.equal(t5.workflow, null);
    assert.equal(await prisma.researchJob.count({ where: { tenantId, brandId } }), jobsBeforeT5);
    assert.match(t5.assistantMessage.content, /No — not yet sufficient/i);
    assert.match(t5.assistantMessage.content, /Budget/i);
    assert.match(t5.assistantMessage.content, /No evidence found \(searched\)/i, 'Explicitly searched zero-hit cell must show No evidence found (searched)');
    assert.ok(!/sentient-digital\.in/i.test(t5.assistantMessage.content));
    assert.ok(!/sdi\.ai|nutraceutical/i.test(t5.assistantMessage.content));

    // Q6: Summary -> STRICT reconciliation invariants + accurate Australia/Startups mapping + multi-service mapping!
    const jobsBeforeT6 = await prisma.researchJob.count({ where: { tenantId, brandId } });
    const t6 = await send('Summarize all research outcomes');
    assert.equal(t6.workflow, null);
    assert.equal(await prisma.researchJob.count({ where: { tenantId, brandId } }), jobsBeforeT6);
    const recQ6 = t6.assistantMessage.structuredPayload?.reconciliation;
    const covQ6 = t6.assistantMessage.structuredPayload?.coverage;
    assert.ok(recQ6 && covQ6);
    assert.equal(recQ6.rawTotal, recQ6.total + recQ6.duplicateCount + recQ6.excludedCount, 'rawTotal === total + duplicateCount + excludedCount');
    assert.equal(recQ6.total, recQ6.listed + recQ6.hidden, 'total === listed + hidden');
    assert.equal(recQ6.total, recQ6.mappedTotal + recQ6.unmappedTotal, 'total === mappedTotal + unmappedTotal');
    assert.equal(recQ6.matrixSum, recQ6.mappedTotal, 'matrixSum === mappedTotal');
    assert.equal(recQ6.excludedCount, 5, '5 excluded wrong-company/own-profile/vertical-drift sources');
    assert.equal(recQ6.duplicateCount, 1, '1 duplicate source removed');
    assert.ok(covQ6.coveredCells.length >= 9, `Expected >= 9 covered cells from accurate mapping, got ${covQ6.coveredCells.length}`);
    assert.match(t6.assistantMessage.content, /Source Count Reconciliation:/i);
    assert.match(t6.assistantMessage.content, /\(10 listed, \d+ hidden\)/i);
    // Australian source MUST map to Australia (never India, UAE, UK!)
    const ausLine = t6.assistantMessage.content.split('\n').find((l) => /cxfocus\.com\.au/i.test(l));
    assert.ok(ausLine, 'Q6 must list cxfocus.com.au');
    const ausMapLine = t6.assistantMessage.content.slice(t6.assistantMessage.content.indexOf('cxfocus.com.au')).split('\n').slice(0, 2).join(' ');
    assert.match(ausMapLine, /Australia/i, 'cxfocus.com.au MUST map to Australia');
    assert.ok(!/India, UAE, UK/i.test(ausMapLine), 'cxfocus.com.au must NEVER be mis-mapped to India, UAE, UK');
    // Unspecified-region & unspecified-segment sources must NOT fabricate India/UAE/UK or Startups!
    assert.ok(!/×\s*India,\s*UAE,\s*UK\b/i.test(t6.assistantMessage.content), 'No fabricated India, UAE, UK fallback allowed in mapping');
    assert.ok(!/×\s*SMBs,\s*Startups\b/i.test(t6.assistantMessage.content), 'No fabricated SMBs, Startups fallback allowed in mapping');
    // Multi-service mapping across confirmed services (not single service for all!)
    const matchedSvcSet = new Set(
      (t6.assistantMessage.content.match(/(?:\*\*Mapping:\*\*|\|)\s+([^×|\n]+?)\s+×\s+(?:SMBs|Startups|Enterprises|Unspecified segment)/g) || [])
        .map((m) => m.replace(/^(?:\*\*Mapping:\*\*|\|)\s+/, '').split(' × ')[0].trim())
    );
    assert.ok(matchedSvcSet.size >= 3, `Expected >= 3 distinct confirmed services mapped across findings, got: ${JSON.stringify([...matchedSvcSet])}`);
    assert.ok(!/sentient-digital\.in/i.test(t6.assistantMessage.content));
    const findingsBodyQ6 = (t6.assistantMessage.content.split('**Material Gaps & Assumptions:**')[0] || '').split('**Key Findings & Claim-Level Citations')[1] || '';
    assert.ok(findingsBodyQ6.length > 0, 'Q6 must include Key Findings section');
    assert.ok(!/nutraceutical|sentientdigital\.in\/|linkedin\.com\/company\/sentient-digital|sdi\.ai|undersea warfare|limacon|lima[cç]on/i.test(findingsBodyQ6), 'Excluded sources must never appear in Q6 findings/citations');
    assert.match(t6.assistantMessage.content, /Excluded separately: 5 \(/i);

    // Q7: Correction -> syncs Business.websiteUrl and permanently locks sdi.ai & Sentient Digital Inc (PASS guard)
    const jobsBeforeT7 = await prisma.researchJob.count({ where: { tenantId, brandId } });
    const t7 = await send('Correction: not Sentient Digital Inc, correct website is https://sentientdigital.in');
    assert.equal(t7.workflow, null);
    assert.equal(await prisma.researchJob.count({ where: { tenantId, brandId } }), jobsBeforeT7);
    assert.match(t7.assistantMessage.content, /Disambiguation Locked/i);
    assert.match(t7.assistantMessage.content, /sdi\.ai/i);
    const bizAfterT7 = await prisma.business.findUnique({ where: { id: businessId }, select: { websiteUrl: true } });
    assert.equal(bizAfterT7.websiteUrl, 'https://sentientdigital.in');

    // Q8: Repeat target + site -> deduped, Already Recorded (PASS guard)
    const jobsBeforeT8 = await prisma.researchJob.count({ where: { tenantId, brandId } });
    const t8 = await send('Target SMB, startup, enterprise; official site sentientdigital.in');
    assert.equal(t8.workflow, null);
    assert.equal(await prisma.researchJob.count({ where: { tenantId, brandId } }), jobsBeforeT8);
    assert.match(t8.assistantMessage.content, /Already Recorded/i);

    // Q9: Cumulative regional synthesis -> distinct from Q6, reconciles identically, zero sentient-digital.in / wrong-entity in findings
    const t9 = await send('So what are research findings');
    assert.equal(t9.workflow, null);
    assert.match(t9.assistantMessage.content, /Cumulative synthesis across/i);
    assert.notEqual(t9.assistantMessage.content, t6.assistantMessage.content);
    const recQ9 = t9.assistantMessage.structuredPayload?.reconciliation;
    assert.equal(recQ9.rawTotal, recQ9.total + recQ9.duplicateCount + recQ9.excludedCount);
    assert.equal(recQ9.total, recQ9.listed + recQ9.hidden);
    assert.equal(recQ9.matrixSum, recQ9.mappedTotal);
    assert.ok(!/sentient-digital\.in/i.test(t9.assistantMessage.content));
    const findingsBodyQ9 = (t9.assistantMessage.content.split('**Material Gaps & Assumptions:**')[0] || '').split('**Key Findings & Claim-Level Citations')[1] || '';
    assert.ok(!/nutraceutical|sentientdigital\.in\/|linkedin\.com\/company\/sentient-digital|sdi\.ai|undersea warfare|limacon|lima[cç]on/i.test(findingsBodyQ9), 'Excluded sources must never appear in Q9 findings/citations');

    // Direct helper verification: non-hyphen officialDomain via business.websiteUrl, Aussie host detection, and zero contradictions
    const bizLock = extractBrandEntityLock({
      brand: { name: 'Sentient Digital' },
      business: { websiteUrl: 'https://sentientdigital.in', industry: 'AI Automation' },
      confirmedFacts: [
        { category: 'PRODUCT', key: 'h1', title: 'Solutions Offered', value: 'Solutions Offered' },
        { category: 'PROFILE', key: 's1', title: 'AI Agents & Agentic Workflows', value: 'Autonomous agents.' },
        { category: 'PRODUCT', key: 's2', title: 'AI Advisory', value: 'Strategy & consulting roadmaps.' },
      ],
    });
    assert.equal(bizLock.officialDomain, 'sentientdigital.in');
    assert.ok(!bizLock.services.some((s) => /Solutions Offered/i.test(s)));
    assert.equal(verifySourceEntityMatch({ url: 'https://sentient-digital.in/about', title: 'About' }, bizLock).ok, false);
    const ausMap = mapFindingToServiceSegmentRegion(
      { sourceUrl: 'https://cxfocus.com.au/cx', sourceTitle: 'Can Aussie SMBs win at CX?', claim: 'AI CX for SMBs', summary: '' },
      { ...bizLock, regions: ['India', 'UAE', 'UK', 'USA', 'Australia'], segments: ['SMBs', 'Startups', 'Enterprises'] }
    );
    assert.equal(ausMap.primaryRegion, 'Australia');
    assert.equal(ausMap.primarySegment, 'SMBs');
    const emptyCov = buildCoverageMatrix({
      entityLock: { regions: ['India', 'UAE', 'UK', 'USA', 'Australia'], segments: ['SMBs', 'Startups', 'Enterprises'] },
      findings: [],
      noEvidenceCells: [{ region: 'USA', segment: 'Enterprises' }],
    });
    assert.equal(emptyCov.totalCells, 15);
    assert.equal(emptyCov.matrixSum, 0);
    assert.match(emptyCov.markdownTable, /No evidence found \(searched\)/i);
  } finally {
    if (origOffline === undefined) delete process.env.LLM_OFFLINE_MODE;
    else process.env.LLM_OFFLINE_MODE = origOffline;
  }
});
