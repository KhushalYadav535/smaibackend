import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { generateStructured } from './llmGateway.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import { recordAudit } from './auditService.js';
import { sha256Buffer, signAssetUrl, validateFileSignature } from '../utils/crypto.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';

const AssetSuggestionSchema = z.object({
  suggestedType: z.string(),
  captionSuggestion: z.string(),
  altText: z.string(),
  tagsSuggestion: z.array(z.string()),
});

const CreativeConceptSchema = z.object({
  visualDirection: z.string(),
  imagePrompt: z.string(),
  cardHeadline: z.string(),
  cardSubtext: z.string(),
  ctaText: z.string(),
  altText: z.string(),
});

function readImageDimensions(buffer, mimeType) {
  try {
    if (mimeType === 'image/png' && buffer.length >= 24) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (mimeType === 'image/jpeg') {
      let i = 2;
      while (i < buffer.length - 9) {
        if (buffer[i] !== 0xff) break;
        const marker = buffer[i + 1];
        const blockLen = buffer.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xc3) {
          return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
        }
        i += 2 + blockLen;
      }
    }
    if (mimeType === 'image/webp' && buffer.length >= 30) {
      const chunk = buffer.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X') {
        const w = 1 + buffer.readUIntLE(24, 3);
        const h = 1 + buffer.readUIntLE(27, 3);
        return { width: w, height: h };
      }
    }
  } catch {
    // Ignore dimension parsing edge cases safely
  }
  return { width: null, height: null };
}

export function serializeAsset(asset) {
  return {
    ...asset,
    signedUrl: signAssetUrl(asset.id, asset.tenantId, 3600),
  };
}

/**
 * Generates an HMAC-signed upload session token for the two-step upload-url / complete-upload flow (v2.0 §23).
 */
export function createSignedUploadSession({ tenantId, businessId, brandId, filename, mimeType, sizeBytes }) {
  const allowed = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
  if (!allowed.includes(String(mimeType).toLowerCase())) {
    throw new ValidationError('Only PNG, JPEG, and WebP images are supported.');
  }
  if (sizeBytes > 10 * 1024 * 1024) {
    throw new ValidationError('Maximum file size is 10 MB.');
  }
  const uploadId = uuidv4();
  const expires = Math.floor(Date.now() / 1000) + 900;
  const payload = `${uploadId}:${tenantId}:${brandId}:${filename}:${expires}`;
  const sig = crypto.createHmac('sha256', env.jwtSecret).update(payload).digest('hex');

  return {
    uploadId,
    uploadUrl: `/api/v1/assets/upload-stage/${uploadId}?tenant=${encodeURIComponent(tenantId)}&brand=${encodeURIComponent(brandId)}&filename=${encodeURIComponent(filename)}&expires=${expires}&sig=${sig}`,
    uploadToken: `${expires}.${sig}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}

export function verifyUploadSession({ uploadId, tenantId, brandId, filename, expires, sig }) {
  const expNum = Number(expires);
  if (!uploadId || !tenantId || !brandId || !filename || !Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const payload = `${uploadId}:${tenantId}:${brandId}:${filename}:${expNum}`;
  const expected = crypto.createHmac('sha256', env.jwtSecret).update(payload).digest('hex');
  if (!sig || expected.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

export async function stageUploadBuffer({ uploadId, tenantId, brandId, filename, expires, sig, buffer }) {
  if (!verifyUploadSession({ uploadId, tenantId, brandId, filename, expires, sig })) {
    throw new ForbiddenError('Signed upload URL is invalid or expired.');
  }
  const stageDir = path.join(env.storageDir, '_staging', tenantId);
  await fs.mkdir(stageDir, { recursive: true });
  const stagePath = path.join(stageDir, `${uploadId}.bin`);
  await fs.writeFile(stagePath, buffer);
  return { uploadId, sizeBytes: buffer.length };
}

export async function completeStagedUpload({
  uploadId,
  tenantId,
  businessId,
  brandId,
  filename,
  mimeType,
  uploadToken,
  contentItemId = null,
  campaignId = null,
  rightsNotes = '',
  runAiAnalysis = true,
  userId,
  correlationId = null,
}) {
  const [expires, sig] = String(uploadToken || '').split('.');
  if (!verifyUploadSession({ uploadId, tenantId, brandId, filename, expires, sig })) {
    throw new ForbiddenError('Upload token is invalid or expired.');
  }
  const stagePath = path.join(env.storageDir, '_staging', tenantId, `${uploadId}.bin`);
  let buffer;
  try {
    buffer = await fs.readFile(stagePath);
  } catch {
    throw new NotFoundError('Staged upload payload not found. Upload bytes to uploadUrl first.');
  }
  await fs.unlink(stagePath).catch(() => {});

  return saveUploadedCreativeAsset({
    tenantId,
    businessId,
    brandId,
    contentItemId,
    campaignId,
    file: {
      buffer,
      mimetype: mimeType,
      originalname: filename,
      size: buffer.length,
    },
    rightsNotes,
    runAiAnalysis,
    userId,
    correlationId,
  });
}

export async function saveUploadedCreativeAsset({
  tenantId,
  businessId,
  brandId,
  contentItemId = null,
  campaignId = null,
  conversationId = null,
  file,
  rightsNotes = '',
  runAiAnalysis = false,
  userId,
  correlationId = null,
}) {
  if (!file) throw new ValidationError('An image file is required.');
  const sig = validateFileSignature(file.buffer, file.mimetype, file.originalname);
  if (!sig.valid || !sig.detectedType.startsWith('image/')) {
    throw new ValidationError(sig.reason || 'Only PNG, JPG/JPEG, and WebP images are supported.');
  }

  const ext = sig.detectedType === 'image/png' ? 'png' : sig.detectedType === 'image/webp' ? 'webp' : 'jpg';
  const targetDir = path.join(env.storageDir, tenantId, brandId, 'assets');
  await fs.mkdir(targetDir, { recursive: true });
  const storageKey = `${tenantId}/${brandId}/assets/${uuidv4()}.${ext}`;
  const fullPath = path.join(env.storageDir, storageKey);
  await fs.writeFile(fullPath, file.buffer);

  const dims = readImageDimensions(file.buffer, sig.detectedType);
  const checksum = sha256Buffer(file.buffer);

  let aiMetadata = null;
  if (runAiAnalysis) {
    const [brand, skill] = await Promise.all([
      prisma.brand.findFirst({ where: { id: brandId, tenantId } }),
      resolveActiveSkillInstructions({ code: 'creative_quality_review', tenantId, businessId, brandId }),
    ]);
    const suggestion = await generateStructured({
      capability: 'content',
      systemPrompt: `You are a Creative Agent suggesting draft metadata (type, caption, alt text, tags) for an uploaded brand image.
${skill ? `Active Skill Instructions (v${skill.version}, ${skill.scope}): ${skill.instructions}` : ''}
Return JSON only.`,
      userPrompt: JSON.stringify({
        brandName: brand?.name || 'Brand',
        filename: file.originalname,
        dimensions: dims,
        toneOfVoice: brand?.toneOfVoice || '',
      }),
      schema: AssetSuggestionSchema,
      offlineFallback: () => ({
        suggestedType: 'SINGLE_IMAGE',
        captionSuggestion: `Spotlight on ${brand?.name || 'our latest update'} — crafted with clarity and purpose.`,
        altText: `${brand?.name || 'Brand'} visual creative (${file.originalname})`,
        tagsSuggestion: [brand?.name?.toLowerCase().replace(/\s+/g, '-') || 'brand', 'creative-asset'],
      }),
    });
    aiMetadata = {
      ...suggestion.data,
      confirmed: false,
      status: 'DRAFT_SUGGESTION',
      modelUsed: suggestion.meta.modelUsed,
    };
  }

  const created = await prisma.creativeAsset.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentItemId,
      campaignId,
      conversationId,
      storageKey,
      originalFilename: file.originalname,
      mimeType: sig.detectedType,
      sizeBytes: file.size,
      width: dims.width,
      height: dims.height,
      checksum,
      source: 'USER_UPLOAD',
      rightsNotes: rightsNotes || 'Uploaded by workspace user',
      aiMetadata,
      uploadedById: userId,
    },
  });

  // Persist derived AssetVariant record for original/preview lineage
  await prisma.assetVariant.create({
    data: {
      tenantId,
      assetId: created.id,
      variantType: 'ORIGINAL_IMMUTABLE',
      storageKey,
      mimeType: sig.detectedType,
      width: dims.width,
      height: dims.height,
      sizeBytes: file.size,
    },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    action: 'CREATIVE_ASSET_UPLOADED',
    objectType: 'CREATIVE_ASSET',
    objectId: created.id,
    details: { filename: file.originalname, checksum },
    correlationId,
  });

  return serializeAsset(created);
}

/**
 * Uses the Creative Agent + active creative_concept_generation skill to generate LLM art direction,
 * image-generation prompt, and an immutable SVG brand concept preview + AssetVariant thumbnail.
 */
export async function generateBrandVisualCardAsset({
  tenantId,
  businessId,
  brandId,
  contentItemId = null,
  campaignId = null,
  headline,
  subtext = '',
  userId = null,
  correlationId = null,
}) {
  const [brand, skill] = await Promise.all([
    prisma.brand.findFirst({ where: { id: brandId, tenantId } }),
    resolveActiveSkillInstructions({ code: 'creative_concept_generation', tenantId, businessId, brandId }),
  ]);
  if (!brand) throw new NotFoundError('Brand not found.');

  const conceptRes = await generateStructured({
    capability: 'content',
    systemPrompt: `You are the Creative Agent for "${brand.name}".
${skill ? `Active Skill Instructions (v${skill.version}, ${skill.scope}): ${skill.instructions}` : ''}
Generate concrete visual direction, an image-generation prompt, concise SVG card headline/subtext, CTA text, and accessible alt text. Return JSON only.`,
    userPrompt: JSON.stringify({
      brandName: brand.name,
      toneOfVoice: brand.toneOfVoice,
      visualGuidelines: brand.visualGuidelines,
      topicHeadline: headline,
      contextSubtext: subtext || brand.positioning || brand.description,
    }),
    schema: CreativeConceptSchema,
    temperature: 0.45,
    offlineFallback: () => ({
      visualDirection: `Light editorial card using ${brand.visualGuidelines?.primaryColor || '#4F46E5'} accent and crisp slate typography.`,
      imagePrompt: `Minimalist sunlit product & editorial brand visual for ${brand.name} highlighting "${String(headline).slice(0, 60)}"`,
      cardHeadline: String(headline || brand.name).slice(0, 72),
      cardSubtext: String(subtext || brand.positioning || '').slice(0, 110),
      ctaText: 'Learn More',
      altText: `${brand.name} concept graphic: ${String(headline).slice(0, 60)}`,
    }),
  });

  const c = conceptRes.data;
  const accent = brand.visualGuidelines?.primaryColor || '#4F46E5';
  const esc = (s) => String(s || '').replace(/[<>&"]/g, '');
  const safeHeadline = esc(c.cardHeadline);
  const safeSubtext = esc(c.cardSubtext);
  const safeBrand = esc(brand.name);
  const safeCta = esc(c.ctaText || 'Learn More');

  const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#F8FAFC"/>
      <stop offset="100%" stop-color="#EEF2FF"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="675" fill="url(#bg)"/>
  <rect x="56" y="56" width="1088" height="563" rx="28" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2"/>
  <rect x="96" y="100" width="180" height="36" rx="18" fill="${accent}" opacity="0.14"/>
  <text x="186" y="124" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="700" fill="${accent}" text-anchor="middle">${safeBrand.slice(0, 22)}</text>
  <text x="96" y="250" font-family="Inter, Arial, sans-serif" font-size="46" font-weight="700" fill="#0F172A">${safeHeadline.slice(0, 38)}</text>
  <text x="96" y="312" font-family="Inter, Arial, sans-serif" font-size="46" font-weight="700" fill="#0F172A">${safeHeadline.slice(38, 76)}</text>
  <text x="96" y="405" font-family="Inter, Arial, sans-serif" font-size="24" fill="#475569">${safeSubtext.slice(0, 62)}</text>
  <text x="96" y="442" font-family="Inter, Arial, sans-serif" font-size="24" fill="#475569">${safeSubtext.slice(62, 120)}</text>
  <rect x="96" y="510" width="220" height="52" rx="12" fill="${accent}"/>
  <text x="206" y="543" font-family="Inter, Arial, sans-serif" font-size="18" font-weight="600" fill="#FFFFFF" text-anchor="middle">${safeCta.slice(0, 20)}</text>
  <text x="1088" y="543" font-family="Inter, Arial, sans-serif" font-size="14" fill="#94A3B8" text-anchor="end">AI Creative Concept • Draft</text>
</svg>`;

  const buffer = Buffer.from(svgContent, 'utf8');
  const targetDir = path.join(env.storageDir, tenantId, brandId, 'assets');
  await fs.mkdir(targetDir, { recursive: true });
  const storageKey = `${tenantId}/${brandId}/assets/${uuidv4()}.svg`;
  await fs.writeFile(path.join(env.storageDir, storageKey), buffer);

  const created = await prisma.creativeAsset.create({
    data: {
      tenantId,
      businessId,
      brandId,
      contentItemId,
      campaignId,
      storageKey,
      originalFilename: `${brand.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-concept.svg`,
      mimeType: 'image/svg+xml',
      sizeBytes: buffer.length,
      width: 1200,
      height: 675,
      checksum: sha256Buffer(buffer),
      source: 'AI_GENERATED',
      rightsNotes: 'Generated internally as brand concept graphic; confirm before external use.',
      aiMetadata: {
        provider: conceptRes.meta.modelUsed,
        promptVersion: skill ? `v${skill.version}` : '1.0',
        visualDirection: c.visualDirection,
        imagePrompt: c.imagePrompt,
        altText: c.altText,
        headline: safeHeadline,
        subtext: safeSubtext,
        brandName: brand.name,
        accentColor: accent,
        ctaText: safeCta,
        svgContent,
        confirmed: false,
      },
      uploadedById: userId,
    },
  });

  await prisma.assetVariant.create({
    data: {
      tenantId,
      assetId: created.id,
      variantType: 'PREVIEW_SVG_1200x675',
      storageKey,
      mimeType: 'image/svg+xml',
      width: 1200,
      height: 675,
      sizeBytes: buffer.length,
    },
  });

  await recordAudit({
    tenantId,
    businessId,
    brandId,
    actorId: userId,
    actorType: userId ? 'USER' : 'AGENT',
    action: 'CREATIVE_CONCEPT_GENERATED',
    objectType: 'CREATIVE_ASSET',
    objectId: created.id,
    correlationId,
  });

  return serializeAsset(created);
}

export async function readAssetFile({ assetId, tenantId }) {
  const asset = await prisma.creativeAsset.findFirst({
    where: { id: assetId, tenantId },
    include: { brand: { select: { name: true, visualGuidelines: true } } },
  });
  if (!asset) throw new NotFoundError('Asset not found.');
  const fullPath = path.join(env.storageDir, asset.storageKey);

  try {
    const buffer = await fs.readFile(fullPath);
    return { asset, buffer };
  } catch (err) {
    // Recover AI-generated SVG cards seamlessly if ephemeral container storage restarted or ran on another node
    if (err?.code === 'ENOENT' && asset.mimeType === 'image/svg+xml') {
      const meta = asset.aiMetadata || {};
      let svgText = typeof meta.svgContent === 'string' ? meta.svgContent : '';
      if (!svgText) {
        const esc = (s) => String(s || '').replace(/[<>&"]/g, '');
        const brandLabel = esc(meta.brandName || asset.brand?.name || 'Brand').slice(0, 22);
        const head = esc(meta.headline || asset.originalFilename).slice(0, 76);
        const sub = esc(meta.subtext || meta.visualDirection || 'AI Creative Concept').slice(0, 120);
        const accent = meta.accentColor || asset.brand?.visualGuidelines?.primaryColor || '#4F46E5';
        const cta = esc(meta.ctaText || 'Learn More').slice(0, 20);
        svgText = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
  <defs><linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#F8FAFC"/><stop offset="100%" stop-color="#EEF2FF"/></linearGradient></defs>
  <rect width="1200" height="675" fill="url(#bg)"/>
  <rect x="56" y="56" width="1088" height="563" rx="28" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2"/>
  <rect x="96" y="100" width="180" height="36" rx="18" fill="${accent}" opacity="0.14"/>
  <text x="186" y="124" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="700" fill="${accent}" text-anchor="middle">${brandLabel}</text>
  <text x="96" y="250" font-family="Inter, Arial, sans-serif" font-size="46" font-weight="700" fill="#0F172A">${head.slice(0, 38)}</text>
  <text x="96" y="312" font-family="Inter, Arial, sans-serif" font-size="46" font-weight="700" fill="#0F172A">${head.slice(38, 76)}</text>
  <text x="96" y="405" font-family="Inter, Arial, sans-serif" font-size="24" fill="#475569">${sub.slice(0, 62)}</text>
  <text x="96" y="442" font-family="Inter, Arial, sans-serif" font-size="24" fill="#475569">${sub.slice(62, 120)}</text>
  <rect x="96" y="510" width="220" height="52" rx="12" fill="${accent}"/>
  <text x="206" y="543" font-family="Inter, Arial, sans-serif" font-size="18" font-weight="600" fill="#FFFFFF" text-anchor="middle">${cta}</text>
  <text x="1088" y="543" font-family="Inter, Arial, sans-serif" font-size="14" fill="#94A3B8" text-anchor="end">AI Creative Concept • Draft</text>
</svg>`;
      }
      const buffer = Buffer.from(svgText, 'utf8');
      await fs.mkdir(path.dirname(fullPath), { recursive: true }).catch(() => {});
      await fs.writeFile(fullPath, buffer).catch(() => {});
      return { asset, buffer };
    }
    throw err;
  }
}
