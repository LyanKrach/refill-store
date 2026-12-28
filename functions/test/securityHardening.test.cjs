const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock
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

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (isDeleteTransform(value)) return value;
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
          const leaf = parts[parts.length - 1];
          if (isDeleteTransform(v)) delete cursor[leaf];
          else cursor[leaf] = clone(v);
        } else if (isDeleteTransform(v)) {
          delete current[k];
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
          if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(left))) match = false;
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

const authUsersMock = new Map();
let authTokenResolver = async (token) => {
  throw new Error('Invalid token: ' + token);
};
let authUidSeq = 1;

const mockAuth = {
  verifyIdToken: async (token) => authTokenResolver(token),
  getUser: async (uid) => {
    const u = authUsersMock.get(uid);
    if (u) return { ...u };
    const err = new Error('User not found');
    err.code = 'auth/user-not-found';
    throw err;
  },
  getUserByEmail: async (email) => {
    const clean = email.trim().toLowerCase();
    for (const u of authUsersMock.values()) {
      if ((u.email || '').toLowerCase() === clean) return { ...u };
    }
    const err = new Error('User not found');
    err.code = 'auth/user-not-found';
    throw err;
  },
  updateUser: async (uid, patch) => {
    const current = authUsersMock.get(uid) || { uid, email: null, disabled: false };
    const next = { ...current, ...patch };
    authUsersMock.set(uid, next);
    return next;
  },
  createUser: async (input) => {
    const uid = `created-uid-${authUidSeq++}`;
    const user = {
      uid,
      email: input.email,
      displayName: input.displayName || null,
      disabled: Boolean(input.disabled),
    };
    authUsersMock.set(uid, user);
    return user;
  },
  deleteUser: async (uid) => {
    if (!authUsersMock.has(uid)) {
      const err = new Error('User not found');
      err.code = 'auth/user-not-found';
      throw err;
    }
    authUsersMock.delete(uid);
  },
  generateEmailVerificationLink: async (email) =>
    `https://refill-e254f.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=test-oob-code&apiKey=test-api-key&email=${encodeURIComponent(email)}`,
  revokeRefreshTokens: async () => {},
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    auth: mockAuth,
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
      registrationRequests: 'registrationRequests',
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
    registrationRequests: () => mockDb.collection('registrationRequests'),
    privateSecurityConfigDoc: () => mockDb.collection('privateConfig').doc('security'),
    privateChatbotConfigDoc: () => mockDb.collection('privateConfig').doc('chatbot'),
    privateWhatsappSyncConfigDoc: () => mockDb.collection('privateConfig').doc('whatsappSync'),
    privateCentralOneConfigDoc: () => mockDb.collection('privateConfig').doc('centralOne'),
    privateCentralOneSyncLockDoc: () => mockDb.collection('privateConfig').doc('centralOneSyncLock'),
    dailyStats: () => mockDb.collection('stats').doc('daily').collection('days'),
    configDoc: () => mockDb.collection('config').doc('app'),
    now: () => Timestamp.now(),
    Timestamp,
    fromMillis: (ms) => Timestamp.fromMillis(ms),
    minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60 * 1000),
  },
};

// Track Telegram support webhook invocations
let telegramWebhookCalls = 0;
const telegramSupportPath = path.resolve(__dirname, '../lib/services/telegramSupportBot.js');
require.cache[telegramSupportPath] = {
  id: telegramSupportPath,
  filename: telegramSupportPath,
  loaded: true,
  exports: {
    sendCustomerOrderNotification: async () => {},
    sendCustomerRefundNotification: async () => {},
    sendAdminNewOrderNotification: async () => {},
    sendAdminRefundNotification: async () => {},
    sendAdminUrgentAlert: async () => {},
    sendAdminManualReviewNotification: async () => {},
    handleTelegramSupportWebhook: async () => {
      telegramWebhookCalls += 1;
    },
  },
};

let pabiloMockFn = async () => {
  throw new Error('Pabilo mock not configured');
};
const pabiloModulePath = path.resolve(__dirname, '../lib/services/pabilo.js');
require.cache[pabiloModulePath] = {
  id: pabiloModulePath,
  filename: pabiloModulePath,
  loaded: true,
  exports: {
    verifyPayment: (input) => pabiloMockFn(input),
  },
};

let dispatchCalls = 0;
const dispatchModulePath = path.resolve(__dirname, '../lib/services/dispatch.js');
require.cache[dispatchModulePath] = {
  id: dispatchModulePath,
  filename: dispatchModulePath,
  loaded: true,
  exports: {
    dispatchOrder: async () => {
      dispatchCalls += 1;
      return { status: 'completed', calls: [], allSucceeded: true, message: 'ok' };
    },
    prepareManualOrder: async () => ({ status: 'awaiting_manual', calls: [], allSucceeded: false, message: 'manual' }),
    buildCallPlan: (calls) => calls,
    resolveCentralOneWebhookOrder: async () => 'ignored',
    resolveFazerProcessingOrder: async () => 'ignored',
    resolveProcessingOrder: async () => 'ignored',
  },
};

const orderEmailsPath = path.resolve(__dirname, '../lib/services/orderEmails.js');
require.cache[orderEmailsPath] = {
  id: orderEmailsPath,
  filename: orderEmailsPath,
  loaded: true,
  exports: { sendOrderEmail: async () => {} },
};

const bankLedgerPath = path.resolve(__dirname, '../lib/services/bankLedger.js');
require.cache[bankLedgerPath] = {
  id: bankLedgerPath,
  filename: bankLedgerPath,
  loaded: true,
  exports: { recordInflow: async () => {} },
};

let emailSendCalls = [];
const emailServicePath = path.resolve(__dirname, '../lib/services/email.js');
require.cache[emailServicePath] = {
  id: emailServicePath,
  filename: emailServicePath,
  loaded: true,
  exports: {
    SALES_FROM: 'Refill Store <ventas@recargasrefillstore.com>',
    SUPPORT_FROM: 'Refill Store <soporte@recargasrefillstore.com>',
    ADMIN_EMAIL: 'soporterefillstore@gmail.com',
    DEFAULT_REPLY_TO: 'soporte@recargasrefillstore.com',
    resolveVerifiedFrom: (from) => (String(from || '').includes('soporte@') ? 'Refill Store <soporte@recargasrefillstore.com>' : 'Refill Store <ventas@recargasrefillstore.com>'),
    isEmailConfigured: () => true,
    verifyConnection: async () => ({ ok: true, message: null }),
    resetEmailTransportCache: () => {},
    send: async (message) => {
      emailSendCalls.push(message);
      return { sent: true, reason: null, messageId: `msg-test-${emailSendCalls.length}`, provider: 'resend', fallbackUsed: false };
    },
  },
};

let passwordResetCalls = [];
const passwordResetPath = path.resolve(__dirname, '../lib/services/passwordReset.js');
require.cache[passwordResetPath] = {
  id: passwordResetPath,
  filename: passwordResetPath,
  loaded: true,
  exports: {
    sendPasswordReset: async (email) => {
      passwordResetCalls.push(email);
    },
  },
};

const { createApp } = require('../lib/app.js');
const { clientIp } = require('../lib/lib/http.js');
const {
  isReservedTestEmail,
  isDisposableEmail,
  isBlockedEmailDomain,
  isOwnReservedEmail,
  isServiceAccountEmail,
  hasEmailPlusAlias,
  canonicalizeEmail,
  normalizeReference,
  cleanReferenceInput,
  buildReferenceLookupVariants,
} = require('../lib/lib/ids.js');
const { createIpBlocklistMiddleware, invalidateIpBlocklistCache, matchesBlockedEntry } = require('../lib/middleware/ipBlocklist.js');
const { signatureIsValid } = require('../lib/routes/webhooks.routes.js');
const ordersService = require('../lib/services/orders.js');
const { invalidateConfigCache } = require('../lib/services/settings.js');
const usersService = require('../lib/services/users.js');
const registrationRequestsService = require('../lib/services/registrationRequests.js');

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

function seedCheckoutConfig() {
  store.set('config/app', {
    rate: { value: 100 },
    checkout: {
      maxVerifyAttempts: 5,
      referenceMinLength: 4,
      referenceMaxLength: 20,
      orderExpiryMinutes: 20,
    },
    features: { maintenanceMode: false },
    bank: { code: '0102', idNumber: 'V123', phone: '04120000000' },
  });
}

function seedVerifyOrder(id, overrides = {}) {
  const { payment: paymentOverrides = {}, pricing: pricingOverrides = {}, ...rest } = overrides;
  const order = {
    code: 'RF-TEST01',
    uid: 'u-web',
    user: { email: 'buyer@gmail.com', displayName: 'Buyer' },
    status: 'awaiting_payment',
    fulfillment: 'auto',
    gameId: 'free-fire',
    gameName: 'Free Fire',
    productId: 'p1',
    productName: '100 Diamantes',
    playerId: '123',
    pricing: {
      totalBs: 100,
      totalUsd: 1,
      rate: 100,
      amountDueUsd: 1,
      quantity: 1,
      costUsd: 0,
      profitUsd: 0,
      ...pricingOverrides,
    },
    payment: {
      method: 'pagomovil_bdv',
      reference: null,
      reportedAmountBs: null,
      partials: [],
      paidBs: 0,
      verifiedAt: null,
      attempts: 0,
      providerResponse: null,
      bankSnapshot: { code: '0102', idNumber: 'V123', phone: '04120000000' },
      ...paymentOverrides,
    },
    dispatch: { calls: [] },
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
    ...rest,
  };
  store.set(`orders/${id}`, order);
  return order;
}

function pabiloDuplicatePayment(overrides = {}) {
  return {
    isNew: false,
    found: true,
    reportedAmount: 100,
    amountVerifiedByProvider: true,
    reportedDate: '2026-12-13',
    message: 'Pago móvil duplicado',
    raw: { data: { user_bank_payment: { id: 8359388903, reference: '8359388903' } } },
    httpStatus: 200,
    ...overrides,
  };
}

test('Security hardening suite', async (t) => {
  t.afterEach(() => {
    store.clear();
    authUsersMock.clear();
    invalidateIpBlocklistCache();
    passwordResetCalls = [];
    emailSendCalls = [];
    dispatchCalls = 0;
    telegramWebhookCalls = 0;
    dispatchCalls = 0;
    passwordResetCalls = [];
    delete process.env.TELEGRAM_SUPPORT_WEBHOOK_SECRET;
    delete process.env.INEFABLE_WEBHOOK_SECRET;
    delete process.env.INEFABLE_WEBHOOK_TOKEN;
  });

  await t.test('1. POST /api/webhooks/telegram/support exige X-Telegram-Bot-Api-Secret-Token (401 si falta o falla)', async () => {
    process.env.TELEGRAM_SUPPORT_WEBHOOK_SECRET = 'tg_secret_super_strong_123';
    const payload = { callback_query: { id: 'cb1', from: { id: 999 }, data: 'adm_comp_ord1' } };

    await withServer(async (baseUrl) => {
      const noHeader = await fetch(`${baseUrl}/api/webhooks/telegram/support`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(noHeader.status, 401);

      const badHeader = await fetch(`${baseUrl}/api/webhooks/telegram/support`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'wrong-secret',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(badHeader.status, 401);
      assert.equal(telegramWebhookCalls, 0);

      // Token en URL ya no existe (404)
      const legacyUrl = await fetch(`${baseUrl}/api/webhooks/telegram/support/tg_secret_super_strong_123`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(legacyUrl.status, 404);
      assert.equal(telegramWebhookCalls, 0);

      const valid = await fetch(`${baseUrl}/api/webhooks/telegram/support`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'tg_secret_super_strong_123',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(valid.status, 200);
      assert.equal(telegramWebhookCalls, 1);
    });
  });

  await t.test('2. POST /api/webhooks/inefable es fail-closed cuando el secreto está vacío o en placeholder', async () => {
    process.env.INEFABLE_WEBHOOK_SECRET = '';
    process.env.INEFABLE_WEBHOOK_TOKEN = 'PENDIENTE';

    assert.equal(signatureIsValid(Buffer.from('{}'), 'deadbeef'), false);

    process.env.INEFABLE_WEBHOOK_SECRET = 'PENDIENTE';
    assert.equal(signatureIsValid(Buffer.from('{}'), 'deadbeef'), false);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/webhooks/inefable`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ order: { external_order_id: 'RF-TEST-1' } }),
      });
      assert.equal(res.status, 401);

      // Con firma HMAC válida sí pasa
      process.env.INEFABLE_WEBHOOK_SECRET = 'inefable_real_secret';
      const raw = JSON.stringify({ event: 'ping' });
      const sig = createHmac('sha256', 'inefable_real_secret').update(raw).digest('hex');
      const okRes = await fetch(`${baseUrl}/api/webhooks/inefable`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-signature': sig,
        },
        body: raw,
      });
      assert.equal(okRes.status, 200);
    });
  });

  await t.test('3. clientIp(req) ignora IP spoofed al inicio de X-Forwarded-For y salta proxies de Firebase Hosting', () => {
    const reqDirect = {
      headers: { 'x-forwarded-for': '1.2.3.4, 71.207.57.224' },
      ip: '127.0.0.1',
    };
    assert.equal(clientIp(reqDirect), '71.207.57.224');

    const reqViaHosting = {
      headers: { 'x-forwarded-for': '1.2.3.4, 169.197.83.34, 66.102.8.171' },
      ip: '66.102.8.171',
    };
    assert.equal(clientIp(reqViaHosting), '169.197.83.34');

    const reqSingle = {
      headers: { 'x-forwarded-for': '68.82.223.222' },
      ip: '68.82.223.222',
    };
    assert.equal(clientIp(reqSingle), '68.82.223.222');
  });

  await t.test('4. verifyPayment: canoniza ceros a la izquierda, aplica locks canónicos de Pabilo y rechaza is_new:false sin timeoutPendingRef', async () => {
    assert.equal(normalizeReference('0000123456'), '123456');
    assert.equal(normalizeReference('Ref. 0000-123456'), '123456');

    store.set('config/app', {
      rate: { value: 100 },
      checkout: {
        maxVerifyAttempts: 5,
        referenceMinLength: 4,
        referenceMaxLength: 20,
        orderExpiryMinutes: 20,
      },
      features: { maintenanceMode: false },
      bank: { code: '0102', idNumber: 'V123', phone: '04120000000' },
    });

    const expiresAt = Timestamp.fromMillis(Date.now() + 20 * 60_000);
    store.set('orders/ord-1', {
      code: 'RF-LOCK01',
      uid: 'u1',
      user: { email: 'realbuyer1@gmail.com', displayName: 'Real 1' },
      status: 'awaiting_payment',
      fulfillment: 'auto',
      gameId: 'free-fire',
      gameName: 'Free Fire',
      productId: 'p1',
      productName: '100 Diamantes',
      playerId: '123',
      pricing: { totalBs: 100, totalUsd: 1, rate: 100, amountDueUsd: 1, quantity: 1 },
      payment: { method: 'pagomovil_bdv', reference: null, paidBs: 0, attempts: 0, bankSnapshot: { code: '0102', idNumber: 'V123', phone: '04120000000' } },
      dispatch: { calls: [] },
      expiresAt,
    });
    store.set('orders/ord-2', {
      code: 'RF-LOCK02',
      uid: 'u2',
      user: { email: 'realbuyer2@gmail.com', displayName: 'Real 2' },
      status: 'awaiting_payment',
      fulfillment: 'auto',
      gameId: 'free-fire',
      gameName: 'Free Fire',
      productId: 'p1',
      productName: '100 Diamantes',
      playerId: '456',
      pricing: { totalBs: 100, totalUsd: 1, rate: 100, amountDueUsd: 1, quantity: 1 },
      payment: { method: 'pagomovil_bdv', reference: null, paidBs: 0, attempts: 0, bankSnapshot: { code: '0102', idNumber: 'V123', phone: '04120000000' } },
      dispatch: { calls: [] },
      expiresAt,
    });

    // Ambas órdenes usan variantes distintas (últimos 6 vs 8 dígitos) que devuelven el mismo movimiento de Pabilo
    pabiloMockFn = async () => ({
      isNew: true,
      found: true,
      reportedAmount: 100,
      amountVerifiedByProvider: true,
      reportedDate: '2026-12-07',
      message: 'OK',
      raw: { data: { user_bank_payment: { id: 987654321, reference: '0099123456', amount: 100 } } },
      httpStatus: 200,
    });

    const first = await ordersService.verifyPayment(
      { uid: 'u1', email: 'realbuyer1@gmail.com', isStaff: false, isAdmin: false },
      'ord-1',
      '00123456',
      '190.1.2.3'
    );
    assert.equal(first.verified, true);
    assert.equal(dispatchCalls, 1);

    // Segunda orden envía variante distinta ("99123456") pero Pabilo devuelve el mismo user_bank_payment.id -> bloqueada por lock secundario
    await assert.rejects(
      () =>
        ordersService.verifyPayment(
          { uid: 'u2', email: 'realbuyer2@gmail.com', isStaff: false, isAdmin: false },
          'ord-2',
          '99123456',
          '190.1.2.3'
        ),
      (err) => err && err.code === 'payment_rejected' && /RF-LOCK01/.test(err.message)
    );
    assert.equal(dispatchCalls, 1);

    // isSelfRetry NO aprueba is_new: false solo porque attempts > 1 si la referencia previa fue distinta
    store.set('orders/ord-3', {
      code: 'RF-RETRY3',
      uid: 'u3',
      user: { email: 'realbuyer3@gmail.com', displayName: 'Real 3' },
      status: 'payment_rejected',
      fulfillment: 'auto',
      gameId: 'free-fire',
      gameName: 'Free Fire',
      productId: 'p1',
      productName: '100 Diamantes',
      playerId: '789',
      pricing: { totalBs: 100, totalUsd: 1, rate: 100, amountDueUsd: 1, quantity: 1 },
      payment: {
        method: 'pagomovil_bdv',
        reference: '111111',
        lastAttemptedReference: '111111',
        paidBs: 0,
        attempts: 3,
        bankSnapshot: { code: '0102', idNumber: 'V123', phone: '04120000000' },
      },
      dispatch: { calls: [] },
      expiresAt,
    });

    pabiloMockFn = async () => ({
      isNew: false,
      found: true,
      reportedAmount: 100,
      amountVerifiedByProvider: true,
      reportedDate: '2026-12-07',
      message: 'Ya verificada',
      raw: { data: { user_bank_payment: { id: 555555, reference: '777888', amount: 100 } } },
      httpStatus: 200,
    });

    await assert.rejects(
      () =>
        ordersService.verifyPayment(
          { uid: 'u3', email: 'realbuyer3@gmail.com', isStaff: false, isAdmin: false },
          'ord-3',
          '777888',
          '190.1.2.3'
        ),
      (err) => err && err.code === 'payment_rejected'
    );
    assert.equal(dispatchCalls, 1);
  });

  await t.test('5. password-reset rate-limita por phone sin filtrar maskedEmail y isReservedTestEmail bloquea RFC 2606', async () => {
    assert.equal(isReservedTestEmail('qa123@example.com'), true);
    assert.equal(isReservedTestEmail('foo@sub.example.org'), true);
    assert.equal(isReservedTestEmail('test@domain.invalid'), true);
    assert.equal(isReservedTestEmail('user@foo.test'), true);
    assert.equal(isReservedTestEmail('cliente@gmail.com'), false);

    // Bloqueo en ensureProfile y createOrder
    await assert.rejects(
      () =>
        usersService.ensureProfile({
          uid: 'qa-uid',
          email: 'qa999@example.com',
          emailVerified: false,
          displayName: 'QA',
          photoURL: null,
          role: 'customer',
          isAdmin: false,
          isStaff: false,
          authTime: 0,
        }),
      (err) => err && err.status === 400 && err.code === 'invalid_argument'
    );

    await assert.rejects(
      () =>
        ordersService.createOrder(
          { uid: 'qa-uid', email: 'qa999@example.com', isStaff: false, isAdmin: false },
          { uid: 'qa-uid', email: 'qa999@example.com', banned: false },
          { gameId: 'g', productId: 'p', playerId: '1', quantity: 1, paymentMethod: 'pagomovil_bdv' }
        ),
      (err) => err && err.status === 400 && err.code === 'invalid_argument'
    );

    // password-reset con phone: 3 permitidos y el 4to devuelve 429 (sin hashear ''), y no devuelve maskedEmail
    store.set('users/u-phone-1', { email: 'cliente@gmail.com', phone: '+584121234567' });

    await withServer(async (baseUrl) => {
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${baseUrl}/api/auth/password-reset`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `198.51.100.${i + 1}`,
          },
          body: JSON.stringify({ phone: '+584121234567' }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.data.maskedEmail, undefined);
      }

      const fourth = await fetch(`${baseUrl}/api/auth/password-reset`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.99',
        },
        body: JSON.stringify({ phone: '04121234567' }),
      });
      assert.equal(fourth.status, 429);
    });
  });

  await t.test('6. IP blocklist: bloquea IP exacta y ::ffff: con 403 antes de Auth/rutas y respeta caché de 60s', async () => {
    assert.equal(matchesBlockedEntry('::ffff:112.121.184.34', '112.121.184.34'), true);
    assert.equal(matchesBlockedEntry('192.0.2.50', '192.0.2.0/24'), true);

    store.set('privateConfig/security', {
      blockedIps: ['112.121.184.34'],
    });
    invalidateIpBlocklistCache();

    let authCalled = false;
    authTokenResolver = async () => {
      authCalled = true;
      return { uid: 'x', email: 'x@gmail.com', email_verified: true, auth_time: 1 };
    };

    await withServer(async (baseUrl) => {
      const blockedDirect = await fetch(`${baseUrl}/api/me`, {
        headers: {
          authorization: 'Bearer fake',
          'x-forwarded-for': '112.121.184.34',
        },
      });
      assert.equal(blockedDirect.status, 403);
      const b1 = await blockedDirect.json();
      assert.equal(b1.ok, false);
      assert.equal(authCalled, false);

      const blockedMapped = await fetch(`${baseUrl}/api/health`, {
        headers: { 'x-forwarded-for': '::ffff:112.121.184.34' },
      });
      assert.equal(blockedMapped.status, 403);

      const allowed = await fetch(`${baseUrl}/api/health`, {
        headers: { 'x-forwarded-for': '198.51.100.12' },
      });
      assert.equal(allowed.status, 200);
    });

    // Verifica caché de 60s
    let loads = 0;
    let fakeNow = 1_000_000;
    const mw = createIpBlocklistMiddleware({
      ttlMs: 60_000,
      nowMs: () => fakeNow,
      loadBlockedIps: async () => {
        loads += 1;
        return ['203.0.113.5'];
      },
    });
    const runMw = (ip) =>
      new Promise((resolve) => {
        const res = {
          statusCode: 200,
          status(c) { this.statusCode = c; return this; },
          json(p) { resolve({ status: this.statusCode, body: p, nextCalled: false }); },
        };
        mw({ headers: { 'x-forwarded-for': ip }, ip }, res, () => resolve({ status: 200, nextCalled: true }));
      });

    assert.equal((await runMw('198.51.100.7')).nextCalled, true);
    assert.equal(loads, 1);
    fakeNow += 30_000;
    assert.equal((await runMw('203.0.113.5')).status, 403);
    assert.equal(loads, 1);
    fakeNow += 31_000;
    assert.equal((await runMw('198.51.100.7')).nextCalled, true);
    assert.equal(loads, 2);
  });

  await t.test('7. Dominios desechables devuelven 400 directo sin crear solicitud pendiente', async () => {
    assert.equal(isDisposableEmail('probe@mailinator.com'), true);
    assert.equal(isDisposableEmail('user@9k3r.com'), true);
    assert.equal(isBlockedEmailDomain('x@yopmail.com'), true);
    assert.equal(isBlockedEmailDomain('real@hotmail.com'), false);

    await withServer(async (baseUrl) => {
      for (const badEmail of ['probe@mailinator.com', 'test@9k3r.com', 'qa@example.com']) {
        const res = await fetch(`${baseUrl}/api/auth/request-registration`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.44',
          },
          body: JSON.stringify({ email: badEmail, displayName: 'Probe' }),
        });
        assert.equal(res.status, 400);
      }
    });

    const reqSnap = await mockDb.collection('registrationRequests').get();
    assert.equal(reqSnap.size, 0);
  });

  await t.test('8. Nueva cuenta @gmail.com entra normal; nueva @hotmail.com queda pendiente y devuelve 403 hasta aprobación', async () => {
    const gmailProfile = await usersService.ensureProfile({
      uid: 'gmail-new-1',
      email: 'cliente.nuevo@gmail.com',
      emailVerified: true,
      displayName: 'Cliente Gmail',
      photoURL: null,
      role: 'user',
      isAdmin: false,
      isStaff: false,
      authTime: 1,
    });
    assert.equal(gmailProfile.approvalStatus, 'approved');

    authUsersMock.set('hotmail-new-1', {
      uid: 'hotmail-new-1',
      email: 'nuevo@hotmail.com',
      displayName: 'Nuevo Hotmail',
      disabled: false,
    });

    await assert.rejects(
      () =>
        usersService.ensureProfile(
          {
            uid: 'hotmail-new-1',
            email: 'nuevo@hotmail.com',
            emailVerified: false,
            displayName: 'Nuevo Hotmail',
            photoURL: null,
            role: 'user',
            isAdmin: false,
            isStaff: false,
            authTime: 1,
          },
          { ip: '198.51.100.55', userAgent: 'TestAgent/1.0' }
        ),
      (err) => err && err.status === 403 && err.code === 'forbidden'
    );

    assert.equal(authUsersMock.get('hotmail-new-1').disabled, true);
    const pendingDoc = store.get('users/hotmail-new-1');
    assert.equal(pendingDoc.approvalStatus, 'pending');

    await assert.rejects(
      () =>
        ordersService.createOrder(
          { uid: 'hotmail-new-1', email: 'nuevo@hotmail.com', isStaff: false, isAdmin: false },
          { uid: 'hotmail-new-1', ...pendingDoc },
          { gameId: 'g', productId: 'p', playerId: '1', quantity: 1, paymentMethod: 'pagomovil_bdv' }
        ),
      (err) => err && err.status === 403 && err.code === 'forbidden'
    );
  });

  await t.test('9. Cuenta existente legacy @hotmail.com sin approvalStatus sigue operando normal', async () => {
    store.set('users/legacy-hotmail', {
      uid: 'legacy-hotmail',
      email: 'antiguo@hotmail.com',
      displayName: 'Cliente Antiguo',
      photoURL: null,
      phone: null,
      role: 'user',
      banned: false,
      bannedReason: null,
      walletBalanceUsd: 5,
      points: 0,
      tier: 'bronce',
      referralCode: 'REF-LEGACY',
      referredBy: null,
      referralCount: 0,
      stats: { totalOrders: 2, completedOrders: 2, totalSpentUsd: 20, lastOrderAt: null },
      preferences: { notifyEmail: true, notifyOrderUpdates: true },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastLoginAt: null,
    });

    const profile = await usersService.ensureProfile({
      uid: 'legacy-hotmail',
      email: 'antiguo@hotmail.com',
      emailVerified: true,
      displayName: 'Cliente Antiguo',
      photoURL: null,
      role: 'user',
      isAdmin: false,
      isStaff: false,
      authTime: 1,
    });
    assert.equal(profile.uid, 'legacy-hotmail');
    assert.equal(profile.approvalStatus, undefined);
    usersService.assertNotBanned(profile);
  });

  await t.test('10. Admin Aprobar habilita cuenta y Rechazar + Bloquear IP añade IP a blockedIps', async () => {
    const adminUser = {
      uid: 'admin-1',
      email: 'admin@gmail.com',
      emailVerified: true,
      displayName: 'Admin',
      photoURL: null,
      role: 'admin',
      isAdmin: true,
      isStaff: true,
      authTime: 1,
    };

    // Caso A: solicitud web aprobada por admin
    const reqA = await registrationRequestsService.submitRegistrationRequest({
      email: 'corporativo@outlook.com',
      displayName: 'Usuario Outlook',
      phone: '04121234567',
      ip: '198.51.100.70',
      userAgent: 'Mozilla/5.0',
    });
    assert.equal(reqA.status, 'pending');

    const approved = await registrationRequestsService.approveRegistrationRequest(
      reqA.id,
      adminUser,
      '198.51.100.1'
    );
    assert.equal(approved.request.status, 'approved');
    assert.equal(authUsersMock.get(approved.uid).disabled, false);
    assert.equal(store.get(`users/${approved.uid}`).approvalStatus, 'approved');
    assert.ok(passwordResetCalls.includes('corporativo@outlook.com'));

    // Caso B: bypass rechazado con blockIp=true
    authUsersMock.set('bypass-uid', {
      uid: 'bypass-uid',
      email: 'sospechoso@yahoo.com',
      displayName: 'Sospechoso',
      disabled: false,
    });
    await assert.rejects(
      () =>
        usersService.ensureProfile(
          {
            uid: 'bypass-uid',
            email: 'sospechoso@yahoo.com',
            emailVerified: false,
            displayName: 'Sospechoso',
            photoURL: null,
            role: 'user',
            isAdmin: false,
            isStaff: false,
            authTime: 1,
          },
          { ip: '203.0.113.88', userAgent: 'curl/8.5.0' }
        ),
      (err) => err && err.status === 403
    );

    const pendingList = await registrationRequestsService.listRegistrationRequests({ status: 'pending' });
    const reqB = pendingList.requests.find((r) => r.email === 'sospechoso@yahoo.com');
    assert.ok(reqB);

    const rejected = await registrationRequestsService.rejectRegistrationRequest(
      reqB.id,
      adminUser,
      { blockIp: true },
      '198.51.100.1'
    );
    assert.equal(rejected.request.status, 'rejected');
    assert.equal(rejected.blockedIp, '203.0.113.88');
    assert.equal(authUsersMock.has('bypass-uid'), false);
    const secDoc = store.get('privateConfig/security');
    assert.ok(secDoc.blockedIps.includes('203.0.113.88'));
  });

  await t.test('11. clientIp detrás de Cloudflare + Google Hosting extrae IP real e ignora spoofing directo', async () => {
    // Caso 1: Detrás de Cloudflare + Hosting (XFF solo contiene IPs de proxies confiables)
    const cfHostingReq = {
      headers: {
        'x-forwarded-for': '172.70.1.5, 74.125.209.36',
        'cf-connecting-ip': '45.197.2.61',
      },
      ip: '74.125.209.36',
    };
    assert.equal(clientIp(cfHostingReq), '45.197.2.61');

    // Caso 2: Detrás de Firebase Hosting / Fastly con fastly-client-ip
    const fastlyReq = {
      headers: {
        'x-forwarded-for': '66.249.84.139',
        'fastly-client-ip': '198.51.100.44',
      },
      ip: '66.249.84.139',
    };
    assert.equal(clientIp(fastlyReq), '198.51.100.44');

    // Caso 3: Llamada directa a Cloud Run desde IP no confiable falsificando XFF y CF-Connecting-IP
    const spoofedDirectReq = {
      headers: {
        'x-forwarded-for': '1.2.3.4, 45.197.2.61',
        'cf-connecting-ip': '5.6.7.8',
      },
      ip: '45.197.2.61',
    };
    assert.equal(clientIp(spoofedDirectReq), '45.197.2.61');
  });

  await t.test('12. emailVerified gate: bloquea cuenta nueva no verificada (403 EMAIL_NOT_VERIFIED), habilita al verificar y respeta legacy', async () => {
    store.set('games/g-verif', {
      id: 'g-verif',
      name: 'Juego Test',
      slug: 'juego-test',
      active: true,
      storefront: 'refill',
      fields: [{ key: 'playerId', label: 'ID', required: true }],
    });
    store.set('products/p-verif', {
      id: 'p-verif',
      gameId: 'g-verif',
      name: 'Paquete Test',
      priceUsd: 2,
      costUsd: 1.5,
      active: true,
      stock: 10,
      fulfillment: 'manual',
      calls: [],
    });

    const newUnverifiedUser = {
      uid: 'new-unverified-1',
      email: 'nuevo.cliente@gmail.com',
      emailVerified: false,
      displayName: 'Nuevo',
      photoURL: null,
      role: 'user',
      isAdmin: false,
      isStaff: false,
      authTime: 1,
    };
    authUsersMock.set('new-unverified-1', {
      uid: 'new-unverified-1',
      email: 'nuevo.cliente@gmail.com',
      emailVerified: false,
      disabled: false,
    });

    const newProfile = await usersService.ensureProfile(newUnverifiedUser);
    assert.equal(newProfile.requireEmailVerification, true);

    await assert.rejects(
      () =>
        ordersService.createOrder(newUnverifiedUser, newProfile, {
          gameId: 'g-verif',
          productId: 'p-verif',
          playerFields: { playerId: '123456789' },
          quantity: 1,
          paymentMethod: 'pagomovil_bdv',
          clientPlatform: 'web',
          ip: '198.51.100.20',
          userAgent: 'Mozilla/5.0',
        }),
      (err) => err && err.status === 403 && err.code === 'EMAIL_NOT_VERIFIED'
    );

    // Al verificar su correo (token con emailVerified: true), limpia requireEmailVerification y crea la orden
    const verifiedUser = { ...newUnverifiedUser, emailVerified: true };
    const refreshedProfile = await usersService.ensureProfile(verifiedUser);
    assert.equal(refreshedProfile.requireEmailVerification, false);

    const createdOrder = await ordersService.createOrder(verifiedUser, refreshedProfile, {
      gameId: 'g-verif',
      productId: 'p-verif',
      playerFields: { playerId: '123456789' },
      quantity: 1,
      paymentMethod: 'pagomovil_bdv',
      clientPlatform: 'web',
      ip: '198.51.100.20',
      userAgent: 'Mozilla/5.0',
    });
    assert.ok(createdOrder.id);

    // Cuenta legacy pre-existente (sin requireEmailVerification) opera normal aunque emailVerified === false
    store.set('users/legacy-user-1', {
      email: 'legacy@gmail.com',
      displayName: 'Legacy',
      photoURL: null,
      phone: null,
      role: 'user',
      banned: false,
      bannedReason: null,
      walletBalanceUsd: 0,
      points: 0,
      tier: 'hierro',
      referralCode: 'REF-LEG001',
      referredBy: null,
      referralCount: 0,
      stats: { totalOrders: 2, completedOrders: 2, totalSpentUsd: 10, lastOrderAt: null },
      preferences: { notifyEmail: true, notifyOrderUpdates: true },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastLoginAt: Timestamp.now(),
    });
    const legacyAuth = {
      uid: 'legacy-user-1',
      email: 'legacy@gmail.com',
      emailVerified: false,
      displayName: 'Legacy',
      photoURL: null,
      role: 'user',
      isAdmin: false,
      isStaff: false,
      authTime: 1,
    };
    const legacyProfile = await usersService.ensureProfile(legacyAuth);
    assert.equal(legacyProfile.requireEmailVerification, undefined);

    const legacyOrder = await ordersService.createOrder(legacyAuth, legacyProfile, {
      gameId: 'g-verif',
      productId: 'p-verif',
      playerFields: { playerId: '987654321' },
      quantity: 1,
      paymentMethod: 'pagomovil_bdv',
      clientPlatform: 'web',
      ip: '198.51.100.21',
      userAgent: 'Mozilla/5.0',
    });
    assert.ok(legacyOrder.id);
  });

  await t.test('13. POST /api/orders/sync-whatsapp rechaza 401 sin x-api-secret válido o sin secreto configurado', async () => {
    const prevSecret = process.env.SYNC_SECRET_KEY;
    try {
      await withServer(async (baseUrl) => {
        delete process.env.SYNC_SECRET_KEY;
        store.delete('privateConfig/whatsappSync');
        const noServerSecretRes = await fetch(`${baseUrl}/api/orders/sync-whatsapp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-secret': 'anything' },
          body: JSON.stringify({}),
        });
        assert.equal(noServerSecretRes.status, 401);

        process.env.SYNC_SECRET_KEY = 'expected-sync-secret-test';
        const missingHeaderRes = await fetch(`${baseUrl}/api/orders/sync-whatsapp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(missingHeaderRes.status, 401);

        const wrongHeaderRes = await fetch(`${baseUrl}/api/orders/sync-whatsapp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-secret': 'wrong-secret' },
          body: JSON.stringify({}),
        });
        assert.equal(wrongHeaderRes.status, 401);
      });
    } finally {
      if (prevSecret === undefined) delete process.env.SYNC_SECRET_KEY;
      else process.env.SYNC_SECRET_KEY = prevSecret;
    }
  });

  await t.test('14. Bloquea @recargasrefillstore.com (incluyendo +admin y subdominios) con 400 en registro público y ensureProfile', async () => {
    assert.equal(isOwnReservedEmail('soporte+admin@recargasrefillstore.com'), true);
    assert.equal(isOwnReservedEmail('test@sub.recargasrefillstore.com'), true);
    assert.equal(isOwnReservedEmail('cliente@gmail.com'), false);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/request-registration`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.77',
        },
        body: JSON.stringify({
          email: 'soporte+admin@recargasrefillstore.com',
          displayName: 'Impostor',
        }),
      });
      assert.equal(res.status, 400);
    });

    await assert.rejects(
      () =>
        usersService.ensureProfile({
          uid: 'own-domain-bypass',
          email: 'soporte+admin@recargasrefillstore.com',
          emailVerified: false,
          displayName: 'Impostor',
          photoURL: null,
          role: 'user',
          isAdmin: false,
          isStaff: false,
          authTime: 1,
        }),
      (err) => err && err.status === 400 && err.code === 'invalid_argument'
    );
  });

  await t.test('15. POST /api/auth/send-verification-email usa mailer propio, aplica rate-limit (3/30m -> 429) y rechaza cuentas verificadas (409)', async () => {
    authUsersMock.set('verif-uid-1', {
      uid: 'verif-uid-1',
      email: 'verif.nuevo@gmail.com',
      emailVerified: false,
      disabled: false,
    });
    authUsersMock.set('verif-uid-2', {
      uid: 'verif-uid-2',
      email: 'ya.verificado@gmail.com',
      emailVerified: true,
      disabled: false,
    });

    let currentUid = 'verif-uid-1';
    authTokenResolver = async () => {
      const rec = authUsersMock.get(currentUid);
      return {
        uid: rec.uid,
        email: rec.email,
        email_verified: rec.emailVerified,
        auth_time: 1,
      };
    };

    await withServer(async (baseUrl) => {
      // users/verif-uid-1 aún NO existe antes del primer POST /send-verification-email
      assert.equal(store.has('users/verif-uid-1'), false);

      // 3 envíos permitidos en ventana de 30m
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${baseUrl}/api/auth/send-verification-email`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer tok',
            'x-forwarded-for': '198.51.100.88',
          },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 200);
      }

      assert.equal(store.has('users/verif-uid-1'), true);
      assert.equal(store.get('users/verif-uid-1').requireEmailVerification, true);

      const verifEmails = emailSendCalls.filter((m) => m.subject === 'Verifica tu correo en Refill Store');
      assert.equal(verifEmails.length, 3);
      assert.equal(verifEmails[0].to, 'verif.nuevo@gmail.com');
      assert.equal(verifEmails[0].subject, 'Verifica tu correo en Refill Store');
      assert.ok(verifEmails[0].html.includes('https://recargasrefillstore.com/auth/action?mode=verifyEmail'));

      // 4to intento excede rate-limit (429)
      const fourth = await fetch(`${baseUrl}/api/auth/send-verification-email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok',
          'x-forwarded-for': '198.51.100.88',
        },
        body: JSON.stringify({}),
      });
      assert.equal(fourth.status, 429);

      // Cuenta ya verificada recibe 409 desde otra IP
      currentUid = 'verif-uid-2';
      const verifiedRes = await fetch(`${baseUrl}/api/auth/send-verification-email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok',
          'x-forwarded-for': '198.51.100.89',
        },
        body: JSON.stringify({}),
      });
      assert.equal(verifiedRes.status, 409);
    });
  });

  await t.test('16. Rechaza alias +, *.iam.gserviceaccount.com y euploading.com con 400 en registros nuevos sin romper cuentas legacy', async () => {
    assert.equal(hasEmailPlusAlias('user+tag@gmail.com'), true);
    assert.equal(hasEmailPlusAlias('normal.user@gmail.com'), false);
    assert.equal(isServiceAccountEmail('firebase-adminsdk-3aphb@myan-ticket.iam.gserviceaccount.com'), true);
    assert.equal(isDisposableEmail('probe@euploading.com'), true);

    await withServer(async (baseUrl) => {
      for (const badEmail of [
        'user+tag@outlook.com',
        'firebase-adminsdk-3aphb@myan-ticket.iam.gserviceaccount.com',
        'i113338kmrw8lz2@euploading.com',
      ]) {
        const res = await fetch(`${baseUrl}/api/auth/request-registration`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.91',
          },
          body: JSON.stringify({ email: badEmail, displayName: 'Probe' }),
        });
        assert.equal(res.status, 400);
      }
    });

    for (const [idx, badEmail] of [
      'myantickets7+rf1797170395@gmail.com',
      'firebase-adminsdk-fbsvc@pride-of-myanmar.iam.gserviceaccount.com',
      'i113338kmrw8lz2@euploading.com',
    ].entries()) {
      await assert.rejects(
        () =>
          usersService.ensureProfile({
            uid: `bad-new-${idx}`,
            email: badEmail,
            emailVerified: true,
            displayName: 'Attacker',
            photoURL: null,
            role: 'user',
            isAdmin: false,
            isStaff: false,
            authTime: 1,
          }),
        (err) => err && err.status === 400 && err.code === 'invalid_argument'
      );
    }

    // Cuenta legacy ya existente en users/* con alias + sigue operando normal
    store.set('users/legacy-plus', {
      uid: 'legacy-plus',
      email: 'cliente+legacy@gmail.com',
      displayName: 'Cliente Legacy',
      photoURL: null,
      phone: null,
      role: 'user',
      banned: false,
      bannedReason: null,
      walletBalanceUsd: 0,
      points: 0,
      tier: 'bronce',
      referralCode: 'REF-LEGPLUS',
      referredBy: null,
      referralCount: 0,
      stats: { totalOrders: 1, completedOrders: 1, totalSpentUsd: 5, lastOrderAt: null },
      preferences: { notifyEmail: true, notifyOrderUpdates: true },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastLoginAt: null,
    });
    const legacy = await usersService.ensureProfile({
      uid: 'legacy-plus',
      email: 'cliente+legacy@gmail.com',
      emailVerified: true,
      displayName: 'Cliente Legacy',
      photoURL: null,
      role: 'user',
      isAdmin: false,
      isStaff: false,
      authTime: 1,
    });
    assert.equal(legacy.uid, 'legacy-plus');
  });

  await t.test('17. Rechaza con 403 un nuevo Gmail cuyo canonicalEmail coincide con un correo bloqueado', async () => {
    assert.equal(canonicalizeEmail('m.y.a.n.t.i.c.k.e.t.s.7+foo@googlemail.com'), 'myantickets7@gmail.com');

    store.set('privateConfig/security', {
      blockedEmails: ['myantickets7@gmail.com'],
    });
    authUsersMock.set('dot-bypass-1', {
      uid: 'dot-bypass-1',
      email: 'm.y.a.n.t.i.c.k.e.t.s.7@gmail.com',
      emailVerified: true,
      disabled: false,
    });

    await assert.rejects(
      () =>
        usersService.ensureProfile({
          uid: 'dot-bypass-1',
          email: 'm.y.a.n.t.i.c.k.e.t.s.7@gmail.com',
          emailVerified: true,
          displayName: 'Dot Bypass',
          photoURL: null,
          role: 'user',
          isAdmin: false,
          isStaff: false,
          authTime: 1,
        }),
      (err) => err && err.status === 403 && err.code === 'forbidden'
    );
    assert.equal(authUsersMock.get('dot-bypass-1').disabled, true);
    assert.equal(store.has('users/dot-bypass-1'), false);
  });

  await t.test('18. Preserva tope de 3 órdenes pendientes y aplica cooldown 429 ante >= 4 canceladas/expiradas sin pago en 60 min y rate-limit 5/15m', async () => {
    const uid = 'order-loop-user';
    const userObj = {
      uid,
      email: 'comprador@gmail.com',
      emailVerified: true,
      displayName: 'Comprador',
      photoURL: null,
      role: 'user',
      isAdmin: false,
      isStaff: false,
      authTime: 1,
    };
    store.set(`users/${uid}`, {
      uid,
      email: 'comprador@gmail.com',
      displayName: 'Comprador',
      photoURL: null,
      phone: null,
      role: 'user',
      banned: false,
      bannedReason: null,
      approvalStatus: 'approved',
      walletBalanceUsd: 0,
      points: 0,
      tier: 'bronce',
      referralCode: 'REF-LOOP1',
      referredBy: null,
      referralCount: 0,
      stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
      preferences: { notifyEmail: true, notifyOrderUpdates: true },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastLoginAt: Timestamp.now(),
    });
    const profile = { uid, ...store.get(`users/${uid}`) };

    // A) Tope intacto de 3 órdenes activas pendientes -> la 4ta falla con 409 too_many_open_orders
    const futureExpiry = Timestamp.fromMillis(Date.now() + 20 * 60_000);
    for (let i = 0; i < 3; i += 1) {
      store.set(`orders/open-${i}`, {
        code: `RF-OPEN${i}`,
        uid,
        status: 'awaiting_payment',
        payment: { paidBs: 0 },
        expiresAt: futureExpiry,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    }
    await assert.rejects(
      () =>
        ordersService.createWalletTopupOrder(userObj, profile, {
          amountUsd: 2,
          paymentMethod: 'pagomovil_bdv',
          ip: '198.51.100.120',
          userAgent: 'TestAgent',
        }),
      (err) => err && err.status === 409 && err.details?.code === 'too_many_open_orders'
    );

    // B) Limpia órdenes abiertas, siembra 4 órdenes cancelled/expired sin pago en últimos 60 min -> 429
    for (let i = 0; i < 3; i += 1) store.delete(`orders/open-${i}`);
    for (let i = 0; i < 4; i += 1) {
      store.set(`orders/aborted-${i}`, {
        code: `RF-ABRT${i}`,
        uid,
        status: i % 2 === 0 ? 'cancelled' : 'expired',
        payment: { paidBs: 0 },
        createdAt: Timestamp.fromMillis(Date.now() - 10 * 60_000),
        updatedAt: Timestamp.fromMillis(Date.now() - 5 * 60_000),
      });
    }
    await assert.rejects(
      () =>
        ordersService.createWalletTopupOrder(userObj, profile, {
          amountUsd: 2,
          paymentMethod: 'pagomovil_bdv',
          ip: '198.51.100.120',
          userAgent: 'TestAgent',
        }),
      (err) => err && err.status === 429 && err.code === 'rate_limited'
    );

    // C) Rate-limit HTTP de creación: 5 permitidas cada 15 min por uid, la 6ta devuelve 429
    for (let i = 0; i < 4; i += 1) store.delete(`orders/aborted-${i}`);
    authTokenResolver = async () => ({
      uid,
      email: 'comprador@gmail.com',
      email_verified: true,
      auth_time: 1,
    });
    await withServer(async (baseUrl) => {
      for (let i = 0; i < 5; i += 1) {
        // Limpiar orden creada para no chocar con el tope de 3 abiertas y probar específicamente el rate-limit 5/15m
        for (const [k] of [...store.entries()]) {
          if (k.startsWith('orders/')) store.delete(k);
        }
        const res = await fetch(`${baseUrl}/api/orders/topup`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer tok',
            'x-forwarded-for': `198.51.100.${130 + i}`,
          },
          body: JSON.stringify({ amountUsd: 2, paymentMethod: 'pagomovil_bdv' }),
        });
        assert.equal(res.status, 201);
      }

      const sixth = await fetch(`${baseUrl}/api/orders/topup`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok',
          'x-forwarded-for': '198.51.100.139',
        },
        body: JSON.stringify({ amountUsd: 2, paymentMethod: 'pagomovil_bdv' }),
      });
      assert.equal(sixth.status, 429);
    });
  });

  await t.test('19. GET /api/activity no expone id crudo, referencia, pago ni datos personales', async () => {
    store.set('orders/wa_008359388903', {
      code: 'WA-388903',
      uid: 'whatsapp:+584141234567',
      user: { email: 'robado@example.com', displayName: 'Carlos Pérez' },
      status: 'completed',
      fulfillment: 'auto',
      gameId: 'free-fire',
      gameName: 'Free Fire',
      productName: '100 Diamantes',
      playerId: '8359388903',
      referencia: '8359388903',
      payment: {
        method: 'pagomovil_bdv',
        reference: '8359388903',
        reportedAmountBs: 100,
        providerResponse: { data: { user_bank_payment: { id: 8359388903 } } },
      },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/activity`);
      assert.equal(res.status, 200);
      const body = await res.json();
      const raw = JSON.stringify(body);

      for (const forbidden of [
        'wa_008359388903',
        '8359388903',
        'WA-388903',
        'robado@example.com',
        'referencia',
        'payment',
        'playerId',
        'orderId',
      ]) {
        assert.equal(raw.includes(forbidden), false, `activity no debe exponer ${forbidden}`);
      }

      assert.equal(body.data.items.length, 1);
      assert.match(body.data.items[0].id, /^[a-f0-9]{16}$/);
      assert.notEqual(body.data.items[0].id, 'wa_008359388903');
      assert.equal(body.data.items[0].who, 'Carlos');
      assert.equal(body.data.items[0].status, 'entregado');
      assert.equal(body.data.items[0].playerId, undefined);
      assert.equal(body.data.items[0].referencia, undefined);
      assert.equal(body.data.items[0].payment, undefined);
    });
  });

  await t.test('20. RF-VXBSCF: pago de WhatsApp no permite robar la referencia desde la Web (dos intentos, cero bypass)', async () => {
    seedCheckoutConfig();
    seedVerifyOrder('wa_008359388903', {
      code: 'WA-388903',
      uid: 'whatsapp:+584141234567',
      status: 'completed',
      referencia: '8359388903',
      payment: {
        reference: '8359388903',
        reportedAmountBs: 100,
        paidBs: 100,
        verifiedAt: Timestamp.now(),
        attempts: 1,
      },
    });
    seedVerifyOrder('web-rf-vxbscf', { code: 'RF-VXBSCF', uid: 'u-web' });

    pabiloMockFn = async () => pabiloDuplicatePayment();
    const attacker = { uid: 'u-web', email: 'buyer@gmail.com', isStaff: false, isAdmin: false };

    await assert.rejects(
      () => ordersService.verifyPayment(attacker, 'web-rf-vxbscf', '8359388903', '190.1.2.3'),
      (err) => err && err.code === 'payment_rejected' && /referencia ya fue utilizada/i.test(err.message)
    );

    let saved = store.get('orders/web-rf-vxbscf');
    assert.equal(saved.status, 'payment_rejected');
    assert.equal(saved.payment.reference, undefined);
    assert.equal(saved.payment.timeoutPendingRef, undefined);
    assert.equal((await mockDb.collection('paymentRefs').doc('8359388903').get()).exists, false);

    // Segundo intento: tampoco hay auto-bypass ni rastro de la referencia.
    await assert.rejects(
      () => ordersService.verifyPayment(attacker, 'web-rf-vxbscf', '8359388903', '190.1.2.3'),
      (err) => err && err.code === 'payment_rejected'
    );

    saved = store.get('orders/web-rf-vxbscf');
    assert.equal(saved.status, 'payment_rejected');
    assert.equal(saved.payment.reference, undefined);
    assert.equal(saved.payment.timeoutPendingRef, undefined);
    assert.equal(dispatchCalls, 0);
  });

  await t.test('21. reconciledDuplicate sólo con timeoutPendingRef real, reciente y sin locks ajenos', async () => {
    assert.deepEqual(
      new Set(buildReferenceLookupVariants('008359388903')),
      new Set(['8359388903', '008359388903', '08359388903'])
    );

    seedCheckoutConfig();
    seedVerifyOrder('web-retry-ok', {
      uid: 'u-web',
      payment: {
        timeoutPendingRef: '08359388903',
        timeoutPendingAt: Timestamp.fromMillis(Date.now() - 5 * 60_000),
      },
    });
    pabiloMockFn = async () => pabiloDuplicatePayment();

    const result = await ordersService.verifyPayment(
      { uid: 'u-web', email: 'buyer@gmail.com', isStaff: false, isAdmin: false },
      'web-retry-ok',
      '8359388903',
      '190.1.2.3'
    );
    assert.equal(result.verified, true);
    assert.equal(dispatchCalls, 1);

    const saved = store.get('orders/web-retry-ok');
    assert.equal(saved.payment.reference, '8359388903');
    assert.equal(saved.payment.timeoutPendingRef, undefined);
    assert.equal(saved.payment.timeoutPendingAt, undefined);
    assert.equal((await mockDb.collection('paymentRefs').doc('8359388903').get()).data().orderId, 'web-retry-ok');
    assert.equal((await mockDb.collection('paymentRefs').doc('pabilo_id_8359388903').get()).data().orderId, 'web-retry-ok');
  });

  await t.test('22. reconciledDuplicate se rechaza con timeout viejo, lock canónico ajeno o asiento en bankLedger', async () => {
    const attacker = { uid: 'u-web', email: 'buyer@gmail.com', isStaff: false, isAdmin: false };

    // A) timeoutPendingRef caducado (> 60 min)
    seedCheckoutConfig();
    seedVerifyOrder('web-stale', {
      payment: {
        timeoutPendingRef: '8359388903',
        timeoutPendingAt: Timestamp.fromMillis(Date.now() - 61 * 60_000),
      },
    });
    pabiloMockFn = async () => pabiloDuplicatePayment();
    await assert.rejects(
      () => ordersService.verifyPayment(attacker, 'web-stale', '8359388903', '190.1.2.3'),
      (err) => err && err.code === 'payment_rejected'
    );
    assert.equal(store.get('orders/web-stale').payment.reference, undefined);

    // B) timeout válido, pero el movimiento canónico pertenece a otra orden
    store.clear();
    seedCheckoutConfig();
    seedVerifyOrder('web-foreign-lock', {
      payment: {
        timeoutPendingRef: '8359388903',
        timeoutPendingAt: Timestamp.now(),
      },
    });
    store.set('paymentRefs/pabilo_id_777777', {
      orderId: 'otra-orden',
      orderCode: 'RF-OTRA01',
    });
    pabiloMockFn = async () =>
      pabiloDuplicatePayment({
        raw: { data: { user_bank_payment: { id: 777777, reference: '8359388903' } } },
      });
    await assert.rejects(
      () => ordersService.verifyPayment(attacker, 'web-foreign-lock', '8359388903', '190.1.2.3'),
      (err) => err && err.code === 'payment_rejected' && /RF-OTRA01/.test(err.message)
    );
    assert.equal(store.get('orders/web-foreign-lock').payment.reference, undefined);
    assert.equal((await mockDb.collection('paymentRefs').doc('pabilo_id_777777').get()).exists, true);

    // C) timeout válido, pero un asiento de bankLedger ya usó esa referencia
    store.clear();
    seedCheckoutConfig();
    seedVerifyOrder('web-bankledger', {
      payment: {
        timeoutPendingRef: '8359388903',
        timeoutPendingAt: Timestamp.now(),
      },
    });
    store.set('bankLedger/inflow-otro', {
      reference: '008359388903',
      orderId: 'otra-orden',
      amountBs: 100,
    });
    pabiloMockFn = async () => pabiloDuplicatePayment();
    await assert.rejects(
      () => ordersService.verifyPayment(attacker, 'web-bankledger', '8359388903', '190.1.2.3'),
      (err) => err && err.code === 'payment_rejected'
    );
    assert.equal(store.get('orders/web-bankledger').payment.reference, undefined);
  });

  await t.test('23. surplusCredited bloqueado cuando is_new === false (aunque se reconcilie)', async () => {
    seedCheckoutConfig();
    seedVerifyOrder('web-surplus', {
      payment: {
        timeoutPendingRef: '8359388903',
        timeoutPendingAt: Timestamp.now(),
      },
    });
    pabiloMockFn = async () => pabiloDuplicatePayment({ reportedAmount: 150 });

    const result = await ordersService.verifyPayment(
      { uid: 'u-web', email: 'buyer@gmail.com', isStaff: false, isAdmin: false },
      'web-surplus',
      '8359388903',
      '190.1.2.3'
    );
    assert.equal(result.verified, true);

    const saved = store.get('orders/web-surplus');
    assert.notEqual(saved.payment.surplusCredited, true);
    const wallet = await mockDb.collection('users').doc('u-web').collection('wallet').get();
    assert.equal(wallet.size, 0);
  });

  await t.test('23b. Conciliación hermana tras timeout: mismo uid aprueba en nueva orden, limpia hermana y bloquea segundo intento', async () => {
    seedCheckoutConfig();
    seedVerifyOrder('sib-cancelled', {
      uid: 'u-web',
      status: 'cancelled',
      payment: {
        timeoutPendingRef: '008503354933',
        timeoutPendingAt: Timestamp.fromMillis(Date.now() - 10 * 60_000),
      },
    });
    seedVerifyOrder('sib-retry-ok', {
      uid: 'u-web',
      status: 'awaiting_payment',
    });
    seedVerifyOrder('sib-second-try', {
      uid: 'u-web',
      status: 'awaiting_payment',
    });

    pabiloMockFn = async () =>
      pabiloDuplicatePayment({
        raw: {
          data: {
            is_new: false,
            user_bank_payment: {
              id: 'pab-sib-1',
              bank_reference_id: '0677203354933',
              amount: 100,
            },
          },
        },
      });

    const buyer = { uid: 'u-web', email: 'buyer@gmail.com', isStaff: false, isAdmin: false };
    const result = await ordersService.verifyPayment(buyer, 'sib-retry-ok', '008503354933', '190.1.2.3');
    assert.equal(result.verified, true);
    assert.equal(dispatchCalls, 1);

    // Candados creados para la nueva orden y marca limpia en la cancelada
    assert.equal((await mockDb.collection('paymentRefs').doc('8503354933').get()).data().orderId, 'sib-retry-ok');
    assert.equal((await mockDb.collection('paymentRefs').doc('pabilo_id_pab-sib-1').get()).data().orderId, 'sib-retry-ok');
    assert.equal((await mockDb.collection('paymentRefs').doc('bank_ref_677203354933').get()).data().orderId, 'sib-retry-ok');
    const siblingAfter = store.get('orders/sib-cancelled');
    assert.equal(siblingAfter.payment.timeoutPendingRef, undefined);
    assert.equal(siblingAfter.payment.timeoutPendingAt, undefined);

    // Un segundo intento con otra orden del mismo usuario queda bloqueado
    await assert.rejects(
      () => ordersService.verifyPayment(buyer, 'sib-second-try', '008503354933', '190.1.2.3'),
      (err) => err && err.code === 'payment_rejected'
    );
    assert.equal(store.get('orders/sib-second-try').payment.reference, undefined);
  });

  await t.test('23c. Conciliación hermana se rechaza (402) para otro userId o ventana > 30 min', async () => {
    pabiloMockFn = async () =>
      pabiloDuplicatePayment({
        raw: {
          data: {
            is_new: false,
            user_bank_payment: {
              id: 'pab-sib-2',
              bank_reference_id: '0677203354933',
              amount: 100,
            },
          },
        },
      });

    // A) Otro usuario intenta usar la referencia con timeoutPendingRef ajeno
    seedCheckoutConfig();
    seedVerifyOrder('sib-owner', {
      uid: 'u-owner',
      status: 'cancelled',
      payment: {
        timeoutPendingRef: '8503354933',
        timeoutPendingAt: Timestamp.fromMillis(Date.now() - 5 * 60_000),
      },
    });
    seedVerifyOrder('sib-attacker', {
      uid: 'u-attacker',
      status: 'awaiting_payment',
    });
    await assert.rejects(
      () =>
        ordersService.verifyPayment(
          { uid: 'u-attacker', email: 'other@gmail.com', isStaff: false, isAdmin: false },
          'sib-attacker',
          '008503354933',
          '190.1.2.9'
        ),
      (err) => err && err.code === 'payment_rejected' && /otra operación/i.test(err.message)
    );
    assert.equal(store.get('orders/sib-attacker').payment.reference, undefined);
    assert.equal(store.get('orders/sib-owner').payment.timeoutPendingRef, '8503354933');

    // B) Mismo usuario, pero fuera de la ventana de 30 minutos
    store.clear();
    seedCheckoutConfig();
    seedVerifyOrder('sib-expired-win', {
      uid: 'u-web',
      status: 'expired',
      payment: {
        timeoutPendingRef: '8503354933',
        timeoutPendingAt: Timestamp.fromMillis(Date.now() - 31 * 60_000),
      },
    });
    seedVerifyOrder('sib-late-retry', {
      uid: 'u-web',
      status: 'awaiting_payment',
    });
    await assert.rejects(
      () =>
        ordersService.verifyPayment(
          { uid: 'u-web', email: 'buyer@gmail.com', isStaff: false, isAdmin: false },
          'sib-late-retry',
          '008503354933',
          '190.1.2.3'
        ),
      (err) => err && err.code === 'payment_rejected' && /otra operación/i.test(err.message)
    );
    assert.equal(store.get('orders/sib-late-retry').payment.reference, undefined);
    assert.equal(dispatchCalls, 0);
  });

  await t.test('24. Middleware de User-Agent: 403 a scripts y "Mozilla/5.0", pasa Chrome/Flutter y rutas excluidas', async () => {
    await withServer(async (baseUrl) => {
      for (const ua of ['python-requests/2.34.2', 'curl/8.23.0', 'Mozilla/5.0']) {
        const res = await fetch(`${baseUrl}/api/activity`, { headers: { 'user-agent': ua } });
        assert.equal(res.status, 403, `${ua} debe recibir 403`);
      }

      const chrome = await fetch(`${baseUrl}/api/activity`, {
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      assert.equal(chrome.status, 200);

      const flutter = await fetch(`${baseUrl}/api/activity`, {
        headers: { 'user-agent': 'Dart/3.5 (dart:io)' },
      });
      assert.equal(flutter.status, 200);

      const health = await fetch(`${baseUrl}/api/health`, {
        headers: { 'user-agent': 'curl/8.23.0' },
      });
      assert.equal(health.status, 200);

      const webhook = await fetch(`${baseUrl}/api/webhooks/inefable`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'curl/8.23.0' },
        body: '{}',
      });
      assert.equal(webhook.status, 401);

      const sync = await fetch(`${baseUrl}/api/orders/sync-whatsapp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'python-requests/2.34.2' },
        body: '{}',
      });
      assert.equal(sync.status, 401);
    });
  });

  await t.test('25. verifyPayment: valida longitud preservando ceros a la izquierda ("09804", "00009804" vs "1234") y canoniza al comparar', async () => {
    seedCheckoutConfig();
    store.set('config/app', {
      ...store.get('config/app'),
      checkout: {
        maxVerifyAttempts: 5,
        referenceMinLength: 5,
        referenceMaxLength: 20,
        orderExpiryMinutes: 20,
      },
    });
    invalidateConfigCache();

    assert.equal(cleanReferenceInput('09804'), '09804');
    assert.equal(cleanReferenceInput('Ref. 0000-9804'), '00009804');
    assert.equal(normalizeReference('09804'), '9804');
    assert.equal(normalizeReference('00009804'), '9804');

    seedVerifyOrder('ord-lead0-5', { uid: 'u-lead0-1', code: 'RF-LEAD05' });
    seedVerifyOrder('ord-lead0-8', { uid: 'u-lead0-2', code: 'RF-LEAD08' });
    seedVerifyOrder('ord-lead0-short', { uid: 'u-lead0-3', code: 'RF-SHORT4' });

    const seenBankRefs = [];
    pabiloMockFn = async (input) => {
      seenBankRefs.push(input.bankReference);
      return {
        isNew: true,
        found: true,
        reportedAmount: 100,
        amountVerifiedByProvider: true,
        reportedDate: '2026-12-17',
        message: 'OK',
        raw: { data: { user_bank_payment: { id: Number(input.bankReference) + 1000, reference: input.bankReference, amount: 100 } } },
        httpStatus: 200,
      };
    };

    // "09804" tiene 5 dígitos: pasa validación y envía la forma canonizada "9804" a Pabilo
    const res5 = await ordersService.verifyPayment(
      { uid: 'u-lead0-1', email: 'buyer1@gmail.com', isStaff: false, isAdmin: false },
      'ord-lead0-5',
      '09804',
      '190.1.2.3'
    );
    assert.equal(res5.verified, true);
    assert.deepEqual(seenBankRefs, ['9804']);

    // "00009804" (8 dígitos) pasa validación de longitud y comparte lock canónico con "09804" -> bloqueada como duplicada
    await assert.rejects(
      () =>
        ordersService.verifyPayment(
          { uid: 'u-lead0-2', email: 'buyer2@gmail.com', isStaff: false, isAdmin: false },
          'ord-lead0-8',
          '00009804',
          '190.1.2.3'
        ),
      (err) => err && err.code === 'payment_rejected' && /RF-LEAD05/.test(err.message)
    );

    // "00009805" (8 dígitos sin uso previo) pasa validación de longitud y verifica en Pabilo
    seedVerifyOrder('ord-lead0-8-ok', { uid: 'u-lead0-4', code: 'RF-LEAD8OK' });
    const res8 = await ordersService.verifyPayment(
      { uid: 'u-lead0-4', email: 'buyer4@gmail.com', isStaff: false, isAdmin: false },
      'ord-lead0-8-ok',
      '00009805',
      '190.1.2.3'
    );
    assert.equal(res8.verified, true);
    assert.deepEqual(seenBankRefs, ['9804', '9805']);

    // "1234" (4 dígitos) sigue siendo rechazada por longitud mínima 5
    await assert.rejects(
      () =>
        ordersService.verifyPayment(
          { uid: 'u-lead0-3', email: 'buyer3@gmail.com', isStaff: false, isAdmin: false },
          'ord-lead0-short',
          '1234',
          '190.1.2.3'
        ),
      (err) =>
        err &&
        err.code === 'invalid_argument' &&
        err.message === 'El código de pago debe tener entre 5 y 20 caracteres.'
    );
  });

  await t.test('26. GET /api/activity: navegación directa devuelve solo fondo HTML sin consultar Firestore; API web y Dio devuelven JSON con Vary', async () => {
    store.set('orders/activity_vis_1', {
      code: 'RF-ACT01',
      uid: 'u-act-1',
      user: { email: 'act@example.com', displayName: 'Lucía Gómez' },
      status: 'completed',
      fulfillment: 'auto',
      gameId: 'free-fire',
      gameName: 'Free Fire',
      productName: '310 Diamantes',
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    });

    const origCollection = mockDb.collection;
    let ordersQueries = 0;
    mockDb.collection = (colPath) => {
      if (colPath === 'orders') ordersQueries += 1;
      return origCollection.call(mockDb, colPath);
    };

    try {
      const http = require('node:http');
      const rawGet = (urlStr, headers) =>
        new Promise((resolve, reject) => {
          const req = http.request(urlStr, { method: 'GET', headers }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode,
                headers: res.headers,
                text: () => Promise.resolve(Buffer.concat(chunks).toString('utf8')),
                json: () => Promise.resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))),
              });
            });
          });
          req.on('error', reject);
          req.end();
        });

      await withServer(async (baseUrl) => {
        const assertVaryAndNoStore = (res) => {
          const vary = String(res.headers.vary || '').toLowerCase();
          assert.ok(vary.includes('accept'), `Vary debe incluir Accept (${vary})`);
          assert.ok(vary.includes('sec-fetch-mode'), `Vary debe incluir Sec-Fetch-Mode (${vary})`);
          assert.ok(vary.includes('sec-fetch-dest'), `Vary debe incluir Sec-Fetch-Dest (${vary})`);
          assert.equal(res.headers['cache-control'], 'no-store');
        };

        const browserNavCases = [
          {
            label: 'Sec-Fetch-Mode: navigate',
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-dest': 'document',
            },
          },
          {
            label: 'Sec-Fetch-Dest: document sin navigate',
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: '*/*',
              'sec-fetch-dest': 'document',
            },
          },
          {
            label: 'Accept: text/html sin Sec-Fetch-*',
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            },
          },
        ];

        for (const c of browserNavCases) {
          const res = await rawGet(`${baseUrl}/api/activity`, c.headers);
          assert.equal(res.status, 200, c.label);
          assert.match(String(res.headers['content-type'] || ''), /^text\/html;\s*charset=utf-8$/i, c.label);
          assertVaryAndNoStore(res);
          const html = await res.text();
          assert.match(html, /^<!doctype html>/i, c.label);
          assert.ok(html.includes('#07070c'), c.label);
          assert.ok(html.includes('radial-gradient'), c.label);
          assert.ok(html.includes('100dvh'), c.label);
          assert.equal(html.includes('<script'), false, c.label);
          assert.equal(html.includes('items'), false, c.label);
          assert.equal(html.includes('Lucía'), false, c.label);
          assert.equal(html.includes('310 Diamantes'), false, c.label);
          assert.match(html, /<body><\/body>/, c.label);
        }

        assert.equal(ordersQueries, 0, 'Navegación directa no debe consultar Firestore orders');

        const apiCases = [
          {
            label: 'Web fetch cors + application/json',
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: 'application/json',
              'sec-fetch-mode': 'cors',
            },
          },
          {
            label: 'Web fetch cors + */*',
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: '*/*',
              'sec-fetch-mode': 'cors',
            },
          },
          {
            label: 'refill-app Dio',
            headers: {
              'user-agent': 'Dart/3.5 (dart:io)',
              accept: 'application/json',
            },
          },
          {
            label: 'cors con Accept text/html',
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: 'text/html',
              'sec-fetch-mode': 'cors',
            },
          },
        ];

        for (const c of apiCases) {
          const res = await rawGet(`${baseUrl}/api/activity`, c.headers);
          assert.equal(res.status, 200, c.label);
          assert.match(String(res.headers['content-type'] || ''), /^application\/json/i, c.label);
          assertVaryAndNoStore(res);
          const body = await res.json();
          assert.equal(body.ok, true, c.label);
          assert.equal(Array.isArray(body.data.items), true, c.label);
          assert.equal(body.data.items.length, 1, c.label);
          assert.equal(body.data.items[0].who, 'Lucía', c.label);
          assert.equal(body.data.items[0].product, '310 Diamantes', c.label);
          assert.equal(body.data.items[0].status, 'entregado', c.label);
        }

        assert.equal(ordersQueries, apiCases.length);
      });
    } finally {
      mockDb.collection = origCollection;
    }
  });
});
