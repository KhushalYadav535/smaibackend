import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { generateStructured } from './llmGateway.js';
import { getBrandContextPackage } from './brainService.js';
import {
  detectCategoryDrift,
  extractBrainProhibitedContentFlags,
  sanitizeProhibitedClaims,
  UNVERIFIED_MONEY_ENV_CLAIM_RE,
} from './qualityGateService.js';
import { resolveActiveSkillInstructions } from './skillRuntimeService.js';
import { recordAudit } from './auditService.js';
import { sha256Buffer, signAssetUrl, validateFileSignature } from '../utils/crypto.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';

const AssetSuggestionSchema = z.object({
  suggestedType: z.string(),
  visualDescription: z.string().default(''),
  captionSuggestion: z.string(),
  altText: z.string(),
  tagsSuggestion: z.array(z.string()),
});

export async function loadImagePartsForAssets(assets = []) {
  const parts = [];
  for (const a of (assets || []).slice(0, 2)) {
    const mime = String(a?.mimeType || '');
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime) || !a?.storageKey) continue;
    try {
      const buf = await fs.readFile(path.join(env.storageDir, a.storageKey));
      if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
        parts.push({ mimeType: mime, base64: buf.toString('base64') });
      }
    } catch {
      // Ephemeral disk file unavailable; aiMetadata.visualDescription remains in DB
    }
  }
  return parts;
}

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
  const signedPath = signAssetUrl(asset.id, asset.tenantId, 3600);
  const publicUrl = env.mediaCdnBaseUrl
    ? `${env.mediaCdnBaseUrl.replace(/\/+$/, '')}/${String(asset.storageKey || '').replace(/^\/+/, '')}`
    : `${env.publicBackendUrl.replace(/\/+$/, '')}${signedPath}`;
  return {
    ...asset,
    signedUrl: signedPath,
    publicUrl,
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

export async function attachExistingAssetToContent({
  tenantId,
  assetId,
  contentItemId,
  userId,
  correlationId = null,
}) {
  const sourceAsset = await prisma.creativeAsset.findFirst({
    where: { id: assetId, tenantId },
    include: { variants: true },
  });
  if (!sourceAsset) throw new NotFoundError('Creative asset not found.');

  if (sourceAsset.contentItemId === contentItemId) {
    return serializeAsset(sourceAsset);
  }

  const alreadyOnItem = await prisma.creativeAsset.findFirst({
    where: { tenantId, brandId: sourceAsset.brandId, contentItemId, checksum: sourceAsset.checksum },
    include: { variants: true },
  });
  if (alreadyOnItem) {
    return serializeAsset(alreadyOnItem);
  }

  let attached;
  if (!sourceAsset.contentItemId) {
    attached = await prisma.creativeAsset.update({
      where: { id: sourceAsset.id },
      data: { contentItemId },
      include: { variants: true },
    });
  } else {
    attached = await prisma.creativeAsset.create({
      data: {
        tenantId,
        businessId: sourceAsset.businessId,
        brandId: sourceAsset.brandId,
        contentItemId,
        storageKey: sourceAsset.storageKey,
        originalFilename: sourceAsset.originalFilename,
        mimeType: sourceAsset.mimeType,
        sizeBytes: sourceAsset.sizeBytes,
        width: sourceAsset.width,
        height: sourceAsset.height,
        checksum: sourceAsset.checksum,
        source: sourceAsset.source,
        rightsNotes: sourceAsset.rightsNotes,
        aiMetadata: {
          ...(sourceAsset.aiMetadata || {}),
          linkedFromAssetId: sourceAsset.aiMetadata?.linkedFromAssetId || sourceAsset.id,
        },
        uploadedById: userId,
      },
      include: { variants: true },
    });
  }

  await recordAudit({
    tenantId,
    businessId: attached.businessId,
    brandId: attached.brandId,
    actorId: userId,
    action: 'CREATIVE_ASSET_ATTACHED',
    objectType: 'CREATIVE_ASSET',
    objectId: attached.id,
    details: { contentItemId },
    correlationId,
  });

  return serializeAsset(attached);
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
  origin = 'CLIENT_SUPPLIED',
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
    origin,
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
  origin = 'CLIENT_SUPPLIED',
  file,
  rightsNotes = '',
  runAiAnalysis = false,
  userId,
  correlationId = null,
}) {
  const resolvedOrigin =
    origin === 'THIRD_PARTY_REFERENCE' || origin === 'AGENCY_GENERATED' ? origin : 'CLIENT_SUPPLIED';
  if (!file) throw new ValidationError('An image file is required.');
  const sig = validateFileSignature(file.buffer, file.mimetype, file.originalname);
  if (!sig.valid || !sig.detectedType.startsWith('image/')) {
    throw new ValidationError(sig.reason || 'Only PNG, JPG/JPEG, and WebP images are supported.');
  }

  const ext = sig.detectedType === 'image/png' ? 'png' : sig.detectedType === 'image/webp' ? 'webp' : 'jpg';
  const dims = readImageDimensions(file.buffer, sig.detectedType);
  const checksum = sha256Buffer(file.buffer);

  // Deduplicate identical image uploads per brand; when attaching to a specific post, ensure that post receives a visible asset link (Z4)
  if (contentItemId) {
    const existingOnItem = await prisma.creativeAsset.findFirst({
      where: { tenantId, brandId, checksum, contentItemId },
      include: { variants: true },
    });
    if (existingOnItem) {
      const out = serializeAsset(existingOnItem);
      Object.defineProperty(out, '_deduplicated', { value: true, enumerable: false });
      return out;
    }
  }

  const existingAsset = await prisma.creativeAsset.findFirst({
    where: { tenantId, brandId, checksum },
    include: { variants: true },
  });
  if (existingAsset) {
    const targetDir = path.join(env.storageDir, path.dirname(existingAsset.storageKey));
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(env.storageDir, existingAsset.storageKey), file.buffer);

    if (contentItemId && existingAsset.contentItemId && existingAsset.contentItemId !== contentItemId) {
      const linkedCopy = await prisma.creativeAsset.create({
        data: {
          tenantId,
          businessId,
          brandId,
          contentItemId,
          campaignId: campaignId || null,
          conversationId: conversationId || null,
          storageKey: existingAsset.storageKey,
          originalFilename: existingAsset.originalFilename || file.originalname,
          mimeType: existingAsset.mimeType,
          sizeBytes: existingAsset.sizeBytes,
          width: existingAsset.width,
          height: existingAsset.height,
          checksum: existingAsset.checksum,
          source: existingAsset.source,
          rightsNotes: existingAsset.rightsNotes,
          aiMetadata: { ...(existingAsset.aiMetadata || {}), linkedFromAssetId: existingAsset.id },
          uploadedById: userId,
        },
        include: { variants: true },
      });
      // Z76: Flag cross-post reuse as deduplicated so UI shows explicit dedupe/reuse feedback
      const out = serializeAsset(linkedCopy);
      Object.defineProperty(out, '_deduplicated', { value: true, enumerable: false });
      return out;
    }

    const patchData = {};
    if (contentItemId && !existingAsset.contentItemId) patchData.contentItemId = contentItemId;
    if (campaignId && !existingAsset.campaignId) patchData.campaignId = campaignId;
    if (conversationId && !existingAsset.conversationId) patchData.conversationId = conversationId;
    const updatedExisting =
      Object.keys(patchData).length > 0
        ? await prisma.creativeAsset.update({
            where: { id: existingAsset.id },
            data: patchData,
            include: { variants: true },
          })
        : existingAsset;
    const out = serializeAsset(updatedExisting);
    Object.defineProperty(out, '_deduplicated', { value: true, enumerable: false });
    return out;
  }

  const targetDir = path.join(env.storageDir, tenantId, brandId, 'assets');
  await fs.mkdir(targetDir, { recursive: true });
  const storageKey = `${tenantId}/${brandId}/assets/${uuidv4()}.${ext}`;
  const fullPath = path.join(env.storageDir, storageKey);
  await fs.writeFile(fullPath, file.buffer);

  let aiMetadata = null;
  if (runAiAnalysis) {
    const [brand, skill] = await Promise.all([
      prisma.brand.findFirst({ where: { id: brandId, tenantId } }),
      resolveActiveSkillInstructions({ code: 'creative_quality_review', tenantId, businessId, brandId }),
    ]);
    const imageParts =
      file.buffer.length <= 4 * 1024 * 1024
        ? [{ mimeType: sig.detectedType, base64: file.buffer.toString('base64') }]
        : [];
    const suggestion = await generateStructured({
      capability: 'content',
      systemPrompt: `You are a Vision-enabled Creative Agent analyzing the uploaded brand image for "${brand?.name || 'Brand'}".
${skill ? `Active Skill Instructions (v${skill.version}, ${skill.scope}): ${skill.instructions}` : ''}
Inspect the actual image pixels carefully and return concrete JSON with:
- suggestedType (e.g. SINGLE_IMAGE, PRODUCT_PHOTO, INFOGRAPHIC, QUOTE_CARD)
- visualDescription: accurate 1-2 sentence description of visible objects, layout, colors, text, or graphics in the image
- captionSuggestion: social caption draft aligned with brand voice
- altText: accessible alt text describing what is visible
- tagsSuggestion: relevant lowercase tags`,
      userPrompt: JSON.stringify({
        brandName: brand?.name || 'Brand',
        filename: file.originalname,
        dimensions: dims,
        toneOfVoice: brand?.toneOfVoice || '',
      }),
      imageParts,
      schema: AssetSuggestionSchema,
      offlineFallback: () => ({
        suggestedType: 'SINGLE_IMAGE',
        visualDescription: `Uploaded ${sig.detectedType.replace('image/', '').toUpperCase()} image (${dims.width}x${dims.height}px) named "${file.originalname}".`,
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
      origin: resolvedOrigin,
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
const escapeSvgText = (s) =>
  String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export function wrapSvgLines(text, maxChars, maxLines) {
  const cleanText = String(text || '')
    .replace(/(?:\.\.\.|…)+$/g, '')
    .trim();
  const words = cleanText.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines = [];
  let current = '';
  let overflow = false;
  for (const word of words) {
    const safeWord = word.length > maxChars ? word.slice(0, maxChars) : word;
    if (!current) {
      current = safeWord;
    } else if (`${current} ${safeWord}`.length <= maxChars) {
      current = `${current} ${safeWord}`;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        overflow = true;
        current = '';
        break;
      }
      current = safeWord;
    }
  }
  if (current) {
    if (lines.length < maxLines) {
      lines.push(current);
    } else {
      overflow = true;
    }
  }
  if (overflow && lines.length > 0) {
    const lastIdx = lines.length - 1;
    let last = lines[lastIdx];
    if (last.length + 3 > maxChars) {
      const trimmedWords = last.split(' ');
      while (trimmedWords.length > 1 && trimmedWords.join(' ').length + 3 > maxChars) {
        trimmedWords.pop();
      }
      last = trimmedWords.join(' ');
      if (last.length + 3 > maxChars) {
        last = last.slice(0, Math.max(1, maxChars - 3));
      }
    }
    lines[lastIdx] = `${last}...`;
  }
  return lines.slice(0, maxLines);
}

function sanitizeCardHeadline(candidateHeadline, rawTopicHeadline, fallbackName) {
  const cleanedCandidate = String(candidateHeadline || '').replace(/(?:\.\.\.|…)+\s*$/g, '').trim();
  const normalizedTopic = String(rawTopicHeadline || '')
    .replace(/(?:\.\.\.|…)+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const looksTruncated =
    /(?:\.\.\.|…)\s*$/.test(String(candidateHeadline || '')) ||
    (normalizedTopic &&
      cleanedCandidate.length < normalizedTopic.length &&
      normalizedTopic.toLowerCase().startsWith(cleanedCandidate.toLowerCase()) &&
      normalizedTopic.charAt(cleanedCandidate.length) &&
      /[a-z0-9]/i.test(normalizedTopic.charAt(cleanedCandidate.length)));

  const sourceText =
    !cleanedCandidate || looksTruncated
      ? normalizedTopic || cleanedCandidate || String(fallbackName || 'Brand Concept')
      : cleanedCandidate;
  return wrapSvgLines(sourceText, 32, 3).join(' ').trim() || String(fallbackName || 'Brand Concept');
}

function sanitizeCardSubtext(candidateSubtext, rawContextSubtext) {
  const cleanedCandidate = String(candidateSubtext || '').replace(/(?:\.\.\.|…)+\s*$/g, '').trim();
  const normalizedContext = String(rawContextSubtext || '')
    .replace(/(?:\.\.\.|…)+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const looksTruncated =
    /(?:\.\.\.|…)\s*$/.test(String(candidateSubtext || '')) ||
    (normalizedContext &&
      cleanedCandidate.length < normalizedContext.length &&
      normalizedContext.toLowerCase().startsWith(cleanedCandidate.toLowerCase()) &&
      /[a-z0-9]/i.test(normalizedContext.charAt(cleanedCandidate.length)));

  const sourceText = !cleanedCandidate || looksTruncated ? normalizedContext || cleanedCandidate : cleanedCandidate;
  return wrapSvgLines(sourceText, 54, 3).join(' ').trim();
}

function normalizeConceptMatchKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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
  const normalizedHeadline = String(headline || '').trim();
  const headlineMatchKey = normalizeConceptMatchKey(normalizedHeadline);
  const existingConceptForItem = contentItemId
    ? await prisma.creativeAsset.findFirst({
        where: { tenantId, brandId, contentItemId, source: 'AI_GENERATED', mimeType: 'image/svg+xml' },
        include: { variants: true },
        orderBy: { createdAt: 'desc' },
      })
    : null;

  if (
    existingConceptForItem &&
    normalizeConceptMatchKey(existingConceptForItem.aiMetadata?.rawHeadline || existingConceptForItem.aiMetadata?.headline || '') === headlineMatchKey
  ) {
    return serializeAsset(existingConceptForItem);
  }

  if (!contentItemId && headlineMatchKey) {
    const brandConcepts = await prisma.creativeAsset.findMany({
      where: { tenantId, brandId, source: 'AI_GENERATED', mimeType: 'image/svg+xml' },
      include: { variants: true },
      orderBy: { createdAt: 'desc' },
      take: 40,
    });
    const matchedByHeadline = brandConcepts.find((a) => {
      const candidateKey = normalizeConceptMatchKey(a.aiMetadata?.rawHeadline || a.aiMetadata?.headline || '');
      return candidateKey && (candidateKey === headlineMatchKey || candidateKey.startsWith(headlineMatchKey) || headlineMatchKey.startsWith(candidateKey));
    });
    if (matchedByHeadline) {
      return serializeAsset(matchedByHeadline);
    }
  }

  const [brandCtx, skill] = await Promise.all([
    getBrandContextPackage({ tenantId, businessId, brandId }),
    resolveActiveSkillInstructions({ code: 'creative_concept_generation', tenantId, businessId, brandId }),
  ]);
  const brand = brandCtx?.brand;
  if (!brand) throw new NotFoundError('Brand not found.');
  const confirmedFacts = Array.isArray(brandCtx?.confirmedFacts) ? brandCtx.confirmedFacts : [];
  const imgBrainFlags = extractBrainProhibitedContentFlags({ brand, confirmedFacts });
  const claimFacts = confirmedFacts.filter(
    (f) => !/guideline|policy|constraint|rule|prohibit/i.test(`${f?.category || ''} ${f?.title || ''}`)
  );
  const confirmedCorpus = [
    brand.name || '',
    brand.description || '',
    brand.positioning || '',
    ...(Array.isArray(brand.approvedClaims) ? brand.approvedClaims : []),
    ...(Array.isArray(brand.offersPricing) ? brand.offersPricing : []),
    ...(Array.isArray(brand.keyMessages) ? brand.keyMessages : []),
    ...claimFacts.map((f) => `${f.title || ''} ${f.value || ''}`),
  ]
    .join(' ')
    .toLowerCase();

  const resolvedContextSubtext = String(subtext || brand.positioning || brand.description || '').trim();
  const imgGuidelinesNote = imgBrainFlags.rawGuidelines.length
    ? `\nPROHIBITED / BRAND BRAIN GUIDELINES (STRICT): ${imgBrainFlags.rawGuidelines.join(' | ')}`
    : '';
  const imgProhibitLine = [
    imgBrainFlags.prohibitTestimonials ? 'Do NOT depict or mention testimonials, UGC, star ratings, or customer quote badges.' : '',
    imgBrainFlags.prohibitLeaderExclusiveClaims ? 'Do NOT depict or mention #1, market-leader, exclusive, exclusivity, or unique badges.' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const conceptRes = await generateStructured({
    capability: 'content',
    systemPrompt: `You are the Creative Agent for "${brand.name}".
${skill ? `Active Skill Instructions (v${skill.version}, ${skill.scope}): ${skill.instructions}` : ''}${imgGuidelinesNote}
Generate concrete visual direction, an image-generation prompt, complete SVG card headline/subtext, CTA text, and accessible alt text.
STRICT GROUNDING RULES:
- Ground imagePrompt, visualDirection, cardHeadline, cardSubtext, and altText STRICTLY in "${brand.name}"'s confirmedFacts, description, positioning, and topicHeadline.
- NEVER invent unrelated product categories (e.g., skincare/serum/cosmetics, bottles, coffee, supplements, apparel, software dashboards) not present in Brand Brain.
- NEVER assert or depict unverified sustainability/environmental badges (eco-friendly, plastic-free, carbon-neutral, recyclable) or personal-care claims (dermatologist-tested, hypoallergenic, gentle on skin) unless explicitly confirmed in Brand Brain facts.
${imgProhibitLine ? `- ${imgProhibitLine}\n` : ''}- Write "cardHeadline" (up to 90 chars) and "cardSubtext" (1-2 concise complete sentences up to 150 chars) using ONLY complete words that NEVER truncate mid-word or end with "..." / "…". Return JSON only.`,
    userPrompt: JSON.stringify({
      brandName: brand.name,
      description: brand.description || '',
      positioning: brand.positioning || '',
      toneOfVoice: brand.toneOfVoice,
      visualGuidelines: brand.visualGuidelines,
      approvedClaims: brand.approvedClaims || [],
      confirmedFacts: claimFacts.slice(0, 12).map((f) => `${f.title}: ${f.value}`),
      topicHeadline: headline,
      contextSubtext: resolvedContextSubtext,
    }),
    schema: CreativeConceptSchema,
    temperature: 0.35,
    offlineFallback: () => ({
      visualDirection: `Light editorial card using ${brand.visualGuidelines?.primaryColor || '#4F46E5'} accent and crisp slate typography grounded in ${brand.name}.`,
      imagePrompt: `Minimalist studio editorial visual strictly representing ${brand.name}${brand.description ? ` (${String(brand.description).slice(0, 90)})` : ''} highlighting "${String(headline).slice(0, 60)}"`,
      cardHeadline: sanitizeCardHeadline(headline, headline, brand.name),
      cardSubtext: sanitizeCardSubtext('', resolvedContextSubtext),
      ctaText: 'Learn More',
      altText: `${brand.name} concept graphic: ${String(headline).slice(0, 60)}`,
    }),
  });

  const c = conceptRes.data;
  const fallbackImgPrompt = `Minimalist editorial studio visual strictly for ${brand.name} highlighting "${String(headline).slice(0, 60)}".`;
  const groundedImagePrompt = sanitizeProhibitedClaims(c.imagePrompt, imgBrainFlags, fallbackImgPrompt, {
    stripDirectMentions: true,
  });
  const groundedVisualDirection = sanitizeProhibitedClaims(
    c.visualDirection,
    imgBrainFlags,
    `Light editorial card using ${brand.visualGuidelines?.primaryColor || '#4F46E5'} accent.`,
    { stripDirectMentions: true }
  );
  const resolvedHeadline = sanitizeProhibitedClaims(
    sanitizeCardHeadline(c.cardHeadline, normalizedHeadline, brand.name),
    imgBrainFlags,
    sanitizeCardHeadline(normalizedHeadline, brand.name, brand.name),
    { stripDirectMentions: true }
  );
  const resolvedSubtext = sanitizeProhibitedClaims(
    sanitizeCardSubtext(c.cardSubtext, resolvedContextSubtext),
    imgBrainFlags,
    '',
    { stripDirectMentions: true }
  );
  const groundedAltText = sanitizeProhibitedClaims(
    c.altText,
    imgBrainFlags,
    `${brand.name} concept graphic: ${String(headline).slice(0, 60)}`,
    { stripDirectMentions: true }
  );
  const conceptScanText = `${groundedImagePrompt}\n${groundedVisualDirection}\n${resolvedHeadline}\n${resolvedSubtext}\n${groundedAltText}`;
  const qaWarnings = [];
  const driftHits = detectCategoryDrift(conceptScanText, confirmedCorpus);
  if (driftHits.length > 0) {
    qaWarnings.push(
      `Possible category drift in AI visual concept (${driftHits.map((d) => `"${d}"`).join(', ')}) — not found in confirmed Brand Brain facts.`
    );
  }
  const conceptMoneyEnv = conceptScanText.match(UNVERIFIED_MONEY_ENV_CLAIM_RE);
  if (conceptMoneyEnv && !confirmedCorpus.includes(conceptMoneyEnv[0].toLowerCase())) {
    qaWarnings.push(
      `Unverified financial/environmental (sustainability/personal-care) wording ("${conceptMoneyEnv[0]}") in AI visual concept — not present in confirmed Brand Brain facts.`
    );
  }
  const groundingStatus = qaWarnings.length > 0 ? 'WARNING' : 'GROUNDED';
  const rawAccent = String(brand.visualGuidelines?.primaryColor || '#4F46E5').trim();
  const accent = /^#[0-9a-fA-F]{3,8}$/.test(rawAccent) ? rawAccent : '#4F46E5';

  // §5: Attempt real raster image generation behind the art-direction prompt.
  // Supports OpenRouter multimodal chat/completions (modalities: ["image", "text"]) with automatic fallback model,
  // plus OpenAI-compatible /images/generations. Never silently hides failures — fallback to TEMPLATE_SVG records degradedReason.
  let rasterBuffer = null;
  let rasterMime = null;
  let rasterExt = 'png';
  let rasterProvider = null;
  let imageGenDegradedReason = null;

  const parseImageDataUri = (rawUrl) => {
    const str = String(rawUrl || '').trim();
    const m = str.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) return null;
    const normMime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
    const ext = normMime === 'image/jpeg' ? 'jpg' : normMime === 'image/webp' ? 'webp' : 'png';
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    return buf.length > 0 ? { buffer: buf, mimeType: normMime, ext } : null;
  };

  const extractOpenRouterImage = (genJson) => {
    const msg = genJson?.choices?.[0]?.message;
    const candidates = [];
    if (Array.isArray(msg?.images)) {
      for (const img of msg.images) {
        candidates.push(img?.image_url?.url || img?.url || (typeof img === 'string' ? img : null));
      }
    }
    if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (part?.type === 'image_url') candidates.push(part?.image_url?.url);
      }
    }
    return candidates.find((u) => typeof u === 'string' && u.trim().length > 0) || null;
  };

  const isOffline = String(process.env.LLM_OFFLINE_MODE || '').toLowerCase() === 'true';
  if (isOffline) {
    imageGenDegradedReason = 'LLM_OFFLINE_MODE is enabled — using labelled TEMPLATE_SVG fallback.';
  } else if (env.imageGen?.model && env.imageGen?.apiKey) {
    const isOpenRouter =
      env.imageGen.provider === 'openrouter' || /openrouter\.ai/i.test(env.imageGen.baseUrl || '');
    const modelsToTry = [env.imageGen.model, env.imageGen.fallbackModel]
      .map((m) => String(m || '').trim())
      .filter((m, idx, arr) => m && arr.indexOf(m) === idx);
    const errors = [];

    for (const modelId of modelsToTry) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), env.imageGen.timeoutMs || 45000);
      try {
        if (isOpenRouter) {
          const genRes = await fetch(`${env.imageGen.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.imageGen.apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': env.frontendUrl?.split(',')[0] || 'https://smai-seven.vercel.app',
              'X-Title': 'SM Management',
            },
            body: JSON.stringify({
              model: modelId,
              modalities: ['image', 'text'],
              image_config: { aspect_ratio: '1:1' },
              messages: [
                {
                  role: 'user',
                  content: `Create a clean, high-craft square social media visual for "${brand.name}" (primary accent color ${accent}). Art direction: ${groundedImagePrompt}. Clean studio lighting, modern minimal editorial composition. CRITICAL: ZERO text, NO words, NO letters, NO numbers, NO typography, NO watermarks, NO logos inside the image. Stay strictly faithful to ${brand.name}'s confirmed product/service category.`,
                },
              ],
            }),
            signal: controller.signal,
          });
          const genJson = await genRes.json().catch(() => ({}));
          const imgRef = extractOpenRouterImage(genJson);
          if (genRes.ok && imgRef) {
            const parsedUri = parseImageDataUri(imgRef);
            if (parsedUri) {
              rasterBuffer = parsedUri.buffer;
              rasterMime = parsedUri.mimeType;
              rasterExt = parsedUri.ext;
              rasterProvider = `openrouter:${modelId}`;
              break;
            }
            if (/^https:\/\//i.test(imgRef)) {
              const dl = await fetch(imgRef, { signal: controller.signal });
              if (dl.ok) {
                const ct = String(dl.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
                rasterMime = ['image/png', 'image/jpeg', 'image/webp'].includes(ct) ? ct : 'image/png';
                rasterExt = rasterMime === 'image/jpeg' ? 'jpg' : rasterMime === 'image/webp' ? 'webp' : 'png';
                rasterBuffer = Buffer.from(await dl.arrayBuffer());
                rasterProvider = `openrouter:${modelId}`;
                break;
              }
            }
          }
          errors.push(
            `${modelId}: ${genJson?.error?.message || `HTTP ${genRes.status} without image payload`}`
          );
        } else {
          const genRes = await fetch(`${env.imageGen.baseUrl.replace(/\/+$/, '')}/images/generations`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.imageGen.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: modelId,
              prompt: groundedImagePrompt,
              size: '1024x1024',
              response_format: 'b64_json',
            }),
            signal: controller.signal,
          });
          const genJson = await genRes.json().catch(() => ({}));
          const b64 = genJson?.data?.[0]?.b64_json;
          if (genRes.ok && b64) {
            rasterBuffer = Buffer.from(b64, 'base64');
            rasterMime = 'image/png';
            rasterExt = 'png';
            rasterProvider = `${env.imageGen.provider}:${modelId}`;
            break;
          }
          errors.push(
            `${modelId}: ${genJson?.error?.message || `HTTP ${genRes.status} without b64_json payload`}`
          );
        }
      } catch (err) {
        errors.push(`${modelId}: ${err?.message || 'timeout/network failure'}`);
      } finally {
        clearTimeout(timer);
      }
    }

    if (!rasterBuffer) {
      imageGenDegradedReason = `Image provider error: ${errors.join(' | ') || 'no image returned'}`;
    }
  } else {
    imageGenDegradedReason = 'IMAGE_GEN_MODEL is not configured — using labelled TEMPLATE_SVG fallback.';
  }

  if (rasterBuffer && rasterBuffer.length > 0) {
    const rasterChecksum = sha256Buffer(rasterBuffer);
    const rasterDims = readImageDimensions(rasterBuffer, rasterMime);
    const brandSlug = brand.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'brand';
    const topicSlug = normalizedHeadline.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28);
    const origFilename = `${brandSlug}${topicSlug ? `-${topicSlug}` : ''}-ai.${rasterExt}`;

    // Z76: Dedupe generated Visual Card by content hash or matching (contentItemId, originalFilename)
    const dupRaster = await prisma.creativeAsset.findFirst({
      where: {
        tenantId,
        brandId,
        erasedAt: null,
        OR: [
          { checksum: rasterChecksum },
          ...(contentItemId ? [{ contentItemId, originalFilename: origFilename }] : []),
        ],
      },
      include: { variants: true },
    });
    if (dupRaster) {
      const out = serializeAsset(dupRaster);
      Object.defineProperty(out, '_deduplicated', { value: true, enumerable: false });
      return out;
    }

    const targetDir = path.join(env.storageDir, tenantId, brandId, 'assets');
    await fs.mkdir(targetDir, { recursive: true });
    const rasterKey = `${tenantId}/${brandId}/assets/${uuidv4()}.${rasterExt}`;
    await fs.writeFile(path.join(env.storageDir, rasterKey), rasterBuffer);

    const rasterAsset = await prisma.creativeAsset.create({
      data: {
        tenantId,
        businessId,
        brandId,
        contentItemId,
        campaignId,
        storageKey: rasterKey,
        originalFilename: origFilename,
        mimeType: rasterMime,
        sizeBytes: rasterBuffer.length,
        width: rasterDims.width || 1024,
        height: rasterDims.height || 1024,
        checksum: rasterChecksum,
        source: 'AI_GENERATED',
        origin: 'AGENCY_GENERATED',
        rightsNotes: 'Generated via configured AI image model; human pick/override remains enabled in Assist Mode.',
        aiMetadata: {
          provider: rasterProvider,
          renderMode: 'REAL_IMAGE_MODEL',
          isTemplatePreview: false,
          visualDirection: groundedVisualDirection,
          imagePrompt: groundedImagePrompt,
          altText: groundedAltText,
          captionSuggestion: resolvedSubtext || groundedVisualDirection,
          rawHeadline: normalizedHeadline,
          headline: resolvedHeadline,
          subtext: resolvedSubtext,
          groundingStatus,
          qaWarnings,
          confirmed: false,
        },
        uploadedById: userId,
      },
      include: { variants: true },
    });
    await recordAudit({
      tenantId,
      businessId,
      brandId,
      actorId: userId,
      actorType: userId ? 'USER' : 'AGENT',
      action: 'CREATIVE_IMAGE_GENERATED',
      objectType: 'CREATIVE_ASSET',
      objectId: rasterAsset.id,
      details: { provider: rasterProvider, renderMode: 'REAL_IMAGE_MODEL' },
      correlationId,
    });
    return serializeAsset(rasterAsset);
  }
  const headlineLines = wrapSvgLines(resolvedHeadline, 32, 3);
  const subtextLines = wrapSvgLines(resolvedSubtext, 54, 3);
  const safeHeadline = escapeSvgText(resolvedHeadline);
  const safeSubtext = escapeSvgText(resolvedSubtext);
  const safeHeadlineLine1 = escapeSvgText(headlineLines[0] || '');
  const safeHeadlineLine2 = escapeSvgText(headlineLines[1] || '');
  const safeHeadlineLine3 = escapeSvgText(headlineLines[2] || '');
  const headlineFontSize = headlineLines.length >= 3 ? 32 : headlineLines.length === 2 ? 38 : 42;
  const headlineY1 = headlineLines.length >= 3 ? 205 : headlineLines.length === 2 ? 220 : 235;
  const headlineY2 = headlineLines.length >= 3 ? 248 : 272;
  const safeSubtextLine1 = escapeSvgText(subtextLines[0] || '');
  const safeSubtextLine2 = escapeSvgText(subtextLines[1] || '');
  const safeSubtextLine3 = escapeSvgText(subtextLines[2] || '');
  const subY1 = headlineLines.length >= 3 ? 348 : headlineLines.length === 2 ? 335 : 302;
  const safeBrand = escapeSvgText(brand.name);
  const safeCta = escapeSvgText(c.ctaText || 'Learn More');

  const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#F8FAFC"/>
      <stop offset="55%" stop-color="#EEF2FF"/>
      <stop offset="100%" stop-color="#E0E7FF"/>
    </linearGradient>
    <linearGradient id="orb" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#38BDF8" stop-opacity="0.10"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="675" fill="url(#bg)"/>
  <circle cx="1040" cy="140" r="220" fill="url(#orb)"/>
  <circle cx="160" cy="590" r="160" fill="${accent}" opacity="0.08"/>
  <rect x="56" y="56" width="1088" height="563" rx="28" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2"/>
  <rect x="820" y="96" width="284" height="483" rx="20" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.5"/>
  <circle cx="962" cy="270" r="88" fill="${accent}" opacity="0.14"/>
  <circle cx="962" cy="270" r="52" fill="${accent}" opacity="0.24"/>
  <rect x="880" y="395" width="164" height="14" rx="7" fill="#CBD5E1"/>
  <rect x="905" y="421" width="114" height="12" rx="6" fill="#E2E8F0"/>
  <rect x="96" y="100" width="220" height="38" rx="19" fill="${accent}" opacity="0.14"/>
  <text x="206" y="125" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="700" fill="${accent}" text-anchor="middle">${safeBrand.slice(0, 24)}</text>
  <text x="96" y="${headlineY1}" font-family="Inter, Arial, sans-serif" font-size="${headlineFontSize}" font-weight="700" fill="#0F172A">${safeHeadlineLine1}</text>
  ${safeHeadlineLine2 ? `<text x="96" y="${headlineY2}" font-family="Inter, Arial, sans-serif" font-size="${headlineFontSize}" font-weight="700" fill="#0F172A">${safeHeadlineLine2}</text>` : ''}
  ${safeHeadlineLine3 ? `<text x="96" y="291" font-family="Inter, Arial, sans-serif" font-size="${headlineFontSize}" font-weight="700" fill="#0F172A">${safeHeadlineLine3}</text>` : ''}
  ${safeSubtextLine1 ? `<text x="96" y="${subY1}" font-family="Inter, Arial, sans-serif" font-size="20" fill="#475569">${safeSubtextLine1}</text>` : ''}
  ${safeSubtextLine2 ? `<text x="96" y="${subY1 + 30}" font-family="Inter, Arial, sans-serif" font-size="20" fill="#475569">${safeSubtextLine2}</text>` : ''}
  ${safeSubtextLine3 ? `<text x="96" y="${subY1 + 60}" font-family="Inter, Arial, sans-serif" font-size="20" fill="#475569">${safeSubtextLine3}</text>` : ''}
  <rect x="96" y="505" width="220" height="52" rx="12" fill="${accent}"/>
  <text x="206" y="538" font-family="Inter, Arial, sans-serif" font-size="18" font-weight="600" fill="#FFFFFF" text-anchor="middle">${safeCta.slice(0, 20)}</text>
  <text x="780" y="538" font-family="Inter, Arial, sans-serif" font-size="14" fill="#94A3B8" text-anchor="end">AI Concept Card • Template Preview</text>
</svg>`;

  const buffer = Buffer.from(svgContent, 'utf8');
  const checksum = sha256Buffer(buffer);
  const metadataPayload = {
    provider: conceptRes.meta.modelUsed,
    renderMode: 'TEMPLATE_SVG',
    isTemplatePreview: true,
    degradedReason: imageGenDegradedReason,
    promptVersion: skill ? `v${skill.version}` : '1.0',
    visualDirection: groundedVisualDirection,
    imagePrompt: groundedImagePrompt,
    altText: groundedAltText,
    captionSuggestion: resolvedSubtext || groundedVisualDirection,
    rawHeadline: normalizedHeadline,
    headline: safeHeadline,
    subtext: safeSubtext,
    brandName: brand.name,
    accentColor: accent,
    ctaText: safeCta,
    svgContent,
    groundingStatus,
    qaWarnings,
    confirmed: false,
  };

  if (existingConceptForItem) {
    const targetDir = path.join(env.storageDir, path.dirname(existingConceptForItem.storageKey));
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(env.storageDir, existingConceptForItem.storageKey), buffer);
    const updatedConcept = await prisma.creativeAsset.update({
      where: { id: existingConceptForItem.id },
      data: {
        sizeBytes: buffer.length,
        checksum,
        aiMetadata: metadataPayload,
      },
      include: { variants: true },
    });
    return serializeAsset(updatedConcept);
  }

  const brandSlug = brand.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'brand';
  const topicSlug = normalizedHeadline.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28);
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
      originalFilename: `${brandSlug}${topicSlug ? `-${topicSlug}` : ''}-concept.svg`,
      mimeType: 'image/svg+xml',
      sizeBytes: buffer.length,
      width: 1200,
      height: 675,
      checksum,
      source: 'AI_GENERATED',
      origin: 'AGENCY_GENERATED',
      rightsNotes: 'Generated internally as brand concept graphic; confirm before external use.',
      aiMetadata: metadataPayload,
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
        const brandLabel = escapeSvgText(meta.brandName || asset.brand?.name || 'Brand').slice(0, 22);
        const headLines = wrapSvgLines(meta.headline || asset.originalFilename, 34, 2);
        const subLines = wrapSvgLines(meta.subtext || meta.visualDirection || 'AI Creative Concept', 56, 2);
        const accent = meta.accentColor || asset.brand?.visualGuidelines?.primaryColor || '#4F46E5';
        const cta = escapeSvgText(meta.ctaText || 'Learn More').slice(0, 20);
        svgText = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
  <defs><linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#F8FAFC"/><stop offset="100%" stop-color="#EEF2FF"/></linearGradient></defs>
  <rect width="1200" height="675" fill="url(#bg)"/>
  <rect x="56" y="56" width="1088" height="563" rx="28" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2"/>
  <rect x="96" y="100" width="180" height="36" rx="18" fill="${accent}" opacity="0.14"/>
  <text x="186" y="124" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="700" fill="${accent}" text-anchor="middle">${brandLabel}</text>
  <text x="96" y="250" font-family="Inter, Arial, sans-serif" font-size="46" font-weight="700" fill="#0F172A">${escapeSvgText(headLines[0] || '')}</text>
  <text x="96" y="312" font-family="Inter, Arial, sans-serif" font-size="46" font-weight="700" fill="#0F172A">${escapeSvgText(headLines[1] || '')}</text>
  <text x="96" y="405" font-family="Inter, Arial, sans-serif" font-size="24" fill="#475569">${escapeSvgText(subLines[0] || '')}</text>
  <text x="96" y="442" font-family="Inter, Arial, sans-serif" font-size="24" fill="#475569">${escapeSvgText(subLines[1] || '')}</text>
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
    // Z93: Return honest 404 on ephemeral storage loss for raster assets instead of crashing 500
    if (err?.code === 'ENOENT') {
      throw new NotFoundError('Asset file is no longer available on ephemeral storage — regenerate or re-upload the image.');
    }
    throw err;
  }
}
