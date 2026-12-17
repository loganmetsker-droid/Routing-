/** Server time for route operations. Never accept a client timestamp for a booking. */
export function routeEventTime(): Date {
  return new Date();
}
