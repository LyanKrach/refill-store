/**
 * Caché en memoria por instancia alineada al corte diario de tasa (`18:05 VET`,
 * `America/Caracas` / UTC-4) para respuestas del catálogo público, configuración
 * y tasa. Se invalida al instante cuando el admin o la sincronización modifican
 * catálogo, configuración o tasa.
 */
import { createHash } from 'node:crypto';

export const DAILY_RATE_CUTOFF_HOUR_VET = 18;
export const DAILY_RATE_CUTOFF_MINUTE_VET = 5;
const VET_OFFSET_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_CACHE_TTL_MS = 60_000;
/** Mantenido por retrocompatibilidad con referencias existentes. */
export const PUBLIC_CATALOG_CACHE_TTL_MS = DAY_MS;
const MAX_CACHE_ENTRIES = 300;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const entries = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const invalidationListeners = new Set<() => void>();
let generation = 0;

/** Devuelve `YYYY-MM-DD` en `America/Caracas` (UTC-4 fijo, sin horario de verano). */
export function getCaracasDayKey(nowMs = Date.now()): string {
  const d = new Date(nowMs - VET_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Devuelve el minuto del día (0..1439) en `America/Caracas` (UTC-4). */
export function getCaracasMinuteOfDay(nowMs = Date.now()): number {
  const d = new Date(nowMs - VET_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/**
 * Milisegundos restantes hasta el próximo corte diario (`cutoffHourVet:cutoffMinuteVet`
 * en `America/Caracas`), siempre acotado a `[60_000, 86_400_000]`.
 */
export function msUntilNextDailyRateCutoff(
  nowMs = Date.now(),
  cutoffHourVet = DAILY_RATE_CUTOFF_HOUR_VET,
  cutoffMinuteVet = DAILY_RATE_CUTOFF_MINUTE_VET
): number {
  const vetNow = new Date(nowMs - VET_OFFSET_MS);
  const targetVet = Date.UTC(
    vetNow.getUTCFullYear(),
    vetNow.getUTCMonth(),
    vetNow.getUTCDate(),
    cutoffHourVet,
    cutoffMinuteVet,
    0,
    0
  );
  let targetUtcMs = targetVet + VET_OFFSET_MS;
  if (targetUtcMs <= nowMs) {
    targetUtcMs += DAY_MS;
  }
  const diff = targetUtcMs - nowMs;
  return Math.max(MIN_CACHE_TTL_MS, Math.min(DAY_MS, diff));
}

export function computePayloadEtag(payload: unknown): string {
  const hash = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  return `"${hash}"`;
}

function normalizeEtagToken(token: string): string {
  const trimmed = token.trim();
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  return withoutWeak.replace(/^"|"$/g, '');
}

export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const target = normalizeEtagToken(etag);
  return trimmed
    .split(',')
    .map((part) => normalizeEtagToken(part))
    .some((candidate) => candidate.length > 0 && candidate === target);
}

/** Registra un listener para invalidar cachés acopladas (tasa, bot catalog) sin ciclos de import. */
export function registerCacheInvalidationListener(listener: () => void): void {
  invalidationListeners.add(listener);
}

export async function getCachedPublicCatalog<T>(
  key: string,
  loader: () => Promise<T>,
  ttlMs?: number
): Promise<T> {
  const nowMs = Date.now();
  const cached = entries.get(key);
  if (cached && nowMs < cached.expiresAt) {
    return cached.value as T;
  }

  const pending = inFlight.get(key);
  if (pending) {
    return pending as Promise<T>;
  }

  const startGen = generation;
  const promise = (async () => {
    try {
      const value = await loader();
      if (generation === startGen) {
        if (entries.size >= MAX_CACHE_ENTRIES) {
          const firstKey = entries.keys().next().value;
          if (firstKey !== undefined) entries.delete(firstKey);
        }
        const effectiveTtl = ttlMs ?? msUntilNextDailyRateCutoff();
        entries.set(key, { value, expiresAt: Date.now() + effectiveTtl });
      }
      return value;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

export function invalidatePublicCatalogCache(): void {
  generation += 1;
  entries.clear();
  for (const listener of invalidationListeners) {
    try {
      listener();
    } catch {
      // No interrumpir la invalidación si un listener falla.
    }
  }
}
