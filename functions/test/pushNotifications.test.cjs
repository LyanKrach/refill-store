const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { Timestamp } = require('firebase-admin/firestore');

const {
  FCM_MULTICAST_LIMIT,
  FCM_ORDERS_CHANNEL_ID,
  FCM_NOTIFICATION_COLOR,
  tokenDocId,
  registerPushToken,
  unregisterPushToken,
  sendPushToTokens,
  sendPushToUser,
  sendOrderPush,
  sendBroadcastPush,
} = require('../lib/services/pushNotifications');

const { registerDirectSale } = require('../lib/services/adminPaymentVerifier');
const audit = require('../lib/services/audit');
const { errorHandler } = require('../lib/middleware/errorHandler');

function cloneValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof Timestamp || typeof val.toMillis === 'function') return val;
  if (val instanceof Date) return new Date(val.getTime());
  if (Array.isArray(val)) return val.map(cloneValue);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneValue(v);
  }
  return out;
}

function makeDocSnap(id, data, ref) {
  return {
    id,
    ref,
    exists: data !== undefined && data !== null,
    data: () => (data ? cloneValue(data) : undefined),
  };
}

function deepMerge(target, patch) {
  const out = cloneValue(target || {});
  for (const [k, v] of Object.entries(patch || {})) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      !(v instanceof Timestamp) &&
      typeof v.toMillis !== 'function' &&
      out[k] &&
      typeof out[k] === 'object' &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = cloneValue(v);
    }
  }
  return out;
}

/**
 * Fake Firestore minimo con soporte para subcolecciones anidadas,
 * transacciones y `collectionGroup('fcmTokens')` con paginacion `startAfter`.
 */
function makeFakeFirestore() {
  const docs = new Map(); // fullPath -> data
  let seq = 0;

  function makeRef(path) {
    const parts = path.split('/').filter(Boolean);
    const id = parts[parts.length - 1];
    const parentPath = parts.slice(0, -1).join('/');
    const grandParentParts = parts.slice(0, -2);
    const grandParentId = grandParentParts[grandParentParts.length - 1];

    const ref = {
      id,
      path,
      parent: {
        id: parts[parts.length - 2] || '',
        parent: grandParentParts.length > 0 ? { id: grandParentId } : null,
      },
      collection(name) {
        return makeCollection(`${path}/${name}`);
      },
      async get() {
        return makeDocSnap(id, docs.get(path), ref);
      },
      async set(data, options) {
        if (options?.merge && docs.has(path)) {
          docs.set(path, deepMerge(docs.get(path), data));
        } else {
          docs.set(path, cloneValue(data));
        }
      },
      async update(patch) {
        const current = docs.has(path) ? cloneValue(docs.get(path)) : {};
        for (const [k, v] of Object.entries(patch || {})) {
          if (k.includes('.')) {
            const keys = k.split('.');
            let cursor = current;
            for (let i = 0; i < keys.length - 1; i += 1) {
              if (!cursor[keys[i]] || typeof cursor[keys[i]] !== 'object') cursor[keys[i]] = {};
              cursor = cursor[keys[i]];
            }
            cursor[keys[keys.length - 1]] = v;
          } else {
            current[k] = v;
          }
        }
        docs.set(path, current);
      },
      async delete() {
        docs.delete(path);
      },
    };
    return ref;
  }

  function matchField(data, field, op, value) {
    const parts = field.split('.');
    let cur = data;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') return false;
      cur = cur[p];
    }
    if (op === '==') return cur === value;
    if (op === 'in') return Array.isArray(value) && value.includes(cur);
    return false;
  }

  function makeQuery(entriesFn, filters = [], maxItems = null, afterPath = null, orderByFields = []) {
    return {
      where(field, op, value) {
        return makeQuery(entriesFn, [...filters, { field, op, value }], maxItems, afterPath, orderByFields);
      },
      orderBy(field) {
        return makeQuery(entriesFn, filters, maxItems, afterPath, [...orderByFields, field]);
      },
      limit(n) {
        return makeQuery(entriesFn, filters, n, afterPath, orderByFields);
      },
      startAfter(docSnap) {
        return makeQuery(entriesFn, filters, maxItems, docSnap?.ref?.path ?? null, orderByFields);
      },
      async get() {
        let rows = entriesFn()
          .sort((a, b) => a[0].localeCompare(b[0]))
          .filter(([, data]) => filters.every((f) => matchField(data, f.field, f.op, f.value)));

        if (afterPath) {
          const idx = rows.findIndex(([p]) => p === afterPath);
          rows = idx >= 0 ? rows.slice(idx + 1) : rows.filter(([p]) => p > afterPath);
        }
        if (maxItems !== null) {
          rows = rows.slice(0, maxItems);
        }
        const snaps = rows.map(([p, data]) => makeDocSnap(p.split('/').pop(), data, makeRef(p)));
        return { empty: snaps.length === 0, docs: snaps };
      },
    };
  }

  function makeCollection(colPath) {
    const prefix = `${colPath}/`;
    const listDirect = () =>
      Array.from(docs.entries()).filter(([p]) => {
        if (!p.startsWith(prefix)) return false;
        const rest = p.slice(prefix.length);
        return rest.length > 0 && !rest.includes('/');
      });

    return {
      doc(id) {
        const docId = id || `auto_${++seq}`;
        return makeRef(`${colPath}/${docId}`);
      },
      where(field, op, value) {
        return makeQuery(listDirect, [{ field, op, value }]);
      },
      limit(n) {
        return makeQuery(listDirect, [], n);
      },
      async get() {
        return makeQuery(listDirect).get();
      },
    };
  }

  return {
    _docs: docs,
    collection(name) {
      return makeCollection(name);
    },
    collectionGroup(name) {
      const marker = `/${name}/`;
      const listGroup = () =>
        Array.from(docs.entries()).filter(([p]) => {
          const idx = p.indexOf(marker);
          if (idx === -1) return false;
          const rest = p.slice(idx + marker.length);
          return rest.length > 0 && !rest.includes('/');
        });
      return {
        where(field, op, value) {
          return makeQuery(listGroup, [{ field, op, value }]);
        },
        limit(n) {
          return makeQuery(listGroup, [], n);
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          return ref.get();
        },
        create(ref, data) {
          if (docs.has(ref.path)) {
            const err = new Error(`Document already exists: ${ref.path}`);
            err.code = 6;
            throw err;
          }
          docs.set(ref.path, cloneValue(data));
        },
        set(ref, data, options) {
          if (options?.merge && docs.has(ref.path)) {
            docs.set(ref.path, deepMerge(docs.get(ref.path), data));
          } else {
            docs.set(ref.path, cloneValue(data));
          }
        },
        update(ref, patch) {
          const current = docs.has(ref.path) ? cloneValue(docs.get(ref.path)) : {};
          for (const [k, v] of Object.entries(patch || {})) {
            if (k.includes('.')) {
              const keys = k.split('.');
              let cursor = current;
              for (let i = 0; i < keys.length - 1; i += 1) {
                if (!cursor[keys[i]] || typeof cursor[keys[i]] !== 'object') cursor[keys[i]] = {};
                cursor = cursor[keys[i]];
              }
              cursor[keys[keys.length - 1]] = v;
            } else {
              current[k] = v;
            }
          }
          docs.set(ref.path, current);
        },
        delete(ref) {
          docs.delete(ref.path);
        },
      };
      return fn(tx);
    },
  };
}

function makeFakeOrder(overrides = {}) {
  return {
    id: 'order_1',
    code: 'RF-TEST01',
    uid: 'user_abc',
    status: 'completed',
    ...overrides,
  };
}

test('audit actions incluyen push.user.sent y push.broadcast.sent', () => {
  assert.equal(audit.ACTIONS.PUSH_USER_SENT, 'push.user.sent');
  assert.equal(audit.ACTIONS.PUSH_BROADCAST_SENT, 'push.broadcast.sent');
});

test('tokenDocId usa SHA-256 hex del token limpio', () => {
  const raw = '  fcm_token_example_1234567890  ';
  const expected = crypto.createHash('sha256').update(raw.trim()).digest('hex');
  assert.equal(tokenDocId(raw), expected);
  assert.equal(tokenDocId(raw).length, 64);
});

test('registerPushToken y unregisterPushToken gestionan users/{uid}/fcmTokens/{sha256} y preservan createdAt', async () => {
  const firestore = makeFakeFirestore();
  const t1 = Timestamp.fromMillis(1_700_000_000_000);
  const t2 = Timestamp.fromMillis(1_700_000_060_000);
  const token = 'android_fcm_token_abcdefghijklmnopqrstuvwxyz';

  const r1 = await registerPushToken(
    'user_1',
    { token, platform: 'android', appVersion: '1.2.0' },
    { firestore, nowFn: () => t1 }
  );
  assert.equal(r1.id, tokenDocId(token));
  assert.equal(r1.enabled, true);

  const stored1 = firestore._docs.get(`users/user_1/fcmTokens/${r1.id}`);
  assert.equal(stored1.platform, 'android');
  assert.equal(stored1.appVersion, '1.2.0');
  assert.equal(stored1.enabled, true);
  assert.equal(stored1.createdAt.toMillis(), t1.toMillis());
  assert.equal(stored1.updatedAt.toMillis(), t1.toMillis());

  await registerPushToken(
    'user_1',
    { token, platform: 'android', appVersion: '1.3.0' },
    { firestore, nowFn: () => t2 }
  );
  const stored2 = firestore._docs.get(`users/user_1/fcmTokens/${r1.id}`);
  assert.equal(stored2.appVersion, '1.3.0');
  assert.equal(stored2.createdAt.toMillis(), t1.toMillis());
  assert.equal(stored2.updatedAt.toMillis(), t2.toMillis());

  const removed = await unregisterPushToken('user_1', token, { firestore });
  assert.equal(removed.removed, true);
  assert.equal(firestore._docs.has(`users/user_1/fcmTokens/${r1.id}`), false);
});

test('sendOrderPush envia push al completarse con payload string-only e idempotencia atomica', async () => {
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const order = makeFakeOrder();
  await firestore.collection('orders').doc(order.id).set(order);
  await registerPushToken(
    order.uid,
    { token: 'tok_valid_01234567890123456789', platform: 'android' },
    { firestore, nowFn: () => ts }
  );

  const calls = [];
  const messaging = {
    async sendEachForMulticast(msg) {
      calls.push(msg);
      return {
        responses: msg.tokens.map(() => ({ success: true })),
      };
    },
  };

  const first = await sendOrderPush(
    order,
    'completed',
    {
      title: '✅ ¡Recarga completada!',
      body: 'Tu orden RF-TEST01 ya fue entregada.',
      type: 'order_completed',
      orderId: order.id,
      orderCode: order.code,
      route: `/orden/${order.id}`,
    },
    { firestore, messaging, nowFn: () => ts }
  );

  assert.equal(first.totalTokens, 1);
  assert.equal(first.sentCount, 1);
  assert.equal(first.failedCount, 0);
  assert.equal(first.cleanedTokens, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].android.priority, 'high');
  assert.equal(calls[0].android.notification.channelId, FCM_ORDERS_CHANNEL_ID);
  assert.equal(calls[0].android.notification.color, FCM_NOTIFICATION_COLOR);
  assert.equal(calls[0].android.notification.sound, 'default');
  assert.equal(calls[0].apns.payload.aps.sound, 'default');

  for (const [key, value] of Object.entries(calls[0].data)) {
    assert.equal(typeof value, 'string', `data.${key} debe ser string`);
  }
  assert.equal(calls[0].data.type, 'order_completed');
  assert.equal(calls[0].data.orderId, order.id);
  assert.equal(calls[0].data.orderCode, order.code);
  assert.equal(calls[0].data.route, `/orden/${order.id}`);

  // Segunda llamada con la misma clave -> idempotente, no duplica
  const second = await sendOrderPush(
    order,
    'completed',
    {
      title: '✅ ¡Recarga completada!',
      body: 'Tu orden RF-TEST01 ya fue entregada.',
      type: 'order_completed',
    },
    { firestore, messaging, nowFn: () => ts }
  );

  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'already_sent');
  assert.equal(second.totalTokens, 0);
  assert.equal(second.sentCount, 0);
  assert.equal(calls.length, 1);

  // Guest WhatsApp o uid vacio -> se omite sin error
  const guest = await sendOrderPush(
    makeFakeOrder({ id: 'order_guest', uid: 'whatsapp:584121234567' }),
    'completed',
    { title: 't', body: 'b' },
    { firestore, messaging, nowFn: () => ts }
  );
  assert.equal(guest.skipped, true);
  assert.equal(calls.length, 1);
});

test('sendPushToTokens limpia tokens not-registered e invalid-registration-token', async () => {
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const tOk = 'tok_ok_01234567890123456789';
  const tDead1 = 'tok_dead_unreg_01234567890';
  const tDead2 = 'tok_dead_invalid_012345678';
  const tTemp = 'tok_temp_error_01234567890';

  for (const tok of [tOk, tDead1, tDead2, tTemp]) {
    await registerPushToken('u_clean', { token: tok, platform: 'android' }, { firestore, nowFn: () => ts });
  }

  const messaging = {
    async sendEachForMulticast(msg) {
      return {
        responses: msg.tokens.map((tok) => {
          if (tok === tOk) return { success: true };
          if (tok === tDead1) return { success: false, error: { code: 'messaging/registration-token-not-registered' } };
          if (tok === tDead2) return { success: false, error: { code: 'messaging/invalid-registration-token' } };
          return { success: false, error: { code: 'messaging/internal-error' } };
        }),
      };
    },
  };

  const result = await sendPushToUser(
    'u_clean',
    { title: 'Aviso', body: 'Mensaje de prueba', type: 'promo', route: '/familia/topup' },
    { firestore, messaging }
  );

  assert.equal(result.totalTokens, 4);
  assert.equal(result.sentCount, 1);
  assert.equal(result.failedCount, 3);
  assert.equal(result.cleanedTokens, 2);
  assert.deepEqual(result.errorCodes, {
    'messaging/registration-token-not-registered': 1,
    'messaging/invalid-registration-token': 1,
    'messaging/internal-error': 1,
  });
  assert.equal(firestore._docs.has(`users/u_clean/fcmTokens/${tokenDocId(tOk)}`), true);
  assert.equal(firestore._docs.has(`users/u_clean/fcmTokens/${tokenDocId(tTemp)}`), true);
  assert.equal(firestore._docs.has(`users/u_clean/fcmTokens/${tokenDocId(tDead1)}`), false);
  assert.equal(firestore._docs.has(`users/u_clean/fcmTokens/${tokenDocId(tDead2)}`), false);
});

test('fallo de FCM no lanza ni revierte la orden en sendOrderPush y permite reintento', async () => {
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const order = makeFakeOrder({ id: 'order_fcm_fail', status: 'completed' });
  await firestore.collection('orders').doc(order.id).set(order);
  await registerPushToken(order.uid, { token: 'tok_fail_01234567890123456789', platform: 'android' }, { firestore, nowFn: () => ts });

  const failingMessaging = {
    async sendEachForMulticast() {
      const err = new Error('FCM outage');
      err.code = 'messaging/server-unavailable';
      throw err;
    },
  };

  const result = await sendOrderPush(
    order,
    'completed',
    { title: 'Listo', body: 'Tu recarga llego', type: 'order_completed' },
    { firestore, messaging: failingMessaging, nowFn: () => ts }
  );

  assert.equal(result.totalTokens, 1);
  assert.equal(result.sentCount, 0);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(result.errorCodes, { 'messaging/server-unavailable': 1 });

  const savedOrder = firestore._docs.get(`orders/${order.id}`);
  assert.equal(savedOrder.status, 'completed');
  assert.equal(savedOrder.pushSent?.completed?.status, 'failed');
  assert.equal(savedOrder.pushSent?.completed?.sentCount, 0);
  assert.equal(savedOrder.pushSent?.completed?.failedCount, 1);

  // Reintento cuando FCM se recupera -> permitido y sella como 'sent'
  const recovered = await sendOrderPush(
    order,
    'completed',
    { title: 'Listo', body: 'Tu recarga llego', type: 'order_completed' },
    {
      firestore,
      messaging: { async sendEachForMulticast() { return { responses: [{ success: true }] }; } },
      nowFn: () => ts,
    }
  );
  assert.equal(recovered.sentCount, 1);
  assert.equal(firestore._docs.get(`orders/${order.id}`).pushSent?.completed?.status, 'sent');
});

test('sendOrderPush respeta no_tokens, opt-out, Timestamp legado e in_progress', async () => {
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const okMessaging = {
    async sendEachForMulticast(msg) {
      return { responses: msg.tokens.map(() => ({ success: true })) };
    },
  };

  // 1) Sin tokens -> guarda no_tokens y permite reintento luego de registrar token
  const ordNoTok = makeFakeOrder({ id: 'ord_no_tok', uid: 'u_no_tok' });
  await firestore.collection('orders').doc(ordNoTok.id).set(ordNoTok);
  const rNoTok = await sendOrderPush(ordNoTok, 'completed', { title: 't', body: 'b' }, { firestore, messaging: okMessaging, nowFn: () => ts });
  assert.equal(rNoTok.totalTokens, 0);
  assert.equal(rNoTok.reason, 'no_tokens');
  assert.equal(firestore._docs.get('orders/ord_no_tok').pushSent.completed.status, 'no_tokens');

  await registerPushToken('u_no_tok', { token: 'tok_later_0123456789012345', platform: 'android' }, { firestore, nowFn: () => ts });
  const rRetryOk = await sendOrderPush(ordNoTok, 'completed', { title: 't', body: 'b' }, { firestore, messaging: okMessaging, nowFn: () => ts });
  assert.equal(rRetryOk.sentCount, 1);
  assert.equal(firestore._docs.get('orders/ord_no_tok').pushSent.completed.status, 'sent');

  // 2) Opt-out notifyOrderUpdates: false -> no envia ni sella pushSent
  const ordOptOut = makeFakeOrder({ id: 'ord_opt_out', uid: 'u_opt_out' });
  await firestore.collection('users').doc('u_opt_out').set({ preferences: { notifyOrderUpdates: false } });
  await firestore.collection('orders').doc(ordOptOut.id).set(ordOptOut);
  await registerPushToken('u_opt_out', { token: 'tok_optout_012345678901234', platform: 'android' }, { firestore, nowFn: () => ts });
  const rOptOut = await sendOrderPush(ordOptOut, 'completed', { title: 't', body: 'b' }, { firestore, messaging: okMessaging, nowFn: () => ts });
  assert.equal(rOptOut.skipped, true);
  assert.equal(rOptOut.reason, 'opted_out');
  assert.equal(firestore._docs.get('orders/ord_opt_out').pushSent, undefined);

  // 3) Timestamp legado -> se trata como already_sent
  const ordLegacy = makeFakeOrder({ id: 'ord_legacy', uid: 'u_legacy', pushSent: { completed: ts } });
  await firestore.collection('orders').doc(ordLegacy.id).set(ordLegacy);
  const rLegacy = await sendOrderPush(ordLegacy, 'completed', { title: 't', body: 'b' }, { firestore, messaging: okMessaging, nowFn: () => ts });
  assert.equal(rLegacy.skipped, true);
  assert.equal(rLegacy.reason, 'already_sent');

  // 4) Envio concurrente en progreso (<60s) -> bloquea duplicado
  const ordProg = makeFakeOrder({
    id: 'ord_prog',
    uid: 'u_prog',
    pushSent: { completed: { status: 'sending', sentCount: 0, failedCount: 0, at: ts } },
  });
  await firestore.collection('orders').doc(ordProg.id).set(ordProg);
  const rProg = await sendOrderPush(
    ordProg,
    'completed',
    { title: 't', body: 'b' },
    { firestore, messaging: okMessaging, nowFn: () => Timestamp.fromMillis(ts.toMillis() + 10_000) }
  );
  assert.equal(rProg.skipped, true);
  assert.equal(rProg.reason, 'in_progress');
});

test('registerPushToken desvincula duplicado en otro UID y deleteAllUserPushTokens limpia la subcoleccion', async () => {
  const { deleteAllUserPushTokens } = require('../lib/services/pushNotifications');
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const sharedToken = 'tok_shared_device_0123456789012345';
  const extraToken = 'tok_extra_device_01234567890123456';

  const rA = await registerPushToken('uid_A', { token: sharedToken, platform: 'android' }, { firestore, nowFn: () => ts });
  await registerPushToken('uid_B', { token: extraToken, platform: 'android' }, { firestore, nowFn: () => ts });
  const rB = await registerPushToken('uid_B', { token: sharedToken, platform: 'android' }, { firestore, nowFn: () => ts });

  assert.equal(firestore._docs.has(`users/uid_A/fcmTokens/${rA.id}`), false);
  assert.equal(firestore._docs.has(`users/uid_B/fcmTokens/${rB.id}`), true);

  const removedCount = await deleteAllUserPushTokens('uid_B', { firestore });
  assert.equal(removedCount, 2);
  assert.equal(firestore._docs.has(`users/uid_B/fcmTokens/${rB.id}`), false);
  assert.equal(firestore._docs.has(`users/uid_B/fcmTokens/${tokenDocId(extraToken)}`), false);
});

test('registerDirectSale con linkedUid guarda notificacion in-app y envia push (tolerante a fallo)', async () => {
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const notified = [];
  const pushed = [];

  const res = await registerDirectSale(
    {
      productName: 'Free Fire 100 Diamantes',
      paymentMethod: 'pago_movil',
      paymentReference: '99887766',
      skipBankVerification: true,
      salePriceUsd: 1.5,
      salePriceBs: 60,
      customerEmail: 'cliente@gmail.com',
    },
    { uid: 'admin_1', email: 'admin@refill.store' },
    {
      firestore,
      getConfigFn: async () => ({
        rate: { value: 40 },
        payment: { mobile: { bank: 'BDV' } },
      }),
      findConflictFn: async () => null,
      lookupCustomerFn: async () => ({
        found: true,
        matchedBy: 'email',
        user: { uid: 'uid_linked', email: 'cliente@gmail.com', displayName: 'Cliente', phone: null },
      }),
      recordInflowFn: async () => ({ recorded: true, duplicate: false }),
      trackEventFn: async () => {},
      generateCodeFn: () => 'RF-DIR001',
      nowFn: () => ts,
      notifyFn: async (input) => {
        notified.push(input);
      },
      sendOrderPushFn: async (order, eventKey, payload) => {
        pushed.push({ order, eventKey, payload });
        throw new Error('FCM down during direct sale');
      },
    }
  );

  assert.equal(res.order.status, 'completed');
  assert.equal(res.order.uid, 'uid_linked');
  assert.equal(notified.length, 1);
  assert.equal(notified[0].uid, 'uid_linked');
  assert.equal(notified[0].link, `/orden/${res.order.id}`);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].eventKey, 'completed');
  assert.equal(pushed[0].payload.type, 'order_completed');
  assert.equal(pushed[0].payload.orderCode, 'RF-DIR001');
});

test('sendBroadcastPush pagina lotes >500 con collectionGroup y listAllActiveTokens', async () => {
  const firestore = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1_700_000_000_000);
  const total = 1120;

  for (let i = 0; i < total; i += 1) {
    const uid = `u_${String(i).padStart(4, '0')}`;
    const tok = `token_broadcast_${String(i).padStart(6, '0')}_xyz`;
    await registerPushToken(uid, { token: tok, platform: 'android' }, { firestore, nowFn: () => ts });
  }
  // Token deshabilitado que no debe incluirse
  const disabledId = tokenDocId('token_disabled_000000000000');
  await firestore.collection('users').doc('u_disabled').collection('fcmTokens').doc(disabledId).set({
    token: 'token_disabled_000000000000',
    platform: 'android',
    enabled: false,
    createdAt: ts,
    updatedAt: ts,
  });

  // Usuario baneado y usuario cerrado no deben recibir broadcast
  await firestore.collection('users').doc('u_0001').set({ banned: true });
  await firestore.collection('users').doc('u_0002').set({ closedAt: ts });

  // Rastrea orden de operaciones: las bajas de tokens muertos deben ocurrir TRAS leer todas las paginas
  const events = [];
  const origGroup = firestore.collectionGroup.bind(firestore);
  const wrappedFirestore = {
    collection: (name) => firestore.collection(name),
    collectionGroup(name) {
      const grp = origGroup(name);
      return {
        where(f, o, v) {
          let q = grp.where(f, o, v);
          const wrapQ = (inner) => ({
            where: (f2, o2, v2) => wrapQ(inner.where(f2, o2, v2)),
            orderBy: (f2) => { events.push('orderBy'); return wrapQ(inner.orderBy(f2)); },
            limit: (n) => wrapQ(inner.limit(n)),
            startAfter: (s) => wrapQ(inner.startAfter(s)),
            async get() {
              events.push('page');
              const snap = await inner.get();
              return {
                empty: snap.empty,
                docs: snap.docs.map((d) => ({
                  ...d,
                  ref: {
                    ...d.ref,
                    async delete() {
                      events.push('delete');
                      return d.ref.delete();
                    },
                  },
                })),
              };
            },
          });
          return wrapQ(q);
        },
      };
    },
  };

  const batchSizes = [];
  const messaging = {
    async sendEachForMulticast(msg) {
      batchSizes.push(msg.tokens.length);
      return {
        responses: msg.tokens.map((_, idx) =>
          batchSizes.length === 1 && idx === 0
            ? { success: false, error: { code: 'messaging/registration-token-not-registered' } }
            : { success: true }
        ),
      };
    },
  };

  const resGroup = await sendBroadcastPush(
    { title: 'Promo', body: 'Descuento especial', type: 'promo', route: '/familia/topup' },
    { firestore: wrappedFirestore, messaging }
  );

  // 1120 - 2 usuarios inactivos = 1118
  const expectedEligible = total - 2;
  assert.equal(resGroup.totalTokens, expectedEligible);
  assert.equal(resGroup.sentCount, expectedEligible - 1);
  assert.equal(resGroup.failedCount, 1);
  assert.equal(resGroup.cleanedTokens, 1);
  assert.deepEqual(resGroup.errorCodes, { 'messaging/registration-token-not-registered': 1 });
  assert.ok(events.includes('orderBy'), 'Debe ordenar explicitamente por documentId');
  const lastPageIdx = events.lastIndexOf('page');
  const firstDeleteIdx = events.indexOf('delete');
  assert.ok(firstDeleteIdx > lastPageIdx, `delete (${firstDeleteIdx}) debe ocurrir despues de la ultima pagina (${lastPageIdx})`);

  // via listAllActiveTokens tambien trocea en <= 500
  const listSizes = [];
  const tokens = Array.from({ length: 650 }, (_, i) => ({
    uid: `x_${i}`,
    token: `list_tok_${String(i).padStart(5, '0')}_abc`,
  }));
  const resList = await sendBroadcastPush(
    { title: 'Promo 2', body: 'Prueba' },
    {
      firestore,
      listAllActiveTokens: async () => tokens,
      messaging: {
        async sendEachForMulticast(msg) {
          listSizes.push(msg.tokens.length);
          return { responses: msg.tokens.map(() => ({ success: true })) };
        },
      },
    }
  );
  assert.deepEqual(listSizes, [500, 150]);
  assert.equal(resList.sentCount, 650);
  assert.equal(resList.totalTokens, 650);
});

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('admin POST /notifications/push exige requireAdmin y soporta broadcast y usuario dirigido', async () => {
  const rateLimitPath = require.resolve('../lib/middleware/rateLimit');
  const originalRateLimit = require.cache[rateLimitPath];
  require.cache[rateLimitPath] = {
    id: rateLimitPath,
    filename: rateLimitPath,
    loaded: true,
    exports: { rateLimit: () => (_req, _res, next) => next() },
  };

  const adminRoutesPath = require.resolve('../lib/routes/admin.routes');
  delete require.cache[adminRoutesPath];

  const pushService = require('../lib/services/pushNotifications');
  const notificationsService = require('../lib/services/notifications');
  const verifierService = require('../lib/services/adminPaymentVerifier');
  const firebaseCfg = require('../lib/config/firebase');

  const origBroadcast = pushService.sendBroadcastPush;
  const origSendUser = pushService.sendPushToUser;
  const origNotify = notificationsService.notify;
  const origAudit = audit.record;
  const origLookup = verifierService.lookupCustomer;
  const origUsers = firebaseCfg.users;
  const origVerifyIdToken = firebaseCfg.auth.verifyIdToken;

  const auditEvents = [];
  const notifyEvents = [];
  const userPushCalls = [];
  let broadcastCalls = 0;

  firebaseCfg.auth.verifyIdToken = async (token) => {
    if (token === 'staff-token') {
      return { uid: 'staff_1', email: 'staff@refill.store', email_verified: true, staff: true, admin: false, auth_time: 1 };
    }
    if (token === 'admin-token') {
      return { uid: 'admin_1', email: 'admin@refill.store', email_verified: true, staff: true, admin: true, auth_time: 1 };
    }
    throw new Error('invalid token');
  };

  pushService.sendBroadcastPush = async () => {
    broadcastCalls += 1;
    return {
      totalTokens: 700,
      sentCount: 695,
      failedCount: 5,
      cleanedTokens: 2,
      errorCodes: { 'messaging/registration-token-not-registered': 2, 'messaging/internal-error': 3 },
    };
  };
  pushService.sendPushToUser = async (uid, payload) => {
    userPushCalls.push({ uid, payload });
    return { totalTokens: 2, sentCount: 2, failedCount: 0, cleanedTokens: 0, errorCodes: {} };
  };
  notificationsService.notify = async (input) => {
    notifyEvents.push(input);
  };
  audit.record = async (input) => {
    auditEvents.push(input);
  };
  verifierService.lookupCustomer = async ({ email }) => {
    if (email === 'ana@gmail.com') {
      return {
        found: true,
        matchedBy: 'email',
        user: { uid: 'uid_ana', email: 'ana@gmail.com', displayName: 'Ana', phone: '04121112233' },
      };
    }
    return { found: false, matchedBy: null, user: null };
  };
  firebaseCfg.users = () => ({
    doc: () => ({ get: async () => ({ exists: false }) }),
  });

  try {
    const { adminRouter } = require('../lib/routes/admin.routes');
    const app = express();
    app.use(express.json());
    app.use('/admin', adminRouter);
    app.use(errorHandler);

    await withServer(app, async (base) => {
      // Sin auth -> 401
      const r401 = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'broadcast', title: 'Hola', body: 'Mensaje de prueba' }),
      });
      assert.equal(r401.status, 401);

      // Staff sin admin -> 403
      const r403 = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer staff-token' },
        body: JSON.stringify({ mode: 'broadcast', title: 'Hola', body: 'Mensaje de prueba' }),
      });
      assert.equal(r403.status, 403);

      // Admin broadcast -> 200
      const rBroadcast = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer admin-token' },
        body: JSON.stringify({
          mode: 'broadcast',
          title: 'Oferta Relampago',
          body: 'Descuento en Free Fire por hoy.',
          route: '/familia/topup',
        }),
      });
      assert.equal(rBroadcast.status, 200);
      const bJson = await rBroadcast.json();
      assert.equal(bJson.ok, true);
      assert.equal(bJson.data.mode, 'broadcast');
      assert.equal(bJson.data.sentCount, 695);
      assert.equal(bJson.data.totalTokens, 700);
      assert.equal(bJson.data.cleanedTokens, 2);
      assert.deepEqual(bJson.data.errorCodes, {
        'messaging/registration-token-not-registered': 2,
        'messaging/internal-error': 3,
      });
      assert.equal(broadcastCalls, 1);

      // Admin user dirigido por correo -> 200
      const rUser = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer admin-token' },
        body: JSON.stringify({
          mode: 'user',
          target: 'ana@gmail.com',
          title: 'Bono especial',
          body: 'Tienes un beneficio activo.',
          route: '/cuenta/saldo',
        }),
      });
      assert.equal(rUser.status, 200);
      const uJson = await rUser.json();
      assert.equal(uJson.ok, true);
      assert.equal(uJson.data.mode, 'user');
      assert.equal(uJson.data.targetUser.uid, 'uid_ana');
      assert.equal(userPushCalls.length, 1);
      assert.equal(userPushCalls[0].uid, 'uid_ana');
      assert.equal(notifyEvents.length, 1);
      assert.equal(notifyEvents[0].uid, 'uid_ana');

      assert.equal(auditEvents[0].action, 'push.broadcast.sent');
      assert.deepEqual(auditEvents[0].data.errorCodes, {
        'messaging/registration-token-not-registered': 2,
        'messaging/internal-error': 3,
      });
      assert.equal(auditEvents[1].action, 'push.user.sent');

      // Enlace whatsapp:// y tg:// aceptados por validacion; esquema inseguro rechazado
      const rWhatsapp = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer admin-token' },
        body: JSON.stringify({
          mode: 'broadcast',
          title: 'Soporte directo',
          body: 'Escribenos por WhatsApp.',
          route: 'whatsapp://send?phone=584121234567',
        }),
      });
      assert.equal(rWhatsapp.status, 200);

      const rTg = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer admin-token' },
        body: JSON.stringify({
          mode: 'broadcast',
          title: 'Canal oficial',
          body: 'Siguenos en Telegram.',
          route: 'tg://resolve?domain=refillstore',
        }),
      });
      assert.equal(rTg.status, 200);

      const rBad = await fetch(`${base}/admin/notifications/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer admin-token' },
        body: JSON.stringify({
          mode: 'broadcast',
          title: 'Enlace invalido',
          body: 'No debe permitirse javascript:.',
          route: 'javascript:alert(1)',
        }),
      });
      assert.equal(rBad.status, 400);
    });
  } finally {
    pushService.sendBroadcastPush = origBroadcast;
    pushService.sendPushToUser = origSendUser;
    notificationsService.notify = origNotify;
    audit.record = origAudit;
    verifierService.lookupCustomer = origLookup;
    firebaseCfg.users = origUsers;
    firebaseCfg.auth.verifyIdToken = origVerifyIdToken;
    delete require.cache[adminRoutesPath];
    if (originalRateLimit) {
      require.cache[rateLimitPath] = originalRateLimit;
    } else {
      delete require.cache[rateLimitPath];
    }
  }
});

test('sendPushToUser propaga notificationId y markOneRead es idempotente', async () => {
  const { markOneRead } = require('../lib/services/notifications');
  const fake = makeFakeFirestore();
  const ts = Timestamp.fromMillis(1700000000000);
  const notifRef = fake.collection('users').doc('uid_n1').collection('notifications').doc('n_abc');
  await notifRef.set({
    title: 'Promo',
    body: 'Prueba',
    read: false,
    readAt: null,
    createdAt: ts,
  });

  const first = await markOneRead('uid_n1', 'n_abc', {
    usersCol: fake.collection('users'),
    nowFn: () => ts,
  });
  assert.deepEqual(first, { found: true, marked: true, alreadyRead: false });
  assert.equal((await notifRef.get()).data().read, true);

  const second = await markOneRead('uid_n1', 'n_abc', {
    usersCol: fake.collection('users'),
    nowFn: () => ts,
  });
  assert.deepEqual(second, { found: true, marked: false, alreadyRead: true });

  const missing = await markOneRead('uid_n1', 'does_not_exist', {
    usersCol: fake.collection('users'),
    nowFn: () => ts,
  });
  assert.deepEqual(missing, { found: false, marked: false, alreadyRead: false });

  await registerPushToken(
    'uid_n1',
    { token: 'tok_notif_id_1234567890', platform: 'android', appVersion: '1.5.7+29' },
    { firestore: fake, nowFn: () => ts }
  );

  let sentMessage = null;
  const result = await sendPushToUser(
    'uid_n1',
    {
      title: 'Nueva version',
      body: 'Actualiza la app',
      route: 'https://play.google.com/store/apps/details?id=com.refillstore.app',
      notificationId: 'n_abc',
    },
    {
      firestore: fake,
      nowFn: () => ts,
      messaging: {
        async sendEachForMulticast(msg) {
          sentMessage = msg;
          return { responses: [{ success: true }] };
        },
      },
    }
  );
  assert.equal(result.sentCount, 1);
  assert.equal(sentMessage.data.notificationId, 'n_abc');
});

test('POST /notifications/push-token/unregister usa body y DELETE legado sigue compatible', async () => {
  const notificationsRoutesPath = require.resolve('../lib/routes/notifications.routes');
  delete require.cache[notificationsRoutesPath];

  const pushService = require('../lib/services/pushNotifications');
  const firebaseCfg = require('../lib/config/firebase');
  const origUnreg = pushService.unregisterPushToken;
  const origVerify = firebaseCfg.auth.verifyIdToken;

  const calls = [];
  firebaseCfg.auth.verifyIdToken = async (tok) => {
    if (tok === 'u-token') {
      return { uid: 'uid_unreg', email: 'u@refill.store', email_verified: true, auth_time: 1 };
    }
    throw new Error('invalid');
  };
  pushService.unregisterPushToken = async (uid, token) => {
    calls.push({ uid, token });
    return { id: tokenDocId(token), removed: true };
  };

  try {
    const { notificationsRouter } = require('../lib/routes/notifications.routes');
    const app = express();
    app.use(express.json());
    app.use('/notifications', notificationsRouter);
    app.use(errorHandler);

    await withServer(app, async (base) => {
      const sampleTok = 'fcm_token_unregister_0123456789abcdef';

      // POST /unregister ignora query string si falta body
      const rRejectQuery = await fetch(`${base}/notifications/push-token/unregister?token=${encodeURIComponent(sampleTok)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer u-token' },
        body: JSON.stringify({}),
      });
      assert.equal(rRejectQuery.status, 400);
      assert.equal(calls.length, 0);

      // POST /unregister acepta body JSON
      const rPost = await fetch(`${base}/notifications/push-token/unregister`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer u-token' },
        body: JSON.stringify({ token: sampleTok }),
      });
      assert.equal(rPost.status, 200);
      const jPost = await rPost.json();
      assert.equal(jPost.ok, true);
      assert.equal(jPost.data.removed, true);
      assert.deepEqual(calls[0], { uid: 'uid_unreg', token: sampleTok });

      // DELETE legado sigue funcionando con query fallback (1.6.0+31)
      const rDelLegacy = await fetch(`${base}/notifications/push-token?token=${encodeURIComponent(sampleTok)}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer u-token' },
      });
      assert.equal(rDelLegacy.status, 200);
      assert.equal(calls.length, 2);
    });
  } finally {
    pushService.unregisterPushToken = origUnreg;
    firebaseCfg.auth.verifyIdToken = origVerify;
    delete require.cache[notificationsRoutesPath];
  }
});
