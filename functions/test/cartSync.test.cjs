const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;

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
    collection: (sub) => makeCollectionRef(`${docPath}/${sub}`),
    get: async () => makeSnap(docPath),
    set: async (data, opts) => {
      if (opts && opts.merge) {
        store.set(docPath, { ...(store.get(docPath) || {}), ...clone(data) });
      } else {
        store.set(docPath, clone(data));
      }
    },
    update: async (data) => {
      if (!store.has(docPath)) throw new Error(`Missing ${docPath}`);
      store.set(docPath, { ...(store.get(docPath) || {}), ...clone(data) });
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
    case '==': return actual === expected;
    case 'in': return expected.includes(actual);
    case '<=': return actual !== undefined && actual <= expected;
    case '>=': return actual !== undefined && actual >= expected;
    default: throw new Error(`Unsupported op ${filter.op}`);
  }
}

function makeQuery(colPath, filters = [], maxLimit = null) {
  const run = () => {
    const prefix = `${colPath}/`;
    const depth = colPath.split('/').length + 1;
    let docs = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (k.split('/').length !== depth) continue;
      if (filters.every((f) => matchesFilter(v, f))) docs.push(makeSnap(k));
    }
    if (typeof maxLimit === 'number') docs = docs.slice(0, maxLimit);
    return { docs, size: docs.length, empty: docs.length === 0 };
  };
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], maxLimit),
    orderBy: () => makeQuery(colPath, filters, maxLimit),
    limit: (n) => makeQuery(colPath, filters, n),
    count: () => ({ get: async () => ({ data: () => ({ count: run().docs.length }) }) }),
    get: async () => run(),
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
    path: colPath,
    doc: (id) => makeDocRef(`${colPath}/${id ?? `auto_${++autoIdCounter}`}`),
  };
}

const fakeDb = {
  collection: (name) => makeCollectionRef(name),
  runTransaction: async (fn) => {
    const staged = [];
    const tx = {
      get: async (ref) => makeSnap(ref.path),
      set: (ref, data, opts) => {
        staged.push(() => {
          if (opts && opts.merge) {
            store.set(ref.path, { ...(store.get(ref.path) || {}), ...clone(data) });
          } else {
            store.set(ref.path, clone(data));
          }
        });
        return tx;
      },
      update: (ref, data) => {
        staged.push(() => store.set(ref.path, { ...(store.get(ref.path) || {}), ...clone(data) }));
        return tx;
      },
      delete: (ref) => {
        staged.push(() => store.delete(ref.path));
        return tx;
      },
    };
    const res = await fn(tx);
    for (const op of staged) op();
    return res;
  },
};

// ---------------------------------------------------------------------------
// Load compiled modules with mocked firebase & auth
// ---------------------------------------------------------------------------
const lib = (rel) => path.join(__dirname, '..', 'lib', rel);
const firebaseModule = require(lib('config/firebase.js'));

firebaseModule.db = fakeDb;
firebaseModule.userCarts = () => fakeDb.collection('userCarts');
firebaseModule.orders = () => fakeDb.collection('orders');
firebaseModule.games = () => fakeDb.collection('games');
firebaseModule.products = () => fakeDb.collection('products');
firebaseModule.users = () => fakeDb.collection('users');
firebaseModule.rateLimits = () => fakeDb.collection('rateLimits');
firebaseModule.playerIdCache = () => fakeDb.collection('playerIdCache');
firebaseModule.auditLogs = () => fakeDb.collection('auditLogs');
firebaseModule.dailyStats = () => fakeDb.collection('stats/daily/days');
firebaseModule.configDoc = () => fakeDb.collection('config').doc('app');
firebaseModule.now = () => Timestamp.now();
firebaseModule.minutesFromNow = (m) => Timestamp.fromMillis(Date.now() + m * 60_000);
firebaseModule.auth = {
  verifyIdToken: async (token) => {
    if (token === 'token-a') return { uid: 'user-a', email: 'a@gmail.com', email_verified: true, name: 'User A', auth_time: 100 };
    if (token === 'token-b') return { uid: 'user-b', email: 'b@gmail.com', email_verified: true, name: 'User B', auth_time: 100 };
    throw new Error('invalid token');
  },
};

const userCartsService = require(lib('services/userCarts.js'));
const { createApp } = require(lib('app.js'));
const settings = require(lib('services/settings.js'));
const catalog = require(lib('services/catalog.js'));
const centralOne = require(lib('services/centralOne.js'));
const usersService = require(lib('services/users.js'));
const ordersService = require(lib('services/orders.js'));

const defaultConfig = {
  rate: { value: 50, updatedAt: Timestamp.now() },
  pricing: { roundToBs: 0.01 },
  checkout: { orderExpiryMinutes: 30, maxOpenOrdersPerUser: 10, walletEnabled: true, referenceMinLength: 4, referenceMaxLength: 20 },
  features: { couponsEnabled: true, creatorsEnabled: false, manualProductsEnabled: true, autoDispatchEnabled: true, maintenanceMode: false, maintenanceMessage: '' },
  bank: { code: '0102', name: 'BDV', idNumber: 'V-123', phone: '04121234567' },
  transfer: { enabled: false, code: '0102', name: 'BDV', idNumber: 'V-123', accountNumber: '0102', accountType: 'Corriente' },
  binancePay: { enabled: false, payId: '' },
  whatsapp: { adminNumber: '584122686326', supportNumber: '584122686326' },
  alerts: { enabled: false },
  email: { enabled: false },
};

settings.getConfig = async () => clone(defaultConfig);
centralOne.getLiveCatalogStockMap = async () => null;
centralOne.resolveProductLiveAvailability = (p) => ({ checked: false, available: p.active, stock: p.stock });
usersService.assertEmailVerified = async () => undefined;
usersService.registerCreatedOrder = async () => undefined;
usersService.tierDiscountPercent = async () => 0;

function sampleCart(overrides = {}) {
  return {
    items: [
      {
        gameId: 'free-fire',
        gameName: 'Free Fire',
        gameSlug: 'free-fire',
        gameImage: 'https://example.com/ff.png',
        productId: 'ff-310',
        productName: '310 Diamantes',
        unitPriceUsd: 3.0,
        quantity: 2,
        maxQuantity: 10,
        fulfillmentType: 'auto',
      },
    ],
    accountsByGame: {
      'free-fire': {
        playerId: '7008181939',
        serverId: '',
        playerNickname: 'Layan',
        playerFields: { playerId: '7008181939' },
        verified: true,
        verifiedRegion: 'LATAM Norte',
        verifiedProfile: {
          uid: '7008181939',
          nickname: 'Layan',
          level: 74,
          avatarUrl: 'https://cdn.jsdelivr.net/gh/AfnanTawsif/ff-catalog@main/Item-icons/902050005.webp',
        },
        deliveryEmail: '',
        targetEmail: '',
        contactPhone: '',
        manualData: {},
      },
    },
    ...overrides,
  };
}

async function callApi(app, { method, path: reqPath, token, body }) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'node-test-cart-sync',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, body: json };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('1) PUT/GET /api/cart guarda y devuelve carrito con expiresAt = createdAt + 24h', async () => {
  store.clear();
  const app = createApp();
  const putRes = await callApi(app, {
    method: 'PUT',
    path: '/api/cart',
    token: 'token-a',
    body: sampleCart(),
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.ok, true);
  const saved = putRes.body.data.cart;
  assert.equal(saved.items.length, 1);
  assert.equal(saved.expiresAt - saved.createdAt, userCartsService.CART_TTL_MS);
  assert.equal(saved.accountsByGame['free-fire'].verifiedProfile.uid, '7008181939');

  const getRes = await callApi(app, { method: 'GET', path: '/api/cart', token: 'token-a' });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.data.expired, false);
  assert.equal(getRes.body.data.cart.items[0].quantity, 2);
  assert.equal(getRes.body.data.cart.createdAt, saved.createdAt);
  assert.equal(getRes.body.data.cart.expiresAt, saved.expiresAt);
});

test('2) PUT subsecuente dentro de 24h preserva createdAt y expiresAt originales', async () => {
  store.clear();
  const app = createApp();
  const first = await callApi(app, { method: 'PUT', path: '/api/cart', token: 'token-a', body: sampleCart() });
  const originalCreated = first.body.data.cart.createdAt;
  const originalExpires = first.body.data.cart.expiresAt;

  // Simula 2 horas transcurridas (sigue vigente)
  const doc = store.get('userCarts/user-a');
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  doc.createdAt = Timestamp.fromMillis(twoHoursAgo);
  doc.expiresAt = Timestamp.fromMillis(twoHoursAgo + userCartsService.CART_TTL_MS);
  store.set('userCarts/user-a', doc);

  const updatedPayload = sampleCart();
  updatedPayload.items[0].quantity = 3;
  const second = await callApi(app, { method: 'PUT', path: '/api/cart', token: 'token-a', body: updatedPayload });
  assert.equal(second.status, 200);
  assert.equal(second.body.data.cart.items[0].quantity, 3);
  assert.equal(second.body.data.cart.createdAt, twoHoursAgo);
  assert.equal(second.body.data.cart.expiresAt, twoHoursAgo + userCartsService.CART_TTL_MS);
  assert.notEqual(second.body.data.cart.createdAt, originalCreated);
  assert.notEqual(second.body.data.cart.expiresAt, originalExpires);
});

test('3) GET /api/cart con expiresAt <= now devuelve cart: null, expired: true y borra doc', async () => {
  store.clear();
  const expiredAt = Date.now() - 1000;
  store.set('userCarts/user-a', {
    uid: 'user-a',
    ...sampleCart(),
    createdAt: Timestamp.fromMillis(expiredAt - userCartsService.CART_TTL_MS),
    updatedAt: Timestamp.fromMillis(expiredAt - 5000),
    expiresAt: Timestamp.fromMillis(expiredAt),
  });

  const app = createApp();
  const getRes = await callApi(app, { method: 'GET', path: '/api/cart', token: 'token-a' });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.data.cart, null);
  assert.equal(getRes.body.data.expired, true);
  assert.equal(store.has('userCarts/user-a'), false);
});

test('4) Seguridad: sin auth -> 401; usuario B aislado del carrito de usuario A', async () => {
  store.clear();
  const app = createApp();

  const noAuthGet = await callApi(app, { method: 'GET', path: '/api/cart' });
  assert.equal(noAuthGet.status, 401);
  const noAuthPut = await callApi(app, { method: 'PUT', path: '/api/cart', body: sampleCart() });
  assert.equal(noAuthPut.status, 401);
  const noAuthDel = await callApi(app, { method: 'DELETE', path: '/api/cart' });
  assert.equal(noAuthDel.status, 401);

  // Usuario A guarda carrito
  await callApi(app, { method: 'PUT', path: '/api/cart', token: 'token-a', body: sampleCart() });

  // Usuario B lee vacío y borrar B no toca a A
  const getB = await callApi(app, { method: 'GET', path: '/api/cart', token: 'token-b' });
  assert.equal(getB.status, 200);
  assert.equal(getB.body.data.cart, null);
  await callApi(app, { method: 'DELETE', path: '/api/cart', token: 'token-b' });
  assert.equal(store.has('userCarts/user-a'), true);

  const getA = await callApi(app, { method: 'GET', path: '/api/cart', token: 'token-a' });
  assert.equal(getA.body.data.cart.items.length, 1);
});

test('5) createCartOrder elimina userCarts/{uid} automáticamente al crear la orden', async () => {
  store.clear();
  catalog.invalidateCatalogCache();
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
  await userCartsService.saveUserCart('user-a', sampleCart());
  assert.equal(store.has('userCarts/user-a'), true);

  const order = await ordersService.createCartOrder(
    { uid: 'user-a', email: 'a@gmail.com', emailVerified: true, displayName: 'User A', photoURL: null, role: 'user', isAdmin: false, isStaff: false, authTime: 100 },
    { uid: 'user-a', email: 'a@gmail.com', displayName: 'User A', photoURL: null, role: 'user', tier: 'none', banned: false, walletBalanceUsd: 0, emailVerified: true },
    { items: [{ gameId: 'free-fire', productId: 'ff-310', quantity: 1, playerId: '7008181939' }], useWallet: false, ip: '127.0.0.1', userAgent: 'test' }
  );

  assert.equal(order.isCartOrder, true);
  assert.equal(store.has('userCarts/user-a'), false);
});

test('6) cleanupExpiredCarts purga solo carritos vencidos y preserva los vigentes', async () => {
  store.clear();
  const nowMs = Date.now();
  store.set('userCarts/expired-1', {
    uid: 'expired-1',
    ...sampleCart(),
    createdAt: Timestamp.fromMillis(nowMs - 25 * 3600_000),
    updatedAt: Timestamp.fromMillis(nowMs - 25 * 3600_000),
    expiresAt: Timestamp.fromMillis(nowMs - 3600_000),
  });
  store.set('userCarts/active-1', {
    uid: 'active-1',
    ...sampleCart(),
    createdAt: Timestamp.fromMillis(nowMs - 1000),
    updatedAt: Timestamp.fromMillis(nowMs - 1000),
    expiresAt: Timestamp.fromMillis(nowMs + 23 * 3600_000),
  });

  const deleted = await userCartsService.cleanupExpiredCarts(100);
  assert.equal(deleted, 1);
  assert.equal(store.has('userCarts/expired-1'), false);
  assert.equal(store.has('userCarts/active-1'), true);
});

test('7) createCartOrder soporta múltiples IDs distintos del mismo juego y mismo producto sin mezclar destinatarios', async () => {
  store.clear();
  catalog.invalidateCatalogCache();
  store.set('games/free-fire', {
    name: 'Free Fire LATAM',
    apiGameId: 'free-fire',
    provider: 'centralone',
    providerFamily: 'topup',
    active: true,
    playerFields: [{ key: 'playerId', label: 'Player ID', providerField: 'player_id', required: true, pattern: '^\\d{5,15}$' }],
  });
  store.set('products/ff-110', {
    gameId: 'free-fire',
    sku: 'FF-110',
    name: '110 Diamantes',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 110,
    bonus: 11,
    costUsd: 0.7,
    priceUsd: 1.0,
    provider: 'centralone',
    targetFields: ['player_id'],
    calls: [{ packageId: 'c1-ff-110', quantity: 1, provider: 'centralone', targetFields: ['player_id'] }],
    active: true,
    stock: 20,
  });

  const order = await ordersService.createCartOrder(
    { uid: 'user-a', email: 'a@gmail.com', emailVerified: true, displayName: 'User A', photoURL: null, role: 'user', isAdmin: false, isStaff: false, authTime: 100 },
    { uid: 'user-a', email: 'a@gmail.com', displayName: 'User A', photoURL: null, role: 'user', tier: 'none', banned: false, walletBalanceUsd: 0, emailVerified: true },
    {
      items: [
        {
          gameId: 'free-fire',
          productId: 'ff-110',
          quantity: 1,
          playerId: '12390722218 ',
          playerNickname: '9ŁÙçKy',
          playerFields: { playerId: '12390722218 ' },
        },
        {
          gameId: 'free-fire',
          productId: 'ff-110',
          quantity: 2,
          playerId: '13645024082',
          playerNickname: 'InsanoYletal',
          playerFields: { playerId: '13645024082' },
        },
      ],
      useWallet: false,
      ip: '127.0.0.1',
      userAgent: 'test',
    }
  );

  assert.equal(order.isCartOrder, true);
  assert.equal(order.items.length, 2);
  assert.equal(order.items[0].playerId, '12390722218');
  assert.equal(order.items[0].playerNickname, '9ŁÙçKy');
  assert.equal(order.items[0].quantity, 1);
  assert.equal(order.items[0].subtotalUsd, 1.0);
  assert.equal(order.items[1].playerId, '13645024082');
  assert.equal(order.items[1].playerNickname, 'InsanoYletal');
  assert.equal(order.items[1].quantity, 2);
  assert.equal(order.items[1].subtotalUsd, 2.0);
  assert.equal(order.pricing.quantity, 3);
  assert.equal(order.pricing.subtotalUsd, 3.0);
  assert.equal(order.pricing.totalUsd, 3.0);

  // Calls preservan cada destinatario exacto (1 para ID A, 2 para ID B)
  assert.equal(order.dispatch.calls.length, 3);
  assert.deepEqual(
    order.dispatch.calls.map((c) => c.playerId),
    ['12390722218', '13645024082', '13645024082']
  );

  // Resumen raíz nunca usa comas ni expone únicamente la primera cuenta
  assert.equal(order.playerId, '12390722218 | 13645024082');
  assert.equal(order.playerNickname, null);
  assert.deepEqual(order.playerFields, {});
});

test('8) PUT/GET /api/cart persiste metadata multicuenta por ítem en sync', async () => {
  store.clear();
  const app = createApp();
  const payload = sampleCart({
    items: [
      {
        lineId: 'free-fire::ff-110::12390722218::',
        gameId: 'free-fire',
        gameName: 'Free Fire LATAM',
        gameSlug: 'free-fire',
        gameImage: 'https://example.com/ff.png',
        productId: 'ff-110',
        productName: '110 Diamantes',
        unitPriceUsd: 1.0,
        quantity: 1,
        maxQuantity: 10,
        fulfillmentType: 'auto',
        playerId: '12390722218',
        serverId: '',
        playerNickname: '9ŁÙçKy',
        verified: true,
      },
      {
        lineId: 'free-fire::ff-110::13645024082::',
        gameId: 'free-fire',
        gameName: 'Free Fire LATAM',
        gameSlug: 'free-fire',
        gameImage: 'https://example.com/ff.png',
        productId: 'ff-110',
        productName: '110 Diamantes',
        unitPriceUsd: 1.0,
        quantity: 2,
        maxQuantity: 10,
        fulfillmentType: 'auto',
        playerId: '13645024082',
        serverId: '',
        playerNickname: 'InsanoYletal',
        verified: true,
      },
    ],
  });

  const putRes = await callApi(app, { method: 'PUT', path: '/api/cart', token: 'token-a', body: payload });
  assert.equal(putRes.status, 200);
  const getRes = await callApi(app, { method: 'GET', path: '/api/cart', token: 'token-a' });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.data.cart.items.length, 2);
  assert.equal(getRes.body.data.cart.items[0].playerId, '12390722218');
  assert.equal(getRes.body.data.cart.items[0].playerNickname, '9ŁÙçKy');
  assert.equal(getRes.body.data.cart.items[1].playerId, '13645024082');
  assert.equal(getRes.body.data.cart.items[1].quantity, 2);
});
