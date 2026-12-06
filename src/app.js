import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import { openApiDocument } from './config/openapi.js';
import { correlationMiddleware } from './middleware/correlation.js';
import { errorHandler } from './middleware/errorHandler.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import authRoutes from './routes/authRoutes.js';
import businessBrandRoutes from './routes/businessBrandRoutes.js';
import brainResearchRoutes from './routes/brainResearchRoutes.js';
import conversationRoutes from './routes/conversationRoutes.js';
import activityApprovalRoutes from './routes/activityApprovalRoutes.js';
import strategyCampaignRoutes from './routes/strategyCampaignRoutes.js';
import contentAssetRoutes, { serveSignedAssetFile, stageSignedAssetUpload } from './routes/contentAssetRoutes.js';
import performanceLearningRoutes from './routes/performanceLearningRoutes.js';

export function createApp() {
  const app = express();
  const isTest = process.env.NODE_ENV === 'test';
  const authLimiter = createRateLimiter({ windowMs: 60_000, max: isTest ? 500 : 40, keyPrefix: 'auth' });
  const apiLimiter = createRateLimiter({ windowMs: 60_000, max: isTest ? 2000 : 240, keyPrefix: 'api' });

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(
    cors({
      origin: [env.frontendUrl, 'http://127.0.0.1:3000'],
      credentials: true,
    })
  );

  // Raw binary upload staging route (signed URL, no auth header required) BEFORE express.json()
  app.put('/api/v1/assets/upload-stage/:uploadId', express.raw({ type: '*/*', limit: '12mb' }), stageSignedAssetUpload);
  app.post('/api/v1/assets/upload-stage/:uploadId', express.raw({ type: '*/*', limit: '12mb' }), stageSignedAssetUpload);

  app.use(express.json({ limit: '4mb' }));
  app.use(correlationMiddleware);

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'sm-management-api',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(openApiDocument);
  });

  app.get('/api/v1/assets/:assetId/file', serveSignedAssetFile);
  app.use('/api/v1/auth', authLimiter);
  app.use('/api/v1', apiLimiter);
  app.use('/api/v1', authRoutes);
  app.use('/api/v1', businessBrandRoutes);
  app.use('/api/v1', brainResearchRoutes);
  app.use('/api/v1', conversationRoutes);
  app.use('/api/v1', activityApprovalRoutes);
  app.use('/api/v1', strategyCampaignRoutes);
  app.use('/api/v1', contentAssetRoutes);
  app.use('/api/v1', performanceLearningRoutes);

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
