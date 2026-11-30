/**
 * Caché en memoria por instancia (TTL 45 s) para las respuestas del catálogo
 * público (`/catalog`, `/games/:gameId`, `/products/:productId`).
 *
 * Absorbe el polling cada 30 s de los visitantes sin releer cientos de
 * documentos de Firestore por petición, y se invalida al instante cuando el
 * admin o la sincronización modifican catálogo o configuración.
 */

export const PUBLIC_CATALOG_CACHE_TTL_MS = 45_000;
const MAX_CACHE_ENTRIES = 300;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const entries = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
let generation = 0;

export async function getCachedPublicCatalog<T>(
  key: string,
  loader: () => Promise<T>,
  ttlMs = PUBLIC_CATALOG_CACHE_TTL_MS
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
        entries.set(key, { value, expiresAt: Date.now() + ttlMs });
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
}
