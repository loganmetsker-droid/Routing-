import { isApiListData, isRecord, unwrapApiData } from '@shared/contracts';

// The Nest HTTP interceptor normalizes named collection properties to items.
// An unreadable result is unknown, not an empty team, catalog or first visit.
export function readOnboardingCollection<T>(payload: unknown, legacyKey: 'modules' | 'progress' | 'members' | 'invitations'): T[] {
  const data = unwrapApiData<unknown>(payload);
  if (isApiListData<T>(data)) return data.items;
  if (isRecord(data) && Array.isArray(data[legacyKey])) return data[legacyKey] as T[];
  throw new Error('The service returned an unreadable list. Please reload and try again.');
}
