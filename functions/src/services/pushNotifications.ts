/**
 * Servicio centralizado de notificaciones Push via Firebase Cloud Messaging (FCM).
 *
 * Reglas de seguridad e idempotencia:
 *  - Los tokens viven en `users/{uid}/fcmTokens/{sha256(token)}`.
 *  - Todos los envios se ejecutan en lotes de <= 500 tokens.
 *  - Tokens muertos (`registration-token-not-registered` / `invalid-registration-token`)
 *    se eliminan automaticamente de Firestore.
 *  - Nunca lanza excepciones: un fallo de FCM jamas debe bloquear ni revertir una orden.
 *  - `sendOrderPush` sella `orders/{orderId}.pushSent.{eventKey}` en transaccion atomica
 *    antes de enviar para evitar duplicados ante reintentos o webhooks repetidos.
 */
import { createHash } from 'node:crypto';
import { FieldPath, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { db, now } from '../config/firebase';
import { log } from '../lib/logger';
import type { FcmTokenRecord, Order, OrderPushSentEntry, TimestampLike } from '../types/models';

export const FCM_MULTICAST_LIMIT = 500;
export const FCM_ORDERS_CHANNEL_ID = 'refill_orders';
export const FCM_NOTIFICATION_COLOR = '#FF0000';
const PUSH_SENDING_STALE_MS = 60_000;

const DEAD_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export type PushPlatform = FcmTokenRecord['platform'];

export interface RegisterPushTokenInput {
  token: string;
  platform: PushPlatform;
  appVersion?: string | null;
}

export interface PushPayload {
  title: string;
  body: string;
  type?: string;
  orderId?: string | null;
  orderCode?: string | null;
  route?: string | null;
  link?: string | null;
  url?: string | null;
  notificationId?: string | null;
}

export interface PushTokenTarget {
  uid?: string;
  docId?: string;
  token: string;
  ref?: DocumentReference;
}

export interface PushSendResult {
  totalTokens: number;
  sentCount: number;
  failedCount: number;
  cleanedTokens: number;
  errorCodes: Record<string, number>;
  skipped?: boolean;
  reason?: string;
}

export interface PushDeps {
  firestore?: Firestore;
  messaging?: Pick<Messaging, 'sendEachForMulticast'>;
  nowFn?: () => TimestampLike;
  listAllActiveTokens?: () => Promise<PushTokenTarget[]>;
}

/** Hash deterministico SHA-256 hex del token limpio para usarlo como ID de documento. */
export function tokenDocId(token: string): string {
  return createHash('sha256').update(token.trim()).digest('hex');
}

function isEligibleUid(uid: string | null | undefined): uid is string {
  const clean = String(uid ?? '').trim();
  return Boolean(clean) && !clean.startsWith('whatsapp:');
}

function emptyResult(skipped?: boolean, reason?: string): PushSendResult {
  return {
    totalTokens: 0,
    sentCount: 0,
    failedCount: 0,
    cleanedTokens: 0,
    errorCodes: {},
    ...(skipped !== undefined ? { skipped } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function mergeErrorCodes(target: Record<string, number>, source?: Record<string, number>): void {
  if (!source) return;
  for (const [code, count] of Object.entries(source)) {
    if (!code || !count) continue;
    target[code] = (target[code] ?? 0) + count;
  }
}

function timestampToMillis(value: unknown): number | null {
  if (!value) return null;
  if (typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof (value as { _seconds?: number })._seconds === 'number') {
    return (value as { _seconds: number })._seconds * 1000;
  }
  if (value instanceof Date) return value.getTime();
  return null;
}

function resolveFirestore(deps?: PushDeps): Firestore {
  return deps?.firestore ?? db;
}

function resolveMessaging(deps?: PushDeps): Pick<Messaging, 'sendEachForMulticast'> {
  return deps?.messaging ?? getMessaging();
}

function resolveNow(deps?: PushDeps): TimestampLike {
  return (deps?.nowFn ?? now)();
}

function buildFcmData(payload: PushPayload): Record<string, string> {
  const route = String(payload.route ?? payload.link ?? payload.url ?? '');
  const link = String(payload.link ?? payload.route ?? payload.url ?? '');
  const url = String(payload.url ?? payload.link ?? payload.route ?? '');
  return {
    type: String(payload.type ?? 'system'),
    orderId: String(payload.orderId ?? ''),
    orderCode: String(payload.orderCode ?? ''),
    route,
    link,
    url,
    ...(payload.notificationId ? { notificationId: String(payload.notificationId) } : {}),
  };
}

async function deleteDeadTokenDoc(
  record: PushTokenTarget,
  firestore: Firestore
): Promise<boolean> {
  try {
    if (record.ref) {
      await record.ref.delete();
      return true;
    }
    if (record.uid && isEligibleUid(record.uid)) {
      const docId = record.docId || tokenDocId(record.token);
      await firestore.collection('users').doc(record.uid).collection('fcmTokens').doc(docId).delete();
      return true;
    }
    return false;
  } catch (error) {
    log.warn('No se pudo eliminar token FCM invalido', {
      uid: record.uid ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Registra o refresca un token FCM en `users/{uid}/fcmTokens/{tokenDocId(token)}`. */
export async function registerPushToken(
  uid: string,
  input: RegisterPushTokenInput,
  deps?: PushDeps
): Promise<{ id: string; enabled: true }> {
  const cleanUid = String(uid ?? '').trim();
  const cleanToken = String(input.token ?? '').trim();
  const id = tokenDocId(cleanToken);
  const firestore = resolveFirestore(deps);
  const ref = firestore.collection('users').doc(cleanUid).collection('fcmTokens').doc(id);
  const ts = resolveNow(deps);

  const existing = await ref.get().catch(() => null);
  const existingData = existing?.exists ? (existing.data() as Partial<FcmTokenRecord> | undefined) : undefined;

  const record: FcmTokenRecord = {
    token: cleanToken,
    platform: input.platform,
    appVersion: input.appVersion ?? null,
    enabled: true,
    createdAt: existingData?.createdAt ?? ts,
    updatedAt: ts,
  };

  await ref.set(record, { merge: true });

  // Desvincula el mismo token si estaba asociado a otro UID (cambio de cuenta sin logout).
  try {
    const dupSnap = await firestore
      .collectionGroup('fcmTokens')
      .where('token', '==', cleanToken)
      .get();
    const deletions: Array<Promise<unknown>> = [];
    for (const doc of dupSnap.docs) {
      const ownerUid = doc.ref?.parent?.parent?.id;
      if (ownerUid && ownerUid !== cleanUid && doc.ref.path !== ref.path) {
        deletions.push(doc.ref.delete());
      }
    }
    if (deletions.length > 0) {
      await Promise.all(deletions);
    }
  } catch (error) {
    log.warn('No se pudo desvincular token FCM duplicado en otros usuarios', {
      uid: cleanUid,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { id, enabled: true };
}

/** Elimina todos los tokens FCM registrados bajo `users/{uid}/fcmTokens`. */
export async function deleteAllUserPushTokens(
  uid: string,
  deps?: PushDeps
): Promise<number> {
  const cleanUid = String(uid ?? '').trim();
  if (!cleanUid) return 0;

  const firestore = resolveFirestore(deps);
  let deleted = 0;
  while (true) {
    const snap = await firestore
      .collection('users')
      .doc(cleanUid)
      .collection('fcmTokens')
      .limit(400)
      .get();
    if (snap.empty) break;

    await Promise.all(snap.docs.map((doc) => doc.ref.delete()));
    deleted += snap.docs.length;
    if (snap.docs.length < 400) break;
  }
  return deleted;
}

/** Elimina un token FCM del usuario en `users/{uid}/fcmTokens/{tokenDocId(token)}`. */
export async function unregisterPushToken(
  uid: string,
  token: string,
  deps?: PushDeps
): Promise<{ id: string; removed: boolean }> {
  const cleanUid = String(uid ?? '').trim();
  const cleanToken = String(token ?? '').trim();
  const id = tokenDocId(cleanToken);
  if (!cleanUid || !cleanToken) {
    return { id, removed: false };
  }

  const firestore = resolveFirestore(deps);
  const ref = firestore.collection('users').doc(cleanUid).collection('fcmTokens').doc(id);
  await ref.delete();
  return { id, removed: true };
}

/**
 * Envia una notificacion push a una lista de registros de token en lotes <= 500.
 * Deduplica tokens, limpia los muertos y nunca lanza excepciones.
 */
async function sendPushToTokensInternal(
  records: PushTokenTarget[],
  payload: PushPayload,
  deps?: PushDeps,
  deferredDeadTargets?: PushTokenTarget[]
): Promise<PushSendResult> {
  try {
    const seen = new Set<string>();
    const unique: PushTokenTarget[] = [];
    for (const raw of records) {
      const token = String(raw?.token ?? '').trim();
      if (!token || seen.has(token)) continue;
      seen.add(token);
      unique.push({ ...raw, token });
    }

    if (unique.length === 0) {
      return emptyResult(true, 'no_tokens');
    }

    const firestore = resolveFirestore(deps);
    const messaging = resolveMessaging(deps);
    const data = buildFcmData(payload);

    let sentCount = 0;
    let failedCount = 0;
    let cleanedTokens = 0;
    const errorCodes: Record<string, number> = {};

    for (let i = 0; i < unique.length; i += FCM_MULTICAST_LIMIT) {
      const chunk = unique.slice(i, i + FCM_MULTICAST_LIMIT);
      const tokens = chunk.map((item) => item.token);

      try {
        const response = await messaging.sendEachForMulticast({
          tokens,
          notification: {
            title: payload.title,
            body: payload.body,
          },
          data,
          android: {
            priority: 'high',
            notification: {
              channelId: FCM_ORDERS_CHANNEL_ID,
              color: FCM_NOTIFICATION_COLOR,
              sound: 'default',
            },
          },
          apns: {
            payload: {
              aps: {
                sound: 'default',
              },
            },
          },
        });

        const cleanups: Array<Promise<boolean>> = [];
        const responses = Array.isArray(response?.responses) ? response.responses : [];
        for (let idx = 0; idx < chunk.length; idx += 1) {
          const itemResp = responses[idx];
          if (itemResp?.success) {
            sentCount += 1;
            continue;
          }
          failedCount += 1;
          const code = itemResp?.error?.code || 'messaging/unknown';
          errorCodes[code] = (errorCodes[code] ?? 0) + 1;
          if (DEAD_TOKEN_ERROR_CODES.has(code)) {
            if (deferredDeadTargets) {
              deferredDeadTargets.push(chunk[idx]);
            } else {
              cleanups.push(deleteDeadTokenDoc(chunk[idx], firestore));
            }
          }
        }

        if (cleanups.length > 0) {
          const outcomes = await Promise.all(cleanups);
          cleanedTokens += outcomes.filter(Boolean).length;
        }
      } catch (chunkError) {
        failedCount += chunk.length;
        const errCode =
          typeof (chunkError as { code?: unknown })?.code === 'string'
            ? ((chunkError as { code: string }).code || 'messaging/chunk-error')
            : 'messaging/chunk-error';
        errorCodes[errCode] = (errorCodes[errCode] ?? 0) + chunk.length;
        log.warn('Fallo lote FCM sendEachForMulticast', {
          chunkSize: chunk.length,
          errorCode: errCode,
          error: chunkError instanceof Error ? chunkError.message : String(chunkError),
        });
      }
    }

    if (failedCount > 0) {
      log.warn('Envio FCM con fallos', {
        totalTokens: unique.length,
        sentCount,
        failedCount,
        cleanedTokens,
        errorCodes,
      });
    }

    return {
      totalTokens: unique.length,
      sentCount,
      failedCount,
      cleanedTokens,
      errorCodes,
    };
  } catch (error) {
    log.warn('Error inesperado en sendPushToTokens', {
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyResult(true, 'error');
  }
}

export async function sendPushToTokens(
  records: PushTokenTarget[],
  payload: PushPayload,
  deps?: PushDeps
): Promise<PushSendResult> {
  return sendPushToTokensInternal(records, payload, deps);
}

/** Envia una notificacion push a todos los tokens activos de un usuario. */
export async function sendPushToUser(
  uid: string,
  payload: PushPayload,
  deps?: PushDeps
): Promise<PushSendResult> {
  if (!isEligibleUid(uid)) {
    return emptyResult(true, 'ineligible_uid');
  }

  try {
    const cleanUid = uid.trim();
    const firestore = resolveFirestore(deps);
    const snap = await firestore
      .collection('users')
      .doc(cleanUid)
      .collection('fcmTokens')
      .where('enabled', '==', true)
      .get();

    if (snap.empty) {
      return emptyResult(true, 'no_tokens');
    }

    const targets: PushTokenTarget[] = [];
    for (const doc of snap.docs) {
      const data = doc.data() as Partial<FcmTokenRecord> | undefined;
      const token = String(data?.token ?? '').trim();
      if (!token) continue;
      targets.push({
        uid: cleanUid,
        docId: doc.id,
        token,
        ref: doc.ref,
      });
    }

    if (targets.length === 0) {
      return emptyResult(true, 'no_tokens');
    }

    return await sendPushToTokens(targets, payload, deps);
  } catch (error) {
    log.warn('No se pudo enviar push al usuario', {
      uid,
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyResult(true, 'error');
  }
}

/**
 * Envia una push ligada a una orden garantizando idempotencia por `eventKey`.
 * Respeta `preferences.notifyOrderUpdates === false` y cuentas inactivas.
 * Usa estado estructurado (`sending` -> `sent` | `no_tokens` | `failed`) para
 * bloquear duplicados solo cuando ya fue entregada o hay envio concurrente.
 * Si FCM falla, no revierte la orden.
 */
export async function sendOrderPush(
  order: Pick<Order, 'id' | 'uid' | 'code'>,
  eventKey: string,
  payload: PushPayload,
  deps?: PushDeps
): Promise<PushSendResult> {
  const uid = String(order?.uid ?? '').trim();
  if (!isEligibleUid(uid)) {
    return emptyResult(true, 'ineligible_uid');
  }

  const orderId = String(order?.id ?? '').trim();
  const cleanKey = String(eventKey ?? '').trim();
  if (!orderId || !cleanKey) {
    return emptyResult(true, 'invalid_order_or_event');
  }

  try {
    const firestore = resolveFirestore(deps);

    const userSnap = await firestore.collection('users').doc(uid).get().catch(() => null);
    if (userSnap?.exists) {
      const userData = userSnap.data() as {
        banned?: boolean;
        closedAt?: unknown;
        preferences?: { notifyOrderUpdates?: boolean };
      } | undefined;
      if (userData?.preferences?.notifyOrderUpdates === false) {
        return emptyResult(true, 'opted_out');
      }
      if (userData?.banned === true || Boolean(userData?.closedAt)) {
        return emptyResult(true, 'user_inactive');
      }
    }

    const orderRef = firestore.collection('orders').doc(orderId);
    const ts = resolveNow(deps);
    const nowMs = timestampToMillis(ts) ?? Date.now();

    const reserved = await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) {
        return { allowed: false as const, reason: 'order_not_found' };
      }
      const data = snap.data() as {
        pushSent?: Record<string, TimestampLike | OrderPushSentEntry>;
      } | undefined;
      const existing = data?.pushSent?.[cleanKey];
      if (existing) {
        const isStructured =
          typeof existing === 'object' &&
          typeof (existing as Partial<OrderPushSentEntry>).status === 'string';
        if (!isStructured) {
          return { allowed: false as const, reason: 'already_sent' };
        }
        const entry = existing as OrderPushSentEntry;
        if (entry.status === 'sent') {
          return { allowed: false as const, reason: 'already_sent' };
        }
        if (entry.status === 'sending') {
          const startedAt = timestampToMillis(entry.at);
          if (startedAt !== null && nowMs - startedAt < PUSH_SENDING_STALE_MS) {
            return { allowed: false as const, reason: 'in_progress' };
          }
        }
      }
      const sendingEntry: OrderPushSentEntry = {
        status: 'sending',
        sentCount: 0,
        failedCount: 0,
        at: ts,
      };
      tx.set(
        orderRef,
        {
          pushSent: {
            [cleanKey]: sendingEntry,
          },
        },
        { merge: true }
      );
      return { allowed: true as const };
    });

    if (!reserved.allowed) {
      return emptyResult(true, reserved.reason);
    }

    const result = await sendPushToUser(
      uid,
      {
        ...payload,
        orderId: payload.orderId ?? orderId,
        orderCode: payload.orderCode ?? order.code,
        route: payload.route ?? `/orden/${orderId}`,
      },
      deps
    );

    const status: OrderPushSentEntry['status'] =
      result.sentCount > 0
        ? 'sent'
        : result.totalTokens === 0 && result.reason === 'no_tokens'
          ? 'no_tokens'
          : 'failed';
    const finalEntry: OrderPushSentEntry = {
      status,
      sentCount: result.sentCount,
      failedCount: result.failedCount,
      at: resolveNow(deps),
      ...(Object.keys(result.errorCodes ?? {}).length > 0
        ? { errorCodes: result.errorCodes }
        : {}),
    };

    try {
      await orderRef.set(
        {
          pushSent: {
            [cleanKey]: finalEntry,
          },
        },
        { merge: true }
      );
    } catch (sealError) {
      log.warn('No se pudo actualizar estado final pushSent de la orden', {
        orderId,
        eventKey: cleanKey,
        status,
        error: sealError instanceof Error ? sealError.message : String(sealError),
      });
    }

    return result;
  } catch (error) {
    log.warn('No se pudo enviar push de orden', {
      orderId,
      eventKey: cleanKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyResult(true, 'error');
  }
}

/**
 * Envia una notificacion broadcast paginando `collectionGroup('fcmTokens')`
 * (con `enabled == true` y `orderBy(documentId)`) en lotes de <= 500,
 * excluyendo usuarios baneados/cerrados y borrando tokens muertos al finalizar
 * todo el recorrido para no alterar el cursor `startAfter`.
 */
export async function sendBroadcastPush(
  payload: PushPayload,
  deps?: PushDeps
): Promise<PushSendResult> {
  try {
    if (deps?.listAllActiveTokens) {
      const all = await deps.listAllActiveTokens();
      return await sendPushToTokens(all, payload, deps);
    }

    const firestore = resolveFirestore(deps);
    let totalTokens = 0;
    let sentCount = 0;
    let failedCount = 0;
    let cleanedTokens = 0;
    const errorCodes: Record<string, number> = {};
    const deadTokenTargets: PushTokenTarget[] = [];
    const uidEligibleCache = new Map<string, boolean>();
    let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    const seen = new Set<string>();

    const checkUsersEligible = async (uids: string[]): Promise<void> => {
      const missing = uids.filter((u) => !uidEligibleCache.has(u));
      if (missing.length === 0) return;
      const snaps = await Promise.all(
        missing.map((u) => firestore.collection('users').doc(u).get().catch(() => null))
      );
      for (let i = 0; i < missing.length; i += 1) {
        const snap = snaps[i];
        if (!snap || !snap.exists) {
          uidEligibleCache.set(missing[i], true);
          continue;
        }
        const data = snap.data() as { banned?: boolean; closedAt?: unknown } | undefined;
        uidEligibleCache.set(missing[i], !(data?.banned === true || Boolean(data?.closedAt)));
      }
    };

    while (true) {
      let query = firestore
        .collectionGroup('fcmTokens')
        .where('enabled', '==', true)
        .orderBy(FieldPath.documentId())
        .limit(FCM_MULTICAST_LIMIT);

      if (lastDoc) {
        query = query.startAfter(lastDoc);
      }

      const snap = await query.get();
      if (snap.empty) break;

      const candidateUids = new Set<string>();
      for (const doc of snap.docs) {
        const ownerUid = doc.ref?.parent?.parent?.id;
        if (ownerUid) candidateUids.add(ownerUid);
      }
      await checkUsersEligible([...candidateUids]);

      const targets: PushTokenTarget[] = [];
      for (const doc of snap.docs) {
        const data = doc.data() as Partial<FcmTokenRecord> | undefined;
        const token = String(data?.token ?? '').trim();
        if (!token || seen.has(token)) continue;
        const ownerUid = doc.ref?.parent?.parent?.id;
        if (ownerUid && uidEligibleCache.get(ownerUid) === false) continue;
        seen.add(token);
        targets.push({
          uid: ownerUid,
          docId: doc.id,
          token,
          ref: doc.ref,
        });
      }

      if (targets.length > 0) {
        const batchResult = await sendPushToTokensInternal(
          targets,
          payload,
          deps,
          deadTokenTargets
        );
        totalTokens += batchResult.totalTokens;
        sentCount += batchResult.sentCount;
        failedCount += batchResult.failedCount;
        mergeErrorCodes(errorCodes, batchResult.errorCodes);
      }

      if (snap.docs.length < FCM_MULTICAST_LIMIT) break;
      lastDoc = snap.docs[snap.docs.length - 1];
    }

    if (deadTokenTargets.length > 0) {
      const seenDead = new Set<string>();
      const uniqueDead: PushTokenTarget[] = [];
      for (const item of deadTokenTargets) {
        const key = item.ref?.path || `${item.uid ?? ''}/${item.docId ?? tokenDocId(item.token)}`;
        if (seenDead.has(key)) continue;
        seenDead.add(key);
        uniqueDead.push(item);
      }
      const outcomes = await Promise.all(
        uniqueDead.map((item) => deleteDeadTokenDoc(item, firestore))
      );
      cleanedTokens = outcomes.filter(Boolean).length;
    }

    return {
      totalTokens,
      sentCount,
      failedCount,
      cleanedTokens,
      errorCodes,
    };
  } catch (error) {
    log.warn('Error inesperado en sendBroadcastPush', {
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyResult(true, 'error');
  }
}
