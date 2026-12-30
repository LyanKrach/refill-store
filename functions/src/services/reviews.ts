/**
 * Reseñas globales verificadas (1 por `userId` en `reviews/{userId}`) y buzón
 * de sugerencias privadas por orden (`order_feedback/{orderId}`).
 *
 * Reglas de seguridad e integridad:
 * - Nunca modifica colecciones históricas (`orders`, `users`, `games`, `products`).
 * - El ID de `reviews/` es siempre `userId` (unicidad matemática).
 * - Los endpoints públicos jamás devuelven `order_feedback`, `email`, `phone`,
 *   `userId`, `lastOrderId`, `lastOrderCode`, `hiddenByAdmin` ni `hiddenReason`.
 * - Editar una reseña oculta preserva `hiddenByAdmin: true`.
 */
import { createHash } from 'node:crypto';
import type { Firestore, Timestamp as FirestoreTimestamp } from 'firebase-admin/firestore';
import { COLLECTIONS, db, now } from '../config/firebase';
import { failedPrecondition, forbidden, invalidArgument, notFound } from '../lib/errors';
import type { Order } from '../types/models';

export const REVIEWS_PUBLIC_CACHE_TTL_MS = 60_000;
export const REVIEW_COMMENT_MAX_LENGTH = 400;
export const PRIVATE_FEEDBACK_MAX_LENGTH = 800;

export interface ReviewDoc {
  userId: string;
  authorName: string;
  rating: number;
  comment: string | null;
  lastOrderId: string;
  lastOrderCode: string;
  gameName: string;
  productName: string;
  hiddenByAdmin: boolean;
  hiddenReason: string | null;
  verifiedPurchase: true;
  createdAt: FirestoreTimestamp | Date | number | string;
  updatedAt: FirestoreTimestamp | Date | number | string;
}

export interface OrderFeedbackDoc {
  orderId: string;
  orderCode: string;
  userId: string;
  authorName: string;
  gameName: string;
  productName: string;
  message: string;
  read: boolean;
  createdAt: FirestoreTimestamp | Date | number | string;
  updatedAt: FirestoreTimestamp | Date | number | string;
}

export interface PublicReviewItem {
  id: string;
  authorName: string;
  rating: number;
  comment: string | null;
  gameName: string;
  productName: string;
  verifiedPurchase: true;
  updatedAt: string;
}

export interface PublicReviewsStats {
  averageRating: number;
  totalReviews: number;
  distribution: { 5: number; 4: number; 3: number; 2: number; 1: number };
}

export interface PublicReviewsResponse {
  stats: PublicReviewsStats;
  items: PublicReviewItem[];
  nextCursor: string | null;
}

export interface OrderReviewStateResponse {
  myReview: {
    rating: number;
    comment: string | null;
    updatedAt: string;
  } | null;
  orderFeedback: {
    message: string;
    createdAt: string;
  } | null;
}

export interface ReviewsDeps {
  firestore: Firestore;
  clock: () => FirestoreTimestamp;
}

function defaultDeps(): ReviewsDeps {
  return {
    firestore: db,
    clock: now,
  };
}

// ---------------------------------------------------------------------------
// Caché en memoria (60 s) para `GET /api/reviews`
// ---------------------------------------------------------------------------

interface CachedPublicSnapshot {
  stats: PublicReviewsStats;
  items: PublicReviewItem[];
  expiresAt: number;
}

let publicCache: CachedPublicSnapshot | null = null;
let cacheGeneration = 0;

export function invalidatePublicReviewsCache(): void {
  cacheGeneration += 1;
  publicCache = null;
}

// ---------------------------------------------------------------------------
// Helpers de sanitización y serialización
// ---------------------------------------------------------------------------

function toMillis(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (typeof value === 'object') {
    const v = value as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v._seconds === 'number') return v._seconds * 1000;
    if (typeof v.seconds === 'number') return v.seconds * 1000;
  }
  return 0;
}

function toIso(value: unknown): string {
  const ms = toMillis(value);
  return ms > 0 ? new Date(ms).toISOString() : new Date(0).toISOString();
}

const EMAIL_PATTERN = /\S+@\S+\.\S+/g;
const PHONE_ONLY_PATTERN = /^[\d+\s().-]{7,}$/;
const PHONE_INLINE_PATTERN = /(?:\+?\d[\d\s().-]{6,}\d)/g;

/**
 * Sanitiza el nombre público del autor: jamás devuelve correos, `@`, dominios
 * ni teléfonos.
 */
export function sanitizeAuthorName(rawName?: string | null): string {
  const trimmed = (rawName ?? '').trim();
  if (!trimmed) return 'Cliente verificado';
  if (trimmed.includes('@') || PHONE_ONLY_PATTERN.test(trimmed)) {
    return 'Cliente verificado';
  }
  const cleaned = trimmed
    .replace(EMAIL_PATTERN, '')
    .replace(PHONE_INLINE_PATTERN, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!cleaned || cleaned.includes('@') || cleaned.length < 2) {
    return 'Cliente verificado';
  }
  return cleaned.slice(0, 40);
}

/** ID público opaco que impide exponer el `userId` real en `/api/reviews`. */
export function publicReviewId(userId: string): string {
  return createHash('sha256').update(`refill-review:${userId}`).digest('hex').slice(0, 16);
}

function isOrderCompleted(order: Partial<Order> & { status?: string; estado?: string }): boolean {
  const status = String(order.status ?? '').trim().toLowerCase();
  if (status === 'completed' || status === 'completada') return true;
  const estado = String(order.estado ?? '').trim().toUpperCase();
  return estado === 'COMPLETADA';
}

function resolveOrderGameName(order: Partial<Order>): string {
  const name = (order.gameName || order.juego || '').trim();
  return name.slice(0, 80) || 'Refill Store';
}

function resolveOrderProductName(order: Partial<Order>): string {
  if (order.isCartOrder && Array.isArray(order.items) && order.items.length > 0) {
    const label = order.items
      .slice(0, 2)
      .map((item) => (item.quantity > 1 ? `${item.quantity}× ${item.productName}` : item.productName))
      .join(' + ');
    const extra = order.items.length > 2 ? ` (+${order.items.length - 2})` : '';
    return `${label}${extra}`.slice(0, 120);
  }
  const name = (order.productName || order.paqueteNombre || order.steamGameName || '').trim();
  return name.slice(0, 120) || 'Recarga';
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeOffsetCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      offset?: unknown;
    };
    const offset = Number(parsed?.offset ?? 0);
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error('bad offset');
    }
    return offset;
  } catch {
    throw invalidArgument('El cursor de paginación no es válido.');
  }
}

function toPublicItem(docId: string, data: Partial<ReviewDoc>): PublicReviewItem {
  const rating = Math.min(5, Math.max(1, Math.round(Number(data.rating ?? 5))));
  const cleanComment =
    typeof data.comment === 'string' && data.comment.trim().length > 0
      ? data.comment.trim().slice(0, REVIEW_COMMENT_MAX_LENGTH)
      : null;
  return {
    id: publicReviewId(data.userId || docId),
    authorName: sanitizeAuthorName(data.authorName),
    rating,
    comment: cleanComment,
    gameName: (data.gameName || 'Refill Store').trim().slice(0, 80),
    productName: (data.productName || 'Recarga').trim().slice(0, 120),
    verifiedPurchase: true,
    updatedAt: toIso(data.updatedAt ?? data.createdAt),
  };
}

// ---------------------------------------------------------------------------
// Endpoints de cliente (dueño de la orden)
// ---------------------------------------------------------------------------

export async function getOrderReviewState(
  orderId: string,
  userId: string,
  deps: ReviewsDeps = defaultDeps()
): Promise<OrderReviewStateResponse> {
  const orderSnap = await deps.firestore.collection(COLLECTIONS.orders).doc(orderId).get();
  if (!orderSnap.exists) {
    throw notFound('No encontramos esa orden.');
  }
  const order = orderSnap.data() as Partial<Order>;
  if (order.uid !== userId) {
    throw forbidden('Solo el titular de la orden puede consultar su reseña.');
  }

  const [reviewSnap, feedbackSnap] = await Promise.all([
    deps.firestore.collection(COLLECTIONS.reviews).doc(userId).get(),
    deps.firestore.collection(COLLECTIONS.orderFeedback).doc(orderId).get(),
  ]);

  const myReview = reviewSnap.exists
    ? (() => {
        const data = reviewSnap.data() as Partial<ReviewDoc>;
        return {
          rating: Math.min(5, Math.max(1, Math.round(Number(data.rating ?? 5)))),
          comment: typeof data.comment === 'string' && data.comment.trim() ? data.comment.trim() : null,
          updatedAt: toIso(data.updatedAt ?? data.createdAt),
        };
      })()
    : null;

  const orderFeedback = feedbackSnap.exists
    ? (() => {
        const data = feedbackSnap.data() as Partial<OrderFeedbackDoc>;
        return {
          message: String(data.message ?? '').trim(),
          createdAt: toIso(data.createdAt ?? data.updatedAt),
        };
      })()
    : null;

  return { myReview, orderFeedback };
}

export interface SubmitOrderReviewInput {
  rating?: number;
  comment?: string | null;
  privateFeedback?: string | null;
}

export async function submitOrderReview(
  orderId: string,
  user: { uid: string; name?: string | null; email?: string | null },
  input: SubmitOrderReviewInput,
  deps: ReviewsDeps = defaultDeps()
): Promise<OrderReviewStateResponse> {
  const hasRating = input.rating !== undefined;
  const trimmedFeedback = (input.privateFeedback ?? '').trim();
  const hasFeedback = trimmedFeedback.length > 0;

  if (!hasRating && !hasFeedback) {
    throw invalidArgument('Envía una calificación de estrellas o una sugerencia privada.');
  }

  if (hasRating) {
    const r = Number(input.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) {
      throw invalidArgument('La calificación debe ser un número entero entre 1 y 5.');
    }
  }

  if (input.comment !== undefined && input.comment !== null) {
    if (input.comment.trim().length > REVIEW_COMMENT_MAX_LENGTH) {
      throw invalidArgument(
        `El comentario público no puede superar ${REVIEW_COMMENT_MAX_LENGTH} caracteres.`
      );
    }
  }

  if (trimmedFeedback.length > PRIVATE_FEEDBACK_MAX_LENGTH) {
    throw invalidArgument(
      `La sugerencia privada no puede superar ${PRIVATE_FEEDBACK_MAX_LENGTH} caracteres.`
    );
  }

  const orderSnap = await deps.firestore.collection(COLLECTIONS.orders).doc(orderId).get();
  if (!orderSnap.exists) {
    throw notFound('No encontramos esa orden.');
  }

  const order = { id: orderSnap.id, ...(orderSnap.data() as Record<string, unknown>) } as Partial<Order> & {
    id: string;
    estado?: string;
  };
  if (order.uid !== user.uid) {
    throw forbidden('Solo el titular de la orden puede calificar esta compra.');
  }
  if (!isOrderCompleted(order)) {
    throw failedPrecondition('Solo puedes calificar o enviar sugerencias en órdenes completadas.');
  }

  const ts = deps.clock();
  const authorName = sanitizeAuthorName(
    order.user?.displayName || order.customerName || user.name || null
  );
  const gameName = resolveOrderGameName(order);
  const productName = resolveOrderProductName(order);
  const orderCode = String(order.code ?? '').trim() || orderId;

  let savedReview: OrderReviewStateResponse['myReview'] = null;
  let savedFeedback: OrderReviewStateResponse['orderFeedback'] = null;

  if (hasRating) {
    const reviewRef = deps.firestore.collection(COLLECTIONS.reviews).doc(user.uid);
    const result = await deps.firestore.runTransaction(async (tx) => {
      const existingSnap = await tx.get(reviewRef);
      const existing = existingSnap.exists
        ? (existingSnap.data() as Partial<ReviewDoc>)
        : null;

      const nextComment =
        input.comment === undefined
          ? (typeof existing?.comment === 'string' && existing.comment.trim()
              ? existing.comment.trim()
              : null)
          : (() => {
              const t = (input.comment ?? '').trim();
              return t.length > 0 ? t.slice(0, REVIEW_COMMENT_MAX_LENGTH) : null;
            })();

      // Si el admin ya ocultó la reseña, editarla NO la desoculta sola.
      const hiddenByAdmin = existing?.hiddenByAdmin === true;
      const hiddenReason = hiddenByAdmin ? (existing?.hiddenReason ?? null) : null;

      const payload: ReviewDoc = {
        userId: user.uid,
        authorName,
        rating: input.rating as number,
        comment: nextComment,
        lastOrderId: orderId,
        lastOrderCode: orderCode,
        gameName,
        productName,
        hiddenByAdmin,
        hiddenReason,
        verifiedPurchase: true,
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };
      tx.set(reviewRef, payload);
      return payload;
    });

    savedReview = {
      rating: result.rating,
      comment: result.comment,
      updatedAt: toIso(result.updatedAt),
    };
    invalidatePublicReviewsCache();
  }

  if (hasFeedback) {
    const feedbackRef = deps.firestore.collection(COLLECTIONS.orderFeedback).doc(orderId);
    const existingFbSnap = await feedbackRef.get();
    const existingFb = existingFbSnap.exists
      ? (existingFbSnap.data() as Partial<OrderFeedbackDoc>)
      : null;

    const fbPayload: OrderFeedbackDoc = {
      orderId,
      orderCode,
      userId: user.uid,
      authorName,
      gameName,
      productName,
      message: trimmedFeedback.slice(0, PRIVATE_FEEDBACK_MAX_LENGTH),
      read: false,
      createdAt: existingFb?.createdAt ?? ts,
      updatedAt: ts,
    };
    await feedbackRef.set(fbPayload);
    savedFeedback = {
      message: fbPayload.message,
      createdAt: toIso(fbPayload.createdAt),
    };
  }

  // Si faltó alguna de las dos piezas en la petición, lee su estado actual para devolver consistente.
  if (!hasRating || !hasFeedback) {
    const current = await getOrderReviewState(orderId, user.uid, deps);
    return {
      myReview: savedReview ?? current.myReview,
      orderFeedback: savedFeedback ?? current.orderFeedback,
    };
  }

  return { myReview: savedReview, orderFeedback: savedFeedback };
}

// ---------------------------------------------------------------------------
// Endpoint público: `GET /api/reviews`
// ---------------------------------------------------------------------------

async function loadPublicSnapshot(deps: ReviewsDeps): Promise<CachedPublicSnapshot> {
  const nowMs = Date.now();
  if (publicCache && nowMs < publicCache.expiresAt) {
    return publicCache;
  }

  const startGen = cacheGeneration;
  const snap = await deps.firestore
    .collection(COLLECTIONS.reviews)
    .where('hiddenByAdmin', '==', false)
    .orderBy('updatedAt', 'desc')
    .get();

  const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let sum = 0;
  const items: PublicReviewItem[] = [];

  for (const docSnap of snap.docs) {
    const data = docSnap.data() as Partial<ReviewDoc>;
    // Defensa en profundidad: nunca exponer una reseña oculta.
    if (data.hiddenByAdmin === true) continue;
    const item = toPublicItem(docSnap.id, data);
    items.push(item);
    distribution[item.rating as 1 | 2 | 3 | 4 | 5] += 1;
    sum += item.rating;
  }

  // Asegura orden determinista por updatedAt desc incluso en mocks sin orderBy.
  items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const totalReviews = items.length;
  const averageRating = totalReviews > 0 ? Math.round((sum / totalReviews) * 10) / 10 : 0;

  const snapshot: CachedPublicSnapshot = {
    stats: { averageRating, totalReviews, distribution },
    items,
    expiresAt: Date.now() + REVIEWS_PUBLIC_CACHE_TTL_MS,
  };

  if (cacheGeneration === startGen) {
    publicCache = snapshot;
  }
  return snapshot;
}

export async function listPublicReviews(
  options: { limit?: number; cursor?: string } = {},
  deps: ReviewsDeps = defaultDeps()
): Promise<PublicReviewsResponse> {
  const limit = Math.min(30, Math.max(1, Math.floor(options.limit ?? 12)));
  const offset = decodeOffsetCursor(options.cursor);
  const snapshot = await loadPublicSnapshot(deps);

  const slice = snapshot.items.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const nextCursor = nextOffset < snapshot.items.length ? encodeOffsetCursor(nextOffset) : null;

  return {
    stats: snapshot.stats,
    items: slice,
    nextCursor,
  };
}

// ---------------------------------------------------------------------------
// Endpoints de administración (`requireAdmin`)
// ---------------------------------------------------------------------------

export interface AdminReviewsQuery {
  tab: 'reviews' | 'suggestions';
  visibility?: 'all' | 'public' | 'hidden';
  onlyUnread?: boolean;
  rating?: number;
  limit?: number;
  cursor?: string;
}

export async function listAdminReviews(
  query: AdminReviewsQuery,
  deps: ReviewsDeps = defaultDeps()
) {
  const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 30)));
  const offset = decodeOffsetCursor(query.cursor);

  const [reviewsSnap, feedbackSnap] = await Promise.all([
    deps.firestore.collection(COLLECTIONS.reviews).get(),
    deps.firestore.collection(COLLECTIONS.orderFeedback).get(),
  ]);

  let totalPublic = 0;
  let totalHidden = 0;
  const allReviews = reviewsSnap.docs.map((docSnap) => {
    const data = docSnap.data() as Partial<ReviewDoc>;
    const hidden = data.hiddenByAdmin === true;
    if (hidden) totalHidden += 1;
    else totalPublic += 1;
    return {
      userId: data.userId || docSnap.id,
      authorName: sanitizeAuthorName(data.authorName),
      rating: Math.min(5, Math.max(1, Math.round(Number(data.rating ?? 5)))),
      comment: typeof data.comment === 'string' && data.comment.trim() ? data.comment.trim() : null,
      lastOrderId: data.lastOrderId ?? '',
      lastOrderCode: data.lastOrderCode ?? '',
      gameName: data.gameName ?? 'Refill Store',
      productName: data.productName ?? 'Recarga',
      hiddenByAdmin: hidden,
      hiddenReason: hidden ? (data.hiddenReason ?? null) : null,
      verifiedPurchase: true,
      createdAt: toIso(data.createdAt ?? data.updatedAt),
      updatedAt: toIso(data.updatedAt ?? data.createdAt),
    };
  });

  let unreadSuggestions = 0;
  const allSuggestions = feedbackSnap.docs.map((docSnap) => {
    const data = docSnap.data() as Partial<OrderFeedbackDoc>;
    const read = data.read === true;
    if (!read) unreadSuggestions += 1;
    return {
      orderId: data.orderId || docSnap.id,
      orderCode: data.orderCode ?? '',
      userId: data.userId ?? '',
      authorName: sanitizeAuthorName(data.authorName),
      gameName: data.gameName ?? 'Refill Store',
      productName: data.productName ?? 'Recarga',
      message: String(data.message ?? '').trim(),
      read,
      createdAt: toIso(data.createdAt ?? data.updatedAt),
      updatedAt: toIso(data.updatedAt ?? data.createdAt),
    };
  });

  const counts = { totalPublic, totalHidden, unreadSuggestions };

  if (query.tab === 'suggestions') {
    let filtered = allSuggestions;
    if (query.onlyUnread) {
      filtered = filtered.filter((s) => !s.read);
    }
    filtered.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const slice = filtered.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    return {
      tab: 'suggestions' as const,
      counts,
      items: slice,
      nextCursor: nextOffset < filtered.length ? encodeOffsetCursor(nextOffset) : null,
    };
  }

  let filtered = allReviews;
  if (query.visibility === 'public') {
    filtered = filtered.filter((r) => !r.hiddenByAdmin);
  } else if (query.visibility === 'hidden') {
    filtered = filtered.filter((r) => r.hiddenByAdmin);
  }
  if (query.rating && query.rating >= 1 && query.rating <= 5) {
    filtered = filtered.filter((r) => r.rating === query.rating);
  }
  filtered.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const slice = filtered.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;

  return {
    tab: 'reviews' as const,
    counts,
    items: slice,
    nextCursor: nextOffset < filtered.length ? encodeOffsetCursor(nextOffset) : null,
  };
}

export async function moderateReview(
  userId: string,
  input: { hiddenByAdmin: boolean; hiddenReason?: string | null },
  deps: ReviewsDeps = defaultDeps()
) {
  const ref = deps.firestore.collection(COLLECTIONS.reviews).doc(userId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw notFound('No encontramos esa reseña.');
  }

  const ts = deps.clock();
  const reason = input.hiddenByAdmin
    ? (input.hiddenReason ?? '').trim().slice(0, 300) || null
    : null;

  await ref.update({
    hiddenByAdmin: input.hiddenByAdmin,
    hiddenReason: reason,
    updatedAt: ts,
  });

  invalidatePublicReviewsCache();

  const updated = (await ref.get()).data() as Partial<ReviewDoc>;
  return {
    userId,
    hiddenByAdmin: updated.hiddenByAdmin === true,
    hiddenReason: updated.hiddenReason ?? null,
    updatedAt: toIso(updated.updatedAt ?? ts),
  };
}

export async function setFeedbackRead(
  orderId: string,
  read: boolean,
  deps: ReviewsDeps = defaultDeps()
) {
  const ref = deps.firestore.collection(COLLECTIONS.orderFeedback).doc(orderId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw notFound('No encontramos esa sugerencia.');
  }

  const ts = deps.clock();
  await ref.update({
    read,
    updatedAt: ts,
  });

  return {
    orderId,
    read,
    updatedAt: toIso(ts),
  };
}
