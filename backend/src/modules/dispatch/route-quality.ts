import { BadRequestException } from '@nestjs/common';

type RecordValue = Record<string, unknown>;

function asRecord(value: unknown): RecordValue | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue
    : null;
}

function routeProvenance(routeData: RecordValue): RecordValue | null {
  const diagnostics = asRecord(routeData.planner_diagnostics);
  return asRecord(diagnostics?.provenance);
}

/** New optimizer output must prove that its matrix came from the road network. */
export function hasVerifiedRoadNetworkOutput(value: unknown): boolean {
  const output = asRecord(value);
  if (!output) return false;
  const provenance = routeProvenance(output);
  return output.data_quality === 'live' &&
    output.optimization_status === 'optimized' &&
    output.is_fallback === false &&
    provenance?.fallback_used === false &&
    provenance.matrix_mode === 'road_network';
}

/** Negative evidence always wins, even if another field claims road-network quality. */
export function hasExplicitlyDegradedRouteEvidence(value: unknown): boolean {
  const routeData = asRecord(value);
  if (!routeData) return false;
  const provenance = routeProvenance(routeData);
  const planningProvenance = asRecord(routeData.optimizer_provenance);
  return routeData.data_quality === 'degraded' ||
    routeData.data_quality === 'simulated' ||
    routeData.optimization_status === 'degraded' ||
    routeData.optimization_status === 'failed' ||
    routeData.is_fallback === true ||
    provenance?.fallback_used === true ||
    (provenance?.matrix_mode !== undefined && provenance.matrix_mode !== 'road_network') ||
    (planningProvenance !== null &&
      (planningProvenance.type !== 'OPTIMIZER_PROVENANCE' ||
        planningProvenance.matrixMode !== 'road_network' ||
        planningProvenance.fallbackUsed !== false));
}

/**
 * Route runs may come from either the direct optimizer or a published route
 * plan. Old records with no evidence remain readable, but are not operational.
 */
export function hasVerifiedRoadNetworkRouteEvidence(value: unknown): boolean {
  const routeData = asRecord(value);
  if (!routeData || hasExplicitlyDegradedRouteEvidence(routeData)) return false;
  const planningProvenance = asRecord(routeData.optimizer_provenance);
  return hasVerifiedRoadNetworkOutput(routeData) || (
    planningProvenance?.type === 'OPTIMIZER_PROVENANCE' &&
    planningProvenance.matrixMode === 'road_network' &&
    planningProvenance.fallbackUsed === false
  );
}

/** A plan can publish only when its retained optimizer proof is unambiguous. */
export function verifiedRoadNetworkPlanProvenance(warnings: unknown): RecordValue | null {
  if (!Array.isArray(warnings)) return null;
  const entries = warnings.filter((warning) =>
    asRecord(warning)?.type === 'OPTIMIZER_PROVENANCE',
  );
  if (entries.length !== 1) return null;
  const provenance = asRecord(entries[0]);
  return provenance && hasVerifiedRoadNetworkRouteEvidence({ optimizer_provenance: provenance })
    ? provenance
    : null;
}

export function assertRouteOperationallyVerified(value: unknown): void {
  if (!hasVerifiedRoadNetworkRouteEvidence(value)) {
    throw new BadRequestException(
      'ROUTE_QUALITY_NOT_DISPATCHABLE: A verified road-network result is required before a route can be published or dispatched.',
    );
  }
}
