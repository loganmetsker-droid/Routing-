import { describe, expect, it } from 'vitest';
import { getActiveNavItem, navSections } from './navConfig';

describe('Trovan approved dashboard navigation contract', () => {
  it('groups daily work first while preserving every existing module', () => {
    const labels = navSections.flatMap((section) => section.items.map((item) => item.label));

    expect(labels).toEqual([
      'Today',
      'Plan routes',
      'Dispatch',
      'Jobs',
      'Customers',
      'Drivers',
      'Vehicles',
      'Reports',
      'Tracking',
      'Proof of Delivery',
      'Exceptions',
      'Settings',
      'Academy',
    ]);
  });

  it('keeps routing, reports, fleet, POD, and exceptions addressable from the shell', () => {
    expect(getActiveNavItem('/routing').label).toBe('Plan routes');
    expect(getActiveNavItem('/planning').to).toBe('/routing');
    expect(getActiveNavItem('/routes').to).toBe('/routing');
    expect(getActiveNavItem('/route-runs/123').to).toBe('/dispatch');
    expect(getActiveNavItem('/messages').to).toBe('/dispatch');
    expect(getActiveNavItem('/billing').to).toBe('/settings');
    expect(getActiveNavItem('/integrations').to).toBe('/settings');
    expect(getActiveNavItem('/analytics').label).toBe('Reports');
    expect(getActiveNavItem('/vehicles').label).toBe('Vehicles');
    expect(getActiveNavItem('/pod').label).toBe('Proof of Delivery');
    expect(getActiveNavItem('/exceptions').label).toBe('Exceptions');
    expect(getActiveNavItem('/academy/start-here').label).toBe('Academy');
  });
});
