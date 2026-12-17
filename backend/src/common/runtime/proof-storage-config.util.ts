export type ProofStorageMode = 'local' | 'r2';

export type R2ProofStorageConfig = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

const configValue = (env: NodeJS.ProcessEnv, primary: string, alias: string) =>
  String(env[primary] || '').trim() || String(env[alias] || '').trim();

export function getProofStorageMode(env: NodeJS.ProcessEnv = process.env): ProofStorageMode | null {
  const mode = String(env.STORAGE_MODE || '').trim().toLowerCase();
  if (mode === 'local') return 'local';
  if (mode === 'r2' || mode === 'object') return 'r2';
  return null;
}

export function getR2ProofStorageConfig(env: NodeJS.ProcessEnv = process.env): R2ProofStorageConfig | null {
  const endpoint = configValue(env, 'R2_ENDPOINT', 'CLOUDFLARE_R2_ENDPOINT');
  const bucket = configValue(env, 'R2_BUCKET', 'CLOUDFLARE_R2_BUCKET');
  const accessKeyId = configValue(env, 'R2_ACCESS_KEY_ID', 'CLOUDFLARE_R2_ACCESS_KEY_ID');
  const secretAccessKey = configValue(env, 'R2_SECRET_ACCESS_KEY', 'CLOUDFLARE_R2_SECRET_ACCESS_KEY');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint: endpoint.replace(/\/+$/, ''), bucket, accessKeyId, secretAccessKey };
}

const validR2Endpoint = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch {
    return false;
  }
};

export function getMissingProofStorageConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  const mode = getProofStorageMode(env);
  if (!mode) return ['STORAGE_MODE=local or r2'];
  if (mode === 'local') return [];

  const requirements = [
    ['R2_ENDPOINT', 'CLOUDFLARE_R2_ENDPOINT'],
    ['R2_BUCKET', 'CLOUDFLARE_R2_BUCKET'],
    ['R2_ACCESS_KEY_ID', 'CLOUDFLARE_R2_ACCESS_KEY_ID'],
    ['R2_SECRET_ACCESS_KEY', 'CLOUDFLARE_R2_SECRET_ACCESS_KEY'],
  ] as const;
  const missing: string[] = requirements
    .filter(([primary, alias]) => !configValue(env, primary, alias))
    .map(([primary]) => primary);
  const endpoint = configValue(env, 'R2_ENDPOINT', 'CLOUDFLARE_R2_ENDPOINT');
  if (endpoint && !validR2Endpoint(endpoint)) {
    missing.push('R2_ENDPOINT (HTTPS URL or loopback HTTP URL)');
  }
  return missing;
}

export function assertProofStorageConfig(env: NodeJS.ProcessEnv = process.env): void {
  const missing = getMissingProofStorageConfig(env);
  if (missing.length > 0) {
    throw new Error(`Missing required proof storage config: ${missing.join(', ')}`);
  }
}
