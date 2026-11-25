import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const root = path.resolve(process.env.TESTINGAGENT_ROOT || process.cwd());
export const state = path.join(root, '.state');
export const secretDir = path.join(root, '.secrets');
fs.mkdirSync(state, {recursive: true, mode: 0o700});
fs.mkdirSync(secretDir, {recursive: true, mode: 0o700});

export function privateJson(name: string, value: unknown) {
  const p = path.join(secretDir, name);
  fs.writeFileSync(p, JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
  fs.chmodSync(p, 0o600);
  return p;
}

const runtimeFile = path.join(secretDir, 'runtime.json');
if (!fs.existsSync(runtimeFile))
  privateJson('runtime.json', {
    adminToken: crypto.randomBytes(32).toString('hex'),
    databasePassword: crypto.randomBytes(24).toString('hex'),
    s3AccessKey: 'testingagent',
    s3SecretKey: crypto.randomBytes(24).toString('hex'),
    grafanaPassword: crypto.randomBytes(24).toString('hex'),
    resticPassword: crypto.randomBytes(32).toString('hex'),
  });
export const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://127.0.0.1:18401',
  'http://localhost:18401',
  'http://127.0.0.1:18400',
  'http://localhost:18400',
  'https://localhost:18443',
];

/** Comma-separated bare origins (scheme://host[:port]); defaults keep Phase 1 behavior. */
export function parseAllowedOrigins(value: string | undefined): string[] {
  if (!value?.trim()) return DEFAULT_ALLOWED_ORIGINS;
  return value
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      const origin = new URL(s).origin;
      if (origin !== s.replace(/\/$/, '')) throw Error('ALLOWED_ORIGINS entries must be bare origins: ' + s);
      return origin;
    });
}

export const config = {
  port: Number(process.env.PORT || 18401),
  host: process.env.HOST || '127.0.0.1',
  databaseUrl: process.env.DATABASE_URL || `postgresql://testingagent:${runtime.databasePassword}@127.0.0.1:15432/testingagent`,
  s3Endpoint: process.env.S3_ENDPOINT || 'http://127.0.0.1:18333',
  bucket: process.env.S3_BUCKET || 'testingagent-evidence',
  baoUrl: process.env.BAO_ADDR || 'http://127.0.0.1:18200',
  openrouterUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
  publicUrl: process.env.PUBLIC_URL || 'http://127.0.0.1:18401',
  allowedOrigins: parseAllowedOrigins(process.env.ALLOWED_ORIGINS),
  artifactMaxBytes: Number(process.env.ARTIFACT_MAX_BYTES || 2 * 1024 ** 3),
  baoRenewIntervalMs: Number(process.env.BAO_RENEW_INTERVAL_MS || 12 * 3600 * 1000),
};

export const digest = (v: string | Buffer) => crypto.createHash('sha256').update(v).digest('hex');

export function equal(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function redact(v: string) {
  return v
    .replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bxpl_[A-Za-z0-9._-]{12,}/g, '[REDACTED-EXPLABS-KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
    .replace(/\bAQ\.[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
    .replace(/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-JWT]');
}

fs.chmodSync(state, 0o700);
