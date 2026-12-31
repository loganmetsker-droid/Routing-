import {createHash} from 'node:crypto';

export const writes = Object.freeze(['renameCustomer', 'correctCustomerContact', 'renameJobCustomer',
  'assignInitialRouteDriver', 'acknowledgeException']);
export function requirePin(ok) {
  if (!ok) throw new Error('Protected rehearsal denied');
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{'+Object.keys(value).sort().map(k => JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
export function reviewDigest(review) {
  return createHash('sha256').update(canonical(review)).digest('hex');
}
