const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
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
  return {
    id,
    path: docPath,
    firestore: mockDb,
    collection: (sub) => makeCollectionRef(`${docPath}/${sub}`),
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      const next = options?.merge ? deepMerge(store.get(docPath), data) : deepMerge({}, data);
      store.set(docPath, next);
    },
    update: async (patch) => {
      store.set(docPath, deepMerge(store.get(docPath), patch));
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
    get: async () => {
      const prefix = `${colPath}/`;
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (rest.includes('/')) continue;
        const matches = filters.every(({ field, op, value }) => {
          const docVal = getByPath(v, field);
          if (op === '==') return docVal === value;
          if (op === 'in') return Array.isArray(value) && value.includes(docVal);
          return false;
        });
        if (matches) {
          docs.push(makeSnap(k));
          if (limitCount && docs.length >= limitCount) break;
        }
      }
      return { empty: docs.length === 0, size: docs.length, docs };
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
  runTransaction: async (fn) => {
    const run = async () => {
      const tx = {
        get: async (ref) => makeSnap(ref.path),
        set: (ref, data, options) => ref.set(data, options),
        update: (ref, patch) => ref.update(patch),
      };
      return fn(tx);
    };
    const next = txChain.then(run, run);
    txChain = next.catch(() => {});
    return next;
  },
};

function stubModule(relPath, exportsObj) {
  const full = path.resolve(__dirname, relPath);
  require.cache[full] = { id: full, filename: full, loaded: true, exports: exportsObj };
}

const mockAuthUsers = new Map();
let customTokenCalls = [];
stubModule('../lib/config/firebase.js', {
  db: mockDb,
  auth: {
    getUser: async (uid) => {
      const rec = mockAuthUsers.get(uid);
      if (!rec) throw new Error('auth/user-not-found');
      return rec;
    },
    createCustomToken: async (uid) => {
      customTokenCalls.push(uid);
      return `custom-token-for-${uid}`;
    },
  },
  users: () => mockDb.collection('users'),
  orders: () => mockDb.collection('orders'),
  paymentRefs: () => mockDb.collection('paymentRefs'),
  rateLimits: () => mockDb.collection('rateLimits'),
  configDoc: () => mockDb.collection('config').doc('app'),
  privateAppConfigDoc: () => mockDb.collection('privateConfig').doc('app'),
  now: () => Timestamp.now(),
  Timestamp,
});

stubModule('../lib/logger.js', {
  log: { debug() {}, info() {}, warn() {}, error() {} },
});

const sentMessages = [];
const answeredCallbacks = [];
let dispatchCalls = [];
let providerCheckCalls = [];

stubModule('../lib/lib/fetchJson.js', {
  fetchJson: async (url, opts) => {
    if (String(url).includes('/sendMessage')) {
      sentMessages.push(opts.body);
      return { ok: true, status: 200, data: { ok: true } };
    }
    if (String(url).includes('/answerCallbackQuery')) {
      answeredCallbacks.push(opts.body);
      return { ok: true, status: 200, data: { ok: true } };
    }
    return { ok: true, status: 200, data: { ok: true } };
  },
});

stubModule('../lib/services/settings.js', {
  getConfig: async () => ({
    storeName: 'Refill Store',
    alerts: { telegramChatId: '999000111' },
    bank: { name: 'BDV', code: '0102', phone: '0412-0000000', idNumber: 'V-1', holder: 'Refill' },
  }),
});

stubModule('../lib/services/dispatch.js', {
  checkOrderProviderStatus: async (orderId) => {
    providerCheckCalls.push(orderId);
    return { orderStatus: 'in_review', summary: 'ok' };
  },
  dispatchOrder: async (orderId) => {
    dispatchCalls.push(orderId);
    return { status: 'completed' };
  },
});

stubModule('../lib/services/orders.js', {
  markCompleted: async (_actor, orderId) => ({ id: orderId, code: 'RF-MOCK', status: 'completed' }),
});

process.env.FIREBASE_WEB_API_KEY = 'fake-web-api-key-for-tests';
process.env.TELEGRAM_SUPPORT_BOT_TOKEN = '123456:FAKE_TOKEN_FOR_TESTS';

const { authRouter } = require('../lib/routes/auth.routes.js');
const { errorHandler } = require('../lib/middleware/errorHandler.js');
const {
  handleTelegramSupportWebhook,
  maskPlayerId,
  maskPlayerNickname,
} = require('../lib/services/telegramSupportBot.js');

// Intercept fetch ONLY for Identity Toolkit calls during tests
const realFetch = global.fetch;
function mockIdentityToolkit(handler) {
  global.fetch = async (url, init) => {
    if (String(url).includes('identitytoolkit.googleapis.com')) {
      const body = JSON.parse(init.body || '{}');
      return handler(body);
    }
    return realFetch(url, init);
  };
}

function createTestServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return http.createServer(app);
}

// ---------------------------------------------------------------------------
// A-2: POST /api/auth/login-phone y cierre de email crudo en /resolve-phone
// ---------------------------------------------------------------------------
test('A-2: /resolve-phone ya no expone email crudo y /login-phone emite customToken o 401 genérico', async () => {
  store.clear();
  mockAuthUsers.clear();
  customTokenCalls = [];

  store.set('users/uid-ok', {
    email: 'cliente.secreto@gmail.com',
    phone: '+584121234567',
    phoneNormalized: '+584121234567',
    banned: false,
  });
  mockAuthUsers.set('uid-ok', {
    uid: 'uid-ok',
    email: 'cliente.secreto@gmail.com',
    disabled: false,
  });

  store.set('users/uid-disabled', {
    email: 'disabled@gmail.com',
    phone: '+584149998877',
    phoneNormalized: '+584149998877',
    banned: false,
  });
  mockAuthUsers.set('uid-disabled', {
    uid: 'uid-disabled',
    email: 'disabled@gmail.com',
    disabled: true,
  });

  mockIdentityToolkit(async ({ email, password }) => {
    if (email === 'cliente.secreto@gmail.com' && password === 'ClaveSegura123') {
      return new Response(JSON.stringify({ localId: 'uid-ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'INVALID_PASSWORD' } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const server = createTestServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/auth`;

  try {
    // 1) /resolve-phone no devuelve `email` sin enmascarar
    const resResolve = await fetch(`${base}/resolve-phone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0412-1234567' }),
    });
    assert.equal(resResolve.status, 200);
    const resolveBody = await resResolve.json();
    assert.equal(resolveBody.data.exists, true);
    assert.equal(resolveBody.data.email, undefined);
    assert.ok(typeof resolveBody.data.maskedEmail === 'string' && resolveBody.data.maskedEmail.includes('*'));
    assert.doesNotMatch(JSON.stringify(resolveBody), /cliente\.secreto@gmail\.com/);

    // 2) /login-phone válido -> 200 con customToken (sin email)
    const resOk = await fetch(`${base}/login-phone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0412-1234567', password: 'ClaveSegura123' }),
    });
    assert.equal(resOk.status, 200);
    const okBody = await resOk.json();
    assert.equal(okBody.data.customToken, 'custom-token-for-uid-ok');
    assert.doesNotMatch(JSON.stringify(okBody), /cliente\.secreto@gmail\.com/);

    // 3) Clave incorrecta, teléfono inexistente y cuenta deshabilitada -> mismo 401 genérico
    const badCases = [
      { phone: '0412-1234567', password: 'wrong' },
      { phone: '0426-0000000', password: 'ClaveSegura123' },
      { phone: '0414-9998877', password: 'ClaveSegura123' },
    ];
    for (const payload of badCases) {
      const r = await fetch(`${base}/login-phone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 401);
      const b = await r.json();
      assert.equal(b.error.message, 'Credenciales inválidas.');
    }
  } finally {
    global.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// M-4: Blindaje @V2RefillBot (2FA, enmascarado, cli_retry auth, rate limit, admin libre)
// ---------------------------------------------------------------------------
test('M-4: maskPlayerId y maskPlayerNickname enmascaran correctamente', () => {
  assert.equal(maskPlayerId('9681234029'), '968****029');
  assert.equal(maskPlayerId('1234'), '****');
  assert.equal(maskPlayerId('12345'), '1***45');
  assert.equal(maskPlayerNickname('Yohelvis'), 'Yo***s');
  assert.equal(maskPlayerNickname('Jo'), '**');
});

test('M-4: cliente sin 2FA no ve datos ni puede disparar cli_retry; bloqueo tras 3 fallos; correo y últimos 4 dígitos funcionan', async () => {
  store.clear();
  sentMessages.length = 0;
  answeredCallbacks.length = 0;
  dispatchCalls = [];
  providerCheckCalls = [];

  store.set('orders/ord-sec-1', {
    code: 'RF-SEC01',
    uid: 'u1',
    gameName: 'Free Fire',
    productName: '520 Diamantes',
    playerId: '9681234029',
    playerNickname: 'Yohelvis',
    status: 'failed',
    pricing: { totalBs: 4000, totalUsd: 4.5 },
    contactPhone: '+584121114321',
    user: { email: 'dueno@gmail.com', displayName: 'Yohelvis' },
  });

  // 1) cli_retry sin verificación previa -> rechazado
  await handleTelegramSupportWebhook({
    update_id: 1,
    callback_query: {
      id: 'cb-unauth',
      from: { id: 555666777, is_bot: false },
      message: { message_id: 1, chat: { id: 555666777 } },
      data: 'cli_retry_ord-sec-1',
    },
  });
  assert.equal(dispatchCalls.length, 0);
  assert.match(answeredCallbacks[0].text, /verificar esta orden primero/i);

  // 2) Consulta inicial de orden existente -> pide 2FA sin filtrar datos ni llamar proveedor
  await handleTelegramSupportWebhook({
    update_id: 2,
    message: { message_id: 2, chat: { id: 555666777, type: 'private' }, date: 1, text: 'RF-SEC01' },
  });
  assert.equal(providerCheckCalls.length, 0);
  assert.match(sentMessages[0].text, /Verificación de identidad requerida/i);
  assert.doesNotMatch(sentMessages[0].text, /9681234029/);

  // 3) 3 intentos fallidos -> limpia estado con error genérico sin revelar si existe
  for (let i = 1; i <= 3; i += 1) {
    await handleTelegramSupportWebhook({
      update_id: 2 + i,
      message: { message_id: 2 + i, chat: { id: 555666777, type: 'private' }, date: 1, text: '0000' },
    });
  }
  const lockedMsg = sentMessages[sentMessages.length - 1];
  assert.match(lockedMsg.text, /No pudimos verificar la propiedad/i);
  assert.equal(store.get('telegramSupportSessions/555666777').state, null);

  // 4) Nueva consulta + verificación correcta por correo -> muestra datos enmascarados y habilita cli_retry
  sentMessages.length = 0;
  await handleTelegramSupportWebhook({
    update_id: 10,
    message: { message_id: 10, chat: { id: 555666777, type: 'private' }, date: 1, text: 'RF-SEC01' },
  });
  await handleTelegramSupportWebhook({
    update_id: 11,
    message: { message_id: 11, chat: { id: 555666777, type: 'private' }, date: 1, text: 'DUENO@GMAIL.COM' },
  });
  const card = sentMessages[sentMessages.length - 1];
  assert.match(card.text, /Detalle de tu Orden/i);
  assert.doesNotMatch(card.text, /9681234029/);
  assert.match(card.text, /968\*\*\*\*029/);
  assert.doesNotMatch(card.text, /Yohelvis/);
  assert.match(card.text, /Yo\*\*\*s/);

  // Ahora cli_retry sí está autorizado para esta sesión verificada
  await handleTelegramSupportWebhook({
    update_id: 12,
    callback_query: {
      id: 'cb-auth',
      from: { id: 555666777, is_bot: false },
      message: { message_id: 12, chat: { id: 555666777 } },
      data: 'cli_retry_ord-sec-1',
    },
  });
  assert.deepEqual(dispatchCalls, ['ord-sec-1']);
});

test('M-4: rate limit de 10 consultas/5min por chatId bloquea clientes y deja libre al admin', async () => {
  store.clear();
  sentMessages.length = 0;
  store.set('orders/ord-rl-1', {
    code: 'RF-RL01',
    gameName: 'Free Fire',
    productName: '100 Diamantes',
    playerId: '123456789',
    status: 'completed',
    pricing: { totalBs: 1000, totalUsd: 1 },
    contactPhone: '+584121112222',
  });

  // 10 consultas permitidas
  for (let i = 0; i < 10; i += 1) {
    await handleTelegramSupportWebhook({
      update_id: 100 + i,
      message: { message_id: 100 + i, chat: { id: 888000111, type: 'private' }, date: 1, text: 'RF-RL01' },
    });
  }
  // 11va bloqueada
  sentMessages.length = 0;
  await handleTelegramSupportWebhook({
    update_id: 111,
    message: { message_id: 111, chat: { id: 888000111, type: 'private' }, date: 1, text: 'RF-RL01' },
  });
  assert.match(sentMessages[0].text, /varias consultas seguidas/i);

  // Admin pasa libre sin 2FA ni rate limit
  sentMessages.length = 0;
  await handleTelegramSupportWebhook({
    update_id: 112,
    message: { message_id: 112, chat: { id: 999000111, type: 'private' }, date: 1, text: 'RF-RL01' },
  });
  assert.ok(sentMessages.some((m) => m.text.includes('Ficha de Orden (Panel Admin)')));
});
