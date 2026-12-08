const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Nest wraps these responses in { data, meta, error }. Accept a raw health
// record from older releases during rollback, but never fall back to top-level
// fields on a malformed or conflicting envelope.
function readBackendHealth(payload) {
  if (!isRecord(payload) || payload.error != null) return null;
  if (!Object.hasOwn(payload, 'data')) return payload;
  if (Object.hasOwn(payload, 'status') || Object.hasOwn(payload, 'runtime')) return null;
  return isRecord(payload.data) ? payload.data : null;
}

export function isBackendReady(payload) {
  return readBackendHealth(payload)?.status === 'ok';
}

export function readBackendReleaseSha(payload) {
  const sha = readBackendHealth(payload)?.runtime?.release?.sha;
  return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}
