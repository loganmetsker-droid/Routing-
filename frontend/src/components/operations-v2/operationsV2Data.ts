export type OperationsPreviewState = 'ready' | 'loading' | 'empty' | 'error' | 'stale' | 'readOnly' | 'dense';
export type OperationsPreviewScreen = 'today' | 'planner' | 'dispatch';
export type RouteHealth = 'on_time' | 'at_risk' | 'delayed' | 'unavailable';

export type PreviewJob = {
  id: string;
  customer: string;
  address: string;
  window: string;
  requirement: string;
  selected?: boolean;
};

export type PreviewRoute = {
  id: string;
  driver: string;
  progress: string;
  nextStop: string;
  eta: string;
  health: RouteHealth;
  stops: string[];
};

export const previewJobs: PreviewJob[] = [
  { id: 'job-northside', customer: 'Northside Bakery', address: '1128 Walnut St, Kansas City, MO 64106', window: '8:00–9:00 AM', requirement: 'Fragile · keep upright' },
  { id: 'job-river-market', customer: 'River Market', address: '400 E 3rd St, Kansas City, MO 64106', window: '10:00–11:00 AM', requirement: 'Refrigerated · 2–8°C', selected: true },
  { id: 'job-oak-street', customer: 'Oak Street Supply', address: '701 Oak St, Kansas City, MO 64106', window: '11:00 AM–12:00 PM', requirement: 'Forklift required' },
  { id: 'job-central-pharmacy', customer: 'Central Pharmacy', address: '125 W 9th St, Kansas City, MO 64105', window: '2:00–3:00 PM', requirement: 'Signature required' },
];

export const previewRoutes: PreviewRoute[] = [
  { id: 'Route 01', driver: 'Maya Chen', progress: '9 / 12', nextStop: 'Northside Bakery', eta: '10:40 AM', health: 'on_time', stops: ['Depot', 'Maple Grocers', 'Riverside Cafe', 'West End Deli', 'City Hardware', 'Midtown Mart', 'Union Station', 'Beacon Books'] },
  { id: 'Route 02', driver: 'Noah Reed', progress: '7 / 12', nextStop: 'River Market', eta: '11:15 AM', health: 'at_risk', stops: ['Depot', 'Broadway Foods', 'River Market', 'State Street Supply'] },
  { id: 'Route 03', driver: 'Ava Brooks', progress: '8 / 12', nextStop: 'Oak Street Supply', eta: '10:55 AM', health: 'on_time', stops: ['Depot', 'Oak Street Supply', 'Union Grocery'] },
  { id: 'Route 04', driver: 'Liam Cole', progress: '6 / 12', nextStop: 'Central Pharmacy', eta: '11:20 AM', health: 'delayed', stops: ['Depot', 'Crossroads Market', 'Central Pharmacy'] },
  { id: 'Route 05', driver: 'Emma Stone', progress: '10 / 12', nextStop: 'Parkside Foods', eta: '10:30 AM', health: 'on_time', stops: ['Depot', 'Parkside Foods'] },
  { id: 'Route 06', driver: 'Owen Lane', progress: '8 / 12', nextStop: 'Union Cafe', eta: '10:50 AM', health: 'on_time', stops: ['Depot', 'Union Cafe'] },
  { id: 'Route 07', driver: 'Sofia Gray', progress: '7 / 12', nextStop: 'West End Supply', eta: '11:10 AM', health: 'at_risk', stops: ['Depot', 'West End Supply'] },
  { id: 'Route 08', driver: 'Ethan Bell', progress: '9 / 12', nextStop: 'Harbor Market', eta: '10:45 AM', health: 'on_time', stops: ['Depot', 'Harbor Market'] },
];

export function routeNeedsAttention(route: PreviewRoute) {
  return route.health === 'at_risk' || route.health === 'delayed' || route.health === 'unavailable';
}

export function routesForPreview(state: OperationsPreviewState, needsAttentionOnly = false) {
  const routes = state === 'dense'
    ? [...previewRoutes, ...previewRoutes.map((route, index) => ({ ...route, id: `Route ${String(index + 9).padStart(2, '0')}` }))]
    : previewRoutes;
  return needsAttentionOnly ? routes.filter(routeNeedsAttention) : routes;
}
