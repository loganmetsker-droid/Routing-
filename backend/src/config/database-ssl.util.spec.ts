import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { createServer, connect } from 'tls';
import { createRequire } from 'module';
import { ConfigService } from '@nestjs/config';
import { databaseTransport } from './database-ssl.util';
import { databaseConfig } from './database.config';

vi.mock('dotenv', () => ({ config: () => ({}) }));

describe('shared PostgreSQL TLS policy', () => {
  let directory: string;
  let caPath: string;
  let server: ReturnType<typeof createServer>;
  let port: number;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'trovan-tls-test-'));
    caPath = join(directory, 'ca.pem');
    // Disposable test identity only; key contents never enter reports/logs.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
      '-keyout', join(directory, 'key.pem'), '-out', caPath], { stdio: 'ignore' });
    server = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(caPath) }, (socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (directory) rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  function handshake(ssl: any, servername = 'localhost') {
    return new Promise<void>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port, ...ssl, servername });
      socket.setTimeout(2000, () => socket.destroy(new Error('TLS timeout')));
      socket.once('secureConnect', () => { socket.end(); resolve(); });
      socket.once('error', reject);
    });
  }
  it('accepts an explicitly trusted CA and rejects unknown and wrong-host peers', async () => {
    const trusted = databaseTransport({ databaseUrl: 'postgresql://localhost/test', caPath }).ssl;
    await expect(handshake(trusted)).resolves.toBeUndefined();
    await expect(handshake(databaseTransport({ host: 'remote.test' }).ssl)).rejects.toThrow();
    await expect(handshake(trusted, 'wrong.test')).rejects.toThrow();
  });
  it('never lets URL TLS parameters replace verified trust in pg', () => {
    const { Client } = createRequire(join(process.cwd(), 'package.json'))('pg');
    for (const suffix of ['sslmode=require', 'sslmode=no-verify', 'ssl=no-verify', 'sslmode=prefer&uselibpqcompat=true']) {
      const transport = databaseTransport({ databaseUrl: `postgresql://remote.test/test?${suffix}`, caPath });
      const client = new Client({ connectionString: transport.url, ssl: transport.ssl });
      expect(client.connectionParameters.ssl).toEqual({ rejectUnauthorized: true, ca: readFileSync(caPath, 'utf8') });
    }
  });
  it('allows plaintext only on local non-production connections and rejects bypasses', () => {
    expect(databaseTransport({ host: 'localhost', nodeEnv: 'test' }).ssl).toBe(false);
    expect(databaseTransport({ host: 'localhost', nodeEnv: 'production' }).ssl).toEqual({ rejectUnauthorized: true });
    expect(() => databaseTransport({ allowSelfSigned: true })).toThrow('DB_SSL_CA_PATH');
    for (const suffix of ['sslmode=disable', 'ssl=false', 'sslrootcert=/tmp/cert']) {
      expect(() => databaseTransport({ databaseUrl: `postgresql://remote.test/test?${suffix}` })).toThrow();
    }
    expect(() => databaseTransport({ databaseUrl: 'not-a-database-url' })).toThrow('Invalid PostgreSQL URL');
  });
  it('enforces certificate verification for hosted staging even with a loopback hostname', async () => {
    const runtime = databaseConfig(new ConfigService({
      NODE_ENV: 'staging', DATABASE_URL: 'postgresql://localhost/test',
    }));
    expect(runtime.ssl).toEqual({ rejectUnauthorized: true });
    expect(() => databaseTransport({
      databaseUrl: 'postgresql://localhost/test?sslmode=disable', nodeEnv: 'staging',
    })).toThrow('TLS cannot be disabled');
    const trusted = databaseTransport({ host: 'localhost', nodeEnv: 'staging', caPath });
    await expect(handshake(trusted.ssl)).resolves.toBeUndefined();
    await expect(handshake(trusted.ssl, 'wrong.test')).rejects.toThrow();
  });
  it('runtime and both pre-deploy clients use the same options and pass real TLS checks', async () => {
    const env = { DATABASE_URL: 'postgresql://localhost/test?sslmode=require', NODE_ENV: 'test', DB_SSL_CA_PATH: caPath, DB_SSL_ALLOW_SELF_SIGNED: 'false' };
    Object.entries(env).forEach(([key, value]) => vi.stubEnv(key, value));
    const require = createRequire(join(process.cwd(), 'package.json'));
    const runner = require('./run-migration.js');
    const expected = databaseTransport({ databaseUrl: env.DATABASE_URL, caPath });
    const runtime: any = databaseConfig(new ConfigService(env));
    const cli = (await import('../data-source')).AppDataSource;
    expect(runtime.url).toBe(expected.url);
    expect((cli.options as any).url).toBe(expected.url);
    for (const ssl of [runtime.ssl, runtime.extra.ssl, (cli.options as any).ssl, runner.migrationTransport().ssl, runner.createTypeOrmDataSource().options.ssl]) {
      expect(ssl).toEqual(expected.ssl);
      await expect(handshake(ssl)).resolves.toBeUndefined();
      await expect(handshake(ssl, 'wrong.test')).rejects.toThrow();
    }
    vi.unstubAllEnvs();
  });
});
