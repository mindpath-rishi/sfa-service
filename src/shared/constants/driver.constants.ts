/**
 * Driver app access.
 *
 * A driver is a SUPPORTING_STAFF employee with a login and a DRIVER position.
 * The van comes from the van's driver (vans.driverEmployeeId), mirrored in the
 * position's vanIds. A driver may switch the session to SALESMAN to sell from
 * that van; the switch lives in the session, never in the position.
 */
export const DRIVER_ROLE = 'DRIVER';
export const SALESMAN_ROLE = 'SALESMAN';

export const RETAILING_ACTIVITY = 'Retailing';
/** A driver's work while someone else retails on the van. */
export const DRIVING_ACTIVITY = 'Driving';

export const roleKey = (role: unknown) =>
  String(role ?? '')
    .trim()
    .toUpperCase();

export const isDriverRole = (role: unknown) => roleKey(role) === DRIVER_ROLE;

/** What a driver may do without switching to SALESMAN. */
export const DRIVER_PERMISSIONS = [
  'ACTIVITY_VIEW',
  'LIVE_LOCATION_CREATE',
  'LIVE_LOCATION_UPDATE',
  'ROUTE_VIEW',
  'VAN_INVENTORY_VIEW',
  'WORK_SESSION_CREATE',
  'WORK_SESSION_END',
  'WORK_SESSION_VIEW',
] as const;
