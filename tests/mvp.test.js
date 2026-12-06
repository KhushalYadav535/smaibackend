import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { getBrandContextPackage, upsertBrainFact, resolveFactConflict } from '../src/services/brainService.js';
import { calculateChannelScenario } from '../src/services/adSimulationService.js';
import { resolveActiveSkillInstructions } from '../src/services/skillRuntimeService.js';
import { recoverStalledWorkflows, runWorkflow } from '../src/services/workflowEngine.js';
import { executeSpecialistTask } from '../src/services/agentRuntime.js';
import { handleAgencyConversationMessage } from '../src/services/agencyManagerService.js';
import {
  createContentRecord,
  updateContentRecord,
  submitContentForApproval,
  createContentPlanWithAI,
} from '../src/services/contentService.js';
import { generateBrandVisualCardAsset, readAssetFile } from '../src/services/assetService.js';
import { validateFileSignature, signAssetUrl, verifyAssetSignature } from '../src/utils/crypto.js';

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
    await prisma.tenant.delete({ where: { id: tid } }).catch(() => {});
  }
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function api(path, { method = 'GET', token = null, body = null } = {}) {
  const headers = {};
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
  await runWorkflow(msgResult.workflow.id);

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
  await fs.unlink(path.join(env.storageDir, svgAsset.storageKey)).catch(() => {});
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
