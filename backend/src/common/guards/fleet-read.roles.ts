export const FLEET_READ_ROLES = ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER'] as const;

export function canReadFleet(roles: readonly string[] | undefined): boolean {
  return Boolean(roles?.some((role) =>
    FLEET_READ_ROLES.some((allowedRole) => role?.trim().toUpperCase() === allowedRole),
  ));
}
