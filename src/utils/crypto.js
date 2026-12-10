import crypto from 'crypto';
import net from 'net';
import { env } from '../config/env.js';

function getAesKey() {
  const raw = String(env.tokenEncryptionKey || '').trim();
  if (env.nodeEnv === 'production' && (!raw || /^0+$/.test(raw) || raw.length < 32)) {
    throw new Error(
      'META_TOKEN_ENCRYPTION_KEY must be configured with a strong non-zero key in production.'
    );
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

export function encryptSecret(plaintext) {
  if (!plaintext) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload) {
  if (!payload) return null;
  const [ivHex, tagHex, dataHex] = payload.split(':');
  if (!ivHex || !tagHex || !dataHex) return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', getAesKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return decrypted.toString('utf8');
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Generates an HMAC-signed expiring URL query string for private creative assets.
 */
export function signAssetUrl(assetId, tenantId, ttlSeconds = 3600) {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${assetId}:${tenantId}:${expires}`;
  const sig = crypto.createHmac('sha256', env.jwtSecret).update(payload).digest('hex');
  return `/api/v1/assets/${assetId}/file?tenant=${encodeURIComponent(tenantId)}&expires=${expires}&sig=${sig}`;
}

export function verifyAssetSignature(assetId, tenantId, expires, sig) {
  if (!assetId || !tenantId || !expires || !sig) return false;
  const expNum = Number(expires);
  if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const payload = `${assetId}:${tenantId}:${expNum}`;
  const expected = crypto.createHmac('sha256', env.jwtSecret).update(payload).digest('hex');
  if (expected.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

/**
 * Validates file signatures (magic bytes) against allowed MIME types and extensions.
 */
export function validateFileSignature(buffer, mimetype, originalname) {
  if (!buffer || buffer.length === 0) {
    return { valid: false, reason: 'Empty file buffer.' };
  }
  const ext = (originalname.split('.').pop() || '').toLowerCase();

  // Images: PNG, JPEG, WebP
  if (mimetype === 'image/png' || ext === 'png') {
    const isPng =
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a;
    return isPng ? { valid: true, detectedType: 'image/png' } : { valid: false, reason: 'Invalid PNG file signature.' };
  }

  if (mimetype === 'image/jpeg' || mimetype === 'image/jpg' || ext === 'jpg' || ext === 'jpeg') {
    const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    return isJpeg ? { valid: true, detectedType: 'image/jpeg' } : { valid: false, reason: 'Invalid JPEG file signature.' };
  }

  if (mimetype === 'image/webp' || ext === 'webp') {
    const riff = buffer.subarray(0, 4).toString('ascii') === 'RIFF';
    const webp = buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    return riff && webp ? { valid: true, detectedType: 'image/webp' } : { valid: false, reason: 'Invalid WebP file signature.' };
  }

  // Documents: PDF, TXT, MD, CSV, JSON
  if (mimetype === 'application/pdf' || ext === 'pdf') {
    const isPdf = buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    return isPdf ? { valid: true, detectedType: 'application/pdf' } : { valid: false, reason: 'Invalid PDF file signature.' };
  }

  if (['txt', 'md', 'csv', 'json'].includes(ext)) {
    // Reject obvious binary executables (MZ, ELF, Mach-O)
    const head2 = buffer.subarray(0, 2).toString('ascii');
    const head4 = buffer.subarray(0, 4).toString('hex');
    if (head2 === 'MZ' || head4 === '7f454c46') {
      return { valid: false, reason: 'Executable binary disguised as text document.' };
    }
    return { valid: true, detectedType: mimetype || 'text/plain' };
  }

  return { valid: false, reason: `Unsupported file type: .${ext} (${mimetype})` };
}

/**
 * Validates external URLs against SSRF / private IP ranges.
 */
export function validateSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'Invalid URL format.' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { valid: false, reason: 'Only http and https URLs are permitted.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { valid: false, reason: 'Private or loopback hostnames are not permitted.' };
  }
  if (net.isIPv4(host)) {
    const parts = host.split('.').map(Number);
    if (
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 169 && parts[1] === 254)
    ) {
      return { valid: false, reason: 'Private IPv4 ranges are not permitted.' };
    }
  }
  return { valid: true, url: parsed.toString(), hostname: host };
}
