import { readFileSync } from 'fs';

/** One trust policy for Nest, TypeORM CLI and the pre-deploy pg client. */
export function databaseTransport(options: {
  databaseUrl?: string;
  host?: string;
  nodeEnv?: string;
  caPath?: string;
  allowSelfSigned?: boolean;
}) {
  if (options.allowSelfSigned) {
    throw new Error('DB_SSL_ALLOW_SELF_SIGNED is unsupported; configure DB_SSL_CA_PATH instead');
  }
  let parsed: URL | undefined;
  if (options.databaseUrl) {
    try {
      parsed = new URL(options.databaseUrl);
      if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error();
    } catch {
      throw new Error('Invalid PostgreSQL URL');
    }
  }
  const host = (parsed?.hostname || options.host || 'localhost').toLowerCase();
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  const mode = parsed?.searchParams.get('sslmode');
  const sslFlag = parsed?.searchParams.get('ssl');
  const hosted = options.nodeEnv === 'production' || options.nodeEnv === 'staging';
  const required = !local || hosted || Boolean(options.caPath) ||
    Boolean(sslFlag && sslFlag !== 'false') ||
    Boolean(mode && mode !== 'disable');
  if (required && (mode === 'disable' || parsed?.searchParams.get('ssl') === 'false')) {
    throw new Error('TLS cannot be disabled for this PostgreSQL connection');
  }
  // pg parses URL TLS parameters after explicit options and can replace trust settings.
  // Keep trust exclusively in this policy; do not load keys/certificates from URL paths.
  for (const key of ['sslcert', 'sslkey', 'sslrootcert']) {
    if (parsed?.searchParams.has(key)) throw new Error('Use DB_SSL_CA_PATH, not URL TLS certificate parameters');
  }
  for (const key of ['ssl', 'sslmode', 'uselibpqcompat']) parsed?.searchParams.delete(key);
  const ssl = required ? {
    rejectUnauthorized: true as const,
    ...(options.caPath ? { ca: readFileSync(options.caPath, 'utf8') } : {}),
  } : false as const;
  return { url: parsed?.toString(), ssl };
}
