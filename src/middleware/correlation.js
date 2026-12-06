import { v4 as uuidv4 } from 'uuid';

export function correlationMiddleware(req, res, next) {
  const correlationId = req.headers['x-correlation-id'] || uuidv4();
  req.correlationId = String(correlationId);
  res.setHeader('X-Correlation-Id', req.correlationId);

  const start = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - start;
    // Structured observability log without exposing secrets or request bodies
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
        correlation_id: req.correlationId,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        duration_ms: durationMs,
        tenant_id: req.auth?.tenantId || null,
        user_id: req.auth?.userId || null,
      })
    );
  });

  next();
}
