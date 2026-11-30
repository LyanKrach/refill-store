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
 * Calcula si la tienda pública debe bloquearse:
 * `Boolean(maintenanceMode) || (Boolean(autoSyncCentralOneMaintenance) && Boolean(centralOneMaintenance?.active))`.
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
  const manual = Boolean(config.features?.maintenanceMode);
  const autoSync = config.features?.autoSyncCentralOneMaintenance ?? true;
  const centralOneActive = Boolean(config.centralOneMaintenance?.active);
  return manual || (autoSync && centralOneActive);
}
