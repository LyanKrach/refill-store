/** Notificaciones in-app (`users/{uid}/notifications`). */
import { users, now } from '../config/firebase';
import { log } from '../lib/logger';
import type { UserNotification } from '../types/models';

export interface NotifyInput {
  uid: string;
  title: string;
  body: string;
  type?: UserNotification['type'];
  link?: string | null;
}

export interface MarkOneReadResult {
  found: boolean;
  marked: boolean;
  alreadyRead: boolean;
}

/** Nunca lanza: una notificación perdida no debe abortar una compra. */
export async function notify(input: NotifyInput): Promise<string | null> {
  try {
    const ref = await users()
      .doc(input.uid)
      .collection('notifications')
      .add({
        title: input.title,
        body: input.body,
        type: input.type ?? 'system',
        link: input.link ?? null,
        read: false,
        readAt: null,
        createdAt: now(),
      });
    return ref.id;
  } catch (error) {
    log.warn('No se pudo crear la notificación', {
      uid: input.uid,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Envía la misma notificación a varios usuarios (anuncios del panel). */
export async function notifyMany(uids: string[], payload: Omit<NotifyInput, 'uid'>) {
  await Promise.all(uids.map((uid) => notify({ ...payload, uid })));
}

/** Marca una notificación individual como leída (idempotente, sin escrituras redundantes). */
export async function markOneRead(
  uid: string,
  notificationId: string,
  deps?: { usersCol?: ReturnType<typeof users>; nowFn?: () => unknown }
): Promise<MarkOneReadResult> {
  const cleanUid = String(uid ?? '').trim();
  const cleanId = String(notificationId ?? '').trim();
  if (!cleanUid || !cleanId) {
    return { found: false, marked: false, alreadyRead: false };
  }

  const col = deps?.usersCol ?? users();
  const ref = col.doc(cleanUid).collection('notifications').doc(cleanId);
  const snap = await ref.get();
  if (!snap.exists) {
    return { found: false, marked: false, alreadyRead: false };
  }

  const data = snap.data() as { read?: boolean } | undefined;
  if (data?.read === true) {
    return { found: true, marked: false, alreadyRead: true };
  }

  const ts = deps?.nowFn ? deps.nowFn() : now();
  await ref.update({ read: true, readAt: ts });
  return { found: true, marked: true, alreadyRead: false };
}

export async function markAllRead(uid: string): Promise<number> {
  const snap = await users()
    .doc(uid)
    .collection('notifications')
    .where('read', '==', false)
    .limit(400)
    .get();

  if (snap.empty) return 0;

  const batch = snap.docs[0].ref.firestore.batch();
  const timestamp = now();
  snap.docs.forEach((doc) => batch.update(doc.ref, { read: true, readAt: timestamp }));
  await batch.commit();
  return snap.size;
}
