export interface GeocodeBudgetStore {
  status: string;
  eval(script: string, keyCount: number, key: string, limit: number, start: number, end: number): Promise<unknown>;
}

// Reserve before sending, so ambiguous failures cannot give a billable request back.
const RESERVE_REQUEST = `
local now = tonumber(redis.call('TIME')[1])
if now < tonumber(ARGV[2]) or now >= tonumber(ARGV[3]) then return 0 end
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count < 0 or count >= tonumber(ARGV[1]) then return 0 end
redis.call('INCR', KEYS[1])
redis.call('EXPIREAT', KEYS[1], ARGV[3])
return 1
`;

export async function reserveMapboxGeocode(
  store: GeocodeBudgetStore | undefined,
  keyPrefix: string,
  limit: number | undefined,
  now = new Date(),
  waitMs = 1000,
): Promise<boolean> {
  if (store?.status !== 'ready' || !limit || !Number.isSafeInteger(limit) || limit < 1) return false;
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = Date.UTC(year, month, 1) / 1000;
  const end = Date.UTC(year, month + 1, 1) / 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (await Promise.race([
      store.eval(RESERVE_REQUEST, 1, `${keyPrefix}:${start}`, limit, start, end),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); }),
    ])) === 1;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
