/**
 * Modales de la tienda: ventanas superpuestas que explican algo al cliente.
 *
 * Nacieron para el tutorial de «cómo recargar», que hasta ahora había que
 * explicar por WhatsApp uno por uno. Se guardan en su propia colección, y no en
 * la configuración, porque son varios y el administrador los crea y borra como
 * los cupones.
 */
import { modals, now } from '../config/firebase';
import { notFound } from '../lib/errors';
import { slugify } from '../lib/ids';
import type { StoreModal } from '../types/models';

export type ModalClientPlatform = 'web' | 'app';

/**
 * Normaliza el campo `audience` guardado en Firestore.
 * Documentos legados sin valor (o vacío) se interpretan como `'both'`.
 * Valores desconocidos se conservan normalizados para fallar cerrado.
 */
export function normalizeAudience(raw: unknown): string {
  if (typeof raw !== 'string') return 'both';
  const cleaned = raw.trim().toLowerCase();
  return cleaned || 'both';
}

/**
 * Determina si un modal es visible en la plataforma solicitada (`web` o `app`).
 * - Sin plataforma: visible (ej. ruta sin filtro explícito o admin).
 * - `'both'` (o vacío/ausente legado): visible en ambas plataformas.
 * - `'web'`: sólo web.
 * - `'app'`: sólo app.
 * - Cualquier otro valor desconocido: oculto (fail-closed).
 */
export function isVisibleOnPlatform(
  audience: unknown,
  platform?: ModalClientPlatform
): boolean {
  if (!platform) return true;
  const normalized = normalizeAudience(audience);
  return normalized === 'both' || normalized === platform;
}

/**
 * Resuelve la plataforma cliente para `GET /api/modals`:
 * 1. Query `?platform=web|app`
 * 2. Header `x-client-platform: web|app`
 * 3. Fallback `User-Agent: Dart/...` para builds instalados de `refill-app`
 *    que aún no envían `?platform=app`.
 */
export function resolveClientPlatform(input: {
  queryPlatform?: unknown;
  headerPlatform?: unknown;
  userAgent?: unknown;
}): ModalClientPlatform | undefined {
  for (const candidate of [input.queryPlatform, input.headerPlatform]) {
    if (typeof candidate !== 'string') continue;
    const cleaned = candidate.trim().toLowerCase();
    if (cleaned === 'web' || cleaned === 'app') return cleaned;
  }
  if (typeof input.userAgent === 'string' && /^Dart\//i.test(input.userAgent.trim())) {
    return 'app';
  }
  return undefined;
}

/** Campos que pueden faltar en documentos creados antes de añadirlos. */
export function toModal(id: string, data: FirebaseFirestore.DocumentData): StoreModal {
  const base = {
    id,
    title: '',
    body: '',
    videoUrl: '',
    imageUrl: '',
    ctaLabel: '',
    ctaUrl: '',
    scrollTarget: '',
    active: false,
    frequency: 'once',
    placement: 'home',
    sortOrder: 99,
    createdAt: now(),
    updatedAt: now(),
    ...data,
  };
  return {
    ...base,
    audience: normalizeAudience(data.audience),
  } as StoreModal;
}

export async function list(
  options: { onlyActive?: boolean; platform?: ModalClientPlatform } = {}
): Promise<StoreModal[]> {
  const snap = await modals().get();
  const all = snap.docs.map((doc) => toModal(doc.id, doc.data()));
  const filtered = all.filter(
    (modal) =>
      (!options.onlyActive || modal.active) &&
      isVisibleOnPlatform(modal.audience, options.platform)
  );
  return filtered.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
}

export async function get(id: string): Promise<StoreModal> {
  const snap = await modals().doc(id).get();
  if (!snap.exists) throw notFound('Ese modal no existe.');
  return toModal(snap.id, snap.data() ?? {});
}

export interface ModalInput {
  title: string;
  body: string;
  videoUrl: string;
  imageUrl: string;
  ctaLabel: string;
  ctaUrl: string;
  scrollTarget?: string;
  active: boolean;
  frequency: StoreModal['frequency'];
  placement: StoreModal['placement'];
  audience: StoreModal['audience'];
  sortOrder: number;
}

export async function save(id: string | undefined, input: ModalInput): Promise<StoreModal> {
  const docId = id ?? (slugify(input.title) || `modal-${Date.now()}`);
  const ref = modals().doc(docId);
  const existing = await ref.get();

  await ref.set(
    {
      ...input,
      ...(existing.exists ? {} : { createdAt: now() }),
      updatedAt: now(),
    },
    { merge: true }
  );

  return get(docId);
}

export async function remove(id: string): Promise<void> {
  await get(id); // Lanza si no existe: borrar algo inexistente debe avisar.
  await modals().doc(id).delete();
}

/**
 * Convierte cualquier enlace de YouTube en uno incrustable.
 *
 * El administrador va a pegar lo que le dé el botón de compartir —un `youtu.be`
 * o un Short—, no la URL de incrustación. Traducirlo aquí evita que el modal
 * salga en blanco por pegar el enlace «equivocado».
 */
export function toEmbedUrl(raw: string): string {
  const url = raw.trim();
  if (!url) return '';

  const patterns = [
    /youtu\.be\/([\w-]{6,})/i,
    /youtube\.com\/shorts\/([\w-]{6,})/i,
    /youtube\.com\/embed\/([\w-]{6,})/i,
    /[?&]v=([\w-]{6,})/i,
  ];

  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) return `https://www.youtube.com/embed/${match[1]}`;
  }

  // No se reconoce: se devuelve vacío en vez de incrustar una URL cualquiera,
  // que es como se cuela contenido de terceros en la tienda.
  return '';
}

/** Detecta si la URL original de YouTube corresponde a un Short vertical (9:16). */
export function isShortUrl(raw: string): boolean {
  return /youtube\.com\/shorts\/([\w-]{6,})/i.test(raw.trim());
}
