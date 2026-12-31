const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp, FieldValue } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock with FieldValue.increment / arrayUnion / delete
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    if (value.constructor && value.constructor !== Object) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clone(v);
    }
    return out;
  }
  return value;
}

function getByPath(obj, fieldPath) {
  return fieldPath.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
}

function setByPath(obj, fieldPath, value) {
  const parts = fieldPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!cur[part] || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
      cur[part] = {};
    }
    cur = cur[part];
  }
  const last = parts[parts.length - 1];
  if (isDeleteSentinel(value)) {
    delete cur[last];
  } else if (isIncrementSentinel(value)) {
    const delta = extractIncrementOperand(value);
    cur[last] = (Number(cur[last] ?? 0) || 0) + delta;
  } else if (isServerTimestampSentinel(value)) {
    cur[last] = Timestamp.now();
  } else {
    cur[last] = clone(value);
  }
}

function isIncrementSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor && v.constructor.name === 'NumericIncrementTransform');
}

function isDeleteSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor && v.constructor.name === 'DeleteTransform');
}

function isServerTimestampSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor && v.constructor.name === 'ServerTimestampTransform');
}

function isArrayUnionSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor && v.constructor.name === 'ArrayUnionTransform');
}

function isArrayRemoveSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor && v.constructor.name === 'ArrayRemoveTransform');
}

function extractIncrementOperand(v) {
  if (typeof v.operand === 'number') return v.operand;
  if (typeof v._operand === 'number') return v._operand;
  const serialized = JSON.stringify(v);
  const m = serialized.match(/"operand":(-?\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0;
}

function deepMerge(target, source) {
  const out = clone(target || {});
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (key.includes('.')) {
      setByPath(out, key, value);
      continue;
    }
    if (isDeleteSentinel(value)) {
      delete out[key];
      continue;
    }
    if (isIncrementSentinel(value)) {
      out[key] = (Number(out[key] ?? 0) || 0) + extractIncrementOperand(value);
      continue;
    }
    if (isServerTimestampSentinel(value)) {
      out[key] = Timestamp.now();
      continue;
    }
    if (isArrayUnionSentinel(value)) {
      const existing = Array.isArray(out[key]) ? [...out[key]] : [];
      for (const el of value.elements || []) {
        if (!existing.includes(el)) existing.push(clone(el));
      }
      out[key] = existing;
      continue;
    }
    if (isArrayRemoveSentinel(value)) {
      const existing = Array.isArray(out[key]) ? out[key] : [];
      const toRemove = new Set(value.elements || []);
      out[key] = existing.filter((el) => !toRemove.has(el));
      continue;
    }
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Timestamp) &&
      typeof value.toMillis !== 'function' &&
      value.constructor === Object
    ) {
      const base =
        out[key] &&
        typeof out[key] === 'object' &&
        !Array.isArray(out[key]) &&
        !(out[key] instanceof Timestamp)
          ? out[key]
          : {};
      out[key] = deepMerge(base, value);
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function toComparable(val) {
  if (val && typeof val.toMillis === 'function') return val.toMillis();
  return val;
}

function makeSnap(docPath) {
  const id = docPath.split('/').pop();
  const raw = store.get(docPath);
  const exists = raw !== undefined;
  return {
    id,
    ref: makeDocRef(docPath),
    exists,
    data: () => (exists ? clone(raw) : undefined),
    get: (field) => (exists ? clone(getByPath(raw, field)) : undefined),
  };
}

function makeDocRef(docPath) {
  const id = docPath.split('/').pop();
  return {
    id,
    path: docPath,
    firestore: fakeDb,
    collection: (subName) => makeCollectionRef(`${docPath}/${subName}`),
    get: async () => makeSnap(docPath),
    set: async (data, opts) => {
      if (opts && opts.merge) {
        store.set(docPath, deepMerge(store.get(docPath), data));
      } else {
        store.set(docPath, deepMerge({}, data));
      }
    },
    update: async (data) => {
      if (!store.has(docPath)) throw new Error(`Document not found: ${docPath}`);
      store.set(docPath, deepMerge(store.get(docPath), data));
    },
    delete: async () => {
      store.delete(docPath);
    },
  };
}

function matchesFilter(docData, filter) {
  const actual = toComparable(getByPath(docData, filter.field));
  const expected = filter.op === 'in' ? filter.value.map(toComparable) : toComparable(filter.value);
  switch (filter.op) {
    case '==':
      return actual === expected;
    case 'in':
      return expected.includes(actual);
    case '<=':
      return actual !== undefined && actual <= expected;
    case '>=':
      return actual !== undefined && actual >= expected;
    default:
      throw new Error(`Unsupported op: ${filter.op}`);
  }
}

function makeQuery(colPath, filters = [], orders = [], maxLimit = null) {
  const run = () => {
    const prefix = `${colPath}/`;
    const depth = colPath.split('/').length + 1;
    let docs = [];
    for (const [key, val] of store.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (key.split('/').length !== depth) continue;
      if (filters.every((f) => matchesFilter(val, f))) {
        docs.push(makeSnap(key));
      }
    }
    if (orders.length > 0) {
      docs.sort((a, b) => {
        for (const o of orders) {
          const av = toComparable(getByPath(a.data(), o.field)) ?? 0;
          const bv = toComparable(getByPath(b.data(), o.field)) ?? 0;
          if (av !== bv) return o.dir === 'desc' ? (av < bv ? 1 : -1) : av < bv ? -1 : 1;
        }
        return 0;
      });
    }
    if (typeof maxLimit === 'number') docs = docs.slice(0, maxLimit);
    return {
      docs,
      size: docs.length,
      empty: docs.length === 0,
      forEach: (cb) => docs.forEach(cb),
    };
  };
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], orders, maxLimit),
    orderBy: (field, dir = 'asc') => makeQuery(colPath, filters, [...orders, { field, dir }], maxLimit),
    limit: (n) => makeQuery(colPath, filters, orders, n),
    count: () => ({
      get: async () => ({ data: () => ({ count: run().docs.length }) }),
    }),
    get: async () => run(),
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
    path: colPath,
    doc: (id) => {
      const docId = id ?? `auto_${++autoIdCounter}`;
      return makeDocRef(`${colPath}/${docId}`);
    },
  };
}

const fakeDb = {
  collection: (name) => makeCollectionRef(name),
  runTransaction: async (fn) => {
    let release;
    const prev = txChain;
    txChain = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    const staged = [];
    const tx = {
      get: async (ref) => makeSnap(ref.path),
      set: (ref, data, opts) => {
        staged.push(() => {
          if (opts && opts.merge) {
            store.set(ref.path, deepMerge(store.get(ref.path), data));
          } else {
            store.set(ref.path, deepMerge({}, data));
          }
        });
        return tx;
      },
      update: (ref, data) => {
        staged.push(() => {
          if (!store.has(ref.path)) throw new Error(`Document not found: ${ref.path}`);
          store.set(ref.path, deepMerge(store.get(ref.path), data));
        });
        return tx;
      },
      delete: (ref) => {
        staged.push(() => store.delete(ref.path));
        return tx;
      },
    };
    try {
      const result = await fn(tx);
      for (const op of staged) op();
      return result;
    } finally {
      release();
    }
  },
};

// ---------------------------------------------------------------------------
// Load compiled services with mocked firebase & external providers
// ---------------------------------------------------------------------------
const lib = (rel) => path.join(__dirname, '..', 'lib', rel);
const firebaseModule = require(lib('config/firebase.js'));

firebaseModule.db = fakeDb;
firebaseModule.orders = () => fakeDb.collection('orders');
firebaseModule.games = () => fakeDb.collection('games');
firebaseModule.products = () => fakeDb.collection('products');
firebaseModule.users = () => fakeDb.collection('users');
firebaseModule.coupons = () => fakeDb.collection('coupons');
firebaseModule.couponRedemptions = () => fakeDb.collection('couponRedemptions');
firebaseModule.paymentRefs = () => fakeDb.collection('paymentRefs');
firebaseModule.playerIdCache = () => fakeDb.collection('playerIdCache');
firebaseModule.providerOrders = () => fakeDb.collection('providerOrders');
firebaseModule.auditLogs = () => fakeDb.collection('auditLogs');
firebaseModule.alerts = () => fakeDb.collection('alerts');
firebaseModule.dailyStats = () => fakeDb.collection('stats/daily/days');
firebaseModule.configDoc = () => fakeDb.collection('config').doc('app');
firebaseModule.now = () => Timestamp.now();
firebaseModule.minutesFromNow = (m) => Timestamp.fromMillis(Date.now() + m * 60_000);
firebaseModule.auth = { getUser: async () => ({ email: 'cliente@gmail.com' }) };

const settings = require(lib('services/settings.js'));
const catalog = require(lib('services/catalog.js'));
const centralOne = require(lib('services/centralOne.js'));
const adminAlerts = require(lib('services/adminAlerts.js'));
const orderEmails = require(lib('services/orderEmails.js'));
const notifications = require(lib('services/notifications.js'));
const pushNotifications = require(lib('services/pushNotifications.js'));
const creatorsService = require(lib('services/creators.js'));
const usersService = require(lib('services/users.js'));
const stats = require(lib('services/stats.js'));
const ordersService = require(lib('services/orders.js'));
const dispatchService = require(lib('services/dispatch.js'));
const orderItemLib = require(lib('lib/orderItem.js'));

const defaultConfig = {
  rate: { value: 50, updatedAt: Timestamp.now() },
  pricing: { roundToBs: 0.01 },
  checkout: {
    orderExpiryMinutes: 30,
    maxOpenOrdersPerUser: 10,
    walletEnabled: true,
    referenceMinLength: 4,
    referenceMaxLength: 20,
  },
  features: {
    couponsEnabled: true,
    creatorsEnabled: false,
    manualProductsEnabled: true,
    autoDispatchEnabled: true,
    maintenanceMode: false,
    maintenanceMessage: '',
  },
  bank: { code: '0102', name: 'BDV', idNumber: 'V-123', phone: '04121234567' },
  transfer: { enabled: false, code: '0102', name: 'BDV', idNumber: 'V-123', accountNumber: '0102', accountType: 'Corriente' },
  binancePay: { enabled: false, payId: '' },
  whatsapp: { adminNumber: '584122686326', supportNumber: '584122686326' },
  alerts: { enabled: true, telegramChatId: '99999' },
  email: { enabled: false },
};

settings.getConfig = async () => clone(defaultConfig);
centralOne.getLiveCatalogStockMap = async () => null;
centralOne.resolveProductLiveAvailability = (p) => ({ checked: false, available: p.active, stock: p.stock });
centralOne.checkCentralOneBalance = async () => null;
adminAlerts.checkCentralOneBalance = async () => undefined;
adminAlerts.checkProviderBalance = async () => undefined;
orderEmails.sendOrderEmail = async () => undefined;
notifications.notify = async () => undefined;
pushNotifications.sendOrderPush = async () => undefined;
creatorsService.accrueCommission = async () => undefined;
creatorsService.revertCommission = async () => undefined;
usersService.assertEmailVerified = async () => undefined;
usersService.registerCreatedOrder = async () => undefined;
usersService.registerCompletedPurchase = async () => undefined;
usersService.tierDiscountPercent = async () => 0;

let capturedAlerts = [];
adminAlerts.alert = async (input) => {
  capturedAlerts.push(input);
};

let centralOneCalls = [];
let failNextCentralOne = false;
let failOnPlayerId = null;
let c1OrderCounter = 0;

centralOne.createOrder = async (payload) => {
  centralOneCalls.push(clone(payload));
  if (
    failNextCentralOne ||
    (failOnPlayerId &&
      (payload?.targetPayload?.player_id === failOnPlayerId ||
        payload?.targetPayload?.game_user_id === failOnPlayerId))
  ) {
    failNextCentralOne = false;
    failOnPlayerId = null;
    return {
      success: false,
      orderId: null,
      status: 'failed',
      referenceCode: null,
      httpStatus: 422,
      failureCode: 'rejected',
      failureAction: 'do_not_retry',
      errorMessage: 'Temporalmente no disponible',
      raw: { ok: false, error: 'Temporalmente no disponible' },
    };
  }
  const id = `c1-${++c1OrderCounter}`;
  return {
    success: true,
    orderId: id,
    status: 'completed',
    referenceCode: `REF-${id}`,
    httpStatus: 200,
    raw: { ok: true, order: { id, status: 'completed', pricing: { balance_after: 500 } } },
  };
};

centralOne.getOrder = async (orderId) => ({
  found: true,
  isSuccess: true,
  isPending: false,
  isFailed: false,
  orderId,
  lineStatus: 'completed',
  orderStatus: 'completed',
  referenceCode: `REF-${orderId}`,
  deliveredCount: 0,
  httpStatus: 200,
  raw: { ok: true, order: { id: orderId, status: 'completed' } },
});

const baseUser = {
  uid: 'user-1',
  email: 'cliente@gmail.com',
  emailVerified: true,
  displayName: 'Cliente Test',
  photoURL: null,
  role: 'user',
  isAdmin: false,
  isStaff: false,
  authTime: Math.floor(Date.now() / 1000),
};

const adminUser = {
  uid: 'admin-1',
  email: 'admin@refillstore.com',
  emailVerified: true,
  displayName: 'Admin Test',
  photoURL: null,
  role: 'admin',
  isAdmin: true,
  isStaff: true,
  authTime: Math.floor(Date.now() / 1000),
};

function makeProfile(walletBalanceUsd = 100) {
  return {
    uid: 'user-1',
    email: 'cliente@gmail.com',
    displayName: 'Cliente Test',
    photoURL: null,
    role: 'user',
    tier: 'none',
    banned: false,
    walletBalanceUsd,
    emailVerified: true,
  };
}

function seedCatalog() {
  store.clear();
  capturedAlerts = [];
  centralOneCalls = [];
  failNextCentralOne = false;
  c1OrderCounter = 0;
  catalog.invalidateCatalogCache();

  store.set('config/app', clone(defaultConfig));
  store.set('users/user-1', makeProfile(100));

  // Free Fire (Central One)
  store.set('games/free-fire', {
    name: 'Free Fire',
    apiGameId: 'free-fire',
    provider: 'centralone',
    providerFamily: 'topup',
    active: true,
    playerFields: [{ key: 'playerId', label: 'Player ID', providerField: 'player_id', required: true, pattern: '^\\d{5,15}$' }],
  });
  store.set('products/ff-310', {
    gameId: 'free-fire',
    sku: 'FF-310',
    name: '310 Diamantes',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 310,
    bonus: 31,
    costUsd: 2.0,
    priceUsd: 3.0,
    provider: 'centralone',
    targetFields: ['player_id'],
    calls: [{ packageId: 'c1-ff-310', quantity: 1, provider: 'centralone', targetFields: ['player_id'] }],
    active: true,
    stock: 20,
  });

  // Blood Strike (FazerCards)
  store.set('games/blood-strike', {
    name: 'Blood Strike',
    apiGameId: 'blood_strike',
    provider: 'centralone',
    providerFamily: 'topup',
    active: true,
    playerFields: [{ key: 'playerId', label: 'User ID', providerField: 'player_id', required: true, pattern: '^\\d{5,15}$' }],
  });
  store.set('products/bs-pase', {
    gameId: 'blood-strike',
    sku: 'BS-PASE',
    name: 'Pase Elite',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'special',
    amount: 1,
    bonus: 0,
    costUsd: 3.5,
    priceUsd: 5.0,
    provider: 'centralone',
    calls: [{ packageId: 'fz-bs-pase', quantity: 1, provider: 'centralone', providerGameId: 'blood_strike' }],
    active: true,
    stock: 10,
  });
  store.set('products/bs-bolsa', {
    gameId: 'blood-strike',
    sku: 'BS-BOLSA',
    name: 'Bolsa de la Suerte',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 1,
    bonus: 0,
    costUsd: 1.25,
    priceUsd: 2.0,
    provider: 'centralone',
    calls: [{ packageId: 'fz-bs-bolsa', quantity: 1, provider: 'centralone', providerGameId: 'blood_strike' }],
    active: true,
    stock: 10,
  });

  // Mobile Legends (2-field game: player_id + server_id)
  store.set('games/mobile-legends', {
    name: 'Mobile Legends',
    apiGameId: 'mlbb',
    provider: 'centralone',
    providerFamily: 'topup',
    active: true,
    playerFields: [
      { key: 'playerId', label: 'User ID', providerField: 'player_id', required: true, pattern: '^\\d{5,15}$' },
      { key: 'zoneId', label: 'Zone ID', providerField: 'player_id2', required: true, pattern: '^\\d{3,6}$' },
    ],
  });
  store.set('products/ml-86', {
    gameId: 'mobile-legends',
    sku: 'ML-86',
    name: '86 Diamantes',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 86,
    bonus: 0,
    costUsd: 1.0,
    priceUsd: 1.5,
    provider: 'centralone',
    calls: [{ packageId: 'fz-ml-86', quantity: 1, provider: 'centralone', providerGameId: 'mlbb' }],
    active: true,
    stock: null,
  });
  store.set('products/ml-172', {
    gameId: 'mobile-legends',
    sku: 'ML-172',
    name: '172 Diamantes',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 172,
    bonus: 0,
    costUsd: 2.0,
    priceUsd: 3.0,
    provider: 'centralone',
    calls: [{ packageId: 'fz-ml-172', quantity: 1, provider: 'centralone', providerGameId: 'mlbb' }],
    active: true,
    stock: null,
  });

  // Streaming Netflix (Manual)
  store.set('games/streaming-netflix', {
    name: 'Netflix',
    apiGameId: null,
    provider: 'manual',
    providerFamily: 'streaming',
    active: true,
    playerFields: [{ key: 'deliveryEmail', label: 'Correo', providerField: 'player_id', required: true, pattern: '.+@.+' }],
  });
  store.set('products/netflix-1m', {
    gameId: 'streaming-netflix',
    sku: 'NF-1M',
    name: 'Pantalla Netflix 1 Mes',
    fulfillment: 'manual',
    manualFlow: 'notify',
    kind: 'package',
    amount: 1,
    bonus: 0,
    costUsd: 1.8,
    priceUsd: 4.0,
    provider: 'manual',
    requiresDeliveryEmail: true,
    calls: [],
    active: true,
    stock: null,
  });

  // Free Fire-only coupon (20%)
  store.set('coupons/FF20', {
    code: 'FF20',
    description: '20% en Free Fire',
    type: 'percent',
    value: 20,
    minOrderUsd: 1,
    maxDiscountUsd: null,
    usageLimit: 10,
    usageCount: 0,
    activeReservations: 0,
    perUserLimit: 2,
    validFrom: null,
    validUntil: null,
    gameIds: ['free-fire'],
    productIds: [],
    audience: 'both',
    active: true,
  });
}

// ---------------------------------------------------------------------------
// 1. Retrocompatibilidad single-item legacy (refill-app v1.5.8+30)
// ---------------------------------------------------------------------------
test('1) Retrocompatibilidad: payload single-item legacy crea y despacha sin cambios', async () => {
  seedCatalog();
  const order = await ordersService.createOrder(baseUser, makeProfile(100), {
    gameId: 'free-fire',
    productId: 'ff-310',
    playerFields: { playerId: '111222333' },
    quantity: 1,
    useWallet: true,
    ip: '127.0.0.1',
    userAgent: 'refill-app/1.5.8+30',
  });

  assert.equal(order.isCartOrder, undefined);
  assert.equal(order.items, undefined);
  assert.equal(order.gameId, 'free-fire');
  assert.equal(order.productId, 'ff-310');
  assert.equal(order.playerId, '111222333');
  assert.equal(order.status, 'completed');
  assert.equal(order.pricing.totalUsd, 3);
  assert.equal(order.pricing.costUsd, 2);
  assert.equal(centralOneCalls.length, 1);
  assert.equal(centralOneCalls[0].targetPayload.player_id, '111222333');
});

// ---------------------------------------------------------------------------
// 2. Carrito mismo juego + anti-cantidad única + anti multi-ID
// ---------------------------------------------------------------------------
test('2) Carrito mismo juego: Blood Strike Pase x1 + Bolsa x2 genera 3 llamadas y costo exacto; soporta multi-ID/multi-serverId y rechaza cantidad única duplicada', async () => {
  seedCatalog();
  const order = await ordersService.createCartOrder(baseUser, makeProfile(100), {
    items: [
      { gameId: 'blood-strike', productId: 'bs-pase', quantity: 1, playerId: '999888777' },
      { gameId: 'blood-strike', productId: 'bs-bolsa', quantity: 2, playerId: '999888777' },
    ],
    useWallet: false,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  assert.equal(order.isCartOrder, true);
  assert.equal(order.gameId, 'blood-strike');
  assert.equal(order.playerId, '999888777');
  assert.equal(order.items.length, 2);
  assert.equal(order.pricing.subtotalUsd, 9.0);
  assert.equal(order.pricing.totalUsd, 9.0);
  assert.equal(order.pricing.costUsd, 6.0); // 3.5 + (1.25 * 2)
  assert.equal(order.pricing.profitUsd, 3.0);
  assert.equal(order.dispatch.calls.length, 3);
  assert.equal(order.dispatch.calls[0].itemId, 'item-1');
  assert.equal(order.dispatch.calls[1].itemId, 'item-2');
  assert.equal(order.dispatch.calls[2].itemId, 'item-2');
  const sumCallCost = order.dispatch.calls.reduce((s, c) => s + Number(c.costUsd || 0), 0);
  assert.equal(Number(sumCallCost.toFixed(2)), 6.0);

  // toCustomerOrder nunca expone costos ni ganancias por ítem
  const customerOrder = ordersService.toCustomerOrder(order);
  assert.equal(customerOrder.items[0].unitCostUsd, undefined);
  assert.equal(customerOrder.items[0].costUsd, undefined);
  assert.equal(customerOrder.items[0].profitUsd, undefined);

  // quantity > 1 en pase único -> HTTP 400
  await assert.rejects(
    () =>
      ordersService.createCartOrder(baseUser, makeProfile(100), {
        items: [{ gameId: 'blood-strike', productId: 'bs-pase', quantity: 2, playerId: '999888777' }],
        ip: '127.0.0.1',
        userAgent: 'test',
      }),
    (err) => err.status === 400
  );

  // Mismo pase único partido en dos líneas -> HTTP 400
  await assert.rejects(
    () =>
      ordersService.createCartOrder(baseUser, makeProfile(100), {
        items: [
          { gameId: 'blood-strike', productId: 'bs-pase', quantity: 1, playerId: '999888777' },
          { gameId: 'blood-strike', productId: 'bs-pase', quantity: 1, playerId: '999888777' },
        ],
        ip: '127.0.0.1',
        userAgent: 'test',
      }),
    (err) => err.status === 400
  );

  // Dos playerId distintos para Blood Strike -> permitido en carrito multicuenta con llamadas separadas
  const multiBsOrder = await ordersService.createCartOrder(baseUser, makeProfile(100), {
    items: [
      { gameId: 'blood-strike', productId: 'bs-pase', quantity: 1, playerId: '999888777' },
      { gameId: 'blood-strike', productId: 'bs-bolsa', quantity: 1, playerId: '111222333' },
    ],
    ip: '127.0.0.1',
    userAgent: 'test',
  });
  assert.equal(multiBsOrder.items.length, 2);
  assert.equal(multiBsOrder.items[0].playerId, '999888777');
  assert.equal(multiBsOrder.items[1].playerId, '111222333');
  assert.deepEqual(
    multiBsOrder.dispatch.calls.map((c) => c.playerId),
    ['999888777', '111222333']
  );
  assert.equal(multiBsOrder.playerId, '999888777 | 111222333');
  assert.deepEqual(multiBsOrder.playerFields, {});

  // Dos serverId distintos para Mobile Legends -> permitido en carrito multicuenta con serverId preservado por llamada
  const multiMlOrder = await ordersService.createCartOrder(baseUser, makeProfile(100), {
    items: [
      { gameId: 'mobile-legends', productId: 'ml-86', quantity: 1, playerId: '55566677', serverId: '1234' },
      { gameId: 'mobile-legends', productId: 'ml-172', quantity: 1, playerId: '55566677', serverId: '5678' },
    ],
    ip: '127.0.0.1',
    userAgent: 'test',
  });
  assert.equal(multiMlOrder.items.length, 2);
  assert.deepEqual(
    multiMlOrder.dispatch.calls.map((c) => `${c.playerId}:${c.serverId}`),
    ['55566677:1234', '55566677:5678']
  );
  assert.equal(multiMlOrder.playerId, '55566677 (1234) | 55566677 (5678)');
  assert.deepEqual(multiMlOrder.playerFields, {});
});

// ---------------------------------------------------------------------------
// 3. Carrito multi-juego automático + retrySingleCall respeta provider/playerId
// ---------------------------------------------------------------------------
test('3) Carrito multi-juego automático: despacha por proveedor/ID y retrySingleCall respeta call.provider y call.playerId', async () => {
  seedCatalog();
  failOnPlayerId = '999888777';

  const order = await ordersService.createCartOrder(baseUser, makeProfile(100), {
    items: [
      { gameId: 'free-fire', productId: 'ff-310', quantity: 1, playerId: '111222333' },
      { gameId: 'blood-strike', productId: 'bs-bolsa', quantity: 1, playerId: '999888777' },
    ],
    useWallet: true,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  assert.equal(order.gameId, 'multi');
  assert.equal(order.playerId.includes(','), false);
  assert.equal(order.status, 'in_review');
  assert.equal(centralOneCalls.length, 2);
  assert.equal(centralOneCalls[0].targetPayload.player_id, '111222333');
  assert.equal(centralOneCalls[1].targetPayload.game_user_id ?? centralOneCalls[1].targetPayload.player_id, '999888777');
  assert.equal(order.items[0].status, 'completed');
  assert.equal(order.items[1].status, 'failed');

  // Reintentar solo la llamada #1 (Blood Strike)
  const retryResult = await ordersService.retryDispatchCall(adminUser, order.id, 1);
  assert.equal(retryResult.order.status, 'completed');
  assert.equal(centralOneCalls.length, 3);
  assert.equal(centralOneCalls[2].targetPayload.game_user_id ?? centralOneCalls[2].targetPayload.player_id, '999888777');
  assert.equal(retryResult.order.items[0].status, 'completed');
  assert.equal(retryResult.order.items[1].status, 'completed');
});

// ---------------------------------------------------------------------------
// 4. Carrito mixto (Auto + Manual)
// ---------------------------------------------------------------------------
test('4) Carrito mixto (Auto + Manual): despacha auto, deja manual_pending, alerta admin y cierra al completar ítem manual', async () => {
  seedCatalog();
  const order = await ordersService.createCartOrder(baseUser, makeProfile(100), {
    items: [
      { gameId: 'free-fire', productId: 'ff-310', quantity: 1, playerId: '111222333' },
      {
        gameId: 'streaming-netflix',
        productId: 'netflix-1m',
        quantity: 1,
        deliveryEmail: 'streaming@gmail.com',
        manualData: { perfil: 'Perfil 1' },
      },
    ],
    useWallet: true,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  assert.equal(centralOneCalls.length, 1);
  assert.equal(order.status, 'awaiting_manual');
  assert.notEqual(order.status, 'completed');
  assert.equal(order.metricsAccounted, undefined);
  assert.equal(order.items[0].status, 'completed');
  assert.equal(order.items[1].status, 'manual_pending');
  assert.equal(order.items[1].manualData.perfil, 'Perfil 1');

  const mixedAlert = capturedAlerts.find((a) => a.kind === 'manual_order');
  assert.ok(mixedAlert, 'Debe disparar alerta manual_order al admin');
  assert.match(mixedAlert.body, /Entregados automáticamente/i);
  assert.match(mixedAlert.body, /310 Diamantes/);
  assert.match(mixedAlert.body, /Pendientes de entrega manual/i);
  assert.match(mixedAlert.body, /Pantalla Netflix 1 Mes/);
  assert.match(mixedAlert.body, /streaming@gmail\.com/);

  // Antes de cerrar el manual, no se contabiliza como completedOrders en stats
  const dayKey = stats.dayKey();
  assert.equal(store.get(`stats/daily/days/${dayKey}`)?.completedOrders ?? 0, 0);

  // Admin completa solo el ítem manual -> cierra la orden completa
  const closed = await ordersService.completeCartItem(adminUser, order.id, 'item-2', 'Perfil enviado');
  assert.equal(closed.status, 'completed');
  assert.equal(closed.estado, 'COMPLETADO');
  assert.equal(closed.metricsAccounted, true);
  assert.equal(closed.items[0].status, 'completed');
  assert.equal(closed.items[1].status, 'completed');

  const dayStats = store.get(`stats/daily/days/${dayKey}`);
  assert.equal(dayStats.completedOrders, 1);
  assert.equal(dayStats.byGame['free-fire'].revenueUsd, 3);
  assert.equal(dayStats.byGame['streaming-netflix'].revenueUsd, 4);
  assert.equal(dayStats.byGame.multi, undefined);
});

// ---------------------------------------------------------------------------
// 5. Cupón restringido por juego en carrito mixto
// ---------------------------------------------------------------------------
test('5) Cupón por juego (FF20) en carrito mixto descuenta solo sobre Free Fire y cuadra al centavo', async () => {
  seedCatalog();
  const order = await ordersService.createCartOrder(baseUser, makeProfile(100), {
    items: [
      { gameId: 'free-fire', productId: 'ff-310', quantity: 1, playerId: '111222333' },
      { gameId: 'blood-strike', productId: 'bs-bolsa', quantity: 1, playerId: '999888777' },
      {
        gameId: 'streaming-netflix',
        productId: 'netflix-1m',
        quantity: 1,
        deliveryEmail: 'streaming@gmail.com',
      },
    ],
    couponCode: 'FF20',
    useWallet: false,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  // 20% de $3.00 (Free Fire) = $0.60; Blood Strike ($2) y Netflix ($4) = $0 descuento
  assert.equal(order.pricing.subtotalUsd, 9.0);
  assert.equal(order.pricing.discountUsd, 0.6);
  assert.equal(order.pricing.totalUsd, 8.4);
  assert.equal(order.pricing.costUsd, 5.05); // 2.0 + 1.25 + 1.80
  assert.equal(order.pricing.profitUsd, 3.35);

  const ffItem = order.items.find((i) => i.gameId === 'free-fire');
  const bsItem = order.items.find((i) => i.gameId === 'blood-strike');
  const nfItem = order.items.find((i) => i.gameId === 'streaming-netflix');
  assert.equal(ffItem.discountUsd, 0.6);
  assert.equal(ffItem.totalUsd, 2.4);
  assert.equal(ffItem.profitUsd, 0.4);
  assert.equal(bsItem.discountUsd, 0);
  assert.equal(bsItem.totalUsd, 2.0);
  assert.equal(nfItem.discountUsd, 0);
  assert.equal(nfItem.totalUsd, 4.0);

  const sumTotals = Number(order.items.reduce((s, i) => s + i.totalUsd, 0).toFixed(2));
  assert.equal(sumTotals, order.pricing.totalUsd);
  const sumProfits = Number(order.items.reduce((s, i) => s + i.profitUsd, 0).toFixed(2));
  assert.equal(sumProfits, order.pricing.profitUsd);
});

// ---------------------------------------------------------------------------
// 6. Estadísticas (stats.ts): +1 global y desglose exacto sin "multi"
// ---------------------------------------------------------------------------
test('6) stats.ts: orden multi-juego suma +1 global y reparte exactamente byGame y byProduct sin clave multi', async () => {
  seedCatalog();
  const fakeCartOrder = {
    id: 'cart-stat-1',
    code: 'RF-STAT1',
    isCartOrder: true,
    gameId: 'multi',
    productId: 'cart',
    pricing: {
      unitUsd: 9,
      quantity: 4,
      subtotalUsd: 9,
      discountUsd: 0.6,
      totalUsd: 8.4,
      totalBs: 420,
      costUsd: 5.75,
      profitUsd: 2.65,
      rate: 50,
      walletAppliedUsd: 0,
      amountDueUsd: 8.4,
      couponCode: 'FF20',
      creatorCode: null,
    },
    items: [
      {
        itemId: 'item-1',
        gameId: 'free-fire',
        productId: 'ff-310',
        quantity: 1,
        totalUsd: 2.4,
        costUsd: 2.0,
        profitUsd: 0.4,
        status: 'completed',
      },
      {
        itemId: 'item-2',
        gameId: 'blood-strike',
        productId: 'bs-bolsa',
        quantity: 2,
        totalUsd: 4.0,
        costUsd: 2.5,
        profitUsd: 1.5,
        status: 'completed',
      },
      {
        itemId: 'item-3',
        gameId: 'blood-strike',
        productId: 'bs-extra',
        quantity: 1,
        totalUsd: 2.0,
        costUsd: 1.25,
        profitUsd: 0.75,
        status: 'completed',
      },
    ],
  };

  await stats.trackEvent({ type: 'order_created', order: fakeCartOrder });
  await stats.trackEvent({ type: 'order_completed', order: fakeCartOrder });

  const key = stats.dayKey();
  const doc = store.get(`stats/daily/days/${key}`);
  assert.equal(doc.orders, 1);
  assert.equal(doc.completedOrders, 1);
  assert.equal(doc.revenueUsd, 8.4);
  assert.equal(doc.costUsd, 5.75);
  assert.equal(doc.profitUsd, 2.65);

  assert.equal(doc.byGame.multi, undefined);
  assert.equal(doc.byProduct.cart, undefined);

  assert.deepEqual(doc.byGame['free-fire'], { orders: 1, revenueUsd: 2.4, costUsd: 2.0, profitUsd: 0.4 });
  assert.deepEqual(doc.byGame['blood-strike'], { orders: 3, revenueUsd: 6.0, costUsd: 3.75, profitUsd: 2.25 });
  assert.deepEqual(doc.byProduct['ff-310'], { orders: 1, revenueUsd: 2.4, costUsd: 2.0, profitUsd: 0.4 });
  assert.deepEqual(doc.byProduct['bs-bolsa'], { orders: 2, revenueUsd: 4.0, costUsd: 2.5, profitUsd: 1.5 });
  assert.deepEqual(doc.byProduct['bs-extra'], { orders: 1, revenueUsd: 2.0, costUsd: 1.25, profitUsd: 0.75 });

  const sumByGameRev = Object.values(doc.byGame).reduce((s, g) => s + g.revenueUsd, 0);
  const sumByGameCost = Object.values(doc.byGame).reduce((s, g) => s + g.costUsd, 0);
  const sumByGameProfit = Object.values(doc.byGame).reduce((s, g) => s + g.profitUsd, 0);
  assert.equal(Number(sumByGameRev.toFixed(2)), doc.revenueUsd);
  assert.equal(Number(sumByGameCost.toFixed(2)), doc.costUsd);
  assert.equal(Number(sumByGameProfit.toFixed(2)), doc.profitUsd);

  // Helpers de formato
  assert.equal(
    orderItemLib.shortOrderItem({
      productName: 'ignored',
      pricing: { quantity: 4 },
      isCartOrder: true,
      items: [
        { productName: 'Pase', quantity: 1 },
        { productName: 'Oro', quantity: 2 },
        { productName: 'Netflix', quantity: 1 },
      ],
    }),
    'Pase + 2× Oro (+1 más)'
  );
  assert.equal(
    orderItemLib.describeOrderItem({
      productName: '100 + 10 Diamantes',
      productAmount: 100,
      productBonus: 10,
      pricing: { quantity: 2 },
    }),
    '2× 100 + 10 Diamantes (200 + 20 en total)'
  );
});
