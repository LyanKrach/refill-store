/** Helpers puros para evaluar el estado efectivo de mantenimiento de la tienda. */
import type { AppConfig, CentralOneMaintenanceState } from '../types/models';

export const DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE: CentralOneMaintenanceState = {
  active: false,
  lastCheckedAt: null,
  changedAt: null,
  reason: 'operational',
  httpStatus: null,
  consecutiveDown: 0,
  consecutiveUp: 0,
};

/**
 * Fuente única de verdad para el bloqueo de la tienda pública y endpoints de órdenes:
 * depende directamente de `Boolean(config.features.maintenanceMode)`.
 */
export function isEffectiveMaintenanceActive(
  config:
    | (Pick<AppConfig, 'features'> & {
        centralOneMaintenance?: Partial<CentralOneMaintenanceState> | null;
      })
    | null
    | undefined
): boolean {
  if (!config) return false;
  return Boolean(config.features?.maintenanceMode);
}
