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
const { isReservedTestEmail, normalizeReference } = require('../lib/lib/ids.js');
const { signatureIsValid } = require('../lib/routes/webhooks.routes.js');
const ordersService = require('../lib/services/orders.js');
const usersService = require('../lib/services/users.js');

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

test('Security hardening suite', async (t) => {
  t.afterEach(() => {
    store.clear();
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

  await t.test('4. verifyPayment: canoniza ceros a la izquierda, aplica lock secundario de Pabilo y restringe isSelfRetry', async () => {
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
});
