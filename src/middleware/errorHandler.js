import { ZodError } from 'zod';
import { AppError } from '../utils/errors.js';

export function errorHandler(err, req, res, _next) {
  const correlationId = req.correlationId || 'unknown';

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    const readable = details
      .slice(0, 3)
      .map((d) => `${d.path || 'field'}: ${d.message}`)
      .join('; ');
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: readable ? `Validation failed: ${readable}` : 'The request could not be validated.',
        details,
        correlation_id: correlationId,
      },
    });
  }

  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details || [],
        correlation_id: correlationId,
      },
    });
  }

  // Multer upload errors
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      error: {
        code: 'FILE_TOO_LARGE',
        message: 'Uploaded file exceeds the maximum allowed size (10 MB).',
        details: [],
        correlation_id: correlationId,
      },
    });
  }

  const errMsg = String(err?.message || '');
  const prismaCode = err?.code;

  // Map Prisma & database errors to specific, actionable responses (Z90: never mask with bare generic copy)
  if (prismaCode === 'P2002') {
    const target = Array.isArray(err?.meta?.target) ? err.meta.target.join(', ') : String(err?.meta?.target || 'record');
    return res.status(409).json({
      error: {
        code: 'CONFLICT',
        message: `A duplicate record already exists (${target}). Refresh and try again.`,
        details: [{ path: target, message: 'Unique constraint conflict' }],
        correlation_id: correlationId,
      },
    });
  }
  if (prismaCode === 'P2003') {
    const field = String(err?.meta?.field_name || 'reference');
    return res.status(400).json({
      error: {
        code: 'INVALID_REFERENCE',
        message: `Referenced record for "${field}" does not exist or was deleted.`,
        details: [{ path: field, message: 'Foreign key constraint failed' }],
        correlation_id: correlationId,
      },
    });
  }
  if (prismaCode === 'P2025') {
    return res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'The requested record was not found or has already been removed.',
        details: [],
        correlation_id: correlationId,
      },
    });
  }
  if (
    prismaCode === 'P2028' ||
    prismaCode === 'P1001' ||
    prismaCode === 'P1002' ||
    prismaCode === 'P1008' ||
    prismaCode === 'P1017' ||
    /server has closed the connection|connectionreset|can't reach database server|timed out/i.test(errMsg)
  ) {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        correlation_id: correlationId,
        code: prismaCode || 'DB_TRANSIENT',
        message: errMsg || 'Transient database connection error',
      })
    );
    return res.status(503).json({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: `Database connection interrupted or timed out (${prismaCode || 'transient disconnect'}). Please retry in a moment (ref: ${correlationId}).`,
        details: [],
        correlation_id: correlationId,
      },
    });
  }

  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      correlation_id: correlationId,
      name: err?.name || 'Error',
      message: errMsg || 'Unhandled server error',
    })
  );

  const safeHint = errMsg
    ? errMsg
        .replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]')
        .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180)
    : 'No error detail returned';

  return res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: `Request failed on server (${err?.name || 'Error'}: ${safeHint}) [ref: ${correlationId}].`,
      details: [],
      correlation_id: correlationId,
    },
  });
}
