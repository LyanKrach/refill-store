/**
 * Sistema de proveedores dinámicos de Refill Store.
 *
 * Combina dos proveedores base (`builtIn: true`) con los proveedores
 * personalizados guardados en la colección `providers/{id}` de Firestore.
 *
 * Compatibilidad con documentos históricos:
 * - Los juegos/productos/órdenes existentes de Central One en Firestore usan
 *   `'centralone'` (sin guion bajo), mientras el ID canónico del proveedor base
 *   es `'central_one'`. `toStorageProviderId` y `normalizeProviderId` hacen de
 *   puente sin migrar ningún documento existente.
 * - Si un documento histórico en Firestore conserva un identificador legacy,
 *   `normalizeReadProvider` lo mapea en memoria a `'manual'` sin escribir en BD.
 */
import { now, providers as providersCollection, type Timestamp } from '../config/firebase';
import { failedPrecondition, invalidArgument, notFound } from '../lib/errors';
import { log } from '../lib/logger';

export type ProviderDispatchMode = 'api_central_one' | 'manual';

export interface ProviderRecord {
  id: string;
  name: string;
  dispatchMode: ProviderDispatchMode;
  active: boolean;
  builtIn: boolean;
  notes: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CreateProviderInput {
  id?: string | null;
  name: string;
  dispatchMode?: ProviderDispatchMode;
  active?: boolean;
  notes?: string | null;
}

export interface UpdateProviderInput {
  name?: string;
  active?: boolean;
  notes?: string | null;
  dispatchMode?: ProviderDispatchMode;
}

export interface ProviderStore {
  list(): Promise<Record<string, unknown>[]>;
  get(id: string): Promise<Record<string, unknown> | null>;
  create(id: string, data: Record<string, unknown>): Promise<void>;
  update(id: string, patch: Record<string, unknown>): Promise<void>;
}

export const CENTRAL_ONE_PROVIDER_ID = 'central_one';
export const CENTRAL_ONE_STORAGE_ID = 'centralone';
export const MANUAL_PROVIDER_ID = 'manual';

export const PROVIDER_ID_REGEX = /^[a-z0-9_-]{2,40}$/;

/**
 * Constante mínima exclusivamente para normalizar en memoria lecturas legacy
 * de Firestore (`orders/`, `games/`, `products/`) a `'manual'` sin modificar BD.
 */
const LEGACY_PROVIDER_IDS = new Set(['inefable', 'fazercards', 'fazercard']);

const RESERVED_PROVIDER_IDS = new Set([
  CENTRAL_ONE_PROVIDER_ID,
  CENTRAL_ONE_STORAGE_ID,
  MANUAL_PROVIDER_ID,
  ...LEGACY_PROVIDER_IDS,
  'fazer',
  'whatsapp',
  'pabilo',
  'binance',
  'binance_pay',
  'wallet',
  'all',
  'admin',
  'none',
  'system',
  'api',
]);

export const BUILT_IN_PROVIDERS: ReadonlyArray<ProviderRecord> = [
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

const BUILT_IN_BY_ID = new Map<string, ProviderRecord>(
  BUILT_IN_PROVIDERS.map((p) => [p.id, p])
);

const CACHE_TTL_MS = 30_000;

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  const candidate = value as { toDate?: () => Date };
  if (typeof candidate.toDate === 'function') {
    return candidate.toDate().toISOString();
  }
  return null;
}

/** Normaliza un nombre o slug al formato `[a-z0-9_-]{2,40}`. */
export function slugifyProviderId(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 40);
}

export function isLegacyProvider(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return LEGACY_PROVIDER_IDS.has(raw.trim().toLowerCase());
}

export function isCentralOneProvider(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const clean = raw.trim().toLowerCase();
  return clean === CENTRAL_ONE_PROVIDER_ID || clean === CENTRAL_ONE_STORAGE_ID;
}

/**
 * ID canónico usado en la API `/api/admin/providers`.
 * `'centralone'` -> `'central_one'`, legacy/vacío -> `'manual'`.
 */
export function normalizeProviderId(raw: unknown): string {
  if (typeof raw !== 'string') return MANUAL_PROVIDER_ID;
  const clean = raw.trim().toLowerCase();
  if (!clean || LEGACY_PROVIDER_IDS.has(clean)) return MANUAL_PROVIDER_ID;
  if (clean === CENTRAL_ONE_STORAGE_ID || clean === CENTRAL_ONE_PROVIDER_ID) {
    return CENTRAL_ONE_PROVIDER_ID;
  }
  return clean;
}

/**
 * Normaliza en memoria el campo `provider` leído desde Firestore (`games`,
 * `products`, `orders`) sin alterar `'centralone'` (compatibilidad con índices
 * y `refill-app 1.6.1+32`). Los valores legacy se muestran/operan como `'manual'`.
 */
export function normalizeReadProvider(raw: unknown): string {
  if (typeof raw !== 'string') return MANUAL_PROVIDER_ID;
  const clean = raw.trim().toLowerCase();
  if (!clean || LEGACY_PROVIDER_IDS.has(clean)) return MANUAL_PROVIDER_ID;
  return clean;
}

/**
 * Convierte un ID canónico o alias al valor guardado en `games`/`products`.
 * Mantiene `'centralone'` para Central One (compatible con índices compuestos y
 * versiones anteriores de la app). Los proveedores personalizados se guardan tal cual.
 */
export function toStorageProviderId(raw: unknown): string {
  if (isCentralOneProvider(raw)) return CENTRAL_ONE_STORAGE_ID;
  return normalizeProviderId(raw);
}

export function formatProviderFallback(raw: unknown): string {
  const canonical = normalizeProviderId(raw);
  if (canonical === CENTRAL_ONE_PROVIDER_ID) return 'Central One';
  if (canonical === MANUAL_PROVIDER_ID) return 'Manual';
  return canonical
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatProviderLabel(
  raw: unknown,
  listOrMap?: ReadonlyArray<ProviderRecord> | ReadonlyMap<string, ProviderRecord>
): string {
  const canonical = normalizeProviderId(raw);
  if (listOrMap instanceof Map) {
    const found = listOrMap.get(canonical);
    if (found) return found.name;
  } else if (Array.isArray(listOrMap)) {
    const found = listOrMap.find((p) => p.id === canonical);
    if (found) return found.name;
  }
  return formatProviderFallback(canonical);
}

export function resolveDispatchModeFromList(
  raw: unknown,
  list: ReadonlyArray<ProviderRecord>
): ProviderDispatchMode {
  if (isCentralOneProvider(raw)) return 'api_central_one';
  const canonical = normalizeProviderId(raw);
  if (canonical === MANUAL_PROVIDER_ID) return 'manual';
  const found = list.find((p) => p.id === canonical);
  if (found && found.dispatchMode === 'api_central_one') return 'api_central_one';
  return 'manual';
}

function sortProviders(list: ProviderRecord[]): ProviderRecord[] {
  return [...list].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.builtIn !== b.builtIn) return a.builtIn ? -1 : 1;
    return a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
  });
}

function docToProvider(id: string, data: Record<string, unknown>): ProviderRecord {
  const mode: ProviderDispatchMode =
    data.dispatchMode === 'api_central_one' ? 'api_central_one' : 'manual';
  const notes = typeof data.notes === 'string' && data.notes.trim() ? data.notes.trim() : null;
  return {
    id,
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : formatProviderFallback(id),
    dispatchMode: mode,
    active: data.active !== false,
    builtIn: false,
    notes,
    createdAt: isoOrNull(data.createdAt),
    updatedAt: isoOrNull(data.updatedAt),
  };
}

function createFirestoreStore(): ProviderStore {
  return {
    async list() {
      const snap = await providersCollection().get();
      return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    },
    async get(id: string) {
      const snap = await providersCollection().doc(id).get();
      return snap.exists ? { id: snap.id, ...snap.data() } : null;
    },
    async create(id: string, data: Record<string, unknown>) {
      await providersCollection().doc(id).create(data);
    },
    async update(id: string, patch: Record<string, unknown>) {
      await providersCollection().doc(id).set(patch, { merge: true });
    },
  };
}

export function createProvidersService(
  store: ProviderStore = createFirestoreStore(),
  timestampFn: () => Timestamp | string = () => now()
) {
  let cache: { items: ProviderRecord[]; expiresAt: number } | null = null;

  function clearCache(): void {
    cache = null;
  }

  async function listProviders(options: { forceRefresh?: boolean } = {}): Promise<ProviderRecord[]> {
    const nowMs = Date.now();
    if (!options.forceRefresh && cache && nowMs < cache.expiresAt) {
      return cache.items;
    }

    let customDocs: Record<string, unknown>[] = [];
    try {
      customDocs = await store.list();
    } catch (error) {
      log.warn('No se pudo leer la colección providers/; se usan proveedores base', {
        error: error instanceof Error ? error.message : String(error),
      });
      return sortProviders([...BUILT_IN_PROVIDERS]);
    }

    const customProviders: ProviderRecord[] = [];
    for (const raw of customDocs) {
      const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
      if (!id || BUILT_IN_BY_ID.has(id) || LEGACY_PROVIDER_IDS.has(id) || id === CENTRAL_ONE_STORAGE_ID) {
        continue;
      }
      customProviders.push(docToProvider(id, raw));
    }

    const merged = sortProviders([...BUILT_IN_PROVIDERS, ...customProviders]);
    cache = { items: merged, expiresAt: nowMs + CACHE_TTL_MS };
    return merged;
  }

  async function getProvider(rawId: string): Promise<ProviderRecord | null> {
    const canonical = isCentralOneProvider(rawId) ? CENTRAL_ONE_PROVIDER_ID : rawId.trim().toLowerCase();
    if (!canonical || LEGACY_PROVIDER_IDS.has(canonical)) return null;
    const builtIn = BUILT_IN_BY_ID.get(canonical);
    if (builtIn) return builtIn;
    const all = await listProviders();
    return all.find((p) => p.id === canonical) ?? null;
  }

  async function createProvider(input: CreateProviderInput): Promise<ProviderRecord> {
    const name = input.name.trim();
    if (name.length < 2 || name.length > 60) {
      throw invalidArgument('El nombre del proveedor debe tener entre 2 y 60 caracteres.');
    }

    const rawId = input.id?.trim() ? input.id.trim().toLowerCase() : slugifyProviderId(name);
    if (!PROVIDER_ID_REGEX.test(rawId)) {
      throw invalidArgument(
        'El identificador del proveedor debe tener entre 2 y 40 caracteres (letras minúsculas, números, guion o guion bajo).'
      );
    }
    if (RESERVED_PROVIDER_IDS.has(rawId)) {
      throw invalidArgument('Ese identificador está reservado o no está permitido.');
    }

    const dispatchMode: ProviderDispatchMode =
      input.dispatchMode === 'api_central_one' ? 'api_central_one' : 'manual';
    const active = input.active ?? true;
    const notes =
      typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim().slice(0, 300) : null;

    const existing = await store.get(rawId);
    if (existing) {
      throw failedPrecondition(`Ya existe un proveedor con el identificador "${rawId}".`);
    }

    const ts = timestampFn();
    const record = {
      id: rawId,
      name,
      dispatchMode,
      active,
      notes,
      builtIn: false,
      createdAt: ts,
      updatedAt: ts,
    };

    try {
      await store.create(rawId, record);
    } catch (error) {
      const code = (error as { code?: number | string })?.code;
      if (code === 6 || code === 'already-exists') {
        throw failedPrecondition(`Ya existe un proveedor con el identificador "${rawId}".`);
      }
      throw error;
    }

    clearCache();
    return docToProvider(rawId, record);
  }

  async function updateProvider(
    rawId: string,
    input: UpdateProviderInput
  ): Promise<ProviderRecord> {
    const requestedId = rawId.trim().toLowerCase();
    const canonical = isCentralOneProvider(requestedId) ? CENTRAL_ONE_PROVIDER_ID : requestedId;

    if (LEGACY_PROVIDER_IDS.has(canonical)) {
      throw notFound('Proveedor no encontrado.');
    }

    const builtIn = BUILT_IN_BY_ID.get(canonical);
    if (builtIn) {
      if (input.dispatchMode !== undefined && input.dispatchMode !== builtIn.dispatchMode) {
        throw failedPrecondition('No se puede cambiar el modo de despacho de un proveedor base.');
      }
      if (input.active === false) {
        throw failedPrecondition('No se puede desactivar un proveedor base del sistema.');
      }
      if (input.name !== undefined && input.name.trim() !== builtIn.name) {
        throw failedPrecondition('No se puede renombrar un proveedor base del sistema.');
      }
      return builtIn;
    }

    const existing = await store.get(canonical);
    if (!existing) {
      throw notFound('Proveedor no encontrado.');
    }

    const patch: Record<string, unknown> = { updatedAt: timestampFn() };
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (trimmed.length < 2 || trimmed.length > 60) {
        throw invalidArgument('El nombre del proveedor debe tener entre 2 y 60 caracteres.');
      }
      patch.name = trimmed;
    }
    if (input.active !== undefined) {
      patch.active = Boolean(input.active);
    }
    if (input.notes !== undefined) {
      patch.notes =
        typeof input.notes === 'string' && input.notes.trim()
          ? input.notes.trim().slice(0, 300)
          : null;
    }
    if (input.dispatchMode !== undefined && input.dispatchMode !== existing.dispatchMode) {
      throw failedPrecondition('No se puede cambiar el modo de despacho de un proveedor ya creado.');
    }

    await store.update(canonical, patch);
    clearCache();
    return docToProvider(canonical, { ...existing, ...patch });
  }

  async function deleteProvider(rawId: string): Promise<never> {
    const requestedId = rawId.trim().toLowerCase();
    const canonical = isCentralOneProvider(requestedId) ? CENTRAL_ONE_PROVIDER_ID : requestedId;
    if (BUILT_IN_BY_ID.has(canonical)) {
      throw failedPrecondition('No se puede eliminar un proveedor base del sistema.');
    }
    const existing = await store.get(canonical);
    if (!existing) {
      throw notFound('Proveedor no encontrado.');
    }
    throw failedPrecondition(
      'Los proveedores personalizados no se eliminan para conservar el historial; desactívalo en su lugar.'
    );
  }

  async function assertActiveProvider(
    rawId: string
  ): Promise<{ provider: ProviderRecord; canonicalId: string; storageId: string }> {
    const clean = rawId.trim().toLowerCase();
    if (!clean || LEGACY_PROVIDER_IDS.has(clean)) {
      throw invalidArgument('El proveedor indicado no existe o no está disponible.');
    }
    const canonicalId = isCentralOneProvider(clean) ? CENTRAL_ONE_PROVIDER_ID : clean;
    if (!PROVIDER_ID_REGEX.test(canonicalId)) {
      throw invalidArgument('Identificador de proveedor inválido.');
    }
    const provider = await getProvider(canonicalId);
    if (!provider) {
      throw invalidArgument(`El proveedor "${clean}" no existe. Créalo primero en Proveedores.`);
    }
    if (!provider.active) {
      throw failedPrecondition(`El proveedor "${provider.name}" está desactivado.`);
    }
    return {
      provider,
      canonicalId: provider.id,
      storageId: toStorageProviderId(provider.id),
    };
  }

  async function resolveDispatchMode(raw: unknown): Promise<ProviderDispatchMode> {
    if (isCentralOneProvider(raw)) return 'api_central_one';
    const canonical = normalizeProviderId(raw);
    if (canonical === MANUAL_PROVIDER_ID) return 'manual';
    const list = await listProviders();
    return resolveDispatchModeFromList(canonical, list);
  }

  return {
    clearCache,
    listProviders,
    getProvider,
    createProvider,
    updateProvider,
    deleteProvider,
    assertActiveProvider,
    resolveDispatchMode,
  };
}

const defaultService = createProvidersService();

export const clearProvidersCache = () => defaultService.clearCache();
export const listProviders = (options?: { forceRefresh?: boolean }) => defaultService.listProviders(options);
export const getProvider = (id: string) => defaultService.getProvider(id);
export const createProvider = (input: CreateProviderInput) => defaultService.createProvider(input);
export const updateProvider = (id: string, input: UpdateProviderInput) => defaultService.updateProvider(id, input);
export const deleteProvider = (id: string) => defaultService.deleteProvider(id);
export const assertActiveProvider = (id: string) => defaultService.assertActiveProvider(id);
export const resolveDispatchMode = (raw: unknown) => defaultService.resolveDispatchMode(raw);
