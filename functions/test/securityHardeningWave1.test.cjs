const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock with transaction serialization & FieldValue transforms
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();

function isDeleteTransform(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      value.constructor &&
      value.constructor.name === 'DeleteTransform'
  );
}

function isIncrementTransform(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.operand === 'number' &&
      !(value instanceof Timestamp)
  );
}

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (isDeleteTransform(value) || isIncrementTransform(value)) return value;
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
    if (isDeleteTransform(value)) {
      delete out[key];
      continue;
    }
    if (isIncrementTransform(value)) {
      const prev = typeof out[key] === 'number' ? out[key] : 0;
      out[key] = Math.round((prev + value.operand) * 10000) / 10000;
      continue;
    }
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

function applyUpdatePatch(current, data) {
  const next = clone(current || {});
  for (const [k, v] of Object.entries(data || {})) {
    if (k.includes('.')) {
      const parts = k.split('.');
      let cursor = next;
      for (let i = 0; i < parts.length - 1; i += 1) {
        cursor[parts[i]] = clone(cursor[parts[i]] || {});
        cursor = cursor[parts[i]];
      }
      const leaf = parts[parts.length - 1];
      if (isDeleteTransform(v)) delete cursor[leaf];
      else if (isIncrementTransform(v)) {
        cursor[leaf] = Math.round(((Number(cursor[leaf]) || 0) + v.operand) * 10000) / 10000;
      } else {
        cursor[leaf] = clone(v);
      }
    } else if (isDeleteTransform(v)) {
      delete next[k];
    } else if (isIncrementTransform(v)) {
      next[k] = Math.round(((Number(next[k]) || 0) + v.operand) * 10000) / 10000;
    } else {
      next[k] = clone(v);
    }
  }
  return next;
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
    path: docPath,
    exists,
    ref: makeDocRef(docPath),
    data: () => (exists ? clone(raw) : undefined),
    get: (field) => (exists ? getByPath(raw, field) : undefined),
  };
}

function makeDocRef(docPath) {
  const id = docPath.split('/').pop();
  const parts = docPath.split('/');
  const parentColPath = parts.slice(0, -1).join('/');
  const parentDocPath = parts.slice(0, -2).join('/');
  return {
    id,
    path: docPath,
    firestore: mockDb,
    parent: parentColPath
      ? {
          id: parts[parts.length - 2],
          path: parentColPath,
          parent: parentDocPath ? makeDocRef(parentDocPath) : null,
        }
      : null,
    collection: (sub) => makeCollectionRef(`${docPath}/${sub}`),
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      const next = options?.merge ? deepMerge(store.get(docPath), data) : deepMerge({}, data);
      store.set(docPath, next);
    },
    update: async (patch) => {
      store.set(docPath, applyUpdatePatch(store.get(docPath), patch));
    },
    create: async (data) => {
      if (store.has(docPath)) throw new Error(`ALREADY_EXISTS: ${docPath}`);
      store.set(docPath, deepMerge({}, data));
    },
    delete: async () => {
      store.delete(docPath);
    },
  };
}

function makeQuery(colPath, filters = [], limitCount = null, isGroup = false) {
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], limitCount, isGroup),
    orderBy: () => makeQuery(colPath, filters, limitCount, isGroup),
    limit: (n) => makeQuery(colPath, filters, n, isGroup),
    select: () => makeQuery(colPath, filters, limitCount, isGroup),
    count: () => ({
      get: async () => {
        const snap = await makeQuery(colPath, filters, limitCount, isGroup).get();
        return { data: () => ({ count: snap.size }) };
      },
    }),
    get: async () => {
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (isGroup) {
          const segs = k.split('/');
          if (segs.length < 2 || segs[segs.length - 2] !== colPath) continue;
        } else {
          const prefix = `${colPath}/`;
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes('/')) continue;
        }
        const matches = filters.every(({ field, op, value }) => {
          const docVal = getByPath(v, field);
          if (op === '==') return toComparable(docVal) === toComparable(value);
          if (op === 'in') return Array.isArray(value) && value.includes(docVal);
          if (op === '<=') return toComparable(docVal) <= toComparable(value);
          return false;
        });
        if (matches) docs.push(makeSnap(k));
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
  return {
    ...makeQuery(colPath),
    doc: (id) => makeDocRef(`${colPath}/${id || `auto_${++autoIdCounter}`}`),
    add: async (data) => {
      const ref = makeDocRef(`${colPath}/auto_${++autoIdCounter}`);
      await ref.set(data);
      return ref;
    },
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  collectionGroup: (name) => makeQuery(name, [], null, true),
  runTransaction: async (fn) => {
    const run = async () => {
      const writes = [];
      const tx = {
        get: async (refOrQuery) => refOrQuery.get(),
        set: (ref, data, options) => writes.push(() => {
          const next = options?.merge ? deepMerge(store.get(ref.path), data) : deepMerge({}, data);
          store.set(ref.path, next);
        }),
        update: (ref, patch) => writes.push(() => {
          store.set(ref.path, applyUpdatePatch(store.get(ref.path), patch));
        }),
        create: (ref, data) => writes.push(() => {
          if (store.has(ref.path)) throw new Error(`ALREADY_EXISTS: ${ref.path}`);
          store.set(ref.path, deepMerge({}, data));
        }),
        delete: (ref) => writes.push(() => {
          store.delete(ref.path);
        }),
      };
      const result = await fn(tx);
      for (const apply of writes) apply();
      return result;
    };
    const nextPromise = txChain.then(run, run);
    txChain = nextPromise.catch(() => {});
    return nextPromise;
  },
};

function stubModule(relPath, exportsObj) {
  const full = path.resolve(__dirname, relPath);
  require.cache[full] = {
    id: full,
    filename: full,
    loaded: true,
    exports: exportsObj,
  };
}

// ---------------------------------------------------------------------------
// Module stubs
// ---------------------------------------------------------------------------
stubModule('../lib/config/firebase.js', {
  db: mockDb,
  auth: {
    getUser: async () => { throw new Error('not found'); },
    setCustomUserClaims: async () => {},
    revokeRefreshTokens: async () => {},
  },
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
    playerIdCache: 'playerIdCache',
    providerWebhookEvents: 'providerWebhookEvents',
    providerSync: 'providerSync',
    bankLedger: 'bankLedger',
    bcvRates: 'bcvRates',
    registrationRequests: 'registrationRequests',
    accountInventory: 'accountInventory',
    phoneLocks: 'phoneLocks',
    couponRedemptions: 'couponRedemptions',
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
  playerIdCache: () => mockDb.collection('playerIdCache'),
  providerWebhookEvents: () => mockDb.collection('providerWebhookEvents'),
  providerSync: () => mockDb.collection('providerSync'),
  bankLedger: () => mockDb.collection('bankLedger'),
  bcvRates: () => mockDb.collection('bcvRates'),
  registrationRequests: () => mockDb.collection('registrationRequests'),
  accountInventory: () => mockDb.collection('accountInventory'),
  phoneLocks: () => mockDb.collection('phoneLocks'),
  couponRedemptions: () => mockDb.collection('couponRedemptions'),
  configDoc: () => mockDb.collection('config').doc('app'),
  privateAppConfigDoc: () => mockDb.collection('privateConfig').doc('app'),
  steamGifterConfigDoc: () => mockDb.collection('privateConfig').doc('steamGifter'),
  privateSecurityConfigDoc: () => mockDb.collection('privateConfig').doc('security'),
  privateChatbotConfigDoc: () => mockDb.collection('privateConfig').doc('chatbot'),
  privateWhatsappSyncConfigDoc: () => mockDb.collection('privateConfig').doc('whatsappSync'),
  privateCentralOneConfigDoc: () => mockDb.collection('privateConfig').doc('centralOne'),
  privateCentralOneSyncLockDoc: () => mockDb.collection('privateConfig').doc('centralOneSyncLock'),
  dailyStats: () => mockDb.collection('stats').doc('daily').collection('days'),
  now: () => Timestamp.now(),
  timestampFromDate: (d) => Timestamp.fromDate(d),
  minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
  Timestamp,
});

stubModule('../lib/logger.js', {
  log: { debug() {}, info() {}, warn() {}, error() {} },
});

let dispatchCalls = [];
stubModule('../lib/services/dispatch.js', {
  buildCallPlan: (calls) => (calls || []).map((c, i) => ({ index: i, ...c, status: 'pending' })),
  dispatchOrder: async (orderId) => {
    dispatchCalls.push(orderId);
    return { status: 'completed' };
  },
  prepareManualOrder: async (orderId) => {
    dispatchCalls.push(orderId);
    return { status: 'awaiting_manual' };
  },
});

let nextPabiloResult = null;
stubModule('../lib/services/pabilo.js', {
  verifyPayment: async () => nextPabiloResult,
});

stubModule('../lib/services/centralOne.js', {
  productUsesCentralOne: () => false,
  getLiveCatalogStockMap: async () => null,
  resolveProductLiveAvailability: () => ({ checked: false, available: true, stock: null }),
  buildCacheKey: (g, p1, p2) => `${g}_${p1}_${p2 || ''}`,
});

stubModule('../lib/services/orderEmails.js', { sendOrderEmail: async () => {} });
stubModule('../lib/services/orderEvents.js', { addEvent: async () => {} });
stubModule('../lib/services/notifications.js', { notify: async () => {} });
stubModule('../lib/services/pushNotifications.js', { sendOrderPush: async () => {} });
stubModule('../lib/services/audit.js', {
  ACTIONS: {
    ORDER_CREATED: 'order.created',
    ORDER_PAYMENT_VERIFIED: 'order.payment_verified',
    ORDER_PAYMENT_REJECTED: 'order.payment_rejected',
    ORDER_REFUNDED: 'order.refunded',
    CONFIG_UPDATED: 'config.updated',
  },
  record: async () => {},
});
stubModule('../lib/services/stats.js', { trackEvent: async () => {} });
stubModule('../lib/services/adminAlerts.js', { alert: async () => {} });
stubModule('../lib/services/creators.js', {
  resolveForPurchase: async () => { throw new Error('unused'); },
  revertCommission: async () => {},
});
stubModule('../lib/services/bankLedger.js', {
  recordInflow: async () => ({ recorded: true, duplicate: false }),
});
stubModule('../lib/services/welcomeEmail.js', {
  sendWelcomeEmail: async () => {},
});

const settings = require('../lib/services/settings.js');
const usersService = require('../lib/services/users.js');
const couponsService = require('../lib/services/coupons.js');
const ordersService = require('../lib/services/orders.js');
const { syncWhatsappOrder } = require('../lib/services/whatsappSync.js');
const { escapeHtml } = require('../lib/routes/me.routes.js');
const { escapeCsvCell } = require('../lib/routes/admin.routes.js');

const CUSTOMER = {
  uid: 'user-wave1',
  email: 'cliente@gmail.com',
  emailVerified: true,
  displayName: 'Cliente Wave1',
  photoURL: null,
  role: 'user',
  isAdmin: false,
  isStaff: false,
  authTime: Math.floor(Date.now() / 1000),
};

function seedBaseFixtures() {
  store.clear();
  dispatchCalls = [];
  nextPabiloResult = null;
  settings.invalidateConfigCache();

  store.set('config/app', {
    storeName: 'Refill Store',
    rate: { value: 100, source: 'manual', markupPercent: 0, autoRefresh: false, updatedAt: null, updatedBy: null },
    whatsapp: { supportNumber: '584122686326', adminNumber: '584129999999' },
    alerts: { enabled: true, telegramChatId: '12345', webhookUrl: 'https://secret.example/hook', lowBalanceThresholdUsd: 10 },
    pricing: { defaultMarginPercent: 30, roundToUsd: 0.01, roundToBs: 0.01 },
    email: { enabled: true, fromAddress: 'ventas@example.com', fromName: 'Refill', replyTo: 'soporte@example.com', onPaymentVerified: true, onDelivered: true, onDispatchFailed: true },
    checkout: {
      referenceMinLength: 4,
      referenceMaxLength: 20,
      orderExpiryMinutes: 30,
      amountTolerancePercent: 0.5,
      maxVerifyAttempts: 5,
      maxOpenOrdersPerUser: 10,
      walletEnabled: true,
    },
    features: {
      maintenanceMode: false,
      maintenanceSource: 'manual',
      autoSyncCentralOneMaintenance: false,
      maintenanceMessage: '',
      autoDispatchEnabled: true,
      manualProductsEnabled: true,
      couponsEnabled: true,
      referralsEnabled: true,
      creatorsEnabled: true,
    },
    tiers: [{ id: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0 }],
  });

  store.set('games/free-fire', {
    id: 'free-fire',
    name: 'Free Fire',
    active: true,
    provider: 'centralone',
    providerFamily: 'topup',
    playerFields: [{ key: 'player_id', label: 'ID de jugador', type: 'text', required: true }],
  });

  store.set('products/ff-50usd', {
    id: 'ff-50usd',
    gameId: 'free-fire',
    name: 'Pack Grande',
    sku: 'FF-50',
    amount: 5000,
    bonus: 0,
    priceUsd: 50,
    costUsd: 40,
    active: true,
    stock: null,
    fulfillment: 'auto',
    provider: 'centralone',
    calls: [{ provider: 'centralone', packageId: 'pkg-50', quantity: 1 }],
  });

  store.set('users/user-wave1', {
    uid: 'user-wave1',
    email: 'cliente@gmail.com',
    displayName: 'Cliente Wave1',
    role: 'user',
    banned: false,
    walletBalanceUsd: 50,
    tier: 'hierro',
    stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
    preferences: { notifyEmail: true, notifyOrderUpdates: true },
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
}

// ---------------------------------------------------------------------------
// C-1: Atomicidad financiera en RefillCoins
// ---------------------------------------------------------------------------
test('C-1: carrera concurrente payWithWallet + cancelOrder nunca entrega orden tras reembolso', async () => {
  seedBaseFixtures();

  const orderId = 'ord-race-c1';
  store.set(`orders/${orderId}`, {
    code: 'RF-RACEC1',
    uid: CUSTOMER.uid,
    gameId: 'free-fire',
    gameName: 'Free Fire',
    productId: 'ff-50usd',
    productName: 'Pack Grande',
    fulfillment: 'auto',
    status: 'awaiting_payment',
    pricing: {
      unitUsd: 50,
      quantity: 1,
      subtotalUsd: 50,
      discountUsd: 0,
      totalUsd: 50,
      walletAppliedUsd: 49.99,
      amountDueUsd: 0.01,
      rate: 100,
      totalBs: 1,
      couponCode: null,
      creatorCode: null,
      costUsd: 40,
      profitUsd: 10,
    },
    payment: { method: 'pagomovil_bdv', paidBs: 0, attempts: 0 },
    user: { email: CUSTOMER.email, displayName: CUSTOMER.displayName, photoURL: null },
    expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('users/user-wave1', {
    ...store.get('users/user-wave1'),
    walletBalanceUsd: 0.01, // Ya se descontaron 49.99 al crear la orden
  });

  // Cancelación y pago en paralelo: solo uno debe ganar de forma atómica.
  const results = await Promise.allSettled([
    ordersService.cancelOrder(CUSTOMER, orderId),
    ordersService.payWithWallet(CUSTOMER, orderId),
  ]);

  const fulfilledCount = results.filter((r) => r.status === 'fulfilled').length;
  assert.equal(fulfilledCount, 1, 'Solo una operación concurrente debe prosperar');

  const finalOrder = store.get(`orders/${orderId}`);
  const finalBalance = store.get('users/user-wave1').walletBalanceUsd;

  if (finalOrder.status === 'cancelled') {
    assert.equal(finalOrder.pricing.walletRefunded, true);
    assert.equal(finalBalance, 50, 'Saldo devuelto íntegro sin cobro de $0.01');
    assert.equal(dispatchCalls.length, 0, 'Nunca debe despachar si la orden se canceló');
  } else {
    assert.equal(finalOrder.status, 'paid');
    assert.equal(Boolean(finalOrder.pricing.walletRefunded), false);
    assert.equal(finalBalance, 0, 'Saldo cobrado íntegro ($49.99 + $0.01 = $50.00)');
    assert.equal(dispatchCalls.length, 1, 'Solo 1 despacho permitido');
  }
});

test('C-1: doble payWithWallet simultáneo solo debita 1 vez y despacha 1 vez', async () => {
  seedBaseFixtures();
  const orderId = 'ord-double-wallet';
  store.set(`orders/${orderId}`, {
    code: 'RF-DBL001',
    uid: CUSTOMER.uid,
    gameId: 'free-fire',
    gameName: 'Free Fire',
    productId: 'ff-50usd',
    productName: 'Pack Grande',
    fulfillment: 'auto',
    status: 'awaiting_payment',
    pricing: {
      unitUsd: 10,
      quantity: 1,
      subtotalUsd: 10,
      discountUsd: 0,
      totalUsd: 10,
      walletAppliedUsd: 0,
      amountDueUsd: 10,
      rate: 100,
      totalBs: 1000,
      couponCode: null,
      creatorCode: null,
      costUsd: 8,
      profitUsd: 2,
    },
    payment: { method: 'pagomovil_bdv', paidBs: 0, attempts: 0 },
    user: { email: CUSTOMER.email, displayName: CUSTOMER.displayName, photoURL: null },
    expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await Promise.all([
    ordersService.payWithWallet(CUSTOMER, orderId),
    ordersService.payWithWallet(CUSTOMER, orderId),
  ]);

  assert.equal(store.get('users/user-wave1').walletBalanceUsd, 40, 'Solo debe debitar $10 una vez');
  assert.equal(dispatchCalls.length, 1, 'Solo debe despachar una vez');
});

test('C-1: verifyPayment rechaza orden con walletRefunded=true', async () => {
  seedBaseFixtures();
  const orderId = 'ord-already-refunded';
  store.set(`orders/${orderId}`, {
    code: 'RF-REF001',
    uid: CUSTOMER.uid,
    gameId: 'free-fire',
    gameName: 'Free Fire',
    productId: 'ff-50usd',
    productName: 'Pack Grande',
    fulfillment: 'auto',
    status: 'awaiting_payment',
    refundedAt: Timestamp.now(),
    pricing: {
      unitUsd: 50,
      quantity: 1,
      subtotalUsd: 50,
      discountUsd: 0,
      totalUsd: 50,
      walletAppliedUsd: 49.99,
      amountDueUsd: 0.01,
      walletRefunded: true,
      rate: 100,
      totalBs: 1,
      couponCode: null,
      creatorCode: null,
      costUsd: 40,
      profitUsd: 10,
    },
    payment: { method: 'pagomovil_bdv', paidBs: 0, attempts: 0 },
    user: { email: CUSTOMER.email, displayName: CUSTOMER.displayName, photoURL: null },
    expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await assert.rejects(
    () => ordersService.verifyPayment(CUSTOMER, orderId, '12345678', '1.2.3.4'),
    /reembolsada|cancelada/i
  );
});

// ---------------------------------------------------------------------------
// C-2: phoneLocks y eliminación de match por playerIds
// ---------------------------------------------------------------------------
test('C-2: phoneLocks rechaza duplicado con 409 (concurrente) y libera lock anterior', async () => {
  seedBaseFixtures();
  store.set('users/user-b', {
    uid: 'user-b',
    email: 'b@gmail.com',
    displayName: 'User B',
    role: 'user',
    phone: null,
    phoneNormalized: null,
  });

  const results = await Promise.allSettled([
    usersService.updateUserPhoneAtomically('user-wave1', '0412-5551122'),
    usersService.updateUserPhoneAtomically('user-b', '04125551122'),
  ]);

  const okRes = results.filter((r) => r.status === 'fulfilled');
  const errRes = results.filter((r) => r.status === 'rejected');
  assert.equal(okRes.length, 1);
  assert.equal(errRes.length, 1);
  assert.equal(errRes[0].reason.status, 409);

  const winnerUid = store.get('phoneLocks/+584125551122').uid;
  assert.ok(['user-wave1', 'user-b'].includes(winnerUid));

  // El ganador cambia de número -> se libera el candado anterior.
  await usersService.updateUserPhoneAtomically(winnerUid, '0414-7778899');
  assert.equal(store.has('phoneLocks/+584125551122'), false);
  assert.equal(store.get('phoneLocks/+584147778899').uid, winnerUid);
});

test('C-2: whatsappSync NO atribuye orden por playerId guardado en users/{attacker}/playerIds', async () => {
  seedBaseFixtures();
  store.set('users/attacker', {
    uid: 'attacker',
    email: 'attacker@gmail.com',
    displayName: 'Attacker',
    role: 'user',
    phone: '+584160001111',
    phoneNormalized: '+584160001111',
    tier: 'hierro',
    stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
  });
  store.set('users/attacker/playerIds/stolen', {
    gameId: 'free-fire',
    playerId: '999888777',
    label: 'Victima',
  });

  const res = await syncWhatsappOrder({
    referencia: '77665544',
    clienteContacto: '04149998888',
    juego: 'Free Fire',
    paqueteNombre: '100 Diamantes',
    playerId: '999888777',
    montoBs: 1000,
    tasaBcv: 1000,
    montoUsd: 1,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
  });

  assert.equal(res.matchedUserId, null);
  const saved = store.get(`orders/${res.orderId}`);
  assert.notEqual(saved.uid, 'attacker');
  assert.equal(saved.uid, 'whatsapp:+584149998888');
});

// ---------------------------------------------------------------------------
// A-1: Separación de campos sensibles config/app -> privateConfig/app
// ---------------------------------------------------------------------------
test('A-1: migrateSensitiveConfigToPrivate y updateConfig aislan alerts, pricing, email y whatsapp.adminNumber', async () => {
  seedBaseFixtures();

  const migrated = await settings.migrateSensitiveConfigToPrivate('test-migration');
  assert.equal(migrated.migrated, true);
  assert.deepEqual(
    migrated.movedFields.sort(),
    ['alerts', 'email', 'pricing', 'whatsapp.adminNumber']
  );

  const pubAfter = store.get('config/app');
  const privAfter = store.get('privateConfig/app');
  assert.equal(pubAfter.alerts, undefined);
  assert.equal(pubAfter.pricing, undefined);
  assert.equal(pubAfter.email, undefined);
  assert.equal(pubAfter.whatsapp.adminNumber, undefined);
  assert.equal(pubAfter.whatsapp.supportNumber, '584122686326');
  assert.equal(privAfter.alerts.webhookUrl, 'https://secret.example/hook');
  assert.equal(privAfter.whatsapp.adminNumber, '584129999999');

  // getConfig sigue devolviendo el AppConfig unificado.
  const cfg = await settings.getConfig({ fresh: true });
  assert.equal(cfg.alerts.webhookUrl, 'https://secret.example/hook');
  assert.equal(cfg.whatsapp.adminNumber, '584129999999');
  assert.equal(cfg.whatsapp.supportNumber, '584122686326');

  // updateConfig no vuelve a filtrar campos privados en config/app.
  await settings.updateConfig(
    { whatsapp: { adminNumber: '584241111111', supportNumber: '584122686326' } },
    'admin-uid'
  );
  assert.equal(store.get('config/app').whatsapp.adminNumber, undefined);
  assert.equal(store.get('privateConfig/app').whatsapp.adminNumber, '584241111111');
});

// ---------------------------------------------------------------------------
// A-3: Candado atómico de cupones en createOrder concurrente
// ---------------------------------------------------------------------------
test('A-3: dos createOrder concurrentes con cupón perUserLimit=1 y usageLimit=1 solo permiten 1 y liberan al cancelar', async () => {
  seedBaseFixtures();
  store.set('coupons/PROMO1', {
    active: true,
    type: 'fixed',
    value: 5,
    minOrderUsd: 1,
    maxDiscountUsd: 5,
    usageLimit: 1,
    usageCount: 0,
    activeReservations: 0,
    perUserLimit: 1,
    gameIds: [],
    productIds: [],
    audience: 'both',
  });

  const profile = await usersService.getProfile(CUSTOMER.uid);
  const input = {
    gameId: 'free-fire',
    productId: 'ff-50usd',
    playerFields: { player_id: '123456789' },
    quantity: 1,
    couponCode: 'PROMO1',
    clientPlatform: 'web',
    paymentMethod: 'pagomovil_bdv',
    useWallet: false,
    ip: '1.2.3.4',
    userAgent: 'test',
  };

  const results = await Promise.allSettled([
    ordersService.createOrder(CUSTOMER, profile, input),
    ordersService.createOrder(CUSTOMER, profile, input),
  ]);

  const created = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(
    created.length,
    1,
    `Solo una orden debe poder reservar el cupón; errores: ${rejected.map((r) => String(r.reason)).join(' | ')}`
  );
  assert.equal(rejected.length, 1);

  const createdOrder = created[0].value;
  assert.equal(createdOrder.pricing.couponCode, 'PROMO1');
  assert.equal(createdOrder.pricing.discountUsd, 5);
  assert.equal(store.get('coupons/PROMO1').activeReservations, 1);

  // Cancelar libera la reserva y permite reutilizar el cupón.
  await ordersService.cancelOrder(CUSTOMER, createdOrder.id);
  assert.equal(store.get('coupons/PROMO1').activeReservations, 0);

  const second = await ordersService.createOrder(CUSTOMER, profile, input);
  assert.equal(second.pricing.couponCode, 'PROMO1');
  assert.equal(store.get('coupons/PROMO1').activeReservations, 1);
});

// ---------------------------------------------------------------------------
// M-1: Candados canónicos en pagos parciales (esParcial)
// ---------------------------------------------------------------------------
test('M-1: pago parcial reserva pabilo_id_* y bank_ref_* y rechaza conflicto con otra orden', async () => {
  seedBaseFixtures();
  const orderId = 'ord-partial-m1';
  store.set(`orders/${orderId}`, {
    code: 'RF-PART01',
    uid: CUSTOMER.uid,
    gameId: 'free-fire',
    gameName: 'Free Fire',
    productId: 'ff-50usd',
    productName: 'Pack Grande',
    fulfillment: 'auto',
    status: 'awaiting_payment',
    pricing: {
      unitUsd: 50,
      quantity: 1,
      subtotalUsd: 50,
      discountUsd: 0,
      totalUsd: 50,
      walletAppliedUsd: 0,
      amountDueUsd: 50,
      rate: 100,
      totalBs: 5000,
      couponCode: null,
      creatorCode: null,
      costUsd: 40,
      profitUsd: 10,
    },
    payment: { method: 'pagomovil_bdv', paidBs: 0, attempts: 0 },
    user: { email: CUSTOMER.email, displayName: CUSTOMER.displayName, photoURL: null },
    expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  // Orden ajena ya tomó el lock canónico pabilo_id_999.
  store.set('paymentRefs/pabilo_id_999', {
    orderId: 'other-order',
    orderCode: 'RF-OTHER1',
    uid: 'other-uid',
    kind: 'pabilo_canonical',
  });

  nextPabiloResult = {
    found: true,
    isNew: true,
    reportedAmount: 1000, // Parcial (< 5000)
    amountVerifiedByProvider: false,
    reportedDate: null,
    message: 'ok',
    raw: { data: { id: 999, bank_reference_id: '00887766' } },
    httpStatus: 200,
  };

  await assert.rejects(
    () => ordersService.verifyPayment(CUSTOMER, orderId, '887766', '1.2.3.4'),
    /RF-OTHER1/
  );
  assert.equal(store.get(`orders/${orderId}`).payment.paidBs, 0, 'No debe acreditar parcial si hay conflicto canónico');

  // Ahora sin conflicto: reserva pabilo_id_1000 y bank_ref_887766
  nextPabiloResult = {
    found: true,
    isNew: true,
    reportedAmount: 1000,
    amountVerifiedByProvider: false,
    reportedDate: null,
    message: 'ok',
    raw: { data: { id: 1000, bank_reference_id: '00887766' } },
    httpStatus: 200,
  };

  await assert.rejects(
    () => ordersService.verifyPayment(CUSTOMER, orderId, '887766', '1.2.3.4'),
    /faltan 4000\.00 Bs/i
  );
  assert.equal(store.get('paymentRefs/pabilo_id_1000').orderId, orderId);
  assert.equal(store.get('paymentRefs/bank_ref_887766').orderId, orderId);
});

// ---------------------------------------------------------------------------
// B-2 & B-3: Sanitización CSV y HTML
// ---------------------------------------------------------------------------
test('B-2: escapeCsvCell neutraliza fórmulas peligrosas (=, +, -, @, tab, cr)', () => {
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(escapeCsvCell('+cmd'), "'+cmd");
  assert.equal(escapeCsvCell('-1+2'), "'-1+2");
  assert.equal(escapeCsvCell('@IMPORT()'), "'@IMPORT()");
  assert.equal(escapeCsvCell('normal,value'), '"normal,value"');
  assert.equal(escapeCsvCell('=HYPERLINK("http://x","y")'), '"\'=HYPERLINK(""http://x"",""y"")"');
});

test('B-3: escapeHtml escapa etiquetas y comillas en correos de tickets', () => {
  assert.equal(
    escapeHtml('<script>alert("xss")</script> & \'test\''),
    '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;'
  );
});
