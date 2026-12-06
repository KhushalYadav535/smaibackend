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

export const env = {
  port: Number(process.env.PORT || 5000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-in-production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  frontendUrl: cleanEnvUrlList(process.env.FRONTEND_URL, 'http://localhost:3000'),

  // Encryption & signed URLs
  tokenEncryptionKey: process.env.META_TOKEN_ENCRYPTION_KEY || '0'.repeat(64),

  // Social platform OAuth config (centrally managed; never sent to browser)
  meta: {
    appId: process.env.META_APP_ID || '',
    appSecret: process.env.META_APP_SECRET || '',
    graphApiVersion: process.env.META_GRAPH_API_VERSION || 'v26.0',
    redirectUri: cleanEnvUrl(process.env.META_REDIRECT_URI),
    webhookVerifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN || '',
  },
  linkedin: {
    clientId: process.env.Linkedin_Client_Id || '',
    clientSecret: process.env.Linkedin_Secret_Token || '',
    redirectUri: cleanEnvUrl(process.env.LINKEDIN_REDIRECT_URI || process.env.Linkedin_Redirect_Uri),
    scopes: String(process.env.LINKEDIN_SCOPES || 'openid profile email').trim(),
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
