/**
 * Configuración pública de la tienda (tasa, datos bancarios, avisos y mantenimiento).
 *
 * Optimizado para cero lecturas directas de Firestore y cero polling constante:
 * - Cachea la respuesta en `localStorage` por ciclo diario (`09:00 VET`).
 * - Dentro del mismo ciclo diario sirve la tasa/config desde caché local al
 *   instante (0 requests HTTP a `/api/config`).
 * - Al cambiar el ciclo diario valida con `If-None-Match` (`304 Not Modified`).
 * - Si catálogo o checkout devuelven una tasa distinta, `syncRateFromServerResponse`
 *   actualiza el caché local y React Query de inmediato.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { QUERY_KEYS } from '@/lib/constants';
import {
  getDailyCycleKey,
  isCacheFreshForCycle,
  readDailyConfigCache,
  writeDailyConfigCache,
} from '@/lib/dailyRateCache';
import {
  computeEffectiveMaintenance,
  type ActiveMaintenanceSource,
} from '@/lib/maintenance';
import type { PublicConfig } from '@/types/models';

interface ConfigContextValue {
  config: PublicConfig | null;
  loading: boolean;
  /** `true` cuando ya tenemos respuesta inicial de caché diaria o `/api/config`. */
  maintenanceReady: boolean;
  effectiveMaintenanceMode: boolean;
  maintenanceSource: ActiveMaintenanceSource;
  error: unknown;
  rate: number;
  /** Convierte dólares a bolívares con la tasa vigente. */
  toBs: (usd: number) => number;
}

const ConfigContext = createContext<ConfigContextValue | undefined>(undefined);

export function ConfigProvider({ children }: { children: ReactNode }) {
  const initialCached = useMemo(() => readDailyConfigCache(), []);
  const freshForCycle = isCacheFreshForCycle(initialCached);

  const query = useQuery({
    queryKey: QUERY_KEYS.config,
    initialData: freshForCycle && initialCached ? initialCached.config : undefined,
    initialDataUpdatedAt: freshForCycle ? Date.now() : undefined,
    staleTime: freshForCycle ? Infinity : 0,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const currentCycleKey = getDailyCycleKey();
      const stored = readDailyConfigCache();
      const res = await api.getWithEtag<PublicConfig>('/config', {
        etag: stored?.etag ?? null,
        anonymous: true,
      });

      if (res.notModified && stored?.config) {
        writeDailyConfigCache({
          ...stored,
          etag: res.etag ?? stored.etag,
          syncedCycleKey: currentCycleKey,
          updatedAt: new Date().toISOString(),
        });
        return stored.config;
      }

      if (!res.data) {
        if (stored?.config) return stored.config;
        throw new Error('No se pudo cargar la configuración de la tienda.');
      }

      writeDailyConfigCache({
        rateBs: res.data.rate,
        updatedAt: new Date().toISOString(),
        etag: res.etag,
        syncedCycleKey: currentCycleKey,
        config: res.data,
      });
      return res.data;
    },
  });

  const mergedConfig = query.data ?? null;
  const maintenanceInfo = useMemo(
    () => computeEffectiveMaintenance(mergedConfig),
    [mergedConfig]
  );

  const rate = mergedConfig?.rate ?? 0;
  const maintenanceReady = !query.isLoading || Boolean(mergedConfig);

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
