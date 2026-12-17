import { pathToFileURL } from 'node:url';

export function checkCustomerOrigin({ RELEASE_TARGET: target, FRONTEND_URL: customer, STAFF_FRONTEND_URL: staff }) {
  const expected = target === 'staging' ? 'https://customer-stage.trytrovan.com'
    : target === 'production' ? 'https://app.trytrovan.com' : null;
  if (!expected || customer !== expected) throw new Error('Wrong customer origin for release target');
  const url = new URL(staff);
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(staff)
    || ['trytrovan.com', 'www.trytrovan.com', 'app.trytrovan.com', 'customer-stage.trytrovan.com']
      .includes(url.hostname.replace(/\.$/, ''))) {
    throw new Error('Staff requires a distinct HTTPS origin');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) checkCustomerOrigin(process.env);
