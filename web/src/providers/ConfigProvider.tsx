/**
 * Configuración pública de la tienda (tasa, datos bancarios, avisos y mantenimiento).
 *
 * Combina `/api/config` con una suscripción en tiempo real a `config/app` en
 * Firestore (`onSnapshot`) para que la activación o desactivación del modo
 * mantenimiento (manual o automática por Central One) se refleje al instante
 * sin depender de recargas ni caché.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { doc, onSnapshot } from 'firebase/firestore';
import { api } from '@/lib/api';
import { db } from '@/lib/firebase';
import { QUERY_KEYS } from '@/lib/constants';
import {
  computeEffectiveMaintenance,
  type ActiveMaintenanceSource,
} from '@/lib/maintenance';
import type { CentralOneMaintenanceState, MaintenanceSource, PublicConfig } from '@/types/models';

interface LiveMaintenanceSlice {
  maintenanceMode: boolean;
  maintenanceSource: MaintenanceSource;
  autoSyncCentralOneMaintenance: boolean;
  maintenanceMessage: string;
  centralOneMaintenance?: CentralOneMaintenanceState;
}

interface ConfigContextValue {
  config: PublicConfig | null;
  loading: boolean;
  /** `true` cuando ya tenemos respuesta inicial de Firestore o `/api/config`. */
  maintenanceReady: boolean;
  effectiveMaintenanceMode: boolean;
  maintenanceSource: ActiveMaintenanceSource;
  error: unknown;
  rate: number;
  /** Convierte dólares a bolívares con la tasa vigente. */
  toBs: (usd: number) => number;
}

const ConfigContext = createContext<ConfigContextValue | undefined>(undefined);

function extractLiveSlice(data: Record<string, unknown> | undefined): LiveMaintenanceSlice | null {
  if (!data) return null;
  const features = (data.features as Record<string, unknown> | undefined) ?? {};
  const co = data.centralOneMaintenance as CentralOneMaintenanceState | undefined;
  const maintenanceSource: MaintenanceSource =
    features.maintenanceSource === 'central_one_auto' ||
    features.maintenanceSource === 'central_one_sync' ||
    features.maintenanceSource === 'manual'
      ? features.maintenanceSource
      : 'manual';

  return {
    maintenanceMode: Boolean(features.maintenanceMode),
    maintenanceSource,
    autoSyncCentralOneMaintenance:
      typeof features.autoSyncCentralOneMaintenance === 'boolean'
        ? features.autoSyncCentralOneMaintenance
        : true,
    maintenanceMessage:
      typeof features.maintenanceMessage === 'string'
        ? features.maintenanceMessage
        : 'Estamos haciendo mantenimiento. Volvemos en unos minutos.',
    centralOneMaintenance: co
      ? {
          active: Boolean(co.active),
          lastCheckedAt: co.lastCheckedAt ?? null,
          changedAt: co.changedAt ?? null,
          reason: co.reason || 'operational',
          httpStatus: co.httpStatus ?? null,
          consecutiveDown: co.consecutiveDown,
          consecutiveUp: co.consecutiveUp,
        }
      : undefined,
  };
}

export function ConfigProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [liveSlice, setLiveSlice] = useState<LiveMaintenanceSlice | null>(null);
  const [snapshotSettled, setSnapshotSettled] = useState(false);

  const query = useQuery({
    queryKey: QUERY_KEYS.config,
    queryFn: () => api.get<PublicConfig>('/config', { anonymous: true }),
    staleTime: 30_000,
    refetchInterval: 45_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'config', 'app'),
      (snapshot) => {
        if (snapshot.exists()) {
          const nextSlice = extractLiveSlice(snapshot.data() as Record<string, unknown>);
          if (nextSlice) {
            setLiveSlice(nextSlice);
            const info = computeEffectiveMaintenance({
              features: {
                maintenanceMode: nextSlice.maintenanceMode,
                maintenanceSource: nextSlice.maintenanceSource,
                autoSyncCentralOneMaintenance: nextSlice.autoSyncCentralOneMaintenance,
                maintenanceMessage: nextSlice.maintenanceMessage,
                couponsEnabled: true,
                referralsEnabled: true,
                creatorsEnabled: true,
              },
              centralOneMaintenance: nextSlice.centralOneMaintenance,
            });
            queryClient.setQueryData(QUERY_KEYS.config, (old: PublicConfig | undefined) => {
              if (!old) return old;
              return {
                ...old,
                features: {
                  ...old.features,
                  maintenanceMode: nextSlice.maintenanceMode,
                  maintenanceSource: nextSlice.maintenanceSource,
                  autoSyncCentralOneMaintenance: nextSlice.autoSyncCentralOneMaintenance,
                  effectiveMaintenanceMode: info.effective,
                  maintenanceMessage: nextSlice.maintenanceMessage,
                },
                centralOneMaintenance: nextSlice.centralOneMaintenance ?? old.centralOneMaintenance,
              };
            });
          }
        }
        setSnapshotSettled(true);
      },
      () => {
        // Si Firestore directo falla (p. ej. red restringida), usamos `/api/config`.
        setSnapshotSettled(true);
      }
    );
    return () => unsub();
  }, [queryClient]);

  const mergedConfig = useMemo<PublicConfig | null>(() => {
    const base = query.data ?? null;
    if (!base) return null;
    if (!liveSlice) return base;

    const info = computeEffectiveMaintenance({
      features: {
        ...base.features,
        maintenanceMode: liveSlice.maintenanceMode,
        maintenanceSource: liveSlice.maintenanceSource,
        autoSyncCentralOneMaintenance: liveSlice.autoSyncCentralOneMaintenance,
        maintenanceMessage: liveSlice.maintenanceMessage,
      },
      centralOneMaintenance: liveSlice.centralOneMaintenance ?? base.centralOneMaintenance,
    });

    return {
      ...base,
      features: {
        ...base.features,
        maintenanceMode: liveSlice.maintenanceMode,
        maintenanceSource: liveSlice.maintenanceSource,
        autoSyncCentralOneMaintenance: liveSlice.autoSyncCentralOneMaintenance,
        effectiveMaintenanceMode: info.effective,
        maintenanceMessage: liveSlice.maintenanceMessage,
      },
      centralOneMaintenance: liveSlice.centralOneMaintenance ?? base.centralOneMaintenance,
    };
  }, [query.data, liveSlice]);

  const maintenanceInfo = useMemo(() => {
    if (liveSlice) {
      return computeEffectiveMaintenance({
        features: {
          maintenanceMode: liveSlice.maintenanceMode,
          maintenanceSource: liveSlice.maintenanceSource,
          autoSyncCentralOneMaintenance: liveSlice.autoSyncCentralOneMaintenance,
          maintenanceMessage: liveSlice.maintenanceMessage,
          couponsEnabled: true,
          referralsEnabled: true,
          creatorsEnabled: true,
        },
        centralOneMaintenance: liveSlice.centralOneMaintenance ?? mergedConfig?.centralOneMaintenance,
      });
    }
    return computeEffectiveMaintenance(mergedConfig);
  }, [liveSlice, mergedConfig]);

  const rate = mergedConfig?.rate ?? 0;
  const maintenanceReady = snapshotSettled || !query.isLoading;

  const value: ConfigContextValue = {
    config: mergedConfig,
    loading: query.isLoading,
    maintenanceReady,
    effectiveMaintenanceMode: maintenanceInfo.effective,
    maintenanceSource: maintenanceInfo.source,
    error: query.error,
    rate,
    toBs: (usd: number) => Math.round(usd * rate * 100) / 100,
  };

  return <ConfigContext.Provider value={value}>{children}</ConfigContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useConfig(): ConfigContextValue {
  const context = useContext(ConfigContext);
  if (!context) throw new Error('useConfig debe usarse dentro de <ConfigProvider>.');
  return context;
}
