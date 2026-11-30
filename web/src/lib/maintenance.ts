import type {
  AppConfig,
  CentralOneMaintenanceState,
  MaintenanceSource,
  PublicConfig,
} from '@/types/models';

export type ActiveMaintenanceSource = MaintenanceSource | null;

export interface EffectiveMaintenanceInfo {
  effective: boolean;
  manual: boolean;
  autoSync: boolean;
  centralOneActive: boolean;
  source: ActiveMaintenanceSource;
}

/**
 * Fuente única de verdad para el bloqueo de la tienda pública:
 * depende directamente de `Boolean(config.features.maintenanceMode)`.
 */
export function computeEffectiveMaintenance(
  config: Pick<PublicConfig | AppConfig, 'features' | 'centralOneMaintenance'> | null | undefined
): EffectiveMaintenanceInfo {
  const effective = Boolean(config?.features?.maintenanceMode);
  const autoSync = config?.features?.autoSyncCentralOneMaintenance ?? true;
  const centralOneActive = Boolean(config?.centralOneMaintenance?.active);

  const rawSource = config?.features?.maintenanceSource;
  const source: ActiveMaintenanceSource = !effective
    ? null
    : rawSource === 'central_one_auto' || rawSource === 'central_one_sync' || rawSource === 'manual'
      ? rawSource
      : 'manual';

  return {
    effective,
    manual: effective && source === 'manual',
    autoSync,
    centralOneActive,
    source,
  };
}

/** Extrae un número de WhatsApp del mensaje de mantenimiento o usa el soporte configurado. */
export function resolveMaintenanceWhatsapp(
  maintenanceMessage?: string | null,
  supportNumber?: string | null
): { href: string; display: string } | null {
  const messageMatch = maintenanceMessage?.match(/(\+?\d[\d\s-]{8,16}\d)/);
  const rawCandidate = messageMatch?.[1] ?? supportNumber ?? '';
  const digits = rawCandidate.replace(/\D/g, '');
  if (digits.length < 10) return null;

  const normalized = digits.startsWith('0') && digits.length === 11 ? `58${digits.slice(1)}` : digits;
  return {
    href: `https://wa.me/${normalized}`,
    display: `+${normalized}`,
  };
}

/** Etiqueta legible en español para el motivo técnico reportado por el monitor de Central One. */
export function centralOneReasonLabel(
  state?: Partial<CentralOneMaintenanceState> | null
): string {
  const reason = state?.reason ?? 'operational';
  switch (reason) {
    case 'operational':
      return 'Operativo';
    case 'maintenance_page_detected':
      return 'Pantalla de mantenimiento detectada en Central One';
    case 'http_503':
      return 'Central One respondió HTTP 503 (en mantenimiento)';
    case 'http_502':
      return 'Central One respondió HTTP 502 (Bad Gateway)';
    case 'http_504':
      return 'Central One respondió HTTP 504 (Gateway Timeout)';
    case 'timeout':
      return 'Tiempo de espera agotado consultando Central One';
    case 'network_error':
      return 'Error de red consultando Central One';
    default:
      if (reason.startsWith('http_')) {
        return `Central One respondió HTTP ${reason.slice(5)}`;
      }
      return reason;
  }
}
