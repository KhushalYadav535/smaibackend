import { Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope, assertBusinessScope, getAccessibleBrandIds } from '../middleware/scope.js';
import { recordAudit } from '../services/auditService.js';
import { computeBrandReadiness } from '../services/onboardingGateService.js';
import { exchangeMetaLongLivedPageTokens, sanitizeSocialAccount } from '../services/tokenVaultService.js';
import { encryptSecret } from '../utils/crypto.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);

const recentCreateCache = new Map();
const pendingCreates = new Map();
function readIdemCreate(key) {
  const hit = recentCreateCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > 15_000) {
    recentCreateCache.delete(key);
    return null;
  }
  return hit.payload;
}
function writeIdemCreate(key, payload) {
  if (recentCreateCache.size >= 250) {
    const oldest = recentCreateCache.keys().next().value;
    if (oldest) recentCreateCache.delete(oldest);
  }
  recentCreateCache.set(key, { ts: Date.now(), payload });
}

const BusinessSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Business name is required (at least 2 characters).')
    .max(140, 'Business name must be 140 characters or fewer.'),
  description: z.string().optional(),
  industry: z.string().optional(),
  subIndustry: z.string().optional(),
  businessModel: z.string().optional(),
  geography: z.string().optional(),
  websiteUrl: z.string().optional(),
  objectives: z.array(z.string()).optional(),
  differentiators: z.array(z.string()).optional(),
});

const BrandSchema = z.object({
  name: z.string().min(2).max(140),
  description: z.string().optional(),
  logoUrl: z.string().optional(),
  toneOfVoice: z.string().optional(),
  positioning: z.string().optional(),
  marketingGoal: z.string().optional(),
  goalTimeframe: z.string().optional(),
  visualGuidelines: z.record(z.any()).optional(),
  targetAudience: z.array(z.string()).optional(),
  keyMessages: z.array(z.string()).optional(),
  preferredChannels: z.array(z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X'])).optional(),
  approvedClaims: z.array(z.string()).optional(),
  offersPricing: z.array(z.string()).optional(),
  shareBusinessFacts: z.boolean().optional(),
});

router.get('/businesses', async (req, res) => {
  const accessibleIds = await getAccessibleBrandIds({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    userRole: req.auth.role,
  });
  const accessibleSet = Array.isArray(accessibleIds) ? new Set(accessibleIds) : null;
  const rawBusinesses = await prisma.business.findMany({
    where: { tenantId: req.auth.tenantId },
    include: {
      brands: { orderBy: { createdAt: 'asc' } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const businesses = accessibleSet
    ? rawBusinesses
        .map((biz) => ({
          ...biz,
          brands: (biz.brands || []).filter((br) => accessibleSet.has(br.id)),
        }))
        .filter((biz) => biz.brands.length > 0)
    : rawBusinesses;
  res.json({ businesses });
});

router.post('/businesses', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = BusinessSchema.parse(req.body);
  const rawIdem = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
  const idemKey = rawIdem ? `biz:${req.auth.tenantId}:${rawIdem}` : '';
  if (idemKey) {
    const cached = readIdemCreate(idemKey);
    if (cached) return res.status(200).json({ business: cached, deduplicated: true });
  }

  const inFlightKey = `biz:${req.auth.tenantId}:${req.auth.userId}:${input.name.trim().toLowerCase()}`;
  const existingFlight = pendingCreates.get(inFlightKey);
  if (existingFlight) {
    const sharedBiz = await existingFlight;
    if (idemKey) writeIdemCreate(idemKey, sharedBiz);
    return res.status(200).json({ business: sharedBiz, deduplicated: true });
  }

  const createPromise = (async () => {
    const recentDup = await prisma.business.findFirst({
      where: {
        tenantId: req.auth.tenantId,
        name: { equals: input.name.trim(), mode: 'insensitive' },
        createdAt: { gte: new Date(Date.now() - 60_000) },
      },
      include: { brands: true },
      orderBy: { createdAt: 'desc' },
    });
    if (recentDup) {
      return { business: recentDup, deduplicated: true };
    }

    const created = await prisma.business.create({
      data: {
        tenantId: req.auth.tenantId,
        name: input.name.trim(),
        description: input.description || null,
        industry: input.industry || null,
        subIndustry: input.subIndustry || null,
        businessModel: input.businessModel || null,
        geography: input.geography || null,
        websiteUrl: input.websiteUrl || null,
        objectives: input.objectives || [],
        differentiators: input.differentiators || [],
      },
      include: { brands: true },
    });

    await recordAudit({
      tenantId: req.auth.tenantId,
      businessId: created.id,
      actorId: req.auth.userId,
      action: 'BUSINESS_CREATED',
      objectType: 'BUSINESS',
      objectId: created.id,
      details: { name: created.name },
      correlationId: req.correlationId,
    });
    return { business: created, deduplicated: false };
  })();

  pendingCreates.set(
    inFlightKey,
    createPromise.then((r) => r.business)
  );
  try {
    const { business, deduplicated } = await createPromise;
    if (idemKey) writeIdemCreate(idemKey, business);
    res.status(deduplicated ? 200 : 201).json({ business, ...(deduplicated ? { deduplicated: true } : {}) });
  } finally {
    pendingCreates.delete(inFlightKey);
  }
});

router.get('/businesses/:businessId', async (req, res) => {
  await assertBusinessScope(req.auth.tenantId, req.params.businessId);
  const business = await prisma.business.findFirst({
    where: { id: req.params.businessId, tenantId: req.auth.tenantId },
    include: { brands: true },
  });
  res.json({ business });
});

router.patch('/businesses/:businessId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  await assertBusinessScope(req.auth.tenantId, req.params.businessId);
  const input = BusinessSchema.partial().parse(req.body);
  const business = await prisma.business.update({
    where: { id: req.params.businessId },
    data: input,
    include: { brands: true },
  });

  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: business.id,
    actorId: req.auth.userId,
    action: 'BUSINESS_UPDATED',
    objectType: 'BUSINESS',
    objectId: business.id,
    correlationId: req.correlationId,
  });

  res.json({ business });
});

router.delete('/businesses/:businessId', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  await assertBusinessScope(req.auth.tenantId, req.params.businessId);
  const business = await prisma.business.findUnique({
    where: { id: req.params.businessId },
    include: { brands: { select: { id: true } } },
  });
  if (!business) {
    throw new ValidationError('Business not found.');
  }

  const totalBusinesses = await prisma.business.count({ where: { tenantId: req.auth.tenantId } });
  if (totalBusinesses <= 1) {
    throw new ValidationError('Cannot delete the only active business in your workspace.');
  }

  const remainingBrands = await prisma.brand.count({
    where: { tenantId: req.auth.tenantId, businessId: { not: business.id } },
  });
  if (remainingBrands <= 0) {
    throw new ValidationError('Cannot delete this business because it owns the last remaining brand in your workspace.');
  }

  const brandIds = business.brands.map((b) => b.id);
  const scopeFilter = {
    tenantId: req.auth.tenantId,
    OR: [
      { businessId: business.id },
      ...(brandIds.length > 0 ? [{ brandId: { in: brandIds } }] : []),
    ],
  };

  await prisma.$transaction([
    prisma.approval.updateMany({
      where: { ...scopeFilter, status: 'PENDING' },
      data: { status: 'WITHDRAWN' },
    }),
    prisma.notification.deleteMany({ where: scopeFilter }),
    prisma.improvementProposal.deleteMany({ where: scopeFilter }),
    prisma.skillDefinition.deleteMany({ where: scopeFilter }),
    prisma.feedback.deleteMany({ where: scopeFilter }),
    prisma.learningSignal.deleteMany({ where: scopeFilter }),
    prisma.knowledgeSource.deleteMany({
      where: { tenantId: req.auth.tenantId, businessId: business.id },
    }),
    prisma.business.delete({ where: { id: business.id } }),
  ]);

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    action: 'BUSINESS_DELETED',
    objectType: 'BUSINESS',
    objectId: business.id,
    details: { name: business.name, deletedBrandCount: brandIds.length },
    correlationId: req.correlationId,
  });

  res.json({ deleted: true, businessId: business.id });
});

router.get('/businesses/:businessId/brands', async (req, res) => {
  await assertBusinessScope(req.auth.tenantId, req.params.businessId);
  const brands = await prisma.brand.findMany({
    where: { tenantId: req.auth.tenantId, businessId: req.params.businessId },
    orderBy: { createdAt: 'asc' },
  });
  res.json({ brands });
});

router.post('/businesses/:businessId/brands', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = BrandSchema.parse(req.body);
  const rawIdem = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
  const idemKey = rawIdem ? `brand:${req.auth.tenantId}:${req.params.businessId}:${rawIdem}` : '';
  if (idemKey) {
    const cached = readIdemCreate(idemKey);
    if (cached) return res.status(200).json({ brand: cached, deduplicated: true });
  }

  const brandFlightKey = `brand:${req.auth.tenantId}:${req.auth.userId}:${req.params.businessId}:${input.name.trim().toLowerCase()}`;
  const inFlightBrand = pendingCreates.get(brandFlightKey);
  if (inFlightBrand) {
    const sharedBrand = await inFlightBrand;
    if (idemKey) writeIdemCreate(idemKey, sharedBrand);
    return res.status(200).json({ brand: sharedBrand, deduplicated: true });
  }

  const brandPromise = (async () => {
    const business = await assertBusinessScope(req.auth.tenantId, req.params.businessId);
    const recentDupBrand = await prisma.brand.findFirst({
      where: {
        tenantId: req.auth.tenantId,
        businessId: business.id,
        name: { equals: input.name.trim(), mode: 'insensitive' },
        createdAt: { gte: new Date(Date.now() - 60_000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (recentDupBrand) {
      return { brand: recentDupBrand, deduplicated: true };
    }

    const created = await prisma.$transaction(async (tx) => {
      const b = await tx.brand.create({
        data: {
          tenantId: req.auth.tenantId,
          businessId: business.id,
          name: input.name.trim(),
          description: input.description || null,
          logoUrl: input.logoUrl || null,
          toneOfVoice: input.toneOfVoice || null,
          positioning: input.positioning || null,
          marketingGoal: input.marketingGoal || null,
          goalTimeframe: input.goalTimeframe || null,
          visualGuidelines: input.visualGuidelines || {},
          targetAudience: input.targetAudience || [],
          keyMessages: input.keyMessages || [],
          preferredChannels: input.preferredChannels ?? ['LINKEDIN', 'INSTAGRAM'],
          approvedClaims: input.approvedClaims || [],
          offersPricing: input.offersPricing || [],
          shareBusinessFacts: input.shareBusinessFacts ?? true,
        },
      });

      await tx.researchPermission.create({
        data: {
          tenantId: req.auth.tenantId,
          businessId: business.id,
          brandId: b.id,
        },
      });

      return b;
    });

    await recordAudit({
      tenantId: req.auth.tenantId,
      businessId: business.id,
      brandId: created.id,
      actorId: req.auth.userId,
      action: 'BRAND_CREATED',
      objectType: 'BRAND',
      objectId: created.id,
      details: { name: created.name },
      correlationId: req.correlationId,
    });

    return { brand: created, deduplicated: false };
  })();

  pendingCreates.set(
    brandFlightKey,
    brandPromise.then((r) => r.brand)
  );
  try {
    const { brand, deduplicated } = await brandPromise;
    if (idemKey) writeIdemCreate(idemKey, brand);
    res.status(deduplicated ? 200 : 201).json({ brand, ...(deduplicated ? { deduplicated: true } : {}) });
  } finally {
    pendingCreates.delete(brandFlightKey);
  }
});

router.get('/brands', async (req, res) => {
  const accessibleIds = await getAccessibleBrandIds({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    userRole: req.auth.role,
  });
  const brands = await prisma.brand.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(Array.isArray(accessibleIds) ? { id: { in: accessibleIds } } : {}),
    },
    include: { business: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  });
  res.json({ brands });
});

router.get('/brands/:brandId', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  res.json({ brand });
});

router.get('/brands/:brandId/readiness', async (req, res) => {
  await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const readiness = await computeBrandReadiness({
    tenantId: req.auth.tenantId,
    brandId: req.params.brandId,
  });
  res.json({ readiness });
});

router.patch('/brands/:brandId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = BrandSchema.partial().parse(req.body);
  const brand = await prisma.brand.update({
    where: { id: existing.id },
    data: input,
  });

  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'BRAND_UPDATED',
    objectType: 'BRAND',
    objectId: brand.id,
    correlationId: req.correlationId,
  });

  res.json({ brand });
});

router.delete('/brands/:brandId', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const totalBrands = await prisma.brand.count({ where: { tenantId: req.auth.tenantId } });
  if (totalBrands <= 1) {
    throw new ValidationError('Cannot delete the only active brand in your workspace.');
  }

  await prisma.$transaction(
    async (tx) => {
      await tx.approval.updateMany({
        where: { tenantId: req.auth.tenantId, brandId: brand.id, status: 'PENDING' },
        data: { status: 'WITHDRAWN' },
      });
      await tx.notification.deleteMany({
        where: { tenantId: req.auth.tenantId, brandId: brand.id },
      });
      await tx.improvementProposal.deleteMany({
        where: { tenantId: req.auth.tenantId, brandId: brand.id },
      });
      await tx.skillDefinition.deleteMany({
        where: { tenantId: req.auth.tenantId, brandId: brand.id },
      });
      await tx.feedback.deleteMany({
        where: { tenantId: req.auth.tenantId, brandId: brand.id },
      });
      await tx.learningSignal.deleteMany({
        where: { tenantId: req.auth.tenantId, brandId: brand.id },
      });
      await tx.brand.delete({ where: { id: brand.id } });
    },
    { maxWait: 10000, timeout: 30000 }
  );

  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    actorId: req.auth.userId,
    action: 'BRAND_DELETED',
    objectType: 'BRAND',
    objectId: brand.id,
    details: { name: brand.name },
    correlationId: req.correlationId,
  });

  res.json({ deleted: true, brandId: brand.id });
});

router.get('/brands/:brandId/social-accounts', async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const accounts = await prisma.socialAccount.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    orderBy: { connectedAt: 'desc' },
  });

  res.json({
    accounts: accounts.map(sanitizeSocialAccount),
    platformOAuthConfigured: {
      meta: Boolean(env.meta.appId && env.meta.appSecret),
      linkedin: Boolean(env.linkedin.clientId && env.linkedin.clientSecret),
      metaApiVersion: env.meta.graphApiVersion,
    },
  });
});

router.post('/brands/:brandId/social-accounts', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      platform: z.enum(['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X', 'YOUTUBE']),
      accountHandle: z.string().trim().min(1, 'Account handle is required.'),
      displayName: z.string().trim().min(1, 'Display name is required.'),
      accessToken: z.string().optional(),
      refreshToken: z.string().optional(),
      externalAccountId: z.string().optional(),
      externalAccountType: z.string().optional(),
      scopes: z.string().optional(),
      tokenExpiresAt: z.string().datetime().optional(),
    })
    .parse(req.body);

  const trimmedHandle = input.accountHandle.trim();
  const bareHandle = trimmedHandle.replace(/^@+/, '').trim();
  if (!bareHandle) {
    throw new ValidationError('Enter a valid social account handle (not empty or "@" only).');
  }
  const handleCandidates = Array.from(
    new Set([trimmedHandle, bareHandle, bareHandle ? `@${bareHandle}` : ''].filter(Boolean))
  );
  // Z175 (P2): Block duplicate social profile attachment per brand + platform + handle (case-insensitive, @-normalized).
  const existingProfile = await prisma.socialAccount.findFirst({
    where: {
      tenantId: req.auth.tenantId,
      brandId: brand.id,
      platform: input.platform,
      accountHandle: { in: handleCandidates, mode: 'insensitive' },
    },
    select: { id: true, accountHandle: true },
  });
  if (existingProfile) {
    throw new ConflictError(
      `A ${input.platform} profile for "${existingProfile.accountHandle}" is already attached to this brand.`
    );
  }

  const account = await prisma.socialAccount.create({
    data: {
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      platform: input.platform,
      accountHandle: trimmedHandle,
      displayName: input.displayName.trim(),
      status: 'CONNECTED',
      encryptedToken: input.accessToken ? encryptSecret(input.accessToken) : null,
      encryptedRefreshToken: input.refreshToken ? encryptSecret(input.refreshToken) : null,
      externalAccountId: input.externalAccountId || null,
      externalAccountType: input.externalAccountType || null,
      scopes: input.scopes || null,
      tokenExpiresAt: input.tokenExpiresAt ? new Date(input.tokenExpiresAt) : null,
      connectedAt: new Date(),
    },
  });

  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'SOCIAL_ACCOUNT_CONNECTED',
    objectType: 'SOCIAL_ACCOUNT',
    objectId: account.id,
    correlationId: req.correlationId,
  });

  res.status(201).json({ account: sanitizeSocialAccount(account) });
});

router.delete('/brands/:brandId/social-accounts/:accountId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const existing = await prisma.socialAccount.findFirst({
    where: { id: req.params.accountId, tenantId: req.auth.tenantId, brandId: brand.id },
  });
  if (!existing) throw new NotFoundError('Social account not found in this brand.');

  await prisma.socialAccount.delete({ where: { id: existing.id } });
  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'SOCIAL_ACCOUNT_DISCONNECTED',
    objectType: 'SOCIAL_ACCOUNT',
    objectId: existing.id,
    correlationId: req.correlationId,
  });
  res.json({ disconnected: true });
});

function resolveOAuthRedirectUri(req, platform) {
  const rawConfigured =
    platform === 'LINKEDIN'
      ? env.linkedin.redirectUri || env.meta.redirectUri
      : env.meta.redirectUri;
  const fallbackBase =
    String(req.get('origin') || '')
      .trim()
      .replace(/^=+/, '')
      .replace(/\/+$/, '') ||
    String(env.frontendUrl || '')
      .split(',')[0]
      .trim()
      .replace(/^=+/, '')
      .replace(/\/+$/, '') ||
    'http://localhost:3000';
  const candidate = String(rawConfigured || '')
    .trim()
    .replace(/^=+/, '')
    .replace(/^["']|["']$/g, '')
    .replace(/\/+$/, '');
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      // Fall back to primary frontend callback URL
    }
  }
  return `${fallbackBase}/accounts/callback`;
}

router.get('/brands/:brandId/oauth-url', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId, req.auth.role);
  const platform = String(req.query.platform || 'META').toUpperCase();
  const stateRaw = JSON.stringify({ tenantId: req.auth.tenantId, brandId: brand.id, platform });
  const stateSig = crypto.createHmac('sha256', env.jwtSecret).update(stateRaw).digest('hex');
  const state = Buffer.from(JSON.stringify({ payload: stateRaw, sig: stateSig })).toString('base64url');
  const redirectUri = resolveOAuthRedirectUri(req, platform);

  if (platform === 'META' || platform === 'FACEBOOK' || platform === 'INSTAGRAM') {
    if (!env.meta.appId) {
      throw new ValidationError('META_APP_ID is not configured on the server.');
    }
    const metaScopes =
      env.meta.scopes || 'pages_show_list,pages_read_engagement,instagram_basic';
    const authUrl = `https://www.facebook.com/${env.meta.graphApiVersion}/dialog/oauth?client_id=${encodeURIComponent(
      env.meta.appId
    )}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(
      state
    )}&scope=${encodeURIComponent(metaScopes)}`;
    return res.json({ platform: 'META', authUrl, redirectUri, scopes: metaScopes });
  }

  if (platform === 'LINKEDIN') {
    if (!env.linkedin.clientId) {
      throw new ValidationError('Linkedin_Client_Id is not configured on the server.');
    }
    const scopes = env.linkedin.scopes || 'openid profile email';
    const authUrl = `https://www.linkedin.com/oauth/v2/authorization?response_type=code&client_id=${encodeURIComponent(
      env.linkedin.clientId
    )}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(
      state
    )}&scope=${encodeURIComponent(scopes)}`;
    return res.json({ platform: 'LINKEDIN', authUrl, redirectUri, scopes });
  }

  throw new ValidationError(`OAuth authorization is supported for META and LINKEDIN platforms.`);
});

router.post('/social-accounts/oauth-callback', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const input = z
    .object({
      code: z.string().min(1),
      state: z.string().min(1),
      platform: z.enum(['META', 'FACEBOOK', 'INSTAGRAM', 'LINKEDIN']).optional(),
      displayName: z.string().optional(),
      accountHandle: z.string().optional(),
    })
    .parse(req.body);

  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(input.state, 'base64url').toString('utf8'));
  } catch {
    throw new ValidationError('Malformed OAuth state parameter.');
  }
  const expectedSig = crypto.createHmac('sha256', env.jwtSecret).update(decoded.payload || '').digest('hex');
  if (!decoded.sig || expectedSig !== decoded.sig) {
    throw new ValidationError('Invalid OAuth state signature.');
  }
  const stateData = JSON.parse(decoded.payload);
  if (stateData.tenantId !== req.auth.tenantId) {
    throw new ValidationError('OAuth state tenant does not match authenticated session.');
  }
  const brand = await assertBrandScope(req.auth.tenantId, stateData.brandId, req.auth.userId, req.auth.role);
  const redirectUri = resolveOAuthRedirectUri(req, stateData.platform);
  const targetPlatform = input.platform || (stateData.platform === 'META' ? 'FACEBOOK' : stateData.platform);

  let tokenValue = '';
  let refreshTokenValue = null;
  let tokenExpiresAt = null;
  let refreshTokenExpiresAt = null;
  let externalAccountId = null;
  let externalAccountType = null;
  let scopes = null;
  let tokenMeta = {
    connectedVia: 'OAUTH2',
    apiVersion: stateData.platform === 'META' ? env.meta.graphApiVersion : env.linkedin.apiVersion,
  };
  let resolvedHandle = input.accountHandle || `@${brand.name.toLowerCase().replace(/\s+/g, '')}`;
  let resolvedName = input.displayName || `${brand.name} (${targetPlatform})`;
  let linkedInstagramAccount = null;

  if (stateData.platform === 'META' && env.meta.appId && env.meta.appSecret) {
    const tokenRes = await fetch(
      `https://graph.facebook.com/${env.meta.graphApiVersion}/oauth/access_token?client_id=${encodeURIComponent(
        env.meta.appId
      )}&redirect_uri=${encodeURIComponent(redirectUri)}&client_secret=${encodeURIComponent(
        env.meta.appSecret
      )}&code=${encodeURIComponent(input.code)}`
    );
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new ValidationError(tokenJson.error?.message || 'Meta OAuth code exchange failed.');
    }

    const metaExchange = await exchangeMetaLongLivedPageTokens(tokenJson.access_token);
    const primaryPage = metaExchange.pages?.[0] || null;

    if (targetPlatform === 'INSTAGRAM' && primaryPage?.igBusinessAccountId) {
      tokenValue = primaryPage.pageAccessToken || metaExchange.userAccessToken;
      externalAccountId = primaryPage.igBusinessAccountId;
      externalAccountType = 'IG_BUSINESS';
      resolvedName = input.displayName || `${primaryPage.pageName} (Instagram)`;
      resolvedHandle = input.accountHandle || `@${primaryPage.pageName.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
    } else if (primaryPage?.pageAccessToken) {
      tokenValue = primaryPage.pageAccessToken;
      externalAccountId = primaryPage.pageId;
      externalAccountType = 'FB_PAGE';
      resolvedName = input.displayName || `${primaryPage.pageName} (Facebook Page)`;
      resolvedHandle = input.accountHandle || `fb:${primaryPage.pageId}`;
      if (primaryPage.igBusinessAccountId) {
        linkedInstagramAccount = primaryPage;
      }
    } else {
      tokenValue = metaExchange.userAccessToken;
      externalAccountType = 'USER';
    }

    scopes = env.meta.scopes || null;
    tokenExpiresAt = metaExchange.expiresInSec
      ? new Date(Date.now() + metaExchange.expiresInSec * 1000)
      : primaryPage?.pageAccessToken
        ? null // Long-lived Meta Page tokens generally do not expire unless revoked
        : null;
    tokenMeta = {
      ...tokenMeta,
      tokenType: metaExchange.tokenType,
      pagesDiscovered: metaExchange.pages?.length || 0,
      hasInstagramBusiness: Boolean(primaryPage?.igBusinessAccountId),
      ...(metaExchange.expiresInSec ? { expiresIn: metaExchange.expiresInSec } : {}),
    };
  } else if (stateData.platform === 'LINKEDIN' && env.linkedin.clientId && env.linkedin.clientSecret) {
    const tokenRes = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: redirectUri,
        client_id: env.linkedin.clientId,
        client_secret: env.linkedin.clientSecret,
      }),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new ValidationError(tokenJson.error_description || 'LinkedIn OAuth code exchange failed.');
    }
    tokenValue = tokenJson.access_token;
    refreshTokenValue = tokenJson.refresh_token || null;
    const expiresInSec = typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : null;
    const refreshExpiresInSec =
      typeof tokenJson.refresh_token_expires_in === 'number' ? tokenJson.refresh_token_expires_in : null;
    tokenExpiresAt = expiresInSec ? new Date(Date.now() + expiresInSec * 1000) : null;
    refreshTokenExpiresAt = refreshExpiresInSec ? new Date(Date.now() + refreshExpiresInSec * 1000) : null;
    scopes = tokenJson.scope || env.linkedin.scopes || null;
    tokenMeta = {
      ...tokenMeta,
      scopes,
      hasRefreshToken: Boolean(refreshTokenValue),
      ...(expiresInSec ? { expiresIn: expiresInSec } : {}),
      ...(refreshExpiresInSec ? { refreshTokenExpiresIn: refreshExpiresInSec } : {}),
    };

    // Populate connected member display name/handle & URN via LinkedIn OpenID userinfo
    try {
      const profileRes = await fetch('https://api.linkedin.com/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenValue}` },
      });
      if (profileRes.ok) {
        const profile = await profileRes.json().catch(() => null);
        if (profile?.sub) {
          externalAccountId = `urn:li:person:${profile.sub}`;
          externalAccountType = 'LI_MEMBER';
        }
        if (profile?.name && !input.displayName) {
          resolvedName = `${profile.name} (LinkedIn)`;
        }
        if ((profile?.email || profile?.sub) && !input.accountHandle) {
          resolvedHandle = profile.email || `linkedin:${profile.sub}`;
        }
      }
    } catch {
      // Fall back to default brand displayName/handle if userinfo endpoint is unavailable
    }
  } else {
    throw new ValidationError('OAuth credentials for selected provider are missing.');
  }

  const normalizedPlatform = ['LINKEDIN', 'FACEBOOK', 'INSTAGRAM', 'X', 'YOUTUBE'].includes(targetPlatform)
    ? targetPlatform
    : 'FACEBOOK';

  const account = await prisma.socialAccount.create({
    data: {
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      platform: normalizedPlatform,
      accountHandle: resolvedHandle,
      displayName: resolvedName,
      status: 'CONNECTED',
      encryptedToken: encryptSecret(tokenValue),
      encryptedRefreshToken: refreshTokenValue ? encryptSecret(refreshTokenValue) : null,
      tokenExpiresAt,
      refreshTokenExpiresAt,
      lastRefreshedAt: new Date(),
      externalAccountId,
      externalAccountType,
      scopes,
      metadata: tokenMeta,
      connectedAt: new Date(),
    },
  });

  // Also link associated Instagram Business Account automatically when connecting a Meta Page
  let extraInstagramAccount = null;
  if (normalizedPlatform === 'FACEBOOK' && linkedInstagramAccount?.igBusinessAccountId) {
    extraInstagramAccount = await prisma.socialAccount
      .create({
        data: {
          tenantId: req.auth.tenantId,
          businessId: brand.businessId,
          brandId: brand.id,
          platform: 'INSTAGRAM',
          accountHandle: `@${linkedInstagramAccount.pageName.toLowerCase().replace(/[^a-z0-9]+/g, '')}`,
          displayName: `${linkedInstagramAccount.pageName} (Instagram)`,
          status: 'CONNECTED',
          encryptedToken: encryptSecret(linkedInstagramAccount.pageAccessToken || tokenValue),
          externalAccountId: linkedInstagramAccount.igBusinessAccountId,
          externalAccountType: 'IG_BUSINESS',
          scopes,
          metadata: { ...tokenMeta, linkedPageId: linkedInstagramAccount.pageId },
          connectedAt: new Date(),
        },
      })
      .catch(() => null);
  }

  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'SOCIAL_ACCOUNT_OAUTH_CONNECTED',
    objectType: 'SOCIAL_ACCOUNT',
    objectId: account.id,
    details: {
      platform: normalizedPlatform,
      externalAccountType,
      hasRefreshToken: Boolean(refreshTokenValue),
      tokenExpiresAt: tokenExpiresAt ? tokenExpiresAt.toISOString() : null,
    },
    correlationId: req.correlationId,
  });

  res.status(201).json({
    account: sanitizeSocialAccount(account),
    ...(extraInstagramAccount ? { linkedInstagramAccount: sanitizeSocialAccount(extraInstagramAccount) } : {}),
  });
});

router.get('/brands/:brandId/members', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const members = await prisma.brandMembership.findMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  res.json({ members, isRestricted: members.length > 0 });
});

router.post('/brands/:brandId/members', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  const input = z
    .object({
      userId: z.string().uuid(),
      role: z.enum(['OWNER', 'ADMIN', 'OPERATOR', 'APPROVER', 'VIEWER']).default('OPERATOR'),
    })
    .parse(req.body);

  const tenantMember = await prisma.tenantMembership.findUnique({
    where: { tenantId_userId: { tenantId: req.auth.tenantId, userId: input.userId } },
  });
  if (!tenantMember) throw new NotFoundError('User does not belong to this tenant.');

  const existing = await prisma.brandMembership.findUnique({
    where: { brandId_userId: { brandId: brand.id, userId: input.userId } },
  });
  if (existing) throw new ConflictError('User is already assigned to this brand.');

  const member = await prisma.brandMembership.create({
    data: { tenantId: req.auth.tenantId, brandId: brand.id, userId: input.userId, role: input.role },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'BRAND_MEMBER_ASSIGNED',
    objectType: 'BRAND_MEMBERSHIP',
    objectId: member.id,
    details: { assignedUserId: input.userId, role: input.role },
    correlationId: req.correlationId,
  });
  res.status(201).json({ member });
});

router.delete('/brands/:brandId/members/:userId', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  const brand = await assertBrandScope(req.auth.tenantId, req.params.brandId, req.auth.userId);
  await prisma.brandMembership.deleteMany({
    where: { tenantId: req.auth.tenantId, brandId: brand.id, userId: req.params.userId },
  });
  await recordAudit({
    tenantId: req.auth.tenantId,
    businessId: brand.businessId,
    brandId: brand.id,
    actorId: req.auth.userId,
    action: 'BRAND_MEMBER_REMOVED',
    objectType: 'BRAND_MEMBERSHIP',
    objectId: req.params.userId,
    details: { removedUserId: req.params.userId },
    correlationId: req.correlationId,
  });
  res.json({ removed: true });
});

export default router;
