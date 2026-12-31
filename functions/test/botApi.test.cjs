const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock with read/write counters per collection
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();
let readCounts = new Map();
let writeCounts = new Map();

function bump(map, colPath) {
  const col = String(colPath).split('/')[0];
  map.set(col, (map.get(col) ?? 0) + 1);
}

function totalOps(map) {
  let total = 0;
  for (const v of map.values()) total += v;
  return total;
}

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

function isIncrementSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor?.name === 'NumericIncrementTransform');
}
function isDeleteSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor?.name === 'DeleteTransform');
}
function isServerTimestampSentinel(v) {
  return Boolean(v && typeof v === 'object' && v.constructor?.name === 'ServerTimestampTransform');
}
function extractIncrementOperand(v) {
  if (typeof v.operand === 'number') return v.operand;
  if (typeof v._operand === 'number') return v._operand;
  const m = JSON.stringify(v).match(/"operand":(-?\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0;
}

function deepMerge(target, source) {
  const out = clone(target || {});
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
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
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.constructor === Object &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key]) &&
      out[key].constructor === Object
    ) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function getByPath(obj, fieldPath) {
  return fieldPath
    .split('.')
    .reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
}

function makeSnap(docPath) {
  const data = store.get(docPath);
  const id = docPath.split('/').pop();
  return {
    id,
    ref: makeDocRef(docPath),
    exists: data !== undefined,
    data: () => (data !== undefined ? clone(data) : undefined),
  };
}

function makeDocRef(docPath) {
  return {
    id: docPath.split('/').pop(),
    path: docPath,
    firestore: fakeDb,
    collection: (sub) => makeCollectionRef(`${docPath}/${sub}`),
    get: async () => {
      bump(readCounts, docPath);
      return makeSnap(docPath);
    },
    set: async (data, opts) => {
      bump(writeCounts, docPath);
      if (opts && opts.merge) {
        store.set(docPath, deepMerge(store.get(docPath), data));
      } else {
        store.set(docPath, deepMerge({}, data));
      }
    },
    update: async (data) => {
      bump(writeCounts, docPath);
      if (!store.has(docPath)) throw new Error(`Document not found: ${docPath}`);
      store.set(docPath, deepMerge(store.get(docPath), data));
    },
    create: async (data) => {
      bump(writeCounts, docPath);
      if (store.has(docPath)) throw new Error(`Document already exists: ${docPath}`);
      store.set(docPath, deepMerge({}, data));
    },
    delete: async () => {
      bump(writeCounts, docPath);
      store.delete(docPath);
    },
  };
}

function matchesFilter(doc, { field, op, value }) {
  const v = getByPath(doc, field);
  if (op === '==') return v === value;
  if (op === '!=') return v !== value;
  if (op === 'in') return Array.isArray(value) && value.includes(v);
  if (op === '<') return v < value;
  if (op === '<=') return v <= value;
  if (op === '>') return v > value;
  if (op === '>=') return v >= value;
  return true;
}

function makeQuery(colPath, filters = [], orders = [], maxLimit = null) {
  const run = () => {
    const prefix = `${colPath}/`;
    const docs = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (k.slice(prefix.length).includes('/')) continue;
      if (filters.every((f) => matchesFilter(v, f))) {
        docs.push(makeSnap(k));
      }
    }
    for (const { field, dir } of orders) {
      docs.sort((a, b) => {
        const va = getByPath(a.data(), field);
        const vb = getByPath(b.data(), field);
        const na = va instanceof Timestamp ? va.toMillis() : va;
        const nb = vb instanceof Timestamp ? vb.toMillis() : vb;
        if (na === nb) return 0;
        return dir === 'desc' ? (nb > na ? 1 : -1) : na > nb ? 1 : -1;
      });
    }
    const sliced = maxLimit !== null ? docs.slice(0, maxLimit) : docs;
    return {
      docs: sliced,
      empty: sliced.length === 0,
      size: sliced.length,
      forEach: (cb) => sliced.forEach(cb),
    };
  };

  return {
    where: (field, op, value) =>
      makeQuery(colPath, [...filters, { field, op, value }], orders, maxLimit),
    orderBy: (field, dir = 'asc') =>
      makeQuery(colPath, filters, [...orders, { field, dir }], maxLimit),
    limit: (n) => makeQuery(colPath, filters, orders, n),
    count: () => ({
      get: async () => {
        const result = run();
        bump(readCounts, colPath);
        return { data: () => ({ count: result.docs.length }) };
      },
    }),
    get: async () => {
      const result = run();
      bump(readCounts, colPath);
      return result;
    },
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
    path: colPath,
    add: async (data) => {
      const id = `auto_${++autoIdCounter}`;
      const ref = makeDocRef(`${colPath}/${id}`);
      await ref.set(data);
      return ref;
    },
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
      get: async (ref) => {
        bump(readCounts, ref.path);
        return makeSnap(ref.path);
      },
      set: (ref, data, opts) => {
        staged.push(() => {
          bump(writeCounts, ref.path);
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
          bump(writeCounts, ref.path);
          if (!store.has(ref.path)) throw new Error(`Document not found: ${ref.path}`);
          store.set(ref.path, deepMerge(store.get(ref.path), data));
        });
        return tx;
      },
      create: (ref, data) => {
        staged.push(() => {
          bump(writeCounts, ref.path);
          if (store.has(ref.path)) throw new Error(`Document already exists: ${ref.path}`);
          store.set(ref.path, deepMerge({}, data));
        });
        return tx;
      },
      delete: (ref) => {
        staged.push(() => {
          bump(writeCounts, ref.path);
          store.delete(ref.path);
        });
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
firebaseModule.botIdempotency = () => fakeDb.collection('botIdempotency');
firebaseModule.bankLedger = () => fakeDb.collection('bankLedger');
firebaseModule.providers = () => fakeDb.collection('providers');
firebaseModule.auditLogs = () => fakeDb.collection('auditLogs');
firebaseModule.adminAlerts = () => fakeDb.collection('adminAlerts');
firebaseModule.dailyStats = () => fakeDb.collection('stats/daily/days');
firebaseModule.configDoc = () => fakeDb.collection('config').doc('app');
firebaseModule.privateAppConfigDoc = () => fakeDb.collection('privateConfig').doc('app');
firebaseModule.privateSecurityConfigDoc = () => fakeDb.collection('privateConfig').doc('security');
firebaseModule.rateLimits = () => fakeDb.collection('rateLimits');
firebaseModule.bcvRates = () => fakeDb.collection('bcvRates');

const settings = require(lib('services/settings.js'));
const catalog = require(lib('services/catalog.js'));
const centralOne = require(lib('services/centralOne.js'));
const pabilo = require(lib('services/pabilo.js'));
const dispatchService = require(lib('services/dispatch.js'));
const botApi = require(lib('services/botApi.js'));
const orderEvents = require(lib('services/orderEvents.js'));
const stats = require(lib('services/stats.js'));
const adminAlerts = require(lib('services/adminAlerts.js'));
const audit = require(lib('services/audit.js'));
const ffProfile = require(lib('services/ffProfileEnricher.js'));
const { createApp } = require(lib('app.js'));

// Neutralize non-essential side effects during tests
orderEvents.addEvent = async () => {};
stats.trackEvent = async () => {};
adminAlerts.alert = async () => {};
audit.record = async () => {};
ffProfile.fetchEnrichedFreeFireProfile = async () => null;
centralOne.getLiveCatalogStockMap = async () => null;
centralOne.resolveProductLiveAvailability = (product) => ({
  checked: false,
  available: product.active !== false,
  stock: product.stock ?? null,
});
centralOne.productUsesCentralOne = () => false;

const TEST_BOT_KEY = 'super-secret-bot-key-for-tests-12345';

let pabiloCalls = 0;
let pabiloHandler = async () => ({
  isNew: true,
  found: true,
  reportedAmount: 3000,
  amountVerifiedByProvider: false,
  reportedDate: '2026-12-31',
  message: 'OK',
  raw: { data: { id: 9001, bank_reference_id: '001234567890', amount: 3000, is_new: true } },
  httpStatus: 200,
});
pabilo.verifyPayment = async (input) => {
  pabiloCalls += 1;
  return pabiloHandler(input);
};

let validateCalls = [];
centralOne.validatePlayerId = async (params) => {
  validateCalls.push(params);
  // Simulate Central One behavior: only writes if persistCache !== false
  if (params.persistCache !== false) {
    await firebaseModule.playerIdCache().doc(`ff_${params.playerId}`).set({
      playerId: params.playerId,
      playerName: 'PlayerTest',
    });
  }
  return {
    status: 'valid',
    playerName: `Nick_${params.playerId}`,
    cached: false,
    supported: true,
  };
};

let dispatchCalls = [];
let dispatchBehavior = 'all_ok';
dispatchService.dispatchOrder = async (orderId) => {
  const snap = await firebaseModule.orders().doc(orderId).get();
  const order = snap.data();
  const calls = Array.isArray(order.dispatch?.calls) ? [...order.dispatch.calls] : [];
  const items = Array.isArray(order.items) ? [...order.items] : [];
  dispatchCalls.push({ orderId, playerIds: calls.map((c) => c.playerId) });

  const updatedCalls = calls.map((c, idx) => {
    const shouldFail = dispatchBehavior === 'partial_fail' && idx >= 1;
    return {
      ...c,
      status: shouldFail ? 'error' : 'success',
      ...(shouldFail ? { error: 'Proveedor rechazó cuenta secundaria' } : {}),
    };
  });

  const updatedItems = items.map((item) => {
    const itemCalls = updatedCalls.filter((c) => c.itemId === item.itemId);
    const failed = itemCalls.some((c) => c.status === 'error');
    return {
      ...item,
      status: failed ? 'failed' : 'completed',
      ...(failed ? {} : { completedAt: Timestamp.now() }),
    };
  });

  const anyFailed = updatedItems.some((i) => i.status === 'failed');
  await firebaseModule.orders().doc(orderId).set(
    {
      status: anyFailed ? 'in_review' : 'completed',
      items: updatedItems,
      dispatch: {
        ...order.dispatch,
        calls: updatedCalls,
        completedAt: Timestamp.now(),
        lastError: anyFailed ? 'Proveedor rechazó cuenta secundaria' : null,
      },
    },
    { merge: true }
  );

  return { status: anyFailed ? 'in_review' : 'completed' };
};

function seedBaseFixtures() {
  store.clear();
  readCounts.clear();
  writeCounts.clear();
  autoIdCounter = 0;
  pabiloCalls = 0;
  validateCalls = [];
  dispatchCalls = [];
  dispatchBehavior = 'all_ok';
  botApi.invalidateBotCatalogCache();
  if (typeof settings.invalidateConfigCache === 'function') settings.invalidateConfigCache();
  if (typeof catalog.invalidateCatalogCache === 'function') catalog.invalidateCatalogCache();

  const ts = Timestamp.now();
  store.set('config/app', {
    maintenance: false,
    rate: { value: 1019.416, markupPercent: 7.22, source: 'auto', autoRefresh: true, updatedAt: ts, updatedBy: null },
    pricing: { roundToBs: 1, defaultMarkupPercent: 10 },
    checkout: {
      maxOpenOrdersPerUser: 5,
      maxVerifyAttempts: 5,
      referenceMinLength: 6,
      referenceMaxLength: 20,
      amountTolerancePercent: 1,
      orderTtlMinutes: 30,
      walletEnabled: true,
    },
    features: { manualProductsEnabled: true, couponsEnabled: false, creatorsEnabled: false },
    bank: { code: '0102', name: 'Banco de Venezuela', idNumber: 'V-32463319', phone: '04222003851' },
    transfer: { enabled: true, code: '0102', name: 'Banco de Venezuela', idNumber: 'V-32463319', accountNumber: '01020000000000000000', accountType: 'corriente' },
    binancePay: { enabled: true, payId: '123456789' },
    whatsapp: { supportNumber: '584122686326', adminNumber: '584122686326' },
    tiers: [
      { tier: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0, otherProductsDiscountPercent: 0, profile: 'Inicial' },
    ],
  });

  store.set('games/free-fire', {
    id: 'free-fire',
    slug: 'free-fire',
    name: 'Free Fire',
    currencyLabel: 'Diamantes',
    extraCurrencies: [],
    active: true,
    sortOrder: 1,
    provider: 'centralone',
    providerFamily: 'topup',
    validatesPlayerId: true,
    requiresPlayerData: true,
    playerFields: [
      {
        key: 'playerId',
        label: 'ID de Jugador',
        pattern: '^\\d{6,15}$',
        help: 'Solo números',
        placeholder: '12390722218',
        type: 'number',
        providerField: 'player_id',
        required: true,
        sensitive: false,
      },
    ],
  });

  store.set('products/ff-110', {
    id: 'ff-110',
    gameId: 'free-fire',
    name: '110 💎',
    sku: 'FF-110',
    kind: 'currency',
    subcategory: null,
    amount: 100,
    bonus: 10,
    priceUsd: 1.0,
    costUsd: 0.8,
    stock: null,
    active: true,
    fulfillment: 'auto',
    provider: 'centralone',
    calls: [{ packageId: 110, quantity: 1, provider: 'centralone' }],
    sortOrder: 1,
  });

  store.set('games/mobile-legends', {
    id: 'mobile-legends',
    slug: 'mobile-legends',
    name: 'Mobile Legends',
    currencyLabel: 'Diamantes',
    extraCurrencies: [],
    active: true,
    sortOrder: 2,
    provider: 'manual',
    providerFamily: 'topup',
    validatesPlayerId: false,
    requiresPlayerData: true,
    playerFields: [
      {
        key: 'playerId',
        label: 'ID de Usuario',
        pattern: '^\\d{5,15}$',
        help: 'ID',
        placeholder: '12345678',
        type: 'number',
        providerField: 'player_id',
        required: true,
        sensitive: false,
      },
      {
        key: 'serverId',
        label: 'Servidor',
        pattern: '^\\d{3,6}$',
        help: 'Server ID',
        placeholder: '1234',
        type: 'number',
        providerField: 'player_id2',
        required: true,
        sensitive: false,
      },
    ],
  });

  store.set('products/ml-86', {
    id: 'ml-86',
    gameId: 'mobile-legends',
    name: '86 Diamantes',
    sku: 'ML-86',
    kind: 'currency',
    subcategory: null,
    amount: 86,
    bonus: 0,
    priceUsd: 1.5,
    costUsd: 1.2,
    stock: null,
    active: true,
    fulfillment: 'manual',
    provider: 'manual',
    manualFlow: 'notify',
    calls: [],
    sortOrder: 1,
  });
}

async function withServer(fn) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function reqJson(baseUrl, method, urlPath, { headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

test('requireBotApiKey: 503 sin BOT_API_KEY, 401 sin/inválida key, 200 válida', async () => {
  seedBaseFixtures();
  const prev = process.env.BOT_API_KEY;
  try {
    await withServer(async (baseUrl) => {
      delete process.env.BOT_API_KEY;
      const r503 = await reqJson(baseUrl, 'GET', '/api/bot/catalog', {
        headers: { 'x-bot-api-key': TEST_BOT_KEY },
      });
      assert.equal(r503.status, 503);

      process.env.BOT_API_KEY = 'PENDIENTE';
      const rPlaceholder = await reqJson(baseUrl, 'GET', '/api/bot/catalog', {
        headers: { 'x-bot-api-key': 'PENDIENTE' },
      });
      assert.equal(rPlaceholder.status, 503);

      process.env.BOT_API_KEY = TEST_BOT_KEY;
      const rMissing = await reqJson(baseUrl, 'GET', '/api/bot/catalog');
      assert.equal(rMissing.status, 401);

      const rQuery = await reqJson(baseUrl, 'GET', `/api/bot/catalog?key=${TEST_BOT_KEY}`);
      assert.equal(rQuery.status, 401);

      const rWrong = await reqJson(baseUrl, 'GET', '/api/bot/catalog', {
        headers: { 'x-bot-api-key': 'wrong-key-value' },
      });
      assert.equal(rWrong.status, 401);

      const rOk = await reqJson(baseUrl, 'GET', '/api/bot/catalog', {
        headers: { 'x-bot-api-key': TEST_BOT_KEY },
      });
      assert.equal(rOk.status, 200);
      assert.equal(rOk.json.ok, true);
    });
  } finally {
    if (prev === undefined) delete process.env.BOT_API_KEY;
    else process.env.BOT_API_KEY = prev;
  }
});

test('computeWhatsappProductPricing: replica exactamente reglas bot (estándar, level_up, roblox GC, priceLocked)', () => {
  const cfg = { rate: { value: 1019.416, markupPercent: 7.22 }, pricing: { roundToBs: 1 } };
  const rateInfo = botApi.computeBotExchangeRateBs(cfg);
  assert.equal(rateInfo.webRateBs, 1019.416);
  assert.equal(rateInfo.botRateBs, 1036.3397);

  // Free Fire estándar (1.00 web, cost 0.80 -> max(1.00, 1.06) = 1.06)
  const ffStd = botApi.computeWhatsappProductPricing(
    { id: 'ff-110', gameId: 'free-fire', kind: 'currency', priceUsd: 1.0, costUsd: 0.8, priceLocked: false },
    { id: 'free-fire', providerFamily: 'topup' },
    cfg
  );
  assert.equal(ffStd.webPriceUsd, 1);
  assert.equal(ffStd.priceUsd, 1.06);
  assert.equal(ffStd.priceBs, 1098.52);
  assert.equal(ffStd.botPricingMeta.rule, 'standard_cost_floor_32pct');

  // Pase Nivel Free Fire (paridad 1:1 sin +2%)
  const ffLevel = botApi.computeWhatsappProductPricing(
    { id: 'co-topup-free-fire-latam--00147efa-cc79-4767-8306-9b5dc45e2757', gameId: 'co-topup-free-fire-latam', kind: 'level_up', priceUsd: 0.4082, costUsd: 0.2522 },
    { id: 'co-topup-free-fire-latam', providerFamily: 'topup' },
    cfg
  );
  assert.equal(ffLevel.priceUsd, 0.4082);
  assert.equal(ffLevel.botPricingMeta.rule, 'ff_level_up_parity');

  // Roblox Gift Card (+2% exacto, sin piso costUsd * 1.32)
  const rbx = botApi.computeWhatsappProductPricing(
    { id: 'rbx-800', gameId: 'co-gift_card-roblox-global', kind: 'gift_card', priceUsd: 10.6, costUsd: 8.9745 },
    { id: 'co-gift_card-roblox-global', providerFamily: 'gift_card' },
    cfg
  );
  assert.equal(rbx.priceUsd, 10.81);
  assert.equal(rbx.botPricingMeta.rule, 'roblox_gift_card_plus_2pct');
  assert.equal(rbx.botPricingMeta.costMarginFloor, null);

  // priceLocked: max(web * 1.02, cost * 1.32)
  const locked = botApi.computeWhatsappProductPricing(
    { id: 'bs-locked', gameId: 'co-topup-blood-strike-global', kind: 'currency', priceUsd: 0.9, costUsd: 0.6765, priceLocked: true },
    { id: 'co-topup-blood-strike-global', providerFamily: 'topup' },
    cfg
  );
  assert.equal(locked.priceUsd, 0.92);
  assert.equal(locked.botPricingMeta.rule, 'price_locked_plus_2pct');
});

test('GET /api/bot/catalog: caché 120s, filtro gameId y 304 Not Modified sin releer Firestore', async () => {
  seedBaseFixtures();
  process.env.BOT_API_KEY = TEST_BOT_KEY;

  await withServer(async (baseUrl) => {
    const first = await reqJson(baseUrl, 'GET', '/api/bot/catalog', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY },
    });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag && etag.startsWith('"'));
    assert.equal(first.json.webExchangeRateBs, 1019.416);
    assert.equal(first.json.exchangeRateBs, 1036.3397);
    assert.equal(first.json.games.length, 2);
    const ff = first.json.games.find((g) => g.slug === 'free-fire');
    assert.equal(ff.products[0].webPriceUsd, 1);
    assert.equal(ff.products[0].priceUsd, 1.06);
    assert.equal(ff.products[0].priceBs, 1098.52);
    assert.equal(ff.products[0].autoDelivery, true);
    assert.equal(ff.products[0].available, true);
    assert.ok(ff.products[0].botPricingMeta);
    const readsAfterFirst = totalOps(readCounts);
    assert.ok(readsAfterFirst > 0);

    // Second call with If-None-Match -> 304 without extra Firestore reads
    const second = await reqJson(baseUrl, 'GET', '/api/bot/catalog', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY, 'if-none-match': etag },
    });
    assert.equal(second.status, 304);
    assert.equal(second.headers.get('etag'), etag);
    assert.equal(totalOps(readCounts), readsAfterFirst);

    // Filtered call reuses the cached snapshot without reading Firestore again
    const filtered = await reqJson(baseUrl, 'GET', '/api/bot/catalog?gameId=mobile-legends', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY },
    });
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.games.length, 1);
    assert.equal(filtered.json.games[0].requiresServerId, true);
    assert.equal(totalOps(readCounts), readsAfterFirst);
  });
});

test('POST /api/bot/validate-player: normaliza "12390722218 " y hace 0 escrituras en Firestore', async () => {
  seedBaseFixtures();
  process.env.BOT_API_KEY = TEST_BOT_KEY;

  await withServer(async (baseUrl) => {
    // Route directly via supported-game path (set free-fire provider to non-centralone catalog override)
    store.set('games/free-fire', { ...store.get('games/free-fire'), provider: 'legacy_slug' });

    const writesBefore = totalOps(writeCounts);
    const res = await reqJson(baseUrl, 'POST', '/api/bot/validate-player', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY },
      body: { gameId: 'free-fire', playerId: '12390722218 ' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.valid, true);
    assert.equal(res.json.playerId, '12390722218');
    assert.equal(res.json.playerName, 'Nick_12390722218');
    assert.equal(validateCalls.length, 1);
    assert.equal(validateCalls[0].persistCache, false);
    assert.equal(validateCalls[0].playerId, '12390722218');
    assert.equal(totalOps(writeCounts), writesBefore);
    assert.equal(writeCounts.get('playerIdCache') ?? 0, 0);
  });
});

test('POST /api/bot/orders/cart-checkout: multicuenta + margen WhatsApp real + overpaymentBs + Caja Bs + replay idempotente', async () => {
  seedBaseFixtures();
  process.env.BOT_API_KEY = TEST_BOT_KEY;
  // 3 × ff-110 WhatsApp = 3.18 USD -> 3295.56 Bs (web = 3.00 USD -> 3059 Bs)
  // Cliente paga 3500 Bs -> overpaymentBs = 204.44 Bs (NO confunde margen extra con sobrepago)
  pabiloHandler = async () => ({
    isNew: true,
    found: true,
    reportedAmount: 3500,
    amountVerifiedByProvider: false,
    reportedDate: '2026-12-31',
    message: 'OK',
    raw: { data: { id: 9001, bank_reference_id: '001234567890', amount: 3500, is_new: true } },
    httpStatus: 200,
  });

  await withServer(async (baseUrl) => {
    const payload = {
      items: [
        { gameId: 'free-fire', productId: 'ff-110', qty: 1, playerId: '12390722218 ', playerName: 'Cuenta1' },
        { gameId: 'free-fire', productId: 'ff-110', qty: 2, playerId: '13645024082', playerName: 'Cuenta2' },
      ],
      payment: {
        method: 'pagomovil_bdv',
        reference: '001234567890',
        amountPaidBs: 3500,
      },
      customer: {
        phone: '04121234567',
        name: 'Cliente Bot',
        whatsappChatId: '584121234567@s.whatsapp.net',
      },
      note: 'Pedido multicuenta desde bot',
    };

    const res = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: {
        'x-bot-api-key': TEST_BOT_KEY,
        'idempotency-key': 'wa_584121234567_1234567890',
      },
      body: payload,
    });

    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.idempotentReplay, false);
    assert.equal(res.json.totals.usd, 3.18);
    assert.equal(res.json.totals.bs, 3295.56);
    assert.equal(res.json.totals.paidBs, 3500);
    assert.equal(res.json.totals.overpaymentBs, 204.44);
    assert.equal(res.json.totals.webUsd, 3);
    assert.equal(res.json.totals.botMarkupUsd, 0.18);
    assert.ok(res.json.totals.botMarkupBs > 0);
    assert.ok(res.json.catalogVersion);
    assert.equal(res.json.payment.verified, true);
    assert.equal(res.json.payment.bankReferenceId, '1234567890');
    assert.equal(res.json.items.length, 2);
    assert.equal(res.json.items[0].playerId, '12390722218');
    assert.equal(res.json.items[0].qty, 1);
    assert.equal(res.json.items[0].status, 'delivered');
    assert.equal(res.json.items[1].playerId, '13645024082');
    assert.equal(res.json.items[1].qty, 2);
    assert.equal(res.json.items[1].status, 'delivered');

    // Verify order saved with source: 'whatsapp_bot' & real bot pricing breakdown
    const storedOrder = store.get(`orders/${res.json.orderId}`);
    assert.equal(storedOrder.source, 'whatsapp_bot');
    assert.equal(storedOrder.canal, 'WHATSAPP');
    assert.equal(storedOrder.isCartOrder, true);
    assert.equal(storedOrder.pricing.webSubtotalUsd, 3);
    assert.equal(storedOrder.pricing.botMarkupUsd, 0.18);
    assert.equal(storedOrder.pricing.totalUsd, 3.18);
    assert.equal(storedOrder.pricing.totalBs, 3295.56);
    assert.equal(storedOrder.pricing.rate, 1036.3397);

    // Verify paymentRefs burned (including canonical locks)
    assert.ok(store.has('paymentRefs/1234567890'));
    assert.ok(store.has('paymentRefs/001234567890'));
    assert.ok(store.has('paymentRefs/pabilo_id_9001'));
    assert.ok(store.has('paymentRefs/bank_ref_1234567890'));

    // Verify Caja Bs (bankLedger) inflow created
    const ledgerEntries = [...store.entries()].filter(([k]) => k.startsWith('bankLedger/'));
    assert.equal(ledgerEntries.length, 1);
    assert.equal(ledgerEntries[0][1].amountBs, 3500);
    assert.equal(ledgerEntries[0][1].orderId, res.json.orderId);

    // Verify dispatch hit each exact playerId (1x + 2x)
    assert.equal(dispatchCalls.length, 1);
    assert.deepEqual(dispatchCalls[0].playerIds, ['12390722218', '13645024082', '13645024082']);

    // Idempotent replay: same key -> 200 + idempotentReplay: true, NO second Pabilo call or dispatch
    const replay = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: {
        'x-bot-api-key': TEST_BOT_KEY,
        'idempotency-key': 'wa_584121234567_1234567890',
      },
      body: payload,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.idempotentReplay, true);
    assert.equal(replay.json.orderId, res.json.orderId);
    assert.equal(pabiloCalls, 1);
    assert.equal(dispatchCalls.length, 1);

    // GET /api/bot/orders/:code
    const lookup = await reqJson(baseUrl, 'GET', `/api/bot/orders/${res.json.orderCode}`, {
      headers: { 'x-bot-api-key': TEST_BOT_KEY },
    });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.json.orderId, res.json.orderId);
    assert.equal(lookup.json.source, 'whatsapp_bot');
    assert.equal(lookup.json.totals.overpaymentBs, 204.44);
    assert.equal(lookup.json.items.length, 2);

    const missing = await reqJson(baseUrl, 'GET', '/api/bot/orders/RF-NOEXIST', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY },
    });
    assert.equal(missing.status, 404);
  });
});

test('POST /api/bot/orders/cart-checkout: pago insuficiente (422) sin quemar ref y liberando llave', async () => {
  seedBaseFixtures();
  process.env.BOT_API_KEY = TEST_BOT_KEY;
  pabiloHandler = async () => ({
    isNew: true,
    found: true,
    reportedAmount: 1000,
    amountVerifiedByProvider: false,
    reportedDate: '2026-12-31',
    message: 'OK',
    raw: { data: { id: 9002, bank_reference_id: '555666777', amount: 1000, is_new: true } },
    httpStatus: 200,
  });

  await withServer(async (baseUrl) => {
    const res = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: {
        'x-bot-api-key': TEST_BOT_KEY,
        'idempotency-key': 'wa_short_555666777',
      },
      body: {
        expectedCatalogVersion: 'stale_version_000',
        items: [{ gameId: 'free-fire', productId: 'ff-110', qty: 3, playerId: '12390722218' }],
        payment: { method: 'pagomovil_bdv', reference: '555666777' },
        customer: { phone: '04121234567' },
      },
    });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.details.code, 'INSUFFICIENT_PAYMENT');
    assert.equal(res.json.error.details.requiredBs, 3295.56);
    assert.equal(res.json.error.details.paidBs, 1000);
    assert.equal(res.json.error.details.shortfallBs, 2295.56);
    assert.ok(res.json.error.details.catalogVersion);
    assert.equal(res.json.error.details.catalogChanged, true);
    assert.equal(store.has('paymentRefs/555666777'), false);
    assert.equal(store.has('paymentRefs/pabilo_id_9002'), false);
    assert.equal(store.has('botIdempotency/wa_short_555666777'), false);
  });
});

test('POST /api/bot/orders/cart-checkout: referencia repetida (409) y fallo parcial por línea', async () => {
  seedBaseFixtures();
  process.env.BOT_API_KEY = TEST_BOT_KEY;

  await withServer(async (baseUrl) => {
    // 1. Pre-existing paymentRef lock -> 409 without hitting Pabilo
    store.set('paymentRefs/888777666', { orderId: 'old_web_order', reference: '888777666' });
    const dupLocal = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY, 'idempotency-key': 'wa_dup_local' },
      body: {
        items: [{ gameId: 'free-fire', productId: 'ff-110', qty: 1, playerId: '12390722218' }],
        payment: { method: 'pagomovil_bdv', reference: '888777666' },
        customer: { phone: '04121234567' },
      },
    });
    assert.equal(dupLocal.status, 409);
    assert.equal(pabiloCalls, 0);

    // 2. Pabilo is_new: false -> 409 without burning
    pabiloHandler = async () => ({
      isNew: false,
      found: true,
      reportedAmount: 1000,
      amountVerifiedByProvider: false,
      reportedDate: '2026-12-31',
      message: 'Ya usada',
      raw: { data: { id: 9003, bank_reference_id: '777888999', amount: 1000, is_new: false } },
      httpStatus: 200,
    });
    const dupPabilo = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY, 'idempotency-key': 'wa_dup_pabilo' },
      body: {
        items: [{ gameId: 'free-fire', productId: 'ff-110', qty: 1, playerId: '12390722218' }],
        payment: { method: 'pagomovil_bdv', reference: '777888999' },
        customer: { phone: '04121234567' },
      },
    });
    assert.equal(dupPabilo.status, 409);
    assert.equal(store.has('paymentRefs/777888999'), false);

    // 3. Partial line failure: line 1 delivered, line 2 pending_manual
    dispatchBehavior = 'partial_fail';
    pabiloHandler = async () => ({
      isNew: true,
      found: true,
      reportedAmount: 3295.56,
      amountVerifiedByProvider: false,
      reportedDate: '2026-12-31',
      message: 'OK',
      raw: { data: { id: 9004, bank_reference_id: '444555666', amount: 3295.56, is_new: true } },
      httpStatus: 200,
    });
    const partial = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY, 'idempotency-key': 'wa_partial_444555666' },
      body: {
        items: [
          { gameId: 'free-fire', productId: 'ff-110', qty: 1, playerId: '12390722218' },
          { gameId: 'free-fire', productId: 'ff-110', qty: 2, playerId: '13645024082' },
        ],
        payment: { method: 'pagomovil_bdv', reference: '444555666' },
        customer: { phone: '04121234567' },
      },
    });
    assert.equal(partial.status, 200, partial.text);
    assert.equal(partial.json.totals.overpaymentBs, 0);
    assert.equal(partial.json.items[0].status, 'delivered');
    assert.equal(partial.json.items[1].status, 'pending_manual');
    assert.ok(partial.json.items[1].error);

    // Replay returns same partial outcome without re-dispatching delivered line
    const replayPartial = await reqJson(baseUrl, 'POST', '/api/bot/orders/cart-checkout', {
      headers: { 'x-bot-api-key': TEST_BOT_KEY, 'idempotency-key': 'wa_partial_444555666' },
      body: {
        items: [
          { gameId: 'free-fire', productId: 'ff-110', qty: 1, playerId: '12390722218' },
          { gameId: 'free-fire', productId: 'ff-110', qty: 2, playerId: '13645024082' },
        ],
        payment: { method: 'pagomovil_bdv', reference: '444555666' },
        customer: { phone: '04121234567' },
      },
    });
    assert.equal(replayPartial.status, 200);
    assert.equal(replayPartial.json.idempotentReplay, true);
    assert.equal(dispatchCalls.length, 1);
  });
});
