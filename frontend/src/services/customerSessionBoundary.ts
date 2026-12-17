// An opaque revision, never a token or user identifier. Authenticated screens
// must be remounted on session changes so their component state is not reused.
let revision = 0;
const listeners = new Set<() => void>();
export const getSessionRevision = () => revision;
export function onSessionChange(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function sessionChanged() {
  revision++;
  for (const listener of listeners) listener();
}

export function protectCustomerCache(cache: { clear(): void }, target: Window) {
  const off = onSessionChange(() => cache.clear());
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== target.localStorage) return;
    if (event.key === null || (event.key === 'authToken' && event.oldValue !== event.newValue)) sessionChanged();
  };
  target.addEventListener('storage', onStorage);
  return () => { off(); target.removeEventListener('storage', onStorage); };
}
