import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function cleanEnvUrl(raw, fallback = '') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^=+/, '')
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/\/+$/, '');
  return cleaned || fallback;
}

function cleanEnvUrlList(raw, fallback = '') {
  const parts = String(raw ?? '')
    .split(',')
    .map((u) => cleanEnvUrl(u))
    .filter(Boolean);
  return parts.length > 0 ? parts.join(',') : fallback;
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

export function validateProductionSecurityEnv(config) {
  if ((config?.nodeEnv || nodeEnv) !== 'production') {
    return { valid: true, warnings: [] };
  }
  const secret = String(config?.jwtSecret || '').trim();
  const weakJwtPlaceholders = new Set([
    'dev-secret-change-in-production',
    'replace_with_a_strong_64_char_secret',
    'changeme',
    'secret',
  ]);
  if (!secret || weakJwtPlaceholders.has(secret) || secret.length < 16) {
    throw new Error(
      'CRITICAL SECURITY CONFIG: JWT_SECRET must be set to a strong non-default secret (>= 16 chars) in production.'
    );
  }
  const encKey = String(config?.tokenEncryptionKey || '').trim();
  if (!encKey || /^0+$/.test(encKey) || encKey.length < 32) {
    throw new Error(
      'CRITICAL SECURITY CONFIG: META_TOKEN_ENCRYPTION_KEY must be set to a strong non-zero key (>= 32 chars) in production.'
    );
  }
  return { valid: true, warnings: [] };
}

const resolvedJwtSecret =
  process.env.JWT_SECRET || (isProduction ? '' : 'dev-secret-change-in-production');
const resolvedTokenEncryptionKey =
  process.env.META_TOKEN_ENCRYPTION_KEY || (isProduction ? '' : '0'.repeat(64));

if (isProduction) {
  if (
    !resolvedJwtSecret ||
    ['dev-secret-change-in-production', 'replace_with_a_strong_64_char_secret'].includes(resolvedJwtSecret) ||
    resolvedJwtSecret.length < 16
  ) {
    throw new Error(
      'CRITICAL SECURITY CONFIG: JWT_SECRET must be set to a strong non-default secret in production.'
    );
  }
  if (!resolvedTokenEncryptionKey || /^0+$/.test(resolvedTokenEncryptionKey) || resolvedTokenEncryptionKey.length < 32) {
    console.error(
      '[SECURITY WARNING] META_TOKEN_ENCRYPTION_KEY is missing or weak in production; OAuth token encryption is disabled until configured.'
    );
  }
}

export const env = {
  port: Number(process.env.PORT || 5000),
  nodeEnv,
  gitCommit:
    String(
      process.env.RENDER_GIT_COMMIT ||
        process.env.VERCEL_GIT_COMMIT_SHA ||
        process.env.GIT_COMMIT ||
        ''
    )
      .trim()
      .slice(0, 7) || 'dev',
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: resolvedJwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  frontendUrl: cleanEnvUrlList(process.env.FRONTEND_URL, 'http://localhost:3000'),

  // Encryption & signed URLs (never falls back to static zeros in production)
  tokenEncryptionKey: resolvedTokenEncryptionKey,
  schedulerSecret: String(process.env.SCHEDULER_SECRET || '').trim(),
  publicBackendUrl: cleanEnvUrl(
    process.env.PUBLIC_BACKEND_URL || process.env.RENDER_EXTERNAL_URL || '',
    `http://localhost:${Number(process.env.PORT || 5000)}`
  ),
  mediaCdnBaseUrl: cleanEnvUrl(process.env.MEDIA_CDN_BASE_URL || ''),

  // Real image generation provider (defaults to OpenRouter google/gemini-nano-banana-2.1 when OPENROUTER_API_KEY is set;
  // falls back honestly to labelled TEMPLATE_SVG when disabled or unreachable)
  imageGen: (() => {
    const hasOpenRouter = Boolean(process.env.OPENROUTER_API_KEY);
    const hasOpenAI = Boolean(process.env.OPENAI_API_KEY);
    const provider = String(
      process.env.IMAGE_GEN_PROVIDER || (hasOpenRouter ? 'openrouter' : hasOpenAI ? 'openai' : 'openrouter')
    ).toLowerCase();
    const isOpenRouter = provider === 'openrouter';
    return {
      apiKey:
        process.env.IMAGE_GEN_API_KEY ||
        (isOpenRouter ? process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY : process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY) ||
        '',
      provider,
      baseUrl: cleanEnvUrl(
        process.env.IMAGE_GEN_BASE_URL ||
          (isOpenRouter
            ? process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1'
            : 'https://api.openai.com/v1')
      ),
      model:
        process.env.IMAGE_GEN_MODEL ||
        process.env.OPENROUTER_IMAGE_MODEL ||
        (isOpenRouter && hasOpenRouter ? 'google/gemini-nano-banana-2.1' : hasOpenAI ? 'gpt-image-1' : ''),
      fallbackModel:
        process.env.IMAGE_GEN_FALLBACK_MODEL ||
        (isOpenRouter && hasOpenRouter ? 'google/gemini-3.1-flash-lite-image' : ''),
      timeoutMs: Number(process.env.IMAGE_GEN_TIMEOUT_MS || 45000),
    };
  })(),

  // Social platform OAuth config (centrally managed; never sent to browser)
  meta: {
    appId: process.env.META_APP_ID || '',
    appSecret: process.env.META_APP_SECRET || '',
    graphApiVersion: process.env.META_GRAPH_API_VERSION || 'v26.0',
    redirectUri: cleanEnvUrl(process.env.META_REDIRECT_URI),
    scopes: String(process.env.META_SCOPES || '').trim(),
    webhookVerifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN || '',
  },
  linkedin: {
    clientId: process.env.Linkedin_Client_Id || '',
    clientSecret: String(process.env.Linkedin_Secret_Token || '').trim().replace(/^["']|["']$/g, ''),
    redirectUri: cleanEnvUrl(process.env.LINKEDIN_REDIRECT_URI || process.env.Linkedin_Redirect_Uri),
    scopes: String(process.env.LINKEDIN_SCOPES || 'openid profile email').trim(),
    apiVersion: String(process.env.LINKEDIN_API_VERSION || '202611').trim(),
  },

  // OpenRouter AI Gateway
  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY || '',
    baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    defaultModel: process.env.OPENROUTER_DEFAULT_MODEL || 'openai/gpt-4o-mini',
    replyModel: process.env.OPENROUTER_REPLY_MODEL || 'openai/gpt-4o-mini',
    contentModel: process.env.OPENROUTER_CONTENT_MODEL || 'openai/gpt-4o-mini',
    classificationModel: process.env.OPENROUTER_CLASSIFICATION_MODEL || 'openai/gpt-4o-mini',
    fallbackModel: process.env.OPENROUTER_FALLBACK_MODEL || 'meta-llama/llama-3.3-70b-instruct',
    timeoutMs: Number(process.env.OPENROUTER_TIMEOUT_MS || 30000),
  },

  storageDir: process.env.STORAGE_DIR
    ? path.resolve(process.env.STORAGE_DIR)
    : path.resolve(__dirname, '../../storage/uploads'),
};
