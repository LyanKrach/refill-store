const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// Mock en memoria de Firestore y Firebase Auth para probar rutas reales
// ---------------------------------------------------------------------------
const store = new Map();
const TEST_SECRET = 'test-whatsapp-link-secret-0123456789abcdef';

function clone(val) {
  if (val === undefined) return undefined;
  if (val === null) return null;
  if (val instanceof Timestamp) return Timestamp.fromMillis(val.toMillis());
  if (Array.isArray(val)) return val.map(clone);
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v && typeof v === 'object' && v._methodName === 'FieldValue.delete') continue;
      out[k] = clone(v);
    }
    return out;
  }
  return val;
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
      const current = options && options.merge ? clone(store.get(docPath) || {}) : {};
      store.set(docPath, { ...current, ...clone(data) });
    },
    update: async (patch) => {
      if (!store.has(docPath)) throw new Error(`NOT_FOUND: ${docPath}`);
      store.set(docPath, { ...clone(store.get(docPath)), ...clone(patch) });
    },
    delete: async () => {
      store.delete(docPath);
    },
    collection: (sub) => makeCollection(`${docPath}/${sub}`),
  };
}

function matchesFilter(data, filter) {
  const val = data ? data[filter.field] : undefined;
  if (filter.op === '==') return val === filter.value;
  if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(val);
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
          get: (f) => (data ? data[f] : undefined),
        });
        if (maxDocs !== null && docs.length >= maxDocs) break;
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  return {
    doc: (id) => makeDocRef(name, id || `auto_${Math.random().toString(36).slice(2, 10)}`),
    add: async (data) => {
      const id = `auto_${Math.random().toString(36).slice(2, 10)}`;
      const ref = makeDocRef(name, id);
      await ref.set(data);
      return ref;
    },
    ...makeQuery([]),
  };
}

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
  runTransaction: async (fn) => {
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
  },
};

const tokens = {
  'token-alice': { uid: 'alice', email: 'alice@gmail.com', email_verified: true, name: 'Alice', auth_time: 1000 },
  'token-bob': { uid: 'bob', email: 'bob@gmail.com', email_verified: true, name: 'Bob', auth_time: 1000 },
  'token-banned': { uid: 'banned-user', email: 'banned@gmail.com', email_verified: true, name: 'Banned', auth_time: 1000 },
  'token-unverified': { uid: 'unverified-user', email: 'unv@gmail.com', email_verified: false, name: 'Unv', auth_time: 1000 },
};

const mockAuth = {
  verifyIdToken: async (token) => {
    const decoded = tokens[token];
    if (!decoded) throw new Error('invalid_token');
    return decoded;
  },
  getUser: async (uid) => ({
    uid,
    emailVerified: uid !== 'unverified-user',
  }),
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

function seedBase({ requireWhatsappPhoneVerification = false } = {}) {
  store.clear();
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
      requireWhatsappPhoneVerification,
    },
  });

  const baseProfile = (uid, email, extra = {}) => ({
    uid,
    email,
    displayName: uid,
    photoURL: null,
    phone: null,
    phoneNormalized: null,
    phoneVerified: false,
    role: 'user',
    banned: false,
    bannedReason: null,
    walletBalanceUsd: 0,
    points: 0,
    tier: 'hierro',
    referralCode: uid.toUpperCase(),
    referredBy: null,
    referralCount: 0,
    stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
    preferences: { notifyEmail: true, notifyOrderUpdates: true },
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    lastLoginAt: Timestamp.now(),
    ...extra,
  });

  store.set('users/alice', baseProfile('alice', 'alice@gmail.com'));
  store.set('users/bob', baseProfile('bob', 'bob@gmail.com'));
  store.set('users/banned-user', baseProfile('banned-user', 'banned@gmail.com', { banned: true, bannedReason: 'Abuso' }));
  store.set('users/unverified-user', baseProfile('unverified-user', 'unv@gmail.com', { requireEmailVerification: true }));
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
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test('start creates challenge + hashed code index and invalidates previous pending challenge', async () => {
  seedBase();
  await withServer(async (baseUrl) => {
    const first = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    const { challengeId: id1, code: code1, expiresAt, waUrl } = first.json.data;
    assert.match(id1, /^[0-9a-f]{32}$/);
    assert.match(code1, /^VINC-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(waUrl, `https://wa.me/584122686326?text=${encodeURIComponent(code1)}`);
    assert.ok(Date.parse(expiresAt) > Date.now());

    const hash1 = createHmac('sha256', TEST_SECRET).update(code1).digest('hex');
    const saved1 = store.get(`phoneLinkChallenges/${id1}`);
    assert.equal(saved1.uid, 'alice');
    assert.equal(saved1.codeHash, hash1);
    assert.equal(saved1.status, 'pending');
    assert.equal(saved1.code, undefined); // nunca guarda el código en texto plano
    assert.equal(store.get(`phoneLinkCodes/${hash1}`).challengeId, id1);

    // Segundo start invalida el primero y elimina su índice
    const second = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    assert.equal(second.status, 200);
    const { challengeId: id2 } = second.json.data;
    assert.notEqual(id1, id2);
    assert.equal(store.get(`phoneLinkChallenges/${id1}`).status, 'expired');
    assert.equal(store.get(`phoneLinkChallenges/${id1}`).reason, 'superseded');
    assert.equal(store.has(`phoneLinkCodes/${hash1}`), false);
    assert.equal(store.get(`phoneLinkChallenges/${id2}`).status, 'pending');
  });
});

test('start enforces banned, email-verified and rate limit checks', async () => {
  seedBase();
  await withServer(async (baseUrl) => {
    const banned = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-banned',
      body: {},
    });
    assert.equal(banned.status, 409);

    const unverified = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-unverified',
      body: {},
    });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.json.error.code, 'EMAIL_NOT_VERIFIED');
  });

  // Reset de store para probar exactamente el tope de 5 retos / 15m por uid/IP.
  seedBase();
  await withServer(async (baseUrl) => {
    for (let i = 0; i < 5; i += 1) {
      const okRes = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
        token: 'token-alice',
        body: {},
      });
      assert.equal(okRes.status, 200);
    }
    const limited = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    assert.equal(limited.status, 429);
  });
});

test('webhook fails closed without secret or with invalid secret, and rejects @lid', async () => {
  seedBase();
  await withServer(async (baseUrl) => {
    const start = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    const { code, challengeId } = start.json.data;

    // Sin header
    const missingHeader = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      body: { code, phone: '584121234567' },
    });
    assert.equal(missingHeader.status, 401);

    // Header inválido
    const wrongHeader = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': 'wrong-secret' },
      body: { code, phone: '584121234567' },
    });
    assert.equal(wrongHeader.status, 401);

    // Secreto no configurado en servidor
    delete process.env.WHATSAPP_LINK_WEBHOOK_SECRET;
    const unconfigured = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '584121234567' },
    });
    assert.equal(unconfigured.status, 503);
    process.env.WHATSAPP_LINK_WEBHOOK_SECRET = TEST_SECRET;

    // @lid rechazado sin consumir el reto
    const lidAttempt = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '12345678901234@lid' },
    });
    assert.equal(lidAttempt.status, 200);
    assert.deepEqual(lidAttempt.json, { ok: false, status: 'expired' });
    assert.equal(store.get(`phoneLinkChallenges/${challengeId}`).status, 'pending');
  });
});

test('webhook links phone atomically, releases previous lock on change, and rejects code reuse', async () => {
  seedBase();
  store.set('users/alice', {
    ...store.get('users/alice'),
    phone: '+584141112233',
    phoneNormalized: '+584141112233',
    phoneVerified: true,
    phoneVerifiedVia: 'whatsapp_reverse',
  });
  store.set('phoneLocks/+584141112233', { uid: 'alice', phone: '+584141112233' });

  await withServer(async (baseUrl) => {
    const start = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    const { code, challengeId } = start.json.data;

    const webhook = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code: code.toLowerCase(), phone: '0412-9876543' },
    });
    assert.equal(webhook.status, 200);
    assert.deepEqual(webhook.json, {
      ok: true,
      status: 'verified',
      phone: '+584129876543',
    });

    const alice = store.get('users/alice');
    assert.equal(alice.phone, '+584129876543');
    assert.equal(alice.phoneNormalized, '+584129876543');
    assert.equal(alice.phoneVerified, true);
    assert.equal(alice.phoneVerifiedVia, 'whatsapp_reverse');
    assert.ok(alice.phoneVerifiedAt);

    // Lock anterior liberado, nuevo lock tomado
    assert.equal(store.has('phoneLocks/+584141112233'), false);
    assert.equal(store.get('phoneLocks/+584129876543').uid, 'alice');

    // Índice eliminado y reto verificado
    const codeHash = createHmac('sha256', TEST_SECRET).update(code).digest('hex');
    assert.equal(store.has(`phoneLinkCodes/${codeHash}`), false);

    // Status desde dueña
    const statusAlice = await reqJson(baseUrl, 'GET', `/api/me/phone/link/status/${challengeId}`, {
      token: 'token-alice',
    });
    assert.equal(statusAlice.status, 200);
    assert.equal(statusAlice.json.data.status, 'verified');
    assert.equal(statusAlice.json.data.phone, '+584129876543');

    // Reutilizar el código devuelve expired
    const reuse = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '+584129876543' },
    });
    assert.equal(reuse.status, 200);
    assert.deepEqual(reuse.json, { ok: false, status: 'expired' });
  });
});

test('webhook reports conflict when phone belongs to another uid (lock or legacy)', async () => {
  seedBase();
  store.set('phoneLocks/+584241110000', { uid: 'bob', phone: '+584241110000' });
  store.set('users/bob', {
    ...store.get('users/bob'),
    phone: '+584241110000',
    phoneNormalized: '+584241110000',
  });

  await withServer(async (baseUrl) => {
    const start = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    const { code, challengeId } = start.json.data;

    const webhook = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '584241110000' },
    });
    assert.equal(webhook.status, 200);
    assert.deepEqual(webhook.json, { ok: false, status: 'conflict' });

    const status = await reqJson(baseUrl, 'GET', `/api/me/phone/link/status/${challengeId}`, {
      token: 'token-alice',
    });
    assert.equal(status.json.data.status, 'conflict');
    assert.equal(status.json.data.reason, 'phone_in_use');
    assert.equal(store.get('users/alice').phone, null);
    assert.equal(store.get('phoneLocks/+584241110000').uid, 'bob');
  });

  // Conflicto contra usuario legacy sin phoneLocks
  seedBase();
  store.set('users/bob', {
    ...store.get('users/bob'),
    phone: '04261110099',
    phoneNormalized: null,
  });
  await withServer(async (baseUrl) => {
    const start = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    const { code } = start.json.data;
    const webhook = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '+584261110099' },
    });
    assert.equal(webhook.status, 200);
    assert.deepEqual(webhook.json, { ok: false, status: 'conflict' });
  });
});

test('status denies access to other users with 404 and expires overdue challenges', async () => {
  seedBase();
  await withServer(async (baseUrl) => {
    const start = await reqJson(baseUrl, 'POST', '/api/me/phone/link/start', {
      token: 'token-alice',
      body: {},
    });
    const { code, challengeId } = start.json.data;

    // Bob no puede ver el challengeId de Alice
    const other = await reqJson(baseUrl, 'GET', `/api/me/phone/link/status/${challengeId}`, {
      token: 'token-bob',
    });
    assert.equal(other.status, 404);

    // Expirar el reto en Firestore
    const challengePath = `phoneLinkChallenges/${challengeId}`;
    store.set(challengePath, {
      ...store.get(challengePath),
      expiresAt: Timestamp.fromMillis(Date.now() - 10_000),
    });

    const expiredStatus = await reqJson(baseUrl, 'GET', `/api/me/phone/link/status/${challengeId}`, {
      token: 'token-alice',
    });
    assert.equal(expiredStatus.status, 200);
    assert.equal(expiredStatus.json.data.status, 'expired');

    const expiredWebhook = await reqJson(baseUrl, 'POST', '/api/webhooks/whatsapp-link', {
      headers: { 'X-Bot-Link-Secret': TEST_SECRET },
      body: { code, phone: '+584125550000' },
    });
    assert.equal(expiredWebhook.status, 200);
    assert.deepEqual(expiredWebhook.json, { ok: false, status: 'expired' });
  });
});

test('PATCH /api/me protects verified phones regardless of requireWhatsappPhoneVerification flag', async () => {
  const verifiedAt = Timestamp.fromMillis(Date.now() - 60_000);
  const seedVerifiedAlice = (featuresConfig) => {
    seedBase(featuresConfig);
    store.set('users/alice', {
      ...store.get('users/alice'),
      phone: '+584121111111',
      phoneNormalized: '+584121111111',
      phoneVerified: true,
      phoneVerifiedAt: verifiedAt,
      phoneVerifiedVia: 'whatsapp_reverse',
    });
    store.set('phoneLocks/+584121111111', {
      uid: 'alice',
      phone: '+584121111111',
      verified: true,
      verifiedVia: 'whatsapp_reverse',
    });
  };

  // Flag en false: phone: null y phone: "" se ignoran silenciosamente (HTTP 200)
  // y conservan intactos teléfono, phoneVerified* y phoneLocks.
  seedVerifiedAlice({ requireWhatsappPhoneVerification: false });
  await withServer(async (baseUrl) => {
    const nullRes = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { displayName: 'Alice Sync', phone: null },
    });
    assert.equal(nullRes.status, 200);
    assert.equal(store.get('users/alice').displayName, 'Alice Sync');
    assert.equal(store.get('users/alice').phone, '+584121111111');
    assert.equal(store.get('users/alice').phoneNormalized, '+584121111111');
    assert.equal(store.get('users/alice').phoneVerified, true);
    assert.equal(store.get('users/alice').phoneVerifiedAt.toMillis(), verifiedAt.toMillis());
    assert.equal(store.get('users/alice').phoneVerifiedVia, 'whatsapp_reverse');
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');

    const emptyRes = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: '' },
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(store.get('users/alice').phone, '+584121111111');
    assert.equal(store.get('users/alice').phoneVerified, true);
    assert.equal(store.get('users/alice').phoneVerifiedVia, 'whatsapp_reverse');
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');

    // Mismo número en distinto formato también mantiene la verificación.
    const sameRes = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: '04121111111' },
    });
    assert.equal(sameRes.status, 200);
    assert.equal(store.get('users/alice').phoneVerified, true);
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');

    // Número distinto: rechazado 403 phone_verification_required incluso con flag en false.
    const blockedFalse = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: '04122222222' },
    });
    assert.equal(blockedFalse.status, 403);
    assert.equal(blockedFalse.json.error.code, 'phone_verification_required');
    assert.equal(store.get('users/alice').phone, '+584121111111');
    assert.equal(store.get('users/alice').phoneVerified, true);
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');
    assert.equal(store.has('phoneLocks/+584122222222'), false);
  });

  // Flag ausente (undefined): igualmente rechaza cambiar teléfono verificado con 403.
  seedVerifiedAlice({});
  await withServer(async (baseUrl) => {
    const blockedUndefined = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: '04122222222' },
    });
    assert.equal(blockedUndefined.status, 403);
    assert.equal(blockedUndefined.json.error.code, 'phone_verification_required');
    assert.equal(store.get('users/alice').phone, '+584121111111');
    assert.equal(store.get('users/alice').phoneVerified, true);
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');
  });

  // Flag en false con teléfono NO verificado: permite actualizar a otro número,
  // pero ignora phone: null para no borrarlo.
  seedBase({ requireWhatsappPhoneVerification: false });
  store.set('users/alice', {
    ...store.get('users/alice'),
    phone: '+584121111111',
    phoneNormalized: '+584121111111',
    phoneVerified: false,
    phoneVerifiedAt: null,
    phoneVerifiedVia: null,
  });
  store.set('phoneLocks/+584121111111', { uid: 'alice', phone: '+584121111111' });
  await withServer(async (baseUrl) => {
    const ignoreClear = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: null },
    });
    assert.equal(ignoreClear.status, 200);
    assert.equal(store.get('users/alice').phone, '+584121111111');
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');

    const updateUnverified = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: '04122222222' },
    });
    assert.equal(updateUnverified.status, 200);
    assert.equal(store.get('users/alice').phone, '+584122222222');
    assert.equal(store.get('users/alice').phoneVerified, false);
  });

  // Flag en true: rechaza cambios directos incluso en teléfono no verificado, permite displayName.
  seedBase({ requireWhatsappPhoneVerification: true });
  await withServer(async (baseUrl) => {
    const blocked = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { phone: '04123333333' },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.error.code, 'phone_verification_required');

    const nameOnly = await reqJson(baseUrl, 'PATCH', '/api/me', {
      token: 'token-alice',
      body: { displayName: 'Alice New' },
    });
    assert.equal(nameOnly.status, 200);
    assert.equal(store.get('users/alice').displayName, 'Alice New');
  });
});

test('GET /api/me (ensureProfile) never overwrites verified phone or deletes phoneLocks', async () => {
  const verifiedAt = Timestamp.fromMillis(Date.now() - 60_000);
  seedBase({});
  store.set('users/alice', {
    ...store.get('users/alice'),
    phone: '+584121111111',
    phoneNormalized: '+584121111111',
    phoneVerified: true,
    phoneVerifiedAt: verifiedAt,
    phoneVerifiedVia: 'whatsapp_reverse',
  });
  store.set('phoneLocks/+584121111111', {
    uid: 'alice',
    phone: '+584121111111',
    verified: true,
    verifiedVia: 'whatsapp_reverse',
  });

  await withServer(async (baseUrl) => {
    const res = await reqJson(baseUrl, 'GET', '/api/me', { token: 'token-alice' });
    assert.equal(res.status, 200);
    const alice = store.get('users/alice');
    assert.equal(alice.phone, '+584121111111');
    assert.equal(alice.phoneNormalized, '+584121111111');
    assert.equal(alice.phoneVerified, true);
    assert.equal(alice.phoneVerifiedAt.toMillis(), verifiedAt.toMillis());
    assert.equal(alice.phoneVerifiedVia, 'whatsapp_reverse');
    assert.equal(store.get('phoneLocks/+584121111111').uid, 'alice');
  });
});
