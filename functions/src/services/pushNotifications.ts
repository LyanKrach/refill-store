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
import type { DocumentReference, Firestore } from 'firebase-admin/firestore';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { db, now } from '../config/firebase';
import { log } from '../lib/logger';
import type { FcmTokenRecord, Order, TimestampLike } from '../types/models';

export const FCM_MULTICAST_LIMIT = 500;
export const FCM_ORDERS_CHANNEL_ID = 'refill_orders';
export const FCM_NOTIFICATION_COLOR = '#FF0000';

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
    ...(skipped !== undefined ? { skipped } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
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
  return { id, enabled: true };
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
export async function sendPushToTokens(
  records: PushTokenTarget[],
  payload: PushPayload,
  deps?: PushDeps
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
          const code = itemResp?.error?.code;
          if (code && DEAD_TOKEN_ERROR_CODES.has(code)) {
            cleanups.push(deleteDeadTokenDoc(chunk[idx], firestore));
          }
        }

        if (cleanups.length > 0) {
          const outcomes = await Promise.all(cleanups);
          cleanedTokens += outcomes.filter(Boolean).length;
        }
      } catch (chunkError) {
        failedCount += chunk.length;
        log.warn('Fallo lote FCM sendEachForMulticast', {
          chunkSize: chunk.length,
          error: chunkError instanceof Error ? chunkError.message : String(chunkError),
        });
      }
    }

    return {
      totalTokens: unique.length,
      sentCount,
      failedCount,
      cleanedTokens,
    };
  } catch (error) {
    log.warn('Error inesperado en sendPushToTokens', {
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyResult(true, 'error');
  }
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
 * Sella `orders/{order.id}.pushSent.{eventKey}` dentro de una transaccion atomica
 * antes de llamar a FCM. Si FCM falla, no revierte la orden.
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
    const orderRef = firestore.collection('orders').doc(orderId);
    const ts = resolveNow(deps);

    const reserved = await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) {
        return { allowed: false as const, reason: 'order_not_found' };
      }
      const data = snap.data() as { pushSent?: Record<string, unknown> } | undefined;
      if (data?.pushSent && data.pushSent[cleanKey]) {
        return { allowed: false as const, reason: 'already_sent' };
      }
      tx.set(
        orderRef,
        {
          pushSent: {
            [cleanKey]: ts,
          },
        },
        { merge: true }
      );
      return { allowed: true as const };
    });

    if (!reserved.allowed) {
      return emptyResult(true, reserved.reason);
    }

    return await sendPushToUser(
      uid,
      {
        ...payload,
        orderId: payload.orderId ?? orderId,
        orderCode: payload.orderCode ?? order.code,
        route: payload.route ?? `/orden/${orderId}`,
      },
      deps
    );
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
 * (con `enabled == true`) en lotes de <= 500 y limpiando tokens muertos.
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
    let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    const seen = new Set<string>();

    while (true) {
      let query = firestore
        .collectionGroup('fcmTokens')
        .where('enabled', '==', true)
        .limit(FCM_MULTICAST_LIMIT);

      if (lastDoc) {
        query = query.startAfter(lastDoc);
      }

      const snap = await query.get();
      if (snap.empty) break;

      const targets: PushTokenTarget[] = [];
      for (const doc of snap.docs) {
        const data = doc.data() as Partial<FcmTokenRecord> | undefined;
        const token = String(data?.token ?? '').trim();
        if (!token || seen.has(token)) continue;
        seen.add(token);
        const ownerUid = doc.ref?.parent?.parent?.id;
        targets.push({
          uid: ownerUid,
          docId: doc.id,
          token,
          ref: doc.ref,
        });
      }

      if (targets.length > 0) {
        const batchResult = await sendPushToTokens(targets, payload, deps);
        totalTokens += batchResult.totalTokens;
        sentCount += batchResult.sentCount;
        failedCount += batchResult.failedCount;
        cleanedTokens += batchResult.cleanedTokens;
      }

      if (snap.docs.length < FCM_MULTICAST_LIMIT) break;
      lastDoc = snap.docs[snap.docs.length - 1];
    }

    return {
      totalTokens,
      sentCount,
      failedCount,
      cleanedTokens,
    };
  } catch (error) {
    log.warn('Error inesperado en sendBroadcastPush', {
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyResult(true, 'error');
  }
}
