import type { ProviderRecord } from '@/types/models';

export const CENTRAL_ONE_PROVIDER_ID = 'central_one';
export const CENTRAL_ONE_STORAGE_ID = 'centralone';
export const MANUAL_PROVIDER_ID = 'manual';

export const BUILT_IN_FALLBACK_PROVIDERS: ProviderRecord[] = [
  {
    id: CENTRAL_ONE_PROVIDER_ID,
    name: 'Central One',
    dispatchMode: 'api_central_one',
    active: true,
    builtIn: true,
    notes: null,
    createdAt: null,
    updatedAt: null,
  },
  {
    id: MANUAL_PROVIDER_ID,
    name: 'Manual',
    dispatchMode: 'manual',
    active: true,
    builtIn: true,
    notes: null,
    createdAt: null,
    updatedAt: null,
  },
];

export function isCentralOneProvider(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const clean = raw.trim().toLowerCase();
  return clean === CENTRAL_ONE_PROVIDER_ID || clean === CENTRAL_ONE_STORAGE_ID;
}

/**
 * Normaliza un ID de proveedor en memoria para el panel admin.
 * `'centralone'` -> `'central_one'`. Valores vacíos o desconocidos de BD
 * antiguos que no estén en el mapa se muestran con fallback legible (y el
 * backend ya normaliza los registros legacy a `'manual'`).
 */
export function normalizeProviderId(raw: string | null | undefined): string {
  if (!raw) return MANUAL_PROVIDER_ID;
  const clean = raw.trim().toLowerCase();
  if (!clean) return MANUAL_PROVIDER_ID;
  if (clean === CENTRAL_ONE_STORAGE_ID || clean === CENTRAL_ONE_PROVIDER_ID) {
    return CENTRAL_ONE_PROVIDER_ID;
  }
  return clean;
}

export function formatProviderFallback(raw: string | null | undefined): string {
  const canonical = normalizeProviderId(raw);
  if (canonical === CENTRAL_ONE_PROVIDER_ID) return 'Central One';
  if (canonical === MANUAL_PROVIDER_ID) return 'Manual';
  return canonical
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function buildProviderMap(list: ProviderRecord[] | undefined): Map<string, ProviderRecord> {
  const map = new Map<string, ProviderRecord>();
  for (const base of BUILT_IN_FALLBACK_PROVIDERS) {
    map.set(base.id, base);
  }
  if (list) {
    for (const item of list) {
      map.set(item.id, item);
    }
  }
  return map;
}

export function getProviderLabel(
  raw: string | null | undefined,
  providersMap?: ReadonlyMap<string, ProviderRecord>
): string {
  if (!raw) return 'Manual';
  const canonical = normalizeProviderId(raw);
  const found = providersMap?.get(canonical);
  if (found) return found.name;
  return formatProviderFallback(canonical);
}

export function getProviderSelectOptions(
  list: ProviderRecord[] | undefined,
  options: { includeEmpty?: string; includeCurrent?: string | null } = {}
): Array<{ value: string; label: string }> {
  const source = list && list.length > 0 ? list : BUILT_IN_FALLBACK_PROVIDERS;
  const result: Array<{ value: string; label: string }> = [];
  if (options.includeEmpty !== undefined) {
    result.push({ value: '', label: options.includeEmpty });
  }
  const seen = new Set<string>();
  for (const p of source) {
    if (!p.active && normalizeProviderId(options.includeCurrent) !== p.id) continue;
    seen.add(p.id);
    result.push({
      value: p.id,
      label: p.active ? p.name : `${p.name} (Inactivo)`,
    });
  }
  if (options.includeCurrent) {
    const canonical = normalizeProviderId(options.includeCurrent);
    if (canonical && !seen.has(canonical)) {
      result.push({ value: canonical, label: formatProviderFallback(canonical) });
    }
  }
  return result;
}
