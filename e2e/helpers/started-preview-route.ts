import type { Page } from '@playwright/test';

// The synthetic API builds its first stop as ARRIVED for an in-progress
// run. Never simulate a start through a driver action or in a live session.
export async function loadStartedPreviewRoute(page: Page, routeId: string) {
  const seeded = await page.evaluate(id => {
    const raw = localStorage.getItem('trovan-preview-state-v2');
    if (!raw || localStorage.getItem('authToken') !== 'preview-auth-bypass') return false;
    const data = JSON.parse(raw);
    const route = data.routes.find((row: { id: string }) => row.id === id);
    if (!route) throw new Error('Missing preview route: ' + id);
    route.status = 'in_progress';
    route.workflowStatus = 'in_progress';
    route.driverId ||= 'driver-anna-2';
    route.dispatchedAt = new Date().toISOString();
    localStorage.setItem('trovan-preview-state-v2', JSON.stringify(data));
    return true;
  }, routeId);
  if (seeded) await page.reload({ waitUntil: 'domcontentloaded' });
  return seeded;
}
