import { isRecord } from '@shared/contracts';

// The Nest HTTP interceptor encodes the first domain list as items/total
// alongside cursor, support-session, and other response metadata.
export function restoreStaffList<T extends object>(data: unknown, name: keyof T & string): T {
  if (isRecord(data)) {
    if (!Object.hasOwn(data, 'items') && Array.isArray(data[name])) return data as T;
    const { items, total, ...metadata } = data;
    if (!Object.hasOwn(metadata, name) && Array.isArray(items) && total === items.length) {
      return { ...metadata, [name]: items } as T;
    }
  }
  throw new Error('Staff list readback did not match the expected response.');
}
