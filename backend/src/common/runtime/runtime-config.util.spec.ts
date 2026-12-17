import { describe, expect, it } from 'vitest';
import { getMissingRuntimeConfig } from './runtime-config.util';
import { assertProofStorageConfig, getMissingProofStorageConfig } from './proof-storage-config.util';

const baseHostedEnv = {
  NODE_ENV: 'staging',
  JWT_SECRET: 'configured',
  FRONTEND_URL: 'https://staging.example.test',
  DATABASE_URL: 'postgres://example.invalid/app',
  ROUTING_SERVICE_INTERNAL_TOKEN: 'configured',
  GEOCODING_PROVIDER: 'mapbox',
  GEOCODING_API_KEY: 'configured',
  GEOCODING_PERMANENT_ENABLED: 'true',
  GEOCODING_MONTHLY_REQUEST_LIMIT: '100',
  ERROR_MONITORING_WEBHOOK_URL: 'https://monitoring.example.test/events',
  ACCESS_CODE_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
  POSTMARK_SERVER_TOKEN: 'configured',
  POSTMARK_FROM_EMAIL: 'notifications@example.test',
  LEAD_INTAKE_EMAIL: 'operator@example.test',
  LEAD_INTAKE_FROM_EMAIL: 'notifications@example.test',
  POSTMARK_WEBHOOK_USERNAME: 'postmark',
  POSTMARK_WEBHOOK_PASSWORD: 'configured',
  POSTMARK_BOUNCE_HASH_KEY: 'a'.repeat(32),
  TROVAN_OPERATOR_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000001',
  TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_trovan_staff',
  STORAGE_MODE: 'r2',
  R2_ENDPOINT: 'https://storage.example.test',
  R2_BUCKET: 'proofs',
  R2_ACCESS_KEY_ID: 'configured',
  R2_SECRET_ACCESS_KEY: 'configured',
};

describe('runtime config launch gates', () => {
  it('rejects the previously shipped Compose JWT placeholder', () => {
    expect(getMissingRuntimeConfig({
      ...baseHostedEnv,
      JWT_SECRET: 'your-super-secret-jwt-key-change-in-production',
      METRICS_TOKEN: 'configured',
    } as NodeJS.ProcessEnv)).toContain('JWT_SECRET (replace the shipped placeholder)');
  });

  it('requires METRICS_TOKEN in staging', () => {
    expect(getMissingRuntimeConfig(baseHostedEnv as NodeJS.ProcessEnv)).toContain(
      'METRICS_TOKEN',
    );
  });

  it('requires METRICS_TOKEN in production', () => {
    expect(
      getMissingRuntimeConfig({
        ...baseHostedEnv,
        NODE_ENV: 'production',
      } as NodeJS.ProcessEnv),
    ).toContain('METRICS_TOKEN');
  });

  it('accepts hosted runtime config when metrics is token-protected', () => {
    expect(
      getMissingRuntimeConfig({
        ...baseHostedEnv,
        METRICS_TOKEN: 'configured',
      } as NodeJS.ProcessEnv),
    ).toEqual([]);
  });

  it.each(['staging', 'production'])('rejects local password login in %s', (nodeEnv) => {
    expect(getMissingRuntimeConfig({
      ...baseHostedEnv,
      NODE_ENV: nodeEnv,
      METRICS_TOKEN: 'configured',
      ALLOW_LOCAL_AUTH: 'true',
    } as NodeJS.ProcessEnv)).toContain('ALLOW_LOCAL_AUTH=false for hosted environments');
  });

  it.each(['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'])
    ('rejects R2-mode startup with missing %s', (name) => {
      const env = {
        ...baseHostedEnv,
        METRICS_TOKEN: 'configured',
        [name]: '',
      } as NodeJS.ProcessEnv;
      const missing = getMissingRuntimeConfig(env);
      expect(missing).toContain(name);
      expect(() => assertProofStorageConfig(env)).toThrow(name);
    });

  it('requires an explicit storage mode and accepts explicit local development', () => {
    expect(getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      STORAGE_MODE: '',
    } as NodeJS.ProcessEnv)).toContain('STORAGE_MODE=local or r2');
    expect(getMissingRuntimeConfig({
      ...baseHostedEnv,
      NODE_ENV: 'development',
      METRICS_TOKEN: 'configured',
      STORAGE_MODE: 'local',
      R2_ENDPOINT: '',
      R2_BUCKET: '',
      R2_ACCESS_KEY_ID: '',
      R2_SECRET_ACCESS_KEY: '',
    } as NodeJS.ProcessEnv)).not.toContain('R2_ENDPOINT');
  });

  it('does not start hosted service in local proof-storage mode', () => {
    expect(getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      STORAGE_MODE: 'local',
    } as NodeJS.ProcessEnv)).toContain('STORAGE_MODE=r2 for hosted environments');
  });

  it('accepts complete R2/object settings and rejects an invalid endpoint before startup', () => {
    const env = { ...baseHostedEnv, STORAGE_MODE: 'object' } as NodeJS.ProcessEnv;
    expect(getMissingProofStorageConfig(env)).toEqual([]);
    expect(() => assertProofStorageConfig(env)).not.toThrow();
    expect(getMissingProofStorageConfig({
      ...env,
      R2_ENDPOINT: 'http://storage.example.test',
    } as NodeJS.ProcessEnv)).toContain('R2_ENDPOINT (HTTPS URL or loopback HTTP URL)');
  });

  it('requires routing-service internal auth in hosted environments', () => {
    const missing = getMissingRuntimeConfig({
      ...baseHostedEnv,
      ROUTING_SERVICE_INTERNAL_TOKEN: '',
      METRICS_TOKEN: 'configured',
    } as NodeJS.ProcessEnv);

    expect(missing).toContain('ROUTING_SERVICE_INTERNAL_TOKEN');
  });

  it('requires a production geocoder in hosted environments', () => {
    const missing = getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      GEOCODING_PROVIDER: 'nominatim',
      GEOCODING_API_KEY: '',
    } as NodeJS.ProcessEnv);

    expect(missing).toContain('GEOCODING_PROVIDER=mapbox');
    expect(missing).toContain('GEOCODING_API_KEY');
  });

  it('requires error monitoring in hosted environments', () => {
    const missing = getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      ERROR_MONITORING_WEBHOOK_URL: '',
    } as NodeJS.ProcessEnv);

    expect(missing).toContain('ERROR_MONITORING_WEBHOOK_URL');
  });

  it('requires authenticated Postmark bounce handling in hosted environments', () => {
    const missing = getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      POSTMARK_WEBHOOK_PASSWORD: '',
      POSTMARK_BOUNCE_HASH_KEY: 'short',
    } as NodeJS.ProcessEnv);

    expect(missing).toContain('POSTMARK_WEBHOOK_PASSWORD');
    expect(missing).toContain('POSTMARK_BOUNCE_HASH_KEY (at least 32 characters)');
  });

  it('requires a separately approved Trovan operator organization and WorkOS identity', () => {
    const missing = getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      TROVAN_OPERATOR_ORGANIZATION_ID: '',
      TROVAN_OPERATOR_WORKOS_USER_IDS: ' , ',
    } as NodeJS.ProcessEnv);
    expect(missing).toContain('TROVAN_OPERATOR_ORGANIZATION_ID');
    expect(missing).toContain('TROVAN_OPERATOR_WORKOS_USER_IDS');
  });

  it('requires a valid access-code encryption key in hosted environments', () => {
    const missing = getMissingRuntimeConfig({
      ...baseHostedEnv,
      METRICS_TOKEN: 'configured',
      ACCESS_CODE_ENCRYPTION_KEY: 'too-short',
    } as NodeJS.ProcessEnv);

    expect(missing).toContain(
      'ACCESS_CODE_ENCRYPTION_KEY (32-byte base64 or 64-char hex)',
    );
  });
});
