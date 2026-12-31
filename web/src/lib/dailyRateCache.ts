/**
 * Caché local en `localStorage` alineada al corte diario de tasa (`18:05 VET`,
 * `America/Caracas` / UTC-4).
 *
 * Evita volver a golpear `/api/config` en cada recarga o navegación dentro del
 * mismo ciclo diario, y provee `syncRateFromServerResponse` como válvula de
 * seguridad para actualizar al instante si catálogo o checkout devuelven una
 * tasa distinta (por ejemplo, tras un ajuste manual desde el panel Admin).
 */
import type { QueryClient } from '@tanstack/react-query';
import type { PublicConfig } from '@/types/models';

export const DAILY_RATE_CUTOFF_HOUR_VET = 18;
export const DAILY_RATE_CUTOFF_MINUTE_VET = 5;
export const DAILY_CONFIG_CACHE_KEY = 'refill:dailyConfigCache:v1';
const VET_OFFSET_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DailyConfigCacheEntry {
  rateBs: number;
  updatedAt: string;
  etag: string | null;
  syncedCycleKey: string;
  config: PublicConfig;
}

/**
 * Clave de ciclo diario (`YYYY-MM-DD`) en `America/Caracas` (UTC-4).
 * Antes de las `18:05` VET pertenece al ciclo del día anterior; desde las
 * `18:05` VET abre el ciclo del día actual.
 */
export function getDailyCycleKey(
  nowMs = Date.now(),
  cutoffHourVet = DAILY_RATE_CUTOFF_HOUR_VET,
  cutoffMinuteVet = DAILY_RATE_CUTOFF_MINUTE_VET
): string {
  const vetMs = nowMs - VET_OFFSET_MS;
  const vetDate = new Date(vetMs);
  const vetMinutes = vetDate.getUTCHours() * 60 + vetDate.getUTCMinutes();
  const cutoffMinutes = cutoffHourVet * 60 + cutoffMinuteVet;
  const effectiveMs = vetMinutes < cutoffMinutes ? vetMs - DAY_MS : vetMs;
  const d = new Date(effectiveMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isCacheFreshForCycle(
  entry: DailyConfigCacheEntry | null | undefined,
  nowMs = Date.now(),
  cutoffHourVet = DAILY_RATE_CUTOFF_HOUR_VET,
  cutoffMinuteVet = DAILY_RATE_CUTOFF_MINUTE_VET
): boolean {
  if (!entry || !entry.config || !(entry.rateBs > 0)) return false;
  return entry.syncedCycleKey === getDailyCycleKey(nowMs, cutoffHourVet, cutoffMinuteVet);
}

function getSafeStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDailyConfigCache(storage: Storage | null = getSafeStorage()): DailyConfigCacheEntry | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DAILY_CONFIG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DailyConfigCacheEntry>;
    if (!parsed || typeof parsed !== 'object' || !parsed.config) return null;
    if (typeof parsed.rateBs !== 'number' || !Number.isFinite(parsed.rateBs) || parsed.rateBs <= 0) {
      return null;
    }
    if (typeof parsed.syncedCycleKey !== 'string' || !parsed.syncedCycleKey) return null;
    return {
      rateBs: parsed.rateBs,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      etag: typeof parsed.etag === 'string' ? parsed.etag : null,
      syncedCycleKey: parsed.syncedCycleKey,
      config: parsed.config,
    };
  } catch {
    return null;
  }
}

export function writeDailyConfigCache(
  entry: DailyConfigCacheEntry,
  storage: Storage | null = getSafeStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(DAILY_CONFIG_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // Quota llena o almacenamiento bloqueado: seguir funcionando en memoria.
  }
}

export function clearDailyConfigCache(storage: Storage | null = getSafeStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(DAILY_CONFIG_CACHE_KEY);
  } catch {
    // Ignorar errores de almacenamiento.
  }
}

const CONFIG_QUERY_KEY = ['config'] as const;

/**
 * Válvula de seguridad: si `/catalog`, `/games/:slug`, `/products/:id`,
 * `/orders/preview` o `POST /orders` devuelven una tasa distinta a la cacheada,
 * actualiza `localStorage` y React Query al instante.
 */
export function syncRateFromServerResponse(
  serverRateBs: number | null | undefined,
  queryClient: Pick<QueryClient, 'getQueryData' | 'setQueryData'>,
  storage: Storage | null = getSafeStorage(),
  nowMs = Date.now()
): boolean {
  const rate = Number(serverRateBs);
  if (!Number.isFinite(rate) || rate <= 0) return false;

  const currentCache = readDailyConfigCache(storage);
  const currentQueryConfig = queryClient.getQueryData<PublicConfig>(CONFIG_QUERY_KEY);
  const prevRate = currentQueryConfig?.rate ?? currentCache?.rateBs ?? 0;

  if (prevRate === rate) return false;

  const updatedAt = new Date(nowMs).toISOString();
  if (currentQueryConfig) {
    const nextConfig: PublicConfig = { ...currentQueryConfig, rate };
    queryClient.setQueryData(CONFIG_QUERY_KEY, nextConfig);
    writeDailyConfigCache(
      {
        rateBs: rate,
        updatedAt,
        etag: null,
        syncedCycleKey: currentCache?.syncedCycleKey ?? getDailyCycleKey(nowMs),
        config: nextConfig,
      },
      storage
    );
  } else if (currentCache) {
    const nextConfig: PublicConfig = { ...currentCache.config, rate };
    queryClient.setQueryData(CONFIG_QUERY_KEY, nextConfig);
    writeDailyConfigCache(
      {
        ...currentCache,
        rateBs: rate,
        updatedAt,
        etag: null,
        config: nextConfig,
      },
      storage
    );
  }
  return true;
}
