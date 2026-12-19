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

  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      correlation_id: correlationId,
      message: err?.message || 'Unhandled server error',
    })
  );

  return res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred while processing the request.',
      details: [],
      correlation_id: correlationId,
    },
  });
}
