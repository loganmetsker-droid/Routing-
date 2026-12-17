export function assertP0Target(env) {
  const url = new URL(env.TROVAN6_TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(url.pathname) || url.search || url.hash || !url.port) {
    throw new Error('P0 requires an explicit loopback audit PostgreSQL URL');
  }
  if (env.DATABASE_URL !== env.TROVAN6_TEST_DATABASE_URL || env.DATABASE_HOST !== url.hostname ||
      env.DATABASE_PORT !== url.port || env.DATABASE_NAME !== url.pathname.slice(1) ||
      env.DATABASE_USER !== decodeURIComponent(url.username) || env.DATABASE_PASSWORD !== decodeURIComponent(url.password)) {
    throw new Error('P0 PostgreSQL connection settings must match');
  }
  const redis = new URL(env.REDIS_URL);
  if (redis.protocol !== 'redis:' || redis.hostname !== '127.0.0.1' || !redis.port || redis.search || redis.hash) {
    throw new Error('P0 requires loopback Redis');
  }
  const optimizer = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(env.TROVAN6_TEST_ROUTING_SERVICE_URL || '');
  if (!optimizer || Number(optimizer[1]) > 65535 ||
      env.ROUTING_SERVICE_URL !== env.TROVAN6_TEST_ROUTING_SERVICE_URL) {
    throw new Error('P0 requires a matching loopback-only routing service URL');
  }
  if (env.ROUTING_SERVICE_INTERNAL_TOKEN !== 'trovan6_p0_only_optimizer_token') {
    throw new Error('P0 requires the disposable routing service token');
  }
  if (env.NODE_ENV !== 'test' || env.AUTH_SESSION_ENFORCEMENT !== 'true' || env.ENABLE_SCHEDULER !== '0') {
    throw new Error('P0 test runtime must enforce sessions and disable scheduled work');
  }
}
