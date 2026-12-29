import type { Locator } from '@playwright/test';

export const workspaceFixture = process.env.PLAYWRIGHT_STAFF_WORKSPACE_FIXTURE === 'true';

const originalLabels = {
  'Routing & Dispatch': 'Read recent routes',
  'Customers': 'Read recent customers',
  'Jobs': 'Read recent jobs',
  'Drivers': 'Read drivers',
  'Vehicles': 'Read vehicles',
  'Exceptions': 'Read unresolved exceptions',
} as const;

// Use an exact label and the expected surface. A missing fixture must not
// silently exercise the legacy dialog and count as workspace coverage.
export function workspaceArea(scope: Locator, area: keyof typeof originalLabels) {
  const nav = scope.getByRole('navigation', { name: workspaceFixture ? 'Staff workspace areas' : 'Support workspace views' });
  return nav.getByRole('button', { name: workspaceFixture ? area : originalLabels[area], exact: true });
}
