import type { ComponentType } from 'react';
import type { SvgIconProps } from '@mui/material';
import {
  TrovanAnalyticsIcon,
  TrovanCustomersIcon,
  TrovanDashboardIcon,
  TrovanDispatchIcon,
  TrovanDriversIcon,
  TrovanExceptionsIcon,
  TrovanJobsIcon,
  TrovanPodIcon,
  TrovanRoutingIcon,
  TrovanSettingsIcon,
  TrovanTrackingIcon,
  TrovanVehiclesIcon,
} from '../components/nav/TrovanNavIcons';
import { SchoolOutlined } from '@mui/icons-material';

export type NavItem = {
  label: string;
  to: string;
  icon: ComponentType<SvgIconProps>;
};

export type NavSection = {
  label: string;
  items: NavItem[];
};

export const navSections: NavSection[] = [
  {
    label: 'Daily work',
    items: [
      { label: 'Today', to: '/dashboard', icon: TrovanDashboardIcon },
      { label: 'Plan routes', to: '/routing', icon: TrovanRoutingIcon },
      { label: 'Dispatch', to: '/dispatch', icon: TrovanDispatchIcon },
      { label: 'Jobs', to: '/jobs', icon: TrovanJobsIcon },
    ],
  },
  {
    label: 'Manage',
    items: [
      { label: 'Customers', to: '/customers', icon: TrovanCustomersIcon },
      { label: 'Drivers', to: '/drivers', icon: TrovanDriversIcon },
      { label: 'Vehicles', to: '/vehicles', icon: TrovanVehiclesIcon },
      { label: 'Reports', to: '/analytics', icon: TrovanAnalyticsIcon },
    ],
  },
  {
    label: 'Monitor',
    items: [
      { label: 'Tracking', to: '/tracking', icon: TrovanTrackingIcon },
      { label: 'Proof of Delivery', to: '/pod', icon: TrovanPodIcon },
      { label: 'Exceptions', to: '/exceptions', icon: TrovanExceptionsIcon },
      { label: 'Settings', to: '/settings', icon: TrovanSettingsIcon },
      { label: 'Academy', to: '/academy', icon: SchoolOutlined },
    ],
  },
];

const navAliases: Record<string, string> = {
  '/loads': '/jobs',
  '/assets': '/vehicles',
  '/billing': '/settings',
  '/integrations': '/settings',
  '/planning': '/routing',
  '/routes': '/routing',
  '/messages': '/dispatch',
  '/route-runs': '/dispatch',
};

export function getActiveNavItem(pathname: string) {
  const path = navAliases['/' + pathname.split('/')[1]] ?? pathname;
  for (const section of navSections) {
    for (const item of section.items) {
      if (path === item.to || path.startsWith(item.to + '/')) {
        return item;
      }
    }
  }
  return navSections[0].items[0];
}
