const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// Mock en memoria con soporte para FieldValue.increment y transacciones reales
// ---------------------------------------------------------------------------
const store = new Map();
const TEST_SECRET = 'test-unification-secret-0123456789abcdef';
let dailyStatsWrites = 0;

function clone(val) {
  if (val === undefined) return undefined;
  if (val === null) return null;
  if (val instanceof Timestamp) return Timestamp.fromMillis(val.toMillis());
  if (Array.isArray(val)) return val.map(clone);
  if (typeof val === 'object') {
    if (typeof val.constructor?.name === 'string' && val.constructor.name.includes('FieldValue')) {
      return val;
    }
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = clone(v);
    }
    return out;
  }
  return val;
}

function applyMerge(target, patch) {
  const out = clone(target || {});
  for (const [key, val] of Object.entries(patch || {})) {
    if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Timestamp)) {
      const ctorName = val.constructor?.name || '';
      if (ctorName === 'NumericIncrementTransform' && typeof val.operand === 'number') {
        out[key] = Number(out[key] ?? 0) + val.operand;
        continue;
      }
      if (ctorName === 'DeleteTransform') {
        delete out[key];
        continue;
      }
      out[key] = applyMerge(out[key] && typeof out[key] === 'object' ? out[key] : {}, val);
    } else {
      out[key] = clone(val);
    }
  }
  return out;
}

function makeDocRef(collectionName, id) {
  const docPath = `${collectionName}/${id}`;
  return {
    id,
    path: docPath,
    get: async () => ({
      id,
      exists: store.has(docPath),
      ref: makeDocRef(collectionName, id),
      data: () => clone(store.get(docPath)),
    }),
    set: async (data, options) => {
      if (collectionName.startsWith('stats/')) dailyStatsWrites += 1;
      const next = options && options.merge ? applyMerge(store.get(docPath), data) : clone(data);
      store.set(docPath, next);
    },
    update: async (patch) => {
      if (!store.has(docPath)) throw new Error(`NOT_FOUND: ${docPath}`);
      store.set(docPath, applyMerge(store.get(docPath), patch));
    },
    delete: async () => {
      store.delete(docPath);
    },
    collection: (sub) => makeCollection(`${docPath}/${sub}`),
  };
}

function matchesFilter(data, f) {
  const val = data ? data[f.field] : undefined;
  if (f.op === '==') return val === f.value;
  if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
  return false;
}

function makeCollection(name) {
  const makeQuery = (filters = [], maxDocs = null) => ({
    where: (field, op, value) => makeQuery([...filters, { field, op, value }], maxDocs),
    orderBy: () => makeQuery(filters, maxDocs),
    limit: (n) => makeQuery(filters, n),
    count: () => ({
      get: async () => {
        const snap = await makeQuery(filters, maxDocs).get();
        return { data: () => ({ count: snap.docs.length }) };
      },
    }),
    get: async () => {
      const prefix = `${name}/`;
      const docs = [];
      for (const [key, data] of store.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.includes('/')) continue;
        if (!filters.every((f) => matchesFilter(data, f))) continue;
        docs.push({
          id: rest,
          ref: makeDocRef(name, rest),
          data: () => clone(data),
          get: (field) => (data ? data[field] : undefined),
        });
        if (maxDocs !== null && docs.length >= maxDocs) break;
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  return {
    doc: (id) => makeDocRef(name, id || `auto_${Math.random().toString(36).slice(2, 10)}`),
    add: async (data) => {
      const ref = makeDocRef(name, `auto_${Math.random().toString(36).slice(2, 10)}`);
      await ref.set(data);
      return ref;
    },
    ...makeQuery([]),
  };
}

// Cola serializada para simular atomicidad de transacciones concurrentes en Firestore.
let txChain = Promise.resolve();
const mockDb = {
  collection: (name) => makeCollection(name),
  batch: () => {
    const ops = [];
    return {
      set: (ref, data, options) => ops.push(() => ref.set(data, options)),
      update: (ref, patch) => ops.push(() => ref.update(patch)),
      delete: (ref) => ops.push(() => ref.delete()),
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  },
  runTransaction: (fn) => {
    const run = async () => {
      const writes = [];
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, options) => writes.push(() => ref.set(data, options)),
        update: (ref, patch) => writes.push(() => ref.update(patch)),
        delete: (ref) => writes.push(() => ref.delete()),
      };
      const result = await fn(tx);
      for (const op of writes) await op();
      return result;
    };
    const next = txChain.then(run, run);
    txChain = next.catch(() => undefined);
    return next;
  },
};

const tokens = {
  'token-alice': { uid: 'alice', email: 'alice@gmail.com', email_verified: true, name: 'Alice', auth_time: 1000 },
  'token-bob': { uid: 'bob', email: 'bob@gmail.com', email_verified: true, name: 'Bob', auth_time: 1000 },
};

const mockAuth = {
  verifyIdToken: async (token) => {
    if (!tokens[token]) throw new Error('invalid_token');
    return tokens[token];
  },
  getUser: async (uid) => ({ uid, emailVerified: true }),
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    auth: mockAuth,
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
      phoneLinkChallenges: 'phoneLinkChallenges',
      phoneLinkCodes: 'phoneLinkCodes',
      couponRedemptions: 'couponRedemptions',
      userCarts: 'userCarts',
    },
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
    phoneLinkChallenges: () => mockDb.collection('phoneLinkChallenges'),
    phoneLinkCodes: () => mockDb.collection('phoneLinkCodes'),
    couponRedemptions: () => mockDb.collection('couponRedemptions'),
    userCarts: () => mockDb.collection('userCarts'),
    configDoc: () => mockDb.collection('config').doc('app'),
    privateAppConfigDoc: () => mockDb.collection('privateConfig').doc('app'),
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
  },
};

const { createApp } = require('../lib/app.js');
const { invalidateConfigCache } = require('../lib/services/settings.js');
const { claimGuestWhatsappOrdersForUser } = require('../lib/services/whatsappOrderClaim.js');

function resetState() {
  store.clear();
  dailyStatsWrites = 0;
  process.env.WHATSAPP_LINK_WEBHOOK_SECRET = TEST_SECRET;
  invalidateConfigCache();
  store.set('config/app', {
    storeName: 'Refill Store',
    whatsapp: { supportNumber: '584122686326' },
    features: {
      maintenanceMode: false,
      autoSyncCentralOneMaintenance: true,
      maintenanceMessage: '',
      autoDispatchEnabled: true,
      manualProductsEnabled: true,
      couponsEnabled: true,
      referralsEnabled: true,
      creatorsEnabled: true,
      requireWhatsappPhoneVerification: false,
    },
  });
  store.set('users/alice', {
    uid: 'alice',
    email: 'alice@gmail.com',
    displayName: 'Alice',
    photoURL: null,
    phone: null,
    phoneNormalized: null,
    phoneVerified: false,
    role: 'user',
    banned: false,
    walletBalanceUsd: 0,
    points: 0,
    tier: 'hierro',
    stats: {
      totalOrders: 0,
      completedOrders: 0,
      totalSpentUsd: 0,
      lastOrderAt: null,
    },
    preferences: { notifyEmail: true, notifyOrderUpdates: true },
  });
  store.set('users/bob', {
    uid: 'bob',
    email: 'bob@gmail.com',
    displayName: 'Bob',
    photoURL: null,
    phone: null,
    role: 'user',
    banned: false,
    points: 0,
    tier: 'hierro',
    stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
  });
}

async function withServer(fn) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function reqJson(baseUrl, method, route, { token, headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test('verified webhook adopts guest wa_* orders, updates stats/points/tier, preserves metricsAccounted and never steals real uid', async () => {
  resetState();
  const oldTs = Timestamp.fromMillis(Date.parse('2026-12-01T10:00:00Z'));
  const newerTs = Timestamp.fromMillis(Date.parse('2026-12-20T15:00:00Z'));

  store.set('orders/wa_100', {
    code: 'WA-000100',
    uid: 'whatsapp:+584121234567',
    userId: null,
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    isGuestWhatsapp: true,
    customerSource: 'whatsapp_guest',
    customerPhoneNormalized: '+584121234567',
    pricing: { totalUsd: 60, totalBs: 50000 },
    montoUsd: 60,
    status: 'completed',
    metricsAccounted: true,
    createdAt: oldTs,
  });
  store.set('orders/wa_200', {
    code: 'WA-000200',
    uid: 'whatsapp:+584121234567',
    userId: null,
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    isGuestWhatsapp: true,
    customerPhoneNormalized: '+584121234567',
    pricing: { totalUsd: 5.5, totalBs: 4500 },
    montoUsd: 5.5,
    status: 'paid', // no completada: suma totalOrders, NO completedOrders/usd/points
    metricsAccounted: false,
    createdAt: newerTs,
  });
  // Orden que YA pertenece a otro usuario real (jamás debe robarse aunque coincida el teléfono).
  store.set('orders/wa_other_real', {
    code: 'WA-000999',
    uid: 'bob',
    userId: 'bob',
    canal: 'WHATSAPP',
    isGuestWhatsapp: true, // incluso si viniera corrupta
    customerPhoneNormalized: '+584121234567',
    pricing: { totalUsd: 50, totalBs: 40000 },
    status: 'completed',
    metricsAccounted: true,
    createdAt: newerTs,
  });

  await withServer(async (baseUrl) => {
    const start = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    const { challengeId, code } = start.json.data;

    const webhook = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '+584121234567' },
    });
    assert.equal(webhook.status, 200);
    assert.equal(webhook.json.status, 'verified');

    // Órdenes guest reclamadas
    const wa100 = store.get('orders/wa_100');
    assert.equal(wa100.uid, 'alice');
    assert.equal(wa100.userId, 'alice');
    assert.equal(wa100.isGuestWhatsapp, false);
    assert.equal(wa100.customerSource, 'whatsapp_registered');
    assert.equal(wa100.whatsappLoyaltyClaimed, true);
    assert.equal(wa100.metricsAccounted, true); // intacto
    assert.equal(dailyStatsWrites, 0); // dailyStats nunca tocado

    const wa200 = store.get('orders/wa_200');
    assert.equal(wa200.uid, 'alice');
    assert.equal(wa200.whatsappLoyaltyClaimed, true);

    // Orden de Bob intacta
    assert.equal(store.get('orders/wa_other_real').uid, 'bob');

    // Stats, puntos y tier en Alice ($60 -> 600 puntos, bronce >= $51)
    const alice = store.get('users/alice');
    assert.equal(alice.stats.totalOrders, 2);
    assert.equal(alice.stats.completedOrders, 1);
    assert.equal(alice.stats.totalSpentUsd, 60);
    assert.equal(alice.points, 600);
    assert.equal(alice.tier, 'bronce');
    assert.equal(alice.stats.lastOrderAt.toMillis(), newerTs.toMillis());

    // claimedOrdersCount guardado en challenge, NO expuesto en status
    assert.equal(store.get(`phoneLinkChallenges/${challengeId}`).claimedOrdersCount, 2);
    const statusRes = await reqJson(baseUrl, 'GET', `/api/me/phone/link/status/${challengeId}`, {
      token: 'token-alice',
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.data.claimedOrdersCount, undefined);

    // GET /api/orders ahora incluye tanto wa_* reclamadas como cualquier RF-*
    store.set('orders/rf_1', {
      code: 'RF-0001',
      uid: 'alice',
      canal: 'WEB',
      pricing: { totalUsd: 5, totalBs: 4000 },
      status: 'completed',
      createdAt: newerTs,
    });
    const list = await reqJson(baseUrl, 'GET', '/api/orders', { token: 'token-alice' });
    assert.equal(list.status, 200);
    const ids = list.json.data.orders.map((o) => o.id).sort();
    assert.deepEqual(ids, ['rf_1', 'wa_100', 'wa_200']);
  });
});

test('idempotency, already-claimed orders, concurrency, lastOrderAt monotonicity and tier preservation', async () => {
  resetState();
  const newerExistingTs = Timestamp.fromMillis(Date.parse('2026-12-28T12:00:00Z'));
  const olderOrderTs = Timestamp.fromMillis(Date.parse('2026-10-01T12:00:00Z'));

  store.set('users/alice', {
    ...store.get('users/alice'),
    tier: 'diamante', // nivel ya alto
    points: 500,
    stats: {
      totalOrders: 10,
      completedOrders: 10,
      totalSpentUsd: 1200,
      lastOrderAt: newerExistingTs,
    },
  });
  store.set('orders/wa_old_new', {
    code: 'WA-OLD1',
    uid: 'whatsapp:+584141112233',
    isGuestWhatsapp: true,
    customerPhoneNormalized: '+584141112233',
    pricing: { totalUsd: 2.5, totalBs: 2000 },
    status: 'completed',
    metricsAccounted: true,
    createdAt: olderOrderTs,
  });
  store.set('orders/wa_already_claimed', {
    code: 'WA-OLD2',
    uid: 'whatsapp:+584141112233',
    isGuestWhatsapp: true,
    customerPhoneNormalized: '+584141112233',
    pricing: { totalUsd: 10, totalBs: 8000 },
    status: 'completed',
    whatsappLoyaltyClaimed: true,
    createdAt: olderOrderTs,
  });

  // Dos ejecuciones concurrentes para el mismo teléfono
  const [r1, r2] = await Promise.all([
    claimGuestWhatsappOrdersForUser({
      uid: 'alice',
      normalizedPhone: '+584141112233',
      userEmail: 'alice@gmail.com',
      displayName: 'Alice',
      claimedVia: 'whatsapp_reverse',
    }),
    claimGuestWhatsappOrdersForUser({
      uid: 'alice',
      normalizedPhone: '+584141112233',
      userEmail: 'alice@gmail.com',
      displayName: 'Alice',
      claimedVia: 'whatsapp_reverse',
    }),
  ]);

  assert.equal(r1.claimedCount + r2.claimedCount, 2);
  assert.equal(r1.totalPointsAdded + r2.totalPointsAdded, 25); // solo wa_old_new ($2.50 -> 25 pts)
  assert.equal(r1.totalUsdAdded + r2.totalUsdAdded, 2.5);

  const alice = store.get('users/alice');
  assert.equal(alice.points, 525);
  assert.equal(alice.stats.totalSpentUsd, 1202.5);
  assert.equal(alice.stats.completedOrders, 11);
  assert.equal(alice.stats.lastOrderAt.toMillis(), newerExistingTs.toMillis()); // no retrocede
  assert.equal(alice.tier, 'diamante'); // no baja

  // Re-ejecución adicional -> 0 cambios
  const r3 = await claimGuestWhatsappOrdersForUser({
    uid: 'alice',
    normalizedPhone: '+584141112233',
    claimedVia: 'backfill',
  });
  assert.equal(r3.claimedCount, 0);
  assert.equal(r3.totalPointsAdded, 0);
  assert.equal(store.get('users/alice').points, 525);
});

test('paginates >500 guest orders across multiple batches (batchCount > 1)', async () => {
  resetState();
  const baseMs = Date.parse('2026-11-01T00:00:00Z');
  for (let i = 0; i < 520; i += 1) {
    store.set(`orders/wa_bulk_${i}`, {
      code: `WA-B${String(i).padStart(4, '0')}`,
      uid: 'whatsapp:+584245556677',
      isGuestWhatsapp: true,
      customerPhoneNormalized: '+584245556677',
      pricing: { totalUsd: 1, totalBs: 800 },
      status: 'completed',
      metricsAccounted: true,
      createdAt: Timestamp.fromMillis(baseMs + i * 1000),
    });
  }

  const res = await claimGuestWhatsappOrdersForUser({
    uid: 'alice',
    normalizedPhone: '+584245556677',
    userEmail: 'alice@gmail.com',
    displayName: 'Alice',
    claimedVia: 'backfill',
  });

  assert.equal(res.claimedCount, 520);
  assert.equal(res.batchCount, 2); // 399 + 121
  assert.equal(res.totalUsdAdded, 520);
  assert.equal(res.totalPointsAdded, 5200);
  assert.equal(store.get('users/alice').stats.completedOrders, 520);
  assert.equal(store.get('orders/wa_bulk_0').uid, 'alice');
  assert.equal(store.get('orders/wa_bulk_519').uid, 'alice');
});
