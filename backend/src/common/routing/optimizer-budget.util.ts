// Keep these pilot limits in sync with routing-service/app/schemas.py. The
// Python boundary independently validates them for every optimizer caller.
export const MAX_OPTIMIZER_VEHICLES = 20;
export const MAX_OPTIMIZER_STOPS = 100;
export const MAX_OPTIMIZER_MATRIX_CELLS = 10_000;

export function optimizerBudgetError(
  vehicleCount: number,
  stopCount: number,
): string | null {
  if (vehicleCount > MAX_OPTIMIZER_VEHICLES) {
    return `optimizer accepts at most ${MAX_OPTIMIZER_VEHICLES} vehicles`;
  }
  if (stopCount > MAX_OPTIMIZER_STOPS) {
    return `optimizer accepts at most ${MAX_OPTIMIZER_STOPS} stops`;
  }
  const locationCount = stopCount + 2 * vehicleCount;
  if (locationCount * locationCount > MAX_OPTIMIZER_MATRIX_CELLS) {
    return `optimizer accepts at most ${MAX_OPTIMIZER_MATRIX_CELLS} matrix cells`;
  }
  return null;
}
