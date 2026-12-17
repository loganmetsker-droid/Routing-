import { isDriverRunDocument } from '../shared/driver-document.mjs';
import site from './site.mjs';

const denied = 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()';

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const staging = origin === 'https://customer-stage.trytrovan.com';
    if (pathname.startsWith('/api/marketing-leads')) {
      if (staging && env.TROVAN_LEAD_INTAKE_ENV === 'staging'
        && ['/api/marketing-leads', '/api/marketing-leads/health'].includes(pathname)) {
        return site.fetch(request, env);
      }
      return new Response(null, { status: 404 });
    }

    const response = await env.ASSETS.fetch(request);
    if (!pathname.startsWith('/driver/route-runs/')) return response;
    const allow = (staging || origin === 'https://app.trytrovan.com')
      && isDriverRunDocument(pathname) && request.method === 'GET'
      && response.status === 200 && !response.redirected
      && /^text\/html(?:;|$)/i.test(response.headers.get('Content-Type') || '');
    const result = new Response(response.body, response);
    result.headers.set('Permissions-Policy', allow ? denied.replace('geolocation=()', 'geolocation=(self)') : denied);
    result.headers.set('Cache-Control', 'private, no-store');
    return result;
  },
};
