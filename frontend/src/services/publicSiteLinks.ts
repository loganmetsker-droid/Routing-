export const customerAppHostname = 'app.trytrovan.com';
export const publicSiteOrigin = 'https://trytrovan.com';

/** Follow a fixed public document, never an auth callback or user-supplied URL. */
export function publicSiteHref(hostname: string, path: '/' | '/support') {
  return hostname === customerAppHostname ? `${publicSiteOrigin}${path}` : path;
}
