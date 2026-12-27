const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock with transaction & query support
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clone(v);
    }
    return out;
  }
  return value;
}

function deepMerge(target, source) {
  const out = clone(target || {});
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Timestamp) &&
      typeof value.toMillis !== 'function' &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key]) &&
      !(out[key] instanceof Timestamp)
    ) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function getByPath(obj, fieldPath) {
  return fieldPath.split('.').reduce((acc, part) => (acc ? acc[part] : undefined), obj);
}

function toComparable(val) {
  if (val && typeof val.toMillis === 'function') return val.toMillis();
  return val;
}

function makeSnap(docPath) {
  const id = docPath.split('/').pop();
  const data = store.get(docPath);
  return {
    id,
    path: docPath,
    exists: Boolean(data),
    data: () => (data ? clone(data) : undefined),
    ref: makeDocRef(docPath),
  };
}

function makeDocRef(docPath) {
  return {
    path: docPath,
    id: docPath.split('/').pop(),
    firestore: mockDb,
    collection: (subCol) => makeCollectionRef(`${docPath}/${subCol}`),
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      if (options && options.merge && store.has(docPath)) {
        store.set(docPath, deepMerge(store.get(docPath), data));
      } else {
        store.set(docPath, clone(data));
      }
    },
    update: async (data) => {
      const current = clone(store.get(docPath) || {});
      for (const [k, v] of Object.entries(data)) {
        if (k.includes('.')) {
          const parts = k.split('.');
          let cursor = current;
          for (let i = 0; i < parts.length - 1; i += 1) {
            cursor[parts[i]] = clone(cursor[parts[i]] || {});
            cursor = cursor[parts[i]];
          }
          cursor[parts[parts.length - 1]] = clone(v);
        } else {
          current[k] = clone(v);
        }
      }
      store.set(docPath, current);
    },
    delete: async () => {
      store.delete(docPath);
    },
  };
}

function makeQuery(colPath, filters = [], limitCount = null) {
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], limitCount),
    orderBy: () => makeQuery(colPath, filters, limitCount),
    limit: (n) => makeQuery(colPath, filters, n),
    count: () => ({
      get: async () => {
        const snap = await makeQuery(colPath, filters, limitCount).get();
        return { data: () => ({ count: snap.size }) };
      },
    }),
    get: async () => {
      const prefix = `${colPath}/`;
      const docs = [];
      for (const [key, val] of store.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.includes('/')) continue;

        let match = true;
        for (const f of filters) {
          const left = toComparable(getByPath(val, f.field));
          const right = toComparable(f.value);
          if (f.op === '==' && left !== right) match = false;
          if (f.op === '<=' && !(left <= right)) match = false;
          if (f.op === '>=' && !(left >= right)) match = false;
          if (f.op === 'array-contains' && (!Array.isArray(left) || !left.includes(right))) {
            match = false;
          }
        }
        if (match) docs.push(makeSnap(key));
      }
      const sliced = limitCount ? docs.slice(0, limitCount) : docs;
      return {
        docs: sliced,
        empty: sliced.length === 0,
        size: sliced.length,
        forEach: (cb) => sliced.forEach(cb),
      };
    },
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
    doc: (id) => {
      const docId = id || `auto_${++autoIdCounter}`;
      return makeDocRef(`${colPath}/${docId}`);
    },
    add: async (data) => {
      const docId = `auto_${++autoIdCounter}`;
      const docRef = makeDocRef(`${colPath}/${docId}`);
      await docRef.set(data);
      return docRef;
    },
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  doc: (pathStr) => makeDocRef(pathStr),
  runTransaction: (fn) => {
    const run = txChain.then(async () => {
      let hasWritten = false;
      const stagedWrites = [];
      const tx = {
        get: async (ref) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          return makeSnap(ref.path);
        },
        set: (ref, data, options) => {
          hasWritten = true;
          stagedWrites.push(() => ref.set(data, options));
        },
        update: (ref, data) => {
          hasWritten = true;
          stagedWrites.push(() => ref.update(data));
        },
        create: (ref, data) => {
          hasWritten = true;
          stagedWrites.push(() => {
            if (store.has(ref.path)) throw new Error('Document already exists');
            return ref.set(data);
          });
        },
      };
      const result = await fn(tx);
      for (const apply of stagedWrites) {
        await apply();
      }
      return result;
    });
    txChain = run.catch(() => {});
    return run;
  },
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    auth: {},
    storage: {},
    COLLECTIONS: {
      games: 'games',
      products: 'products',
      orders: 'orders',
      users: 'users',
      coupons: 'coupons',
      config: 'config',
      auditLogs: 'auditLogs',
      tickets: 'tickets',
      paymentRefs: 'paymentRefs',
      rateHistory: 'rateHistory',
      rateLimits: 'rateLimits',
      stats: 'stats',
      adminAlerts: 'adminAlerts',
      creators: 'creators',
      creatorCodes: 'creatorCodes',
      modals: 'modals',
      providerOrders: 'providerOrders',
      playerIdCache: 'playerIdCache',
    },
    CONFIG_DOC_ID: 'app',
    games: () => mockDb.collection('games'),
    products: () => mockDb.collection('products'),
    orders: () => mockDb.collection('orders'),
    users: () => mockDb.collection('users'),
    coupons: () => mockDb.collection('coupons'),
    auditLogs: () => mockDb.collection('auditLogs'),
    tickets: () => mockDb.collection('tickets'),
    paymentRefs: () => mockDb.collection('paymentRefs'),
    rateHistory: () => mockDb.collection('rateHistory'),
    rateLimits: () => mockDb.collection('rateLimits'),
    adminAlerts: () => mockDb.collection('adminAlerts'),
    creators: () => mockDb.collection('creators'),
    creatorCodes: () => mockDb.collection('creatorCodes'),
    modals: () => mockDb.collection('modals'),
    providerOrders: () => mockDb.collection('providerOrders'),
    playerIdCache: () => mockDb.collection('playerIdCache'),
    dailyStats: () => mockDb.collection('stats').doc('daily').collection('days'),
    configDoc: () => mockDb.collection('config').doc('app'),
    now: () => Timestamp.now(),
    fromMillis: (ms) => Timestamp.fromMillis(ms),
    minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60 * 1000),
  },
};

const telegramModulePath = path.resolve(__dirname, '../lib/services/telegramSupportBot.js');
require.cache[telegramModulePath] = {
  id: telegramModulePath,
  filename: telegramModulePath,
  loaded: true,
  exports: {
    sendCustomerOrderNotification: async () => {},
    sendCustomerRefundNotification: async () => {},
    sendAdminNewOrderNotification: async () => {},
    sendAdminRefundNotification: async () => {},
    sendAdminUrgentAlert: async () => {},
    sendAdminManualReviewNotification: async () => {},
  },
};

process.env.CENTRAL_ONE_API_KEY = 'test_co_key_123';

const ordersService = require('../lib/services/orders.js');

const ADMIN_ACTOR = {
  uid: 'admin-1',
  email: 'admin@refillstore.test',
  role: 'admin',
  isStaff: true,
  isAdmin: true,
};

function makeComboOrder(overrides = {}) {
  return {
    code: 'RF-EWVU5S',
    uid: 'user-combo-1',
    user: { email: 'jugador@example.com', displayName: 'Jugador' },
    status: 'in_review',
    estado: 'ENTREGA_PARCIAL_COMBO',
    fulfillment: 'auto',
    provider: 'centralone',
    providerGameId: 'free-fire',
    gameId: 'free-fire',
    gameName: 'Free Fire',
    productId: 'ff-level-up-pass',
    productName: 'Pase de Nivel Completo',
    playerId: '7008181939',
    pricing: { totalUsd: 3.5, unitUsd: 3.5, quantity: 1, subtotalUsd: 3.5, discountUsd: 0 },
    providerError: 'La cuenta del jugador no es elegible para este paquete.',
    dispatch: {
      startedAt: Timestamp.now(),
      completedAt: null,
      lastError: 'La cuenta del jugador no es elegible para este paquete.',
      calls: [
        {
          index: 0,
          packageId: 'pkg-1',
          provider: 'centralone',
          status: 'success',
          providerOrderId: 'co-1',
          providerStatus: 'completed',
          error: null,
          httpStatus: 201,
          attempts: 1,
        },
        {
          index: 1,
          packageId: 'pkg-2',
          provider: 'centralone',
          status: 'success',
          providerOrderId: 'co-2',
          providerStatus: 'completed',
          error: null,
          httpStatus: 201,
          attempts: 1,
        },
        {
          index: 2,
          packageId: 'pkg-3',
          provider: 'centralone',
          status: 'success',
          providerOrderId: 'co-3',
          providerStatus: 'completed',
          error: null,
          httpStatus: 201,
          attempts: 1,
        },
        {
          index: 3,
          packageId: 'pkg-4',
          provider: 'centralone',
          status: 'success',
          providerOrderId: 'co-4',
          providerStatus: 'completed',
          error: null,
          httpStatus: 201,
          attempts: 1,
        },
        {
          index: 4,
          packageId: 'pkg-5',
          provider: 'centralone',
          status: 'error',
          providerOrderId: 'co-5',
          providerStatus: 'failed',
          error: 'La cuenta del jugador no es elegible para este paquete.',
          errorCode: 'not_eligible',
          httpStatus: 422,
          providerResponse: { failure: { code: 'not_eligible', action: 'do_not_retry' } },
          attempts: 1,
        },
        {
          index: 5,
          packageId: 'pkg-6',
          provider: 'centralone',
          status: 'pending',
          providerOrderId: null,
          providerStatus: null,
          error: 'La cuenta del jugador no es elegible para este paquete.',
          httpStatus: null,
          providerResponse: null,
          attempts: 0,
        },
      ],
    },
    ...overrides,
  };
}

test('Single-call retry on combo orders', async (t) => {
  const originalFetch = global.fetch;

  t.afterEach(() => {
    store.clear();
    global.fetch = originalFetch;
  });

  await t.test(
    '1. Reintentar #6 (0 intentos, error heredado) despacha solo #6, deja #1..#5 intactas y mantiene En revisión',
    async () => {
      const orderId = 'ord-combo-6';
      store.set(`orders/${orderId}`, makeComboOrder());

      const postedCatalogIds = [];
      global.fetch = async (url, options = {}) => {
        const urlStr = String(url);
        if (options.method === 'POST' && urlStr.includes('/orders')) {
          const body = JSON.parse(options.body);
          postedCatalogIds.push(body.items[0].catalog_item_id);
          return {
            ok: true,
            status: 201,
            json: async () => ({
              order: {
                id: 'co-6',
                reference_code: 'REF-CO-6',
                status: 'confirmed',
                pricing: { total_sale_amount: '0.50', balance_after: '49.50' },
              },
            }),
          };
        }
        if (options.method === 'GET' && urlStr.includes('/orders/co-6')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              order: {
                id: 'co-6',
                reference_code: 'REF-CO-6',
                status: 'completed',
                items: [{ id: 'item-6', status: 'completed', delivery_status: 'delivered' }],
              },
            }),
          };
        }
        throw new Error(`Unexpected fetch: ${options.method} ${urlStr}`);
      };

      const result = await ordersService.retryDispatchCall(ADMIN_ACTOR, orderId, 5);

      assert.deepEqual(postedCatalogIds, ['pkg-6']);
      assert.equal(result.order.status, 'in_review');
      assert.equal(result.order.estado, 'ENTREGA_PARCIAL_COMBO');
      assert.equal(result.order.dispatch.activeCallLock, null);

      // #1..#4 intactas
      for (let idx = 0; idx < 4; idx += 1) {
        assert.equal(result.order.dispatch.calls[idx].status, 'success');
        assert.equal(result.order.dispatch.calls[idx].attempts, 1);
      }

      // #5 conserva su error real
      assert.equal(result.order.dispatch.calls[4].status, 'error');
      assert.equal(
        result.order.dispatch.calls[4].error,
        'La cuenta del jugador no es elegible para este paquete.'
      );
      assert.equal(result.order.dispatch.calls[4].attempts, 1);

      // #6 completada y sin error heredado
      assert.equal(result.order.dispatch.calls[5].status, 'success');
      assert.equal(result.order.dispatch.calls[5].error, null);
      assert.equal(result.order.dispatch.calls[5].attempts, 1);
      assert.equal(result.order.dispatch.calls[5].providerOrderId, 'co-6');

      // El error de la orden conserva el fallo real de #5
      assert.equal(
        result.order.providerError,
        'La cuenta del jugador no es elegible para este paquete.'
      );
      assert.equal(
        result.order.dispatch.lastError,
        'La cuenta del jugador no es elegible para este paquete.'
      );

      // Historial actualizado con evento individual
      const eventsSnap = await mockDb.collection(`orders/${orderId}/events`).get();
      const messages = eventsSnap.docs.map((d) => d.data().message);
      assert.ok(
        messages.some((msg) => msg.includes('Reintento individual de llamada #6/6 enviado por admin'))
      );
    }
  );

  await t.test(
    '2. Bloquea con 409 sin llamar al proveedor para llamadas completadas, en proceso, lock activo u orden cancelada/reembolsada',
    async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls += 1;
        throw new Error('Provider must not be called');
      };

      // 2a. Llamada ya completed (#1, index 0)
      store.set('orders/ord-409-ok', makeComboOrder());
      await assert.rejects(
        () => ordersService.retryDispatchCall(ADMIN_ACTOR, 'ord-409-ok', 0),
        (err) => err && err.status === 409 && err.code === 'failed_precondition'
      );

      // 2b. Llamada en status processing
      const processingOrder = makeComboOrder();
      processingOrder.dispatch.calls[5] = {
        index: 5,
        packageId: 'pkg-6',
        provider: 'centralone',
        status: 'processing',
        providerOrderId: 'co-6-proc',
        providerStatus: 'processing',
        error: null,
        httpStatus: 202,
        attempts: 1,
      };
      store.set('orders/ord-409-proc', processingOrder);
      await assert.rejects(
        () => ordersService.retryDispatchCall(ADMIN_ACTOR, 'ord-409-proc', 5),
        (err) => err && err.status === 409 && err.code === 'failed_precondition'
      );

      // 2c. Llamada con HTTP 202 sin fallo confirmado
      const http202Order = makeComboOrder();
      http202Order.dispatch.calls[5] = {
        index: 5,
        packageId: 'pkg-6',
        provider: 'centralone',
        status: 'pending',
        providerOrderId: null,
        providerStatus: null,
        error: null,
        httpStatus: 202,
        attempts: 0,
      };
      store.set('orders/ord-409-202', http202Order);
      await assert.rejects(
        () => ordersService.retryDispatchCall(ADMIN_ACTOR, 'ord-409-202', 5),
        (err) => err && err.status === 409 && err.code === 'failed_precondition'
      );

      // 2d. Lock de concurrencia vigente
      const lockedOrder = makeComboOrder({
        dispatch: {
          ...makeComboOrder().dispatch,
          activeCallLock: {
            callIndex: 5,
            lockedAt: Timestamp.now(),
            actorUid: 'admin-2',
          },
        },
      });
      store.set('orders/ord-409-lock', lockedOrder);
      await assert.rejects(
        () => ordersService.retryDispatchCall(ADMIN_ACTOR, 'ord-409-lock', 5),
        (err) => err && err.status === 409 && err.code === 'failed_precondition'
      );

      // 2e. Orden refunded / cancelled
      store.set('orders/ord-409-refunded', makeComboOrder({ status: 'refunded' }));
      await assert.rejects(
        () => ordersService.retryDispatchCall(ADMIN_ACTOR, 'ord-409-refunded', 5),
        (err) => err && err.status === 409 && err.code === 'failed_precondition'
      );

      assert.equal(fetchCalls, 0);
    }
  );

  await t.test(
    '3. Si el reintento individual completa la última llamada pendiente (#1..#5 ya ok), la orden pasa a completed',
    async () => {
      const orderId = 'ord-combo-complete';
      const order = makeComboOrder({ providerError: 'Error transitorio en llamada 6' });
      order.dispatch.lastError = 'Error transitorio en llamada 6';
      order.dispatch.calls[4] = {
        index: 4,
        packageId: 'pkg-5',
        provider: 'centralone',
        status: 'success',
        providerOrderId: 'co-5',
        providerStatus: 'completed',
        error: null,
        httpStatus: 201,
        attempts: 1,
      };
      order.dispatch.calls[5] = {
        index: 5,
        packageId: 'pkg-6',
        provider: 'centralone',
        status: 'error',
        providerOrderId: null,
        providerStatus: 'failed',
        error: 'Error transitorio en llamada 6',
        httpStatus: 500,
        attempts: 1,
      };
      store.set(`orders/${orderId}`, order);

      global.fetch = async (url, options = {}) => {
        const urlStr = String(url);
        if (options.method === 'POST' && urlStr.includes('/orders')) {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              order: {
                id: 'co-6-ok',
                reference_code: 'REF-CO-6-OK',
                status: 'confirmed',
                pricing: { total_sale_amount: '0.50', balance_after: '49.50' },
              },
            }),
          };
        }
        if (options.method === 'GET' && urlStr.includes('/orders/co-6-ok')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              order: {
                id: 'co-6-ok',
                reference_code: 'REF-CO-6-OK',
                status: 'completed',
                items: [{ id: 'item-6', status: 'completed', delivery_status: 'delivered' }],
              },
            }),
          };
        }
        throw new Error(`Unexpected fetch: ${options.method} ${urlStr}`);
      };

      const result = await ordersService.retryDispatchCall(ADMIN_ACTOR, orderId, 5);

      assert.equal(result.order.status, 'completed');
      assert.equal(result.order.estado, 'COMPLETADO');
      assert.equal(result.order.providerError, null);
      assert.equal(result.order.dispatch.lastError, null);
      assert.equal(result.order.dispatch.activeCallLock, null);
      assert.equal(result.call.status, 'success');
      assert.equal(result.call.error, null);
    }
  );
});

test('retryDispatchCall usa call.playerId independiente en combos multi-ID', async () => {
  const orderId = 'wa-multi-id-ok';
  const order = makeComboOrder({
    id: orderId,
    code: 'WA-043557',
    gameId: 'blood-strike',
    providerGameId: 'blood-strike',
    playerId: '827608062492, 827612438819',
    playerFields: { playerId: '827608062492, 827612438819' },
    productIds: ['pkg-1', 'pkg-2'],
  });
  order.dispatch.calls = order.dispatch.calls.slice(0, 2).map((c, idx) => ({
    ...c,
    index: idx,
    status: idx === 0 ? 'error' : 'pending',
    playerId: idx === 0 ? '827608062492' : '827612438819',
    providerOrderId: null,
    providerStatus: idx === 0 ? 'failed' : null,
    completedAt: null,
    attempts: idx === 0 ? 1 : 0,
    error: idx === 0 ? 'Error previo' : null,
  }));
  store.set(`orders/${orderId}`, order);

  const sentPlayerIds = [];
  global.fetch = async (url, options = {}) => {
    const urlStr = String(url);
    if (options.method === 'POST' && urlStr.includes('/orders')) {
      const body = JSON.parse(String(options.body));
      const tp = body.items?.[0]?.target_payload ?? body.target_payload ?? body.target ?? {};
      sentPlayerIds.push(tp.game_user_id ?? tp.player_id);
      const idx = sentPlayerIds.length;
      return {
        ok: true,
        status: 201,
        json: async () => ({
          order: {
            id: `co-mid-${idx}`,
            reference_code: `REF-MID-${idx}`,
            status: 'confirmed',
            pricing: { total_sale_amount: '0.81', balance_after: '49.00' },
          },
        }),
      };
    }
    if (options.method === 'GET' && urlStr.includes('/orders/co-mid-')) {
      const id = urlStr.split('/orders/')[1].split('?')[0];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          order: {
            id,
            reference_code: `REF-${id}`,
            status: 'completed',
            items: [{ id: `item-${id}`, status: 'completed', delivery_status: 'delivered' }],
          },
        }),
      };
    }
    throw new Error(`Unexpected fetch: ${options.method} ${urlStr}`);
  };

  const res1 = await ordersService.retryDispatchCall(ADMIN_ACTOR, orderId, 0);
  assert.equal(res1.call.status, 'success');
  const res2 = await ordersService.retryDispatchCall(ADMIN_ACTOR, orderId, 1);
  assert.equal(res2.call.status, 'success');
  assert.deepEqual(sentPlayerIds, ['827608062492', '827612438819']);
});

test('retryDispatchCall bloquea con HTTP 400 si targetPlayerId contiene comas sin llamar al proveedor', async () => {
  const orderId = 'wa-multi-id-blocked';
  const order = makeComboOrder({
    id: orderId,
    code: 'WA-043559',
    gameId: 'blood-strike',
    providerGameId: 'blood-strike',
    playerId: '827608062492, 827612438819',
    playerFields: { playerId: '827608062492, 827612438819' },
    productIds: ['pkg-1', 'pkg-2'],
  });
  order.dispatch.calls = order.dispatch.calls.slice(0, 2).map((c, idx) => ({
    ...c,
    index: idx,
    status: idx === 0 ? 'error' : 'pending',
    providerOrderId: null,
  }));
  store.set(`orders/${orderId}`, order);

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    throw new Error('No debería llamar al proveedor');
  };

  await assert.rejects(
    () => ordersService.retryDispatchCall(ADMIN_ACTOR, orderId, 0),
    (err) => {
      assert.equal(err.status, 400);
      assert.match(err.message, /múltiples IDs separados por coma/i);
      return true;
    }
  );
  assert.equal(fetchCalls, 0);
});
