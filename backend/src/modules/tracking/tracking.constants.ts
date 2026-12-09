export const TELEMETRY_FUTURE_SKEW_MS = 5 * 60 * 1000;

export const latestPlausibleTelemetryTimestamp = () =>
  new Date(Date.now() + TELEMETRY_FUTURE_SKEW_MS);
