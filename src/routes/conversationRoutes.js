import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { assertBrandScope, getAccessibleBrandIds } from '../middleware/scope.js';
import { handleAgencyConversationMessage } from '../services/agencyManagerService.js';
import { getAgencyManagerBriefing } from '../services/agencyMemoryService.js';
import { saveUploadedCreativeAsset } from '../services/assetService.js';
import { ingestKnowledgeFile } from '../services/brainService.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.get('/brands/:brandId/agency-briefing', async (req, res) => {
  const briefing = await getAgencyManagerBriefing({
    tenantId: req.auth.tenantId,
    brandId: req.params.brandId,
    userId: req.auth.userId,
    userRole: req.auth.role,
    userName: req.auth.name,
  });
  res.json({ briefing });
});

router.get('/conversations', async (req, res) => {
  const { brandId, status } = req.query;
  let accessibleBrandIds = null;
  if (brandId) {
    await assertBrandScope(req.auth.tenantId, String(brandId), req.auth.userId, req.auth.role);
  } else {
    accessibleBrandIds = await getAccessibleBrandIds({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      userRole: req.auth.role,
    });
  }
  const normalizedStatus = status ? String(status).toUpperCase().trim() : 'ACTIVE';
  const effectiveStatus = ['ACTIVE', 'ARCHIVED'].includes(normalizedStatus) ? normalizedStatus : 'ACTIVE';
  const conversations = await prisma.conversation.findMany({
    where: {
      tenantId: req.auth.tenantId,
      status: effectiveStatus,
      ...(brandId
        ? { brandId: String(brandId) }
        : Array.isArray(accessibleBrandIds)
        ? { brandId: { in: accessibleBrandIds } }
        : {}),
    },
    include: {
      brand: { select: { id: true, name: true } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
    orderBy: { updatedAt: 'desc' },
  });
  res.json({ conversations });
});

router.post('/conversations', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const input = z
    .object({
      brandId: z.string().uuid(),
      title: z.string().min(1).max(160).optional(),
    })
    .parse(req.body);

  const brand = await assertBrandScope(req.auth.tenantId, input.brandId, req.auth.userId);
  const conversation = await prisma.conversation.create({
    data: {
      tenantId: req.auth.tenantId,
      businessId: brand.businessId,
      brandId: brand.id,
      title: input.title || `${brand.name} Agency Thread`,
      createdById: req.auth.userId,
    },
  });

  await prisma.conversationMessage.create({
    data: {
      tenantId: req.auth.tenantId,
      conversationId: conversation.id,
      role: 'AGENCY_MANAGER',
      content: `Ready to collaborate on **${brand.name}**. Share an objective, campaign idea, content request, or budget question.`,
      intent: 'GENERAL_QUESTION',
      riskClass: 'INFORMATIONAL',
    },
  });

  res.status(201).json({ conversation });
});

router.get('/conversations/:conversationId/messages', async (req, res) => {
  const conversation = await prisma.conversation.findFirst({
    where: { id: req.params.conversationId, tenantId: req.auth.tenantId },
    include: {
      brand: { select: { id: true, name: true, businessId: true } },
      messages: { orderBy: { createdAt: 'asc' } },
      attachments: { orderBy: { createdAt: 'desc' } },
      workflows: {
        orderBy: { createdAt: 'desc' },
        take: 3,
        include: { tasks: { orderBy: { stepOrder: 'asc' } } },
      },
    },
  });
  if (!conversation) throw new NotFoundError('Conversation not found.');
  await assertBrandScope(req.auth.tenantId, conversation.brandId, req.auth.userId);
  res.json({ conversation, messages: conversation.messages, attachments: conversation.attachments });
});

router.patch('/conversations/:conversationId', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existing = await prisma.conversation.findFirst({
    where: { id: req.params.conversationId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Conversation not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  const input = z
    .object({
      title: z.string().min(1).max(160).optional(),
      status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
    })
    .parse(req.body);

  const updated = await prisma.conversation.update({
    where: { id: existing.id },
    data: input,
  });
  res.json({ conversation: updated });
});

router.delete('/conversations/:conversationId', requireRole('OWNER', 'ADMIN', 'OPERATOR'), async (req, res) => {
  const existing = await prisma.conversation.findFirst({
    where: { id: req.params.conversationId, tenantId: req.auth.tenantId },
  });
  if (!existing) throw new NotFoundError('Conversation not found.');
  await assertBrandScope(req.auth.tenantId, existing.brandId, req.auth.userId);

  await prisma.conversation.delete({ where: { id: existing.id } });
  res.json({ deleted: true });
});

router.post('/conversations/:conversationId/messages', requireRole('OWNER', 'ADMIN', 'OPERATOR', 'APPROVER'), async (req, res) => {
  const existingConv = await prisma.conversation.findFirst({
    where: { id: req.params.conversationId, tenantId: req.auth.tenantId },
    include: { brand: { select: { name: true } } },
  });
  if (!existingConv) throw new NotFoundError('Conversation not found.');
  await assertBrandScope(req.auth.tenantId, existingConv.brandId, req.auth.userId);

  const input = z
    .object({
      message: z.string().min(1).max(6000),
      attachment_ids: z.array(z.string()).optional(),
      skip_clarification: z.boolean().optional(),
      allow_duplicate: z.boolean().optional(),
      regenerate_reply: z.boolean().optional(),
      original_intent: z.string().max(64).optional(),
    })
    .parse(req.body);

  // A6: Automatically name generic threads cleanly from the first user prompt
  const defaultGenericTitle =
    /^(?:new\s+conversation|agent\s+thread|.+?\s+agency\s+thread)$/i.test(String(existingConv.title || '').trim());
  if (defaultGenericTitle) {
    const userMsgCount = await prisma.conversationMessage.count({
      where: { tenantId: req.auth.tenantId, conversationId: existingConv.id, role: 'USER' },
    });
    if (userMsgCount === 0) {
      const cleanWords = input.message.replace(/\s+/g, ' ').trim();
      const autoTitle =
        cleanWords.length <= 54
          ? cleanWords
          : `${cleanWords.slice(0, 52).replace(/\s+\S*$/, '').trim()}`;
      if (autoTitle.length >= 4) {
        await prisma.conversation
          .update({ where: { id: existingConv.id }, data: { title: autoTitle } })
          .catch(() => {});
      }
    }
  }

  const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null;
  const result = await handleAgencyConversationMessage({
    tenantId: req.auth.tenantId,
    conversationId: req.params.conversationId,
    userId: req.auth.userId,
    userRole: req.auth.role,
    messageText: input.message,
    attachmentIds: input.attachment_ids || [],
    skipClarification: Boolean(input.skip_clarification),
    allowDuplicate: Boolean(input.allow_duplicate),
    regenerateReply: Boolean(input.regenerate_reply),
    originalIntent: input.original_intent || null,
    idempotencyKey,
    correlationId: req.correlationId,
  });

  res.status(201).json(result);
});

router.post(
  '/conversations/:conversationId/attachments',
  requireRole('OWNER', 'ADMIN', 'OPERATOR'),
  upload.single('file'),
  async (req, res) => {
    const conversation = await prisma.conversation.findFirst({
      where: { id: req.params.conversationId, tenantId: req.auth.tenantId },
    });
    if (!conversation) throw new NotFoundError('Conversation not found.');
    await assertBrandScope(req.auth.tenantId, conversation.brandId, req.auth.userId);
    if (!req.file) throw new ValidationError('Attachment file is required.');

    if (req.file.mimetype.startsWith('image/')) {
      const asset = await saveUploadedCreativeAsset({
        tenantId: req.auth.tenantId,
        businessId: conversation.businessId,
        brandId: conversation.brandId,
        conversationId: conversation.id,
        file: req.file,
        runAiAnalysis: true,
        userId: req.auth.userId,
        correlationId: req.correlationId,
      });
      return res.status(asset._deduplicated ? 200 : 201).json({
        type: 'IMAGE_ASSET',
        attachment: asset,
        deduplicated: Boolean(asset._deduplicated),
      });
    }

    const doc = await ingestKnowledgeFile({
      tenantId: req.auth.tenantId,
      businessId: conversation.businessId,
      brandId: conversation.brandId,
      file: req.file,
      title: req.file.originalname,
      userId: req.auth.userId,
      correlationId: req.correlationId,
    });
    return res.status(doc._deduplicated ? 200 : 201).json({
      type: 'KNOWLEDGE_DOCUMENT',
      attachment: doc,
      deduplicated: Boolean(doc._deduplicated),
    });
  }
);

export default router;
