import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import { openApiDocument } from './config/openapi.js';
import { correlationMiddleware } from './middleware/correlation.js';
import { errorHandler } from './middleware/errorHandler.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { idempotencyMiddleware } from './middleware/idempotency.js';
import authRoutes from './routes/authRoutes.js';
import businessBrandRoutes from './routes/businessBrandRoutes.js';
import brainResearchRoutes from './routes/brainResearchRoutes.js';
import conversationRoutes from './routes/conversationRoutes.js';
import activityApprovalRoutes from './routes/activityApprovalRoutes.js';
import strategyCampaignRoutes from './routes/strategyCampaignRoutes.js';
import contentAssetRoutes, { serveSignedAssetFile, stageSignedAssetUpload } from './routes/contentAssetRoutes.js';
import performanceLearningRoutes from './routes/performanceLearningRoutes.js';
import automationRoutes from './routes/automationRoutes.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  const isTest = process.env.NODE_ENV === 'test';
  const authLimiter = createRateLimiter({ windowMs: 60_000, max: isTest ? 500 : 40, keyPrefix: 'auth' });
  const apiLimiter = createRateLimiter({ windowMs: 60_000, max: isTest ? 2000 : 240, keyPrefix: 'api' });

  const allowedOrigins = Array.from(
    new Set(
      [
        ...String(env.frontendUrl || '')
          .split(',')
          .map((u) => u.trim().replace(/\/+$/, ''))
          .filter(Boolean),
        'http://localhost:3000',
        'http://127.0.0.1:3000',
      ]
    )
  );

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        const clean = origin.replace(/\/+$/, '');
        if (allowedOrigins.includes(clean)) return callback(null, true);
        return callback(new Error(`Origin ${origin} not allowed by CORS`), false);
      },
      credentials: true,
    })
  );

  // Raw binary upload staging route (signed URL, no auth header required) BEFORE express.json()
  app.put('/api/v1/assets/upload-stage/:uploadId', express.raw({ type: '*/*', limit: '12mb' }), stageSignedAssetUpload);
  app.post('/api/v1/assets/upload-stage/:uploadId', express.raw({ type: '*/*', limit: '12mb' }), stageSignedAssetUpload);

  app.use(
    express.json({
      limit: '4mb',
      verify: (req, _res, buf) => {
        // Capture raw body for Meta X-Hub-Signature-256 webhook verification (§7)
        if (String(req.originalUrl || '').startsWith('/api/v1/webhooks/meta')) {
          req.rawBody = Buffer.from(buf);
        }
      },
    })
  );
  app.use(correlationMiddleware);

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'sm-management-api',
      version: '1.0.0',
      commit: env.gitCommit,
      environment: env.nodeEnv,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(openApiDocument);
  });

  app.get('/api/v1/assets/:assetId/file', serveSignedAssetFile);
  app.use('/api/v1/auth', authLimiter);
  app.use('/api/v1', apiLimiter);
  app.use('/api/v1', idempotencyMiddleware);

  // FR-SC-9: External Cron Scheduler Endpoint protected strictly by SCHEDULER_SECRET (no JWT_SECRET fallback)
  app.post('/api/v1/internal/scheduler/tick', async (req, res) => {
    const expected = String(process.env.SCHEDULER_SECRET || '').trim();
    const provided = String(req.headers['x-scheduler-secret'] || '').trim();
    if (!expected || provided !== expected) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or missing scheduler secret.' } });
    }
    const [{ runAllScheduledChecks }, { runWorkflow }] = await Promise.all([
      import('./services/schedulerService.js'),
      import('./services/workflowEngine.js'),
    ]);
    const result = await runAllScheduledChecks({
      ...(req.body?.tenantId ? { tenantId: req.body.tenantId } : {}),
      triggerSource: 'CRON',
      respectQuietHours: req.body?.respectQuietHours ?? true,
      runWorkflowFn: (wfId) => runWorkflow(wfId, req.correlationId),
    });
    res.json({ ok: true, ...result });
  });

  app.use('/api/v1', authRoutes);
  app.use('/api/v1', businessBrandRoutes);
  app.use('/api/v1', brainResearchRoutes);
  app.use('/api/v1', conversationRoutes);
  app.use('/api/v1', activityApprovalRoutes);
  app.use('/api/v1', strategyCampaignRoutes);
  app.use('/api/v1', contentAssetRoutes);
  app.use('/api/v1', performanceLearningRoutes);
  app.use('/api/v1', automationRoutes);

  app.use((req, res) => {
    res.status(404).json({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: `Endpoint ${req.method} ${req.originalUrl} does not exist.`,
        details: [],
        correlation_id: req.correlationId || 'unknown',
      },
    });
  });

  app.use(errorHandler);
  return app;
}
