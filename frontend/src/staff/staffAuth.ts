import { unwrapApiData } from '@shared/contracts';
import { apiFetchResponse, clearAuthToken, getAuthToken, setAuthToken } from '../services/apiClient';
import { listStaffOrganizations } from '../services/staffOrganizations';

const TRANSACTION_KEY = 'trovan.staff.workos.transaction';
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function hasStaffToken() { return Boolean(getAuthToken()); }
export function clearStaffSession() { clearAuthToken(); sessionStorage.removeItem(TRANSACTION_KEY); }

export async function beginStaffSignIn() {
  clearStaffSession();
  const state = encode(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const codeChallenge = encode(new Uint8Array(digest));
  sessionStorage.setItem(TRANSACTION_KEY, JSON.stringify({ state, verifier, expiresAt: Date.now() + 600_000 }));
  const query = new URLSearchParams({ state, codeChallenge });
  const response = await apiFetchResponse(`/api/auth/workos/staff/authorize-url?${query}`, { headers: { 'Content-Type': 'application/json' } });
  const data = unwrapApiData<{ url: string | null }>(await response.json());
  if (!data.url) throw new Error('Staff WorkOS sign-in is not configured for this environment.');
  window.location.assign(data.url);
}

export async function completeStaffSignIn(code: string, state: string | null) {
  const raw = sessionStorage.getItem(TRANSACTION_KEY);
  sessionStorage.removeItem(TRANSACTION_KEY);
  let transaction: { state?: string; verifier?: string; expiresAt?: number } = {};
  try { transaction = raw ? JSON.parse(raw) : {}; } catch { /* Fail closed below. */ }
  if (!state || state !== transaction.state || !transaction.verifier || !transaction.expiresAt || transaction.expiresAt <= Date.now()) {
    throw new Error('This sign-in request expired or does not match this browser. Start again.');
  }
  const response = await apiFetchResponse('/api/auth/workos/staff/callback', {
    method: 'POST',
    body: JSON.stringify({ code, codeVerifier: transaction.verifier }),
  });
  const data = unwrapApiData<{ accessToken?: string }>(await response.json());
  if (!data.accessToken) throw new Error('Staff session was not issued.');
  setAuthToken(data.accessToken);
  try { await verifyStaffSession(); }
  catch (error) { clearStaffSession(); throw error; }
}

export async function verifyStaffSession() {
  if (!hasStaffToken()) throw new Error('Staff sign-in required.');
  await listStaffOrganizations(); // Server-side operator guard is authoritative.
}

export async function signOutStaff() {
  try {
    const response = await apiFetchResponse('/api/auth/staff/logout', { method: 'POST' });
    const data = unwrapApiData<{ url?: string | null }>(await response.json());
    clearStaffSession();
    if (data.url) { window.location.assign(data.url); return; }
    window.location.assign('/login');
  } catch {
    clearStaffSession();
    throw new Error('This browser was signed out, but server session revocation could not be confirmed. Ask a Trovan administrator to revoke the session.');
  }
}
