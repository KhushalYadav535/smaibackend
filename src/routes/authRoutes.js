import crypto from 'crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, invalidateAuthCache, requireRole, signAuthToken } from '../middleware/auth.js';
import { getAccessibleBrandIds } from '../middleware/scope.js';
import { recordAudit } from '../services/auditService.js';
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '../utils/errors.js';

const router = Router();

const DEFAULT_ROLE_TEMPLATES = [
  {
    code: 'OWNER',
    name: 'Workspace Owner',
    description: 'Full control across billing, team roles, brands, approvals, and skill activations.',
    permissions: [
      { resource: 'workspace', action: 'manage' },
      { resource: 'brands', action: 'write' },
      { resource: 'approvals', action: 'decide' },
      { resource: 'skills', action: 'activate' },
    ],
  },
  {
    code: 'ADMIN',
    name: 'Agency Admin',
    description: 'Manage businesses, brands, users, strategies, campaigns, and learning workflows.',
    permissions: [
      { resource: 'workspace', action: 'manage' },
      { resource: 'brands', action: 'write' },
      { resource: 'approvals', action: 'decide' },
      { resource: 'skills', action: 'activate' },
    ],
  },
  {
    code: 'OPERATOR',
    name: 'Marketing Operator',
    description: 'Create and edit Brain facts, strategies, campaigns, content, and run AI workflows.',
    permissions: [
      { resource: 'brands', action: 'write' },
      { resource: 'content', action: 'write' },
      { resource: 'simulations', action: 'run' },
    ],
  },
  {
    code: 'APPROVER',
    name: 'Brand Approver',
    description: 'Review, approve, or request changes on strategies, campaigns, and content deliverables.',
    permissions: [{ resource: 'approvals', action: 'decide' }],
  },
  {
    code: 'VIEWER',
    name: 'Read-Only Viewer',
    description: 'View approved deliverables, performance reports, and agency activity logs.',
    permissions: [{ resource: 'workspace', action: 'read' }],
  },
];

async function ensureTenantRoles(tx, tenantId) {
  await tx.role.createMany({
    data: DEFAULT_ROLE_TEMPLATES.map((tpl) => ({
      tenantId,
      code: tpl.code,
      name: tpl.name,
      description: tpl.description,
      isSystem: true,
    })),
    skipDuplicates: true,
  });

  const roles = await tx.role.findMany({
    where: { tenantId },
    select: { id: true, code: true },
  });
  const roleByCode = new Map(roles.map((r) => [r.code, r.id]));

  const permRows = [];
  for (const tpl of DEFAULT_ROLE_TEMPLATES) {
    const roleId = roleByCode.get(tpl.code);
    if (!roleId) continue;
    for (const p of tpl.permissions) {
      permRows.push({
        tenantId,
        roleId,
        resource: p.resource,
        action: p.action,
        allowed: true,
      });
    }
  }
  if (permRows.length > 0) {
    await tx.permission.createMany({
      data: permRows,
      skipDuplicates: true,
    });
  }
}

const RegisterSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  password: z.string().min(8).max(128),
  tenantName: z.string().min(2).max(120),
  businessName: z.string().min(2).max(120).optional(),
  brandName: z.string().min(2).max(120).optional(),
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post('/auth/register', async (req, res) => {
  const input = RegisterSchema.parse(req.body);
  const email = input.email.toLowerCase().trim();

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw new ConflictError('An account with this email already exists.');
  }

  const passwordHash = await bcrypt.hash(input.password, 10);
  const slugBase = input.tenantName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'workspace';
  const slug = `${slugBase}-${Date.now().toString(36)}`;

  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const businessId = crypto.randomUUID();
  const brandId = crypto.randomUUID();
  const convId = crypto.randomUUID();

  const roleRows = DEFAULT_ROLE_TEMPLATES.map((tpl) => ({
    id: crypto.randomUUID(),
    tenantId,
    code: tpl.code,
    name: tpl.name,
    description: tpl.description,
    isSystem: true,
  }));
  const roleIdByCode = new Map(roleRows.map((r) => [r.code, r.id]));
  const permRows = DEFAULT_ROLE_TEMPLATES.flatMap((tpl) => {
    const roleId = roleIdByCode.get(tpl.code);
    return tpl.permissions.map((p) => ({
      tenantId,
      roleId,
      resource: p.resource,
      action: p.action,
      allowed: true,
    }));
  });

  const cleanTenantName = input.tenantName.trim();
  const cleanBusinessName = input.businessName?.trim() || `${cleanTenantName} Operations`;
  const cleanBrandName = input.brandName?.trim() || `${cleanTenantName} Flagship Brand`;

  const [tenant, user, business, brand] = await prisma.$transaction([
    prisma.tenant.create({
      data: { id: tenantId, name: cleanTenantName, slug },
    }),
    prisma.user.create({
      data: { id: userId, name: input.name.trim(), email, passwordHash },
    }),
    prisma.business.create({
      data: {
        id: businessId,
        tenantId,
        name: cleanBusinessName,
        objectives: ['Build brand presence and generate qualified demand'],
      },
    }),
    prisma.brand.create({
      data: {
        id: brandId,
        tenantId,
        businessId,
        name: cleanBrandName,
        preferredChannels: ['LINKEDIN', 'INSTAGRAM'],
      },
    }),
    prisma.tenantMembership.create({
      data: { tenantId, userId, role: 'OWNER' },
    }),
    prisma.role.createMany({ data: roleRows, skipDuplicates: true }),
    prisma.permission.createMany({ data: permRows, skipDuplicates: true }),
    prisma.researchPermission.create({
      data: { tenantId, businessId, brandId },
    }),
    prisma.conversation.create({
      data: {
        id: convId,
        tenantId,
        businessId,
        brandId,
        title: 'Agency Kickoff',
        createdById: userId,
      },
    }),
    prisma.conversationMessage.create({
      data: {
        tenantId,
        conversationId: convId,
        role: 'AGENCY_MANAGER',
        content: `Welcome to **${cleanTenantName}**! I'm your Agency Manager for **${cleanBrandName}**. Tell me about your products, audience, or marketing goals to get started.`,
        intent: 'GENERAL_QUESTION',
        riskClass: 'INFORMATIONAL',
      },
    }),
  ]);
  const created = { tenant, user, business, brand };

  const token = signAuthToken({ userId: created.user.id, tenantId: created.tenant.id });

  await recordAudit({
    tenantId: created.tenant.id,
    businessId: created.business.id,
    brandId: created.brand.id,
    actorId: created.user.id,
    action: 'TENANT_REGISTERED',
    objectType: 'TENANT',
    objectId: created.tenant.id,
    correlationId: req.correlationId,
  });

  res.status(201).json({
    token,
    user: { id: created.user.id, name: created.user.name, email: created.user.email, role: 'OWNER' },
    tenant: created.tenant,
    defaultBusinessId: created.business.id,
    defaultBrandId: created.brand.id,
  });
});

async function loadWorkspacePayload(tenantId, knownTenant = null, userId = null, userRole = null) {
  const accessibleBrandIds = userId
    ? await getAccessibleBrandIds({ tenantId, userId, userRole })
    : null;
  const accessibleSet = Array.isArray(accessibleBrandIds) ? new Set(accessibleBrandIds) : null;

  const [tenantRow, rawBusinesses, pendingApprovalsList, rawNotifications] = await Promise.all([
    knownTenant ? Promise.resolve(knownTenant) : prisma.tenant.findUnique({ where: { id: tenantId } }),
    prisma.business.findMany({
      where: { tenantId },
      include: {
        brands: {
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.approval.findMany({
      where: { tenantId, status: 'PENDING' },
      select: { id: true, brandId: true },
    }),
    prisma.notification.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, brandId: true, type: true, title: true, isRead: true, metadata: true },
      take: 500,
    }),
  ]);

  // Z124 / Z117: Restrict visible businesses/brands strictly to assigned brands when member has brand assignments
  const businesses = accessibleSet
    ? rawBusinesses
        .map((biz) => ({
          ...biz,
          brands: (biz.brands || []).filter((br) => accessibleSet.has(br.id)),
        }))
        .filter((biz) => biz.brands.length > 0)
    : rawBusinesses;

  const validBrandIds = new Set(businesses.flatMap((b) => b.brands.map((br) => br.id)));
  const pendingApprovalIds = new Set(pendingApprovalsList.map((a) => a.id));

  const deleteIds = [];
  const seenKeys = new Set();
  const unreadNotificationsByBrand = {};
  let unreadNotifications = 0;

  for (const n of rawNotifications) {
    if (n.brandId && !validBrandIds.has(n.brandId)) {
      deleteIds.push(n.id);
      continue;
    }
    const approvalId = n.metadata && typeof n.metadata === 'object' ? n.metadata.approvalId : null;
    const isApprovalPrompt =
      n.type === 'APPROVAL_REQUIRED' ||
      String(n.title || '').startsWith('Approval needed:');
    if (isApprovalPrompt && (!approvalId || !pendingApprovalIds.has(approvalId))) {
      deleteIds.push(n.id);
      continue;
    }
    const wfId = n.metadata && typeof n.metadata === 'object' ? n.metadata.workflowId : null;
    const normTitle = String(n.title || '')
      .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
      .replace(/\bundefined\b/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .toLowerCase();
    const dedupeKey =
      isApprovalPrompt && approvalId
        ? `app::${approvalId}`
        : wfId
        ? `wf::${n.type}::${wfId}`
        : `${n.type}::${n.brandId || ''}::${normTitle}`;
    if (seenKeys.has(dedupeKey)) {
      deleteIds.push(n.id);
      continue;
    }
    seenKeys.add(dedupeKey);
    if (!n.isRead) {
      unreadNotifications += 1;
      if (n.brandId) {
        unreadNotificationsByBrand[n.brandId] = (unreadNotificationsByBrand[n.brandId] || 0) + 1;
      }
    }
  }

  if (deleteIds.length > 0) {
    await prisma.notification
      .deleteMany({ where: { id: { in: deleteIds }, tenantId } })
      .catch(() => {});
  }

  const pendingApprovalsByBrand = {};
  let pendingApprovals = 0;
  for (const a of pendingApprovalsList) {
    if (!a.brandId || !validBrandIds.has(a.brandId)) continue;
    pendingApprovalsByBrand[a.brandId] = (pendingApprovalsByBrand[a.brandId] || 0) + 1;
    pendingApprovals += 1;
  }

  return {
    tenant: tenantRow,
    businesses,
    counts: {
      unreadNotifications,
      unreadNotificationsByBrand,
      pendingApprovals,
      pendingApprovalsByBrand,
    },
  };
}

router.post('/auth/login', async (req, res) => {
  const input = LoginSchema.parse(req.body);
  const email = input.email.toLowerCase().trim();

  const user = await prisma.user.findUnique({
    where: { email },
    include: {
      memberships: {
        include: { tenant: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
    throw new UnauthorizedError('Invalid email or password.');
  }
  if (!user.isActive || user.memberships.length === 0) {
    throw new UnauthorizedError('Account is inactive or has no workspace membership.');
  }

  const membership = user.memberships[0];
  const token = signAuthToken({ userId: user.id, tenantId: membership.tenantId });
  const workspace = await loadWorkspacePayload(membership.tenantId, membership.tenant, user.id, membership.role);

  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, role: membership.role },
    tenant: workspace.tenant,
    businesses: workspace.businesses,
    counts: workspace.counts,
  });
});

router.get('/me', authenticate, async (req, res) => {
  const workspace = await loadWorkspacePayload(req.auth.tenantId, null, req.auth.userId, req.auth.role);

  res.json({
    user: {
      id: req.auth.userId,
      email: req.auth.email,
      name: req.auth.name,
      role: req.auth.role,
    },
    tenant: workspace.tenant,
    businesses: workspace.businesses,
    counts: workspace.counts,
  });
});

router.patch('/tenant/preferences', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const body = z
    .object({
      communicationCadence: z.enum(['CONSERVATIVE', 'BALANCED', 'PROACTIVE']).optional(),
      retentionDays: z.number().int().min(30).max(3650).optional(),
      clientFileRetentionDays: z.number().int().min(7).max(3650).optional(),
      approvalReminderHours: z.number().int().min(1).max(168).optional(),
      weeklySummaryEnabled: z.boolean().optional(),
      monthlyPlanEnabled: z.boolean().optional(),
      metricsReminderDays: z.number().int().min(1).max(90).optional(),
      quietHoursStart: z.number().int().min(0).max(23).nullable().optional(),
      quietHoursEnd: z.number().int().min(0).max(23).nullable().optional(),
      schedulerTimezone: z.string().min(1).max(80).optional(),
    })
    .parse(req.body);

  const updated = await prisma.tenant.update({
    where: { id: req.auth.tenantId },
    data: {
      ...(body.communicationCadence ? { communicationCadence: body.communicationCadence } : {}),
      ...(body.retentionDays !== undefined ? { retentionDays: body.retentionDays } : {}),
      ...(body.clientFileRetentionDays !== undefined ? { clientFileRetentionDays: body.clientFileRetentionDays } : {}),
      ...(body.approvalReminderHours !== undefined ? { approvalReminderHours: body.approvalReminderHours } : {}),
      ...(body.weeklySummaryEnabled !== undefined ? { weeklySummaryEnabled: body.weeklySummaryEnabled } : {}),
      ...(body.monthlyPlanEnabled !== undefined ? { monthlyPlanEnabled: body.monthlyPlanEnabled } : {}),
      ...(body.metricsReminderDays !== undefined ? { metricsReminderDays: body.metricsReminderDays } : {}),
      ...(body.quietHoursStart !== undefined ? { quietHoursStart: body.quietHoursStart } : {}),
      ...(body.quietHoursEnd !== undefined ? { quietHoursEnd: body.quietHoursEnd } : {}),
      ...(body.schedulerTimezone !== undefined ? { schedulerTimezone: body.schedulerTimezone } : {}),
    },
  });

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    action: 'TENANT_PREFERENCES_UPDATED',
    objectType: 'TENANT',
    objectId: updated.id,
    details: body,
    correlationId: req.correlationId,
  });

  res.json({ tenant: updated });
});

router.get('/tenant/retention', authenticate, async (req, res) => {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId } });
  const convCutoff = new Date(Date.now() - (tenant?.retentionDays || 365) * 86400000);
  const fileCutoff = new Date(Date.now() - (tenant?.clientFileRetentionDays || 365) * 86400000);
  const [expiredArchivedCount, expiredDocCount, expiredAssetCount] = await Promise.all([
    prisma.conversation.count({
      where: { tenantId: req.auth.tenantId, status: 'ARCHIVED', updatedAt: { lt: convCutoff } },
    }),
    prisma.knowledgeDocument.count({
      where: { tenantId: req.auth.tenantId, erasedAt: null, updatedAt: { lt: fileCutoff } },
    }),
    prisma.creativeAsset.count({
      where: { tenantId: req.auth.tenantId, erasedAt: null, source: 'USER_UPLOAD', createdAt: { lt: fileCutoff } },
    }),
  ]);
  res.json({
    communicationCadence: tenant?.communicationCadence || 'BALANCED',
    retentionDays: tenant?.retentionDays || 365,
    clientFileRetentionDays: tenant?.clientFileRetentionDays || 365,
    approvalReminderHours: tenant?.approvalReminderHours ?? 24,
    weeklySummaryEnabled: tenant?.weeklySummaryEnabled ?? true,
    monthlyPlanEnabled: tenant?.monthlyPlanEnabled ?? true,
    metricsReminderDays: tenant?.metricsReminderDays ?? 14,
    quietHoursStart: tenant?.quietHoursStart ?? null,
    quietHoursEnd: tenant?.quietHoursEnd ?? null,
    schedulerTimezone: tenant?.schedulerTimezone || 'UTC',
    expiredArchivedConversations: expiredArchivedCount,
    expiredClientDocuments: expiredDocCount,
    expiredClientAssets: expiredAssetCount,
  });
});

router.post('/tenant/retention/purge', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const fsMod = await import('fs/promises');
  const pathMod = await import('path');
  const { env } = await import('../config/env.js');

  const tenant = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId } });
  const convCutoff = new Date(Date.now() - (tenant?.retentionDays || 365) * 86400000);
  const fileCutoff = new Date(Date.now() - (tenant?.clientFileRetentionDays || 365) * 86400000);

  const deleted = await prisma.conversation.deleteMany({
    where: { tenantId: req.auth.tenantId, status: 'ARCHIVED', updatedAt: { lt: convCutoff } },
  });

  // FR-ST-10: True physical erasure of expired client files + uploaded docs beyond soft archive
  const expiredDocs = await prisma.knowledgeDocument.findMany({
    where: {
      tenantId: req.auth.tenantId,
      erasedAt: null,
      OR: [{ retentionExpiresAt: { lt: new Date() } }, { updatedAt: { lt: fileCutoff } }],
    },
    select: { id: true, storageKey: true },
  });
  for (const doc of expiredDocs) {
    if (doc.storageKey) {
      await fsMod.unlink(pathMod.join(env.storageDir, doc.storageKey)).catch(() => {});
    }
  }
  if (expiredDocs.length > 0) {
    await prisma.knowledgeDocument.updateMany({
      where: { id: { in: expiredDocs.map((d) => d.id) }, tenantId: req.auth.tenantId },
      data: { erasedAt: new Date(), extractedText: null, proposedFacts: [], storageKey: null },
    });
  }

  const expiredAssets = await prisma.creativeAsset.findMany({
    where: {
      tenantId: req.auth.tenantId,
      erasedAt: null,
      source: 'USER_UPLOAD',
      createdAt: { lt: fileCutoff },
    },
    select: { id: true, storageKey: true },
  });
  for (const asset of expiredAssets) {
    if (asset.storageKey) {
      await fsMod.unlink(pathMod.join(env.storageDir, asset.storageKey)).catch(() => {});
    }
  }
  if (expiredAssets.length > 0) {
    await prisma.creativeAsset.updateMany({
      where: { id: { in: expiredAssets.map((a) => a.id) }, tenantId: req.auth.tenantId },
      data: { erasedAt: new Date() },
    });
  }

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    action: 'RETENTION_PURGE_EXECUTED',
    objectType: 'TENANT',
    objectId: req.auth.tenantId,
    details: {
      purgedArchivedConversations: deleted.count,
      erasedDocuments: expiredDocs.length,
      erasedAssets: expiredAssets.length,
      retentionDays: tenant?.retentionDays || 365,
      clientFileRetentionDays: tenant?.clientFileRetentionDays || 365,
    },
    correlationId: req.correlationId,
  });
  res.json({
    purgedArchivedConversations: deleted.count,
    erasedDocuments: expiredDocs.length,
    erasedAssets: expiredAssets.length,
  });
});

// Explicit permanent client-file & brand-data erasure endpoint (FR-ST-10)
router.delete('/tenant/retention/erase-brand/:brandId', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const fsMod = await import('fs/promises');
  const pathMod = await import('path');
  const { env } = await import('../config/env.js');

  const brand = await prisma.brand.findFirst({
    where: { id: req.params.brandId, tenantId: req.auth.tenantId },
  });
  if (!brand) throw new NotFoundError('Brand not found.');

  const [docs, assets] = await Promise.all([
    prisma.knowledgeDocument.findMany({ where: { tenantId: req.auth.tenantId, brandId: brand.id }, select: { id: true, storageKey: true } }),
    prisma.creativeAsset.findMany({ where: { tenantId: req.auth.tenantId, brandId: brand.id }, include: { variants: true } }),
  ]);

  // Z118: Unlink disk files concurrently and run DB erasure in an interactive tx with generous timeout
  const unlinkTasks = [];
  for (const d of docs) {
    if (d.storageKey) unlinkTasks.push(fsMod.unlink(pathMod.join(env.storageDir, d.storageKey)).catch(() => {}));
  }
  for (const a of assets) {
    if (a.storageKey) unlinkTasks.push(fsMod.unlink(pathMod.join(env.storageDir, a.storageKey)).catch(() => {}));
    for (const v of a.variants || []) {
      if (v.storageKey) unlinkTasks.push(fsMod.unlink(pathMod.join(env.storageDir, v.storageKey)).catch(() => {}));
    }
  }
  await Promise.all([
    Promise.allSettled(unlinkTasks),
    prisma.$transaction(
      async (tx) => {
        await tx.knowledgeDocument.deleteMany({ where: { tenantId: req.auth.tenantId, brandId: brand.id } });
        await tx.creativeAsset.deleteMany({ where: { tenantId: req.auth.tenantId, brandId: brand.id } });
        await tx.brainFact.deleteMany({ where: { tenantId: req.auth.tenantId, brandId: brand.id } });
      },
      { maxWait: 10000, timeout: 30000 }
    ),
  ]);

  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'CLIENT_DATA_ERASED',
    objectType: 'BRAND',
    objectId: brand.id,
    details: { deletedDocuments: docs.length, deletedAssets: assets.length },
    correlationId: req.correlationId,
  });

  res.json({ erased: true, deletedDocuments: docs.length, deletedAssets: assets.length });
});

// Explicit OWNER-only workspace/tenant deletion endpoint (Z145 leftover test-tenant cleanup)
router.delete('/tenant', authenticate, requireRole('OWNER'), async (req, res) => {
  const fsMod = await import('fs/promises');
  const pathMod = await import('path');
  const { env } = await import('../config/env.js');

  const tenant = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId } });
  if (!tenant) throw new NotFoundError('Workspace not found.');
  if (tenant.slug === 'acme-growth-group') {
    throw new ValidationError('The seeded demo workspace (Acme Growth Group) is protected and cannot be deleted.');
  }

  const confirmName = String(req.body?.confirmName || '').trim();
  if (confirmName !== tenant.name) {
    throw new ValidationError(`Type the exact workspace name "${tenant.name}" to confirm permanent deletion.`);
  }

  const [docs, assets] = await Promise.all([
    prisma.knowledgeDocument.findMany({ where: { tenantId: tenant.id }, select: { storageKey: true } }),
    prisma.creativeAsset.findMany({ where: { tenantId: tenant.id }, include: { variants: { select: { storageKey: true } } } }),
  ]);

  const unlinkTasks = [];
  for (const d of docs) {
    if (d.storageKey) unlinkTasks.push(fsMod.unlink(pathMod.join(env.storageDir, d.storageKey)).catch(() => {}));
  }
  for (const a of assets) {
    if (a.storageKey) unlinkTasks.push(fsMod.unlink(pathMod.join(env.storageDir, a.storageKey)).catch(() => {}));
    for (const v of a.variants || []) {
      if (v.storageKey) unlinkTasks.push(fsMod.unlink(pathMod.join(env.storageDir, v.storageKey)).catch(() => {}));
    }
  }
  await Promise.allSettled(unlinkTasks);

  await prisma.tenant.delete({ where: { id: tenant.id } });
  res.json({ deleted: true, tenantId: tenant.id, tenantName: tenant.name });
});

router.get('/team/roles', authenticate, async (req, res) => {
  let roles = await prisma.role.findMany({
    where: { tenantId: req.auth.tenantId },
    include: { permissions: true },
    orderBy: { code: 'asc' },
  });
  if (roles.length === 0) {
    await ensureTenantRoles(prisma, req.auth.tenantId);
    roles = await prisma.role.findMany({
      where: { tenantId: req.auth.tenantId },
      include: { permissions: true },
      orderBy: { code: 'asc' },
    });
  }
  res.json({ roles });
});

router.get('/team/members', authenticate, async (req, res) => {
  const members = await prisma.tenantMembership.findMany({
    where: { tenantId: req.auth.tenantId },
    include: {
      user: { select: { id: true, name: true, email: true, isActive: true, createdAt: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const brandMemberships = await prisma.brandMembership.findMany({
    where: { tenantId: req.auth.tenantId },
    include: { brand: { select: { id: true, name: true } } },
  });
  res.json({ members, brandMemberships });
});

router.post('/team/members', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const input = z
    .object({
      name: z.string().min(2).max(100),
      email: z.string().email(),
      password: z.string().min(8).max(128).optional(),
      role: z.enum(['ADMIN', 'OPERATOR', 'APPROVER', 'VIEWER']),
    })
    .parse(req.body);

  const email = input.email.toLowerCase().trim();
  let user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    if (!input.password) {
      throw new ValidationError('Password is required when inviting a new user account.');
    }
    const passwordHash = await bcrypt.hash(input.password, 10);
    user = await prisma.user.create({
      data: { name: input.name.trim(), email, passwordHash },
    });
  }

  const existingMember = await prisma.tenantMembership.findUnique({
    where: { tenantId_userId: { tenantId: req.auth.tenantId, userId: user.id } },
  });
  if (existingMember) {
    throw new ConflictError('User is already a member of this tenant workspace.');
  }

  const member = await prisma.tenantMembership.create({
    data: { tenantId: req.auth.tenantId, userId: user.id, role: input.role },
    include: { user: { select: { id: true, name: true, email: true, isActive: true, createdAt: true } } },
  });

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    action: 'TEAM_MEMBER_ADDED',
    objectType: 'TENANT_MEMBERSHIP',
    objectId: member.id,
    details: { email, role: input.role },
    correlationId: req.correlationId,
  });

  res.status(201).json({ member });
});

router.patch('/team/members/:membershipId', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const input = z
    .object({
      role: z.enum(['OWNER', 'ADMIN', 'OPERATOR', 'APPROVER', 'VIEWER']),
    })
    .parse(req.body);

  const existing = await prisma.tenantMembership.findFirst({
    where: { id: req.params.membershipId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Team member not found.');

  const member = await prisma.tenantMembership.update({
    where: { id: existing.id },
    data: { role: input.role },
    include: { user: { select: { id: true, name: true, email: true, isActive: true } } },
  });
  invalidateAuthCache({ tenantId: req.auth.tenantId, userId: existing.userId });

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    action: 'TEAM_MEMBER_ROLE_UPDATED',
    objectType: 'TENANT_MEMBERSHIP',
    objectId: member.id,
    details: { role: input.role },
    correlationId: req.correlationId,
  });

  res.json({ member });
});

router.delete('/team/members/:membershipId', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const existing = await prisma.tenantMembership.findFirst({
    where: { id: req.params.membershipId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Team member not found.');
  if (existing.userId === req.auth.userId) {
    throw new ValidationError('You cannot remove your own active workspace membership.');
  }

  await prisma.$transaction([
    prisma.brandMembership.deleteMany({ where: { tenantId: req.auth.tenantId, userId: existing.userId } }),
    prisma.tenantMembership.delete({ where: { id: existing.id } }),
  ]);
  invalidateAuthCache({ tenantId: req.auth.tenantId, userId: existing.userId });

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    action: 'TEAM_MEMBER_REMOVED',
    objectType: 'TENANT_MEMBERSHIP',
    objectId: existing.id,
    details: { removedUserId: existing.userId, previousRole: existing.role },
    correlationId: req.correlationId,
  });

  res.json({ removed: true });
});

export default router;
