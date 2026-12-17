import { isLocalPreviewHost } from '../../services/dataMode';

export type RoutingWorkspaceRuntimeMode = 'dev-test' | 'production';

export function resolveRoutingWorkspaceMode(
  location: Pick<Location, 'hostname' | 'search'>,
  allowsLocalScenarios: boolean,
): RoutingWorkspaceRuntimeMode {
  if (!allowsLocalScenarios || !isLocalPreviewHost(location.hostname)) {
    return 'production';
  }

  const requestedMode = new URLSearchParams(location.search).get('workspaceMode');
  return requestedMode === 'production' ? 'production' : 'dev-test';
}

export function isConfirmedPublishedPlan(
  plan: { id: string; status: string } | null | undefined,
  expectedPlanId: string,
): boolean {
  return plan?.id === expectedPlanId && plan.status.toLowerCase() === 'published';
}
