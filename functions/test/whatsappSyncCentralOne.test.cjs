const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();

function isIncrementTransform(val) {
  return Boolean(
    val &&
      typeof val === 'object' &&
      typeof val.operand === 'number' &&
      !(val instanceof Timestamp)
  );
}

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (isIncrementTransform(value)) return value;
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
    if (isIncrementTransform(value)) {
      const prev = typeof out[key] === 'number' ? out[key] : 0;
      out[key] = Math.round((prev + value.operand) * 10000) / 10000;
    } else if (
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
  const exists = store.has(docPath);
  const raw = exists ? clone(store.get(docPath)) : undefined;
  return {
    id,
    exists,
    data: () => (exists ? clone(raw) : undefined),
    get: (field) => (exists ? getByPath(raw, field) : undefined),
  };
}

function makeDocRef(docPath) {
  const id = docPath.split('/').pop();
  return {
    id,
    path: docPath,
    firestore: mockDb,
    collection: (subName) => makeCollectionRef(`${docPath}/${subName}`),
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      if (options && options.merge) {
        store.set(docPath, deepMerge(store.get(docPath), data));
      } else {
        store.set(docPath, deepMerge({}, data));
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
          const leaf = parts[parts.length - 1];
          cursor[leaf] = isIncrementTransform(v)
            ? Math.round(((Number(cursor[leaf]) || 0) + v.operand) * 10000) / 10000
            : clone(v);
        } else {
          current[k] = isIncrementTransform(v)
            ? Math.round(((Number(current[k]) || 0) + v.operand) * 10000) / 10000
            : clone(v);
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
    select: () => makeQuery(colPath, filters, limitCount),
    get: async () => {
      const prefix = `${colPath}/`;
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (rest.includes('/')) continue;
        const matches = filters.every(({ field, op, value }) => {
          const docVal = getByPath(v, field);
          if (op === '==') return toComparable(docVal) === toComparable(value);
          if (op === 'in') return Array.isArray(value) && value.includes(docVal);
          return false;
        });
        if (matches) {
          docs.push({
            id: rest,
            exists: true,
            data: () => clone(v),
            get: (f) => getByPath(v, f),
          });
        }
      }
      const sliced = limitCount !== null ? docs.slice(0, limitCount) : docs;
      return {
        empty: sliced.length === 0,
        size: sliced.length,
        docs: sliced,
      };
    },
  };
}

function makeCollectionRef(colPath) {
  const baseQuery = makeQuery(colPath);
  return {
    ...baseQuery,
    firestore: mockDb,
    doc: (id) => {
      const docId = id || `auto_${++autoIdCounter}`;
      return makeDocRef(`${colPath}/${docId}`);
    },
    add: async (data) => {
      const ref = makeDocRef(`${colPath}/auto_${++autoIdCounter}`);
      await ref.set(data);
      return ref;
    },
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  runTransaction: (fn) => {
    const run = txChain.then(async () => {
      let hasWritten = false;
      const stagedWrites = [];
      const tx = {
        get: async (ref) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads before writes.');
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

function stubModule(relPath, exportsObj) {
  const resolved = path.resolve(__dirname, relPath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: exportsObj,
  };
}

stubModule('../lib/config/firebase.js', {
  db: mockDb,
  auth: { verifyIdToken: async () => ({ uid: 'u1' }) },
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
    sessions: 'sessions',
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
  sessions: () => mockDb.collection('sessions'),
  configDoc: () => mockDb.collection('config').doc('app'),
  privateChatbotConfigDoc: () => mockDb.collection('privateConfig').doc('chatbot'),
  privateWhatsappSyncConfigDoc: () => mockDb.collection('privateConfig').doc('whatsappSync'),
  dailyStats: () => mockDb.collection('stats').doc('daily').collection('days'),
  now: () => Timestamp.now(),
  timestampFromDate: (d) => Timestamp.fromDate(d),
  minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
  Timestamp,
});

stubModule('../lib/services/settings.js', {
  getConfig: async () => ({
    features: { autoDispatchEnabled: true },
    tiers: [
      { tier: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0, profile: 'Inicial' },
      { tier: 'bronce', label: 'Bronce', minSpentUsd: 10, discountPercent: 1, profile: 'Bronce' },
    ],
  }),
});

let inefableCreateCalls = 0;
let inefableStatusCalls = 0;
stubModule('../lib/services/inefable.js', {
  isInefableConfigured: () => false,
  getBalance: async () => ({ ok: false, balanceUsd: null, accountName: null, message: 'disabled' }),
  createOrder: async () => {
    inefableCreateCalls += 1;
    throw new Error('inefable.createOrder no debe ser llamado');
  },
  getOrderStatus: async () => {
    inefableStatusCalls += 1;
    throw new Error('inefable.getOrderStatus no debe ser llamado');
  },
  isSuccessStatus: () => false,
  isPendingStatus: () => false,
  isFailureStatus: () => true,
});

stubModule('../lib/services/orderEmails.js', {
  sendOrderEmail: async () => {},
});

stubModule('../lib/services/adminAlerts.js', {
  alert: async () => {},
  notifyDispatchFailure: async () => {},
  notifyOrderNeedsReview: async () => {},
  checkCentralOneBalance: async () => {},
  checkProviderBalance: async () => {},
});

const { syncWhatsappOrder, whatsappSyncPayloadSchema } = require('../lib/services/whatsappSync.js');
const { dispatchOrder } = require('../lib/services/dispatch.js');

const UUID_1060 = 'afad588d-54f9-4227-9c0b-9889a9135370';
const UUID_520 = '0cbc02a5-2e65-41d3-899e-917abd1a2dd1';

test('1) Combo Free Fire 1580+158 en PAGO_VALIDADO crea orden con Central One y 2 UUIDs reales (cero Inefable)', async () => {
  store.clear();

  const res = await syncWhatsappOrder({
    referencia: '8324113890',
    canal: 'WHATSAPP',
    clienteContacto: '584167159633@s.whatsapp.net',
    juego: 'Free Fire',
    paqueteNombre: '1580+158💎',
    provider: 'centralone',
    productIds: [UUID_1060, UUID_520],
    playerId: '12146658860',
    montoBs: 14060.31,
    tasaBcv: 980,
    montoUsd: 14.35,
    costoProveedorUsd: 9.5773,
    gananciaNetaUsd: 4.7727,
    tipoDespacho: 'AUTOMATICO',
    estado: 'PAGO_VALIDADO',
    subOrdenes: [],
  });

  assert.equal(res.orderId, 'wa_8324113890');
  const order = (await mockDb.collection('orders').doc('wa_8324113890').get()).data();
  assert.equal(order.provider, 'centralone');
  assert.equal(order.providerGameId, 'free-fire');
  assert.deepEqual(order.productIds, [UUID_1060, UUID_520]);
  assert.equal(order.dispatch.calls.length, 2);
  assert.equal(order.dispatch.calls[0].packageId, UUID_1060);
  assert.equal(order.dispatch.calls[0].provider, 'centralone');
  assert.equal(order.dispatch.calls[0].providerGameId, 'free-fire');
  assert.equal(order.dispatch.calls[0].status, 'pending');
  assert.equal(order.dispatch.calls[1].packageId, UUID_520);
  assert.equal(order.dispatch.calls[1].provider, 'centralone');
  assert.equal(order.dispatch.calls[1].providerGameId, 'free-fire');
  assert.equal(order.dispatch.calls[1].status, 'pending');
  assert.equal(JSON.stringify(order).includes('inefable'), false);

  // Retrocompatibilidad temporal: si llega [2, 5] numéricos desde VPS antiguo, también resuelve a UUIDs Central One
  store.clear();
  await syncWhatsappOrder({
    referencia: '8324113891',
    canal: 'WHATSAPP',
    clienteContacto: '584167159633',
    juego: 'Free Fire',
    paqueteNombre: '1580+158💎',
    productIds: [2, 5],
    playerId: '12146658860',
    montoBs: 14060.31,
    tasaBcv: 980,
    tipoDespacho: 'AUTOMATICO',
    estado: 'PAGO_VALIDADO',
    subOrdenes: [],
  });
  const legacyMapped = (await mockDb.collection('orders').doc('wa_8324113891').get()).data();
  assert.equal(legacyMapped.provider, 'centralone');
  assert.equal(legacyMapped.dispatch.calls[0].packageId, UUID_1060);
  assert.equal(legacyMapped.dispatch.calls[1].packageId, UUID_520);
  assert.equal(legacyMapped.dispatch.calls[0].provider, 'centralone');
  assert.equal(legacyMapped.dispatch.calls[1].provider, 'centralone');
});

test('2) whatsappSyncPayloadSchema acepta estado DESPACHANDO_CENTRALONE y mapea status dispatching', async () => {
  store.clear();

  const payload = {
    referencia: '77112233',
    canal: 'WHATSAPP',
    clienteContacto: '584121234567',
    juego: 'Free Fire',
    paqueteNombre: '100+10💎',
    provider: 'centralone',
    productIds: ['e7d8be5d-de17-4731-a3a0-9c6554c5ca78'],
    playerId: '9988776655',
    montoBs: 900,
    tasaBcv: 980,
    tipoDespacho: 'AUTOMATICO',
    estado: 'DESPACHANDO_CENTRALONE',
    subOrdenes: [],
  };

  const parsed = whatsappSyncPayloadSchema.safeParse(payload);
  assert.equal(parsed.success, true);

  const res = await syncWhatsappOrder(payload);
  assert.equal(res.status, 'dispatching');
  const order = (await mockDb.collection('orders').doc('wa_77112233').get()).data();
  assert.equal(order.status, 'dispatching');
  assert.equal(order.estado, 'DESPACHANDO_CENTRALONE');
  assert.equal(order.provider, 'centralone');
});

test('3) Sincronización de Blood Strike cae en centralone (nunca fazercards ni inefable)', async () => {
  store.clear();

  await syncWhatsappOrder({
    referencia: '66554433',
    canal: 'WHATSAPP',
    clienteContacto: '584141112233',
    juego: 'Blood Strike',
    paqueteNombre: '100+5 Gold',
    productIds: ['ebc6b685-9d50-4d42-9aae-48e8c089a793'],
    playerId: '555666777',
    montoBs: 950,
    tasaBcv: 980,
    tipoDespacho: 'AUTOMATICO',
    estado: 'PAGO_VALIDADO',
    subOrdenes: [],
  });

  const order = (await mockDb.collection('orders').doc('wa_66554433').get()).data();
  assert.equal(order.provider, 'centralone');
  assert.equal(order.providerGameId, 'blood-strike');
  assert.equal(order.dispatch.calls.length, 1);
  assert.equal(order.dispatch.calls[0].provider, 'centralone');
  assert.equal(order.dispatch.calls[0].packageId, 'ebc6b685-9d50-4d42-9aae-48e8c089a793');
});

test('4) Despachar una orden legacy inefable falla controlado sin llamar a la API de Inefable', async () => {
  store.clear();
  inefableCreateCalls = 0;
  inefableStatusCalls = 0;

  const ts = Timestamp.now();
  await mockDb.collection('orders').doc('wa_legacy_inef').set({
    code: 'WA-LEGACY',
    uid: 'whatsapp:+584160000000',
    user: { email: null, displayName: 'Legacy', photoURL: null },
    gameId: 'free-fire',
    gameName: 'Free Fire',
    providerGameId: 1,
    provider: 'inefable',
    providerFamily: 'topup',
    productId: 'free-fire-wa-2-5',
    productName: '1580+158💎',
    productSku: 'free-fire-wa-2-5',
    productAmount: 1580,
    productBonus: 158,
    fulfillment: 'auto',
    playerId: '12146658860',
    playerId2: null,
    playerFields: { playerId: '12146658860' },
    pricing: {
      unitUsd: 14.35,
      quantity: 1,
      subtotalUsd: 14.35,
      discountUsd: 0,
      totalUsd: 14.35,
      walletAppliedUsd: 0,
      amountDueUsd: 0,
      rate: 980,
      totalBs: 14060.31,
      couponCode: null,
      creatorCode: null,
      costUsd: 9.57,
      profitUsd: 4.78,
    },
    payment: {
      method: 'pagomovil_bdv',
      reference: 'legacy',
      reportedAmountBs: 14060.31,
      partials: [],
      paidBs: 14060.31,
      verifiedAt: ts,
      attempts: 1,
      providerResponse: null,
      bankSnapshot: { code: '0102', name: 'BDV', idNumber: 'V1', phone: '0412' },
    },
    dispatch: {
      calls: [
        {
          packageId: 2,
          providerGameId: 1,
          index: 0,
          provider: 'inefable',
          status: 'pending',
          providerOrderId: null,
          providerStatus: null,
          playerName: null,
          providerReference: null,
          error: null,
          httpStatus: null,
          providerResponse: null,
          attempts: 0,
          completedAt: null,
        },
      ],
      startedAt: null,
      completedAt: null,
      lastError: null,
    },
    status: 'paid',
    reviewDeadline: null,
    providerError: null,
    createdAt: ts,
    updatedAt: ts,
    expiresAt: ts,
  });

  const outcome = await dispatchOrder('wa_legacy_inef', { isRetry: true, actorUid: 'admin-1' });
  assert.equal(outcome.allSucceeded, false);
  assert.equal(outcome.status, 'in_review');
  assert.ok(outcome.message.includes('Proveedor legado Inefable deshabilitado'));
  assert.equal(inefableCreateCalls, 0);
  assert.equal(inefableStatusCalls, 0);
});
