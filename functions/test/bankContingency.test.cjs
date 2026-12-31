const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock (soporta tx.get/create/set/update/delete y FieldValue.delete)
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();

function isDeleteTransform(val) {
  return Boolean(
    val &&
      typeof val === 'object' &&
      val.constructor &&
      val.constructor.name === 'DeleteTransform'
  );
}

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
  if (isDeleteTransform(value) || isIncrementTransform(value)) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || isDeleteTransform(v)) continue;
      out[k] = clone(v);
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
      !isDeleteTransform(value) &&
      !isIncrementTransform(value) &&
      (!out[key] ||
        (typeof out[key] === 'object' &&
          !Array.isArray(out[key]) &&
          !(out[key] instanceof Timestamp)))
    ) {
      out[key] = deepMerge(out[key] || {}, value);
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
  if (!store.has(docPath)) {
    return { id, exists: false, data: () => undefined, get: () => undefined };
  }
  const raw = store.get(docPath);
  return {
    id,
    exists: true,
    data: () => clone(raw),
    get: (f) => getByPath(raw, f),
  };
}

function makeDocRef(docPath) {
  return {
    id: docPath.split('/').pop(),
    path: docPath,
    firestore: mockDb,
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      const existing = store.get(docPath);
      if (options && options.merge) {
        store.set(docPath, deepMerge(existing || {}, data));
      } else {
        store.set(docPath, clone(data));
      }
    },
    update: async (data) => {
      const existing = store.get(docPath);
      if (!existing) throw new Error(`Document does not exist: ${docPath}`);
      // Soportar dot-paths como 'payment.reference'
      const expanded = {};
      for (const [key, val] of Object.entries(data)) {
        if (!key.includes('.')) {
          expanded[key] = val;
          continue;
        }
        const parts = key.split('.');
        let cursor = expanded;
        for (let i = 0; i < parts.length - 1; i += 1) {
          cursor[parts[i]] = cursor[parts[i]] || {};
          cursor = cursor[parts[i]];
        }
        cursor[parts[parts.length - 1]] = val;
      }
      store.set(docPath, deepMerge(existing, expanded));
    },
    delete: async () => {
      store.delete(docPath);
    },
    collection: (subCol) => makeCollectionRef(`${docPath}/${subCol}`),
  };
}

function makeQuery(colPath, filters = [], limitCount = null) {
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], limitCount),
    limit: (n) => makeQuery(colPath, filters, n),
    orderBy: () => makeQuery(colPath, filters, limitCount),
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
      return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
    },
  };
}

function makeCollectionRef(colPath) {
  const baseQuery = makeQuery(colPath);
  return {
    ...baseQuery,
    firestore: mockDb,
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

// Stubs
const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    auth: {},
    COLLECTIONS: {
      orders: 'orders',
      users: 'users',
      config: 'config',
      paymentRefs: 'paymentRefs',
      auditLogs: 'auditLogs',
      adminAlerts: 'adminAlerts',
      stats: 'stats',
    },
    CONFIG_DOC_ID: 'app',
    orders: () => mockDb.collection('orders'),
    users: () => mockDb.collection('users'),
    games: () => mockDb.collection('games'),
    products: () => mockDb.collection('products'),
    paymentRefs: () => mockDb.collection('paymentRefs'),
    auditLogs: () => mockDb.collection('auditLogs'),
    adminAlerts: () => mockDb.collection('adminAlerts'),
    dailyStats: () => mockDb.collection('stats').doc('daily').collection('days'),
    playerIdCache: () => mockDb.collection('playerIdCache'),
    steamGifterConfigDoc: () => mockDb.collection('privateConfig').doc('steamGifter'),
    configDoc: () => mockDb.collection('config').doc('app'),
    now: () => Timestamp.fromMillis(Date.now()),
    minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
    Timestamp,
  },
};

let pabiloCalls = 0;
const pabiloModulePath = path.resolve(__dirname, '../lib/services/pabilo.js');
require.cache[pabiloModulePath] = {
  id: pabiloModulePath,
  filename: pabiloModulePath,
  loaded: true,
  exports: {
    verifyPayment: async () => {
      pabiloCalls += 1;
      return { found: true, isNew: true, reportedAmount: 500, amountVerifiedByProvider: true, raw: {} };
    },
    isPabiloConfigured: () => true,
    checkAccount: async () => ({ configured: true, accountOk: true, message: 'OK' }),
    getExchangeRate: async () => null,
  },
};

const BASE_CONFIG = {
  rate: { value: 100, mode: 'manual', updatedAt: null },
  pricing: { defaultMarginPercent: 20, roundToBs: 1 },
  bank: {
    code: '0102',
    name: 'Banco de Venezuela',
    holder: 'Refill Store',
    idNumber: 'V-32463319',
    phone: '04222003851',
    accountNumber: '',
    accountType: 'corriente',
  },
  transfer: { enabled: false, code: '', name: '', holder: '', idNumber: '', accountNumber: '', accountType: 'corriente' },
  binancePay: { enabled: false, payId: '', merchantName: '' },
  checkout: {
    orderExpiryMinutes: 20,
    maxVerifyAttempts: 5,
    maxOpenOrdersPerUser: 5,
    amountTolerancePercent: 1,
    referenceMinLength: 4,
    referenceMaxLength: 20,
    walletEnabled: true,
  },
  features: {
    maintenance: false,
    maintenanceMessage: '',
    couponsEnabled: false,
    creatorsEnabled: false,
    autoDispatchEnabled: true,
    manualProductsEnabled: true,
  },
  whatsapp: { adminNumber: '584122686326', supportNumber: '584122686326' },
};

const settingsModulePath = path.resolve(__dirname, '../lib/services/settings.js');
require.cache[settingsModulePath] = {
  id: settingsModulePath,
  filename: settingsModulePath,
  loaded: true,
  exports: { getConfig: async () => BASE_CONFIG, updateConfig: async () => BASE_CONFIG },
};

const auditModulePath = path.resolve(__dirname, '../lib/services/audit.js');
require.cache[auditModulePath] = {
  id: auditModulePath,
  filename: auditModulePath,
  loaded: true,
  exports: {
    record: async () => {},
    list: async () => ({ items: [], nextCursor: null, total: 0 }),
    ACTIONS: {
      ORDER_PAYMENT_VERIFIED: 'order.payment.verified',
      ORDER_PAYMENT_REJECTED: 'order.payment.rejected',
      PAYMENT_REF_BURNED: 'payment.reference.burned',
      ORDER_MANUAL_APPROVED: 'order.manual.approved',
      ORDER_MANUAL_CREATED: 'order.manual.created',
    },
  },
};

const adminAlertsModulePath = path.resolve(__dirname, '../lib/services/adminAlerts.js');
require.cache[adminAlertsModulePath] = {
  id: adminAlertsModulePath,
  filename: adminAlertsModulePath,
  loaded: true,
  exports: { alert: async () => {} },
};

const notificationsModulePath = path.resolve(__dirname, '../lib/services/notifications.js');
require.cache[notificationsModulePath] = {
  id: notificationsModulePath,
  filename: notificationsModulePath,
  loaded: true,
  exports: { notify: async () => {} },
};

const pushModulePath = path.resolve(__dirname, '../lib/services/pushNotifications.js');
require.cache[pushModulePath] = {
  id: pushModulePath,
  filename: pushModulePath,
  loaded: true,
  exports: { sendOrderPush: async () => {} },
};

const orderEmailsModulePath = path.resolve(__dirname, '../lib/services/orderEmails.js');
require.cache[orderEmailsModulePath] = {
  id: orderEmailsModulePath,
  filename: orderEmailsModulePath,
  loaded: true,
  exports: { sendOrderEmail: async () => {} },
};

const bankContingency = require('../lib/services/bankContingency.js');
const ordersService = require('../lib/services/orders.js');

const ADMIN_ACTOR = {
  uid: 'admin_uid_1',
  email: 'admin@recargasrefillstore.com',
  displayName: 'Admin',
  photoURL: null,
  emailVerified: true,
  role: 'admin',
  isAdmin: true,
  isStaff: true,
};

const CUSTOMER_ACTOR = {
  uid: 'user_uid_1',
  email: 'cliente@gmail.com',
  displayName: 'Cliente',
  photoURL: null,
  emailVerified: true,
  role: 'customer',
  isAdmin: false,
  isStaff: false,
};

function seedBaseFixtures() {
  store.clear();
  pabiloCalls = 0;
  autoIdCounter = 0;

  store.set('users/user_uid_1', {
    uid: 'user_uid_1',
    email: 'cliente@gmail.com',
    displayName: 'Cliente Test',
    phone: '04121234567',
    phoneNormalized: '+584121234567',
    emailVerified: true,
    banned: false,
    tier: 'bronze',
    walletBalanceUsd: 0,
    stats: { totalOrders: 1, completedOrders: 0, totalSpentUsd: 0 },
  });

  store.set('games/freefire-id', {
    id: 'freefire-id',
    name: 'Free Fire',
    shortName: 'FF',
    apiGameId: 1,
    apiGameType: 'topup',
    provider: 'centralone',
    providerFamily: 'topup',
    active: true,
    playerFields: [
      {
        key: 'player_id',
        label: 'ID de Jugador',
        pattern: '^\\d{6,12}$',
        help: 'ID inválido',
        placeholder: '12345678',
        type: 'number',
        providerField: 'player_id',
        required: true,
        sensitive: false,
      },
    ],
  });

  store.set('products/ff-100', {
    id: 'ff-100',
    gameId: 'freefire-id',
    name: '100 Diamantes',
    sku: 'FF-100',
    amount: 100,
    bonus: 10,
    priceUsd: 5,
    costUsd: 4,
    fulfillment: 'auto',
    provider: 'centralone',
    active: true,
    stock: 50,
    calls: [{ packageId: 101, quantity: 1, provider: 'centralone' }],
  });

  store.set('products/manual-pass', {
    id: 'manual-pass',
    gameId: 'freefire-id',
    name: 'Servicio Manual',
    sku: 'MAN-1',
    amount: 1,
    bonus: 0,
    priceUsd: 3,
    costUsd: 2,
    fulfillment: 'manual',
    provider: 'manual',
    active: true,
    stock: null,
    calls: [],
  });
}

function makeOrderDoc(overrides = {}) {
  const ts = Timestamp.fromMillis(Date.now());
  return {
    code: 'RF-TEST01',
    uid: 'user_uid_1',
    userId: 'user_uid_1',
    canal: 'WEB',
    origen: 'WEB',
    user: { email: 'cliente@gmail.com', displayName: 'Cliente Test', photoURL: null },
    gameId: 'freefire-id',
    gameName: 'Free Fire',
    providerGameId: 1,
    provider: 'centralone',
    providerFamily: 'topup',
    productId: 'ff-100',
    productName: '100 Diamantes',
    productSku: 'FF-100',
    productAmount: 100,
    productBonus: 10,
    fulfillment: 'auto',
    playerId: '123456789',
    playerId2: null,
    playerNickname: 'Jugador',
    playerFields: { player_id: '123456789' },
    pricing: {
      unitUsd: 5,
      quantity: 1,
      subtotalUsd: 5,
      discountUsd: 0,
      totalUsd: 5,
      walletAppliedUsd: 0,
      amountDueUsd: 5,
      rate: 100,
      totalBs: 500,
      couponCode: null,
      creatorCode: null,
      costUsd: 4,
      profitUsd: 1,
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
      bankSnapshot: {
        code: '0102',
        name: 'Banco de Venezuela',
        idNumber: 'V-32463319',
        phone: '04222003851',
      },
    },
    dispatch: { calls: [{ index: 0, packageId: 101, quantity: 1, status: 'pending', attempts: 0 }], startedAt: null, completedAt: null, lastError: null },
    emailsSent: [],
    status: 'awaiting_payment',
    adminNote: null,
    customerNote: null,
    createdAt: ts,
    updatedAt: ts,
    expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  const calls = {
    dispatched: [],
    preparedManual: [],
    purchased: [],
    inflows: [],
    sales: [],
    stock: [],
    events: [],
    stats: [],
  };
  const deps = {
    firestore: mockDb,
    getConfigFn: async () => BASE_CONFIG,
    nowFn: () => Timestamp.fromMillis(Date.now()),
    generateCodeFn: () => 'RF-MAN001',
    recordInflowFn: async (input) => {
      calls.inflows.push(input);
      return { recorded: true, duplicate: false, docId: `inflow_test_${input.reference}`, accountKey: '0102-V32463319-04222003851' };
    },
    dispatchOrderFn: async (orderId) => {
      calls.dispatched.push(orderId);
      return { ok: true };
    },
    prepareManualOrderFn: async (orderId) => {
      calls.preparedManual.push(orderId);
      return { ok: true };
    },
    registerCompletedPurchaseFn: async (uid, amountUsd) => {
      calls.purchased.push({ uid, amountUsd });
    },
    registerCreatedOrderFn: async () => {},
    incrementGameSalesFn: async (gameId) => {
      calls.sales.push(gameId);
    },
    decrementStockFn: async (productId, qty) => {
      calls.stock.push({ productId, qty });
    },
    trackEventFn: async (ev) => {
      calls.stats.push(ev);
    },
    addEventFn: async (ev) => {
      calls.events.push(ev);
    },
    consumeCouponFn: async () => {},
    accrueCommissionFn: async () => {},
    sendOrderEmailFn: async () => {},
    notifyFn: async () => {},
    sendOrderPushFn: async () => {},
    resolveDispatchModeFn: async (provider) => (provider === 'manual' ? 'manual' : 'api_central_one'),
    ...overrides,
  };
  return { deps, calls };
}

test('burnPaymentReference quema en formato canónico y bloquea verificación posterior en Pabilo (con y sin ceros)', async () => {
  seedBaseFixtures();
  store.set('orders/ord_customer', makeOrderDoc({ code: 'RF-CUST01', status: 'awaiting_payment' }));

  const { deps } = makeDeps();
  const burned = await bankContingency.burnPaymentReference(
    ADMIN_ACTOR,
    {
      reference: '008519223433',
      amountBs: 500,
      bankAccountId: '0102-V32463319-04222003851',
      orderCode: 'RF-EXT01',
      note: 'Entregado por WhatsApp',
    },
    deps
  );

  assert.equal(burned.reference, '8519223433');
  assert.deepEqual(burned.lockIds, ['8519223433', 'bank_ref_8519223433']);

  const canonicalLock = store.get('paymentRefs/8519223433');
  const bankRefLock = store.get('paymentRefs/bank_ref_8519223433');
  assert.ok(canonicalLock, 'Debe existir paymentRefs/{cleanRef}');
  assert.ok(bankRefLock, 'Debe existir paymentRefs/bank_ref_{cleanRef}');
  assert.equal(canonicalLock.source, 'admin_manual_contingency');
  assert.equal(canonicalLock.burnedBy, ADMIN_ACTOR.uid);
  assert.equal(canonicalLock.amountBs, 500);
  assert.equal(canonicalLock.orderCode, 'RF-EXT01');

  // Segunda quema con otra variante de ceros devuelve 409
  await assert.rejects(
    () =>
      bankContingency.burnPaymentReference(
        ADMIN_ACTOR,
        { reference: '8519223433', amountBs: 500 },
        deps
      ),
    (err) => err.status === 409 && /RF-EXT01/.test(err.message)
  );

  // El verificador real de órdenes/Pabilo debe rechazar SIN llamar a Pabilo
  await assert.rejects(
    () => ordersService.verifyPayment(CUSTOMER_ACTOR, 'ord_customer', '008519223433', '1.1.1.1'),
    (err) => err.code === 'payment_rejected' && /RF-EXT01/.test(err.message)
  );
  assert.equal(pabiloCalls, 0, 'No debe llamar a Pabilo si la referencia ya fue quemada');
});

test('manualApproveOrder rescata orden expirada con mark_completed_only sin llamar al proveedor y bloquea reuso/re-aprobación', async () => {
  seedBaseFixtures();
  store.set(
    'orders/ord_expired',
    makeOrderDoc({
      code: 'RF-EXP01',
      status: 'expired',
      expiresAt: Timestamp.fromMillis(Date.now() - 3_600_000),
    })
  );
  store.set('orders/ord_other', makeOrderDoc({ code: 'RF-OTH01', status: 'awaiting_payment' }));

  const { deps, calls } = makeDeps();
  const res = await bankContingency.manualApproveOrder(
    ADMIN_ACTOR,
    {
      orderId: 'ord_expired',
      reference: '009911223344',
      amountBs: 500,
      bankAccountId: '0102-V32463319-04222003851',
      dispatchMode: 'mark_completed_only',
      note: 'Ya entregada por fuera',
    },
    deps
  );

  assert.equal(res.order.status, 'completed');
  assert.equal(res.order.payment.verifiedBy, 'admin_manual');
  assert.equal(res.order.metricsAccounted, true);
  assert.equal(res.dispatched, false);
  assert.equal(calls.dispatched.length, 0, 'mark_completed_only NO debe llamar a dispatchOrder');
  assert.equal(calls.preparedManual.length, 0, 'mark_completed_only NO debe llamar a prepareManualOrder');
  assert.equal(calls.inflows.length, 1, 'Debe registrar el ingreso en Caja Bs');
  assert.equal(calls.purchased.length, 1, 'Debe acreditar gasto/métricas al usuario');
  assert.equal(calls.sales.length, 1);

  // Re-aprobar la misma orden devuelve 409
  await assert.rejects(
    () =>
      bankContingency.manualApproveOrder(
        ADMIN_ACTOR,
        { orderId: 'ord_expired', reference: '009911223344', dispatchMode: 'auto_dispatch' },
        deps
      ),
    (err) => err.status === 409
  );

  // Otra orden intentando usar la misma ref en Pabilo es rechazada antes de Pabilo
  await assert.rejects(
    () => ordersService.verifyPayment(CUSTOMER_ACTOR, 'ord_other', '9911223344', '1.1.1.1'),
    (err) => err.code === 'payment_rejected' && /RF-EXP01/.test(err.message)
  );
  assert.equal(pabiloCalls, 0);
});

test('manualApproveOrder rechaza 409 en estados completed/paid/dispatching/processing y dispara dispatchOrder en auto_dispatch', async () => {
  seedBaseFixtures();
  for (const status of ['completed', 'paid', 'dispatching', 'processing', 'verifying', 'refunded']) {
    store.set(`orders/ord_${status}`, makeOrderDoc({ code: `RF-${status.toUpperCase()}`, status }));
  }
  store.set('orders/ord_cancelled', makeOrderDoc({ code: 'RF-CAN01', status: 'cancelled' }));

  const { deps, calls } = makeDeps();

  for (const status of ['completed', 'paid', 'dispatching', 'processing', 'verifying', 'refunded']) {
    await assert.rejects(
      () =>
        bankContingency.manualApproveOrder(
          ADMIN_ACTOR,
          { orderId: `ord_${status}`, reference: `77000${status.length}1234`, dispatchMode: 'auto_dispatch' },
          deps
        ),
      (err) => err.status === 409,
      `Estado ${status} debe devolver 409`
    );
  }

  const rescued = await bankContingency.manualApproveOrder(
    ADMIN_ACTOR,
    {
      orderId: 'ord_cancelled',
      reference: '005544332211',
      amountBs: 500,
      dispatchMode: 'auto_dispatch',
    },
    deps
  );

  assert.equal(rescued.dispatched, true);
  assert.deepEqual(calls.dispatched, ['ord_cancelled']);
  assert.equal(calls.purchased.length, 0, 'En auto_dispatch las métricas se contabilizan al finalizar el proveedor');
});

test('manualCreateOrder crea orden, quema ref en paymentRefs, bloquea duplicado 409 y respeta dispatchMode', async () => {
  seedBaseFixtures();
  store.set('orders/ord_verify', makeOrderDoc({ code: 'RF-VER01', status: 'awaiting_payment' }));

  const { deps, calls } = makeDeps();
  const created = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      userQuery: 'user_uid_1',
      gameId: 'freefire-id',
      productId: 'ff-100',
      playerFields: { player_id: '123456789' },
      quantity: 1,
      reference: '004455667788',
      amountBs: 500,
      bankAccountId: '0102-V32463319-04222003851',
      dispatchMode: 'mark_completed_only',
      note: 'Recargada manual por fuera',
    },
    deps
  );

  assert.equal(created.order.code, 'RF-MAN001');
  assert.equal(created.order.status, 'completed');
  assert.equal(created.customerMatched, true);
  assert.equal(created.customerMatchedBy, 'uid');
  assert.equal(created.dispatched, false);
  assert.equal(calls.dispatched.length, 0, 'mark_completed_only NO debe despachar');
  assert.equal(calls.inflows.length, 1);
  assert.equal(calls.purchased.length, 1);
  assert.ok(store.get('paymentRefs/4455667788'));
  assert.ok(store.get('paymentRefs/bank_ref_4455667788'));

  // Duplicado devuelve 409
  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          gameId: 'freefire-id',
          productId: 'ff-100',
          playerFields: { player_id: '123456789' },
          reference: '4455667788',
          amountBs: 500,
          dispatchMode: 'auto_dispatch',
        },
        deps
      ),
    (err) => err.status === 409
  );

  // Bloquea también la verificación real en Pabilo
  await assert.rejects(
    () => ordersService.verifyPayment(CUSTOMER_ACTOR, 'ord_verify', '004455667788', '1.1.1.1'),
    (err) => err.code === 'payment_rejected' && /RF-MAN001/.test(err.message)
  );
  assert.equal(pabiloCalls, 0);
});

test('Concurrencia: burnPaymentReference y manualCreateOrder en paralelo con misma ref dejan solo un ganador', async () => {
  seedBaseFixtures();
  const { deps } = makeDeps();

  const results = await Promise.allSettled([
    bankContingency.burnPaymentReference(
      ADMIN_ACTOR,
      { reference: '003322110099', amountBs: 500 },
      deps
    ),
    bankContingency.manualCreateOrder(
      ADMIN_ACTOR,
      {
        gameId: 'freefire-id',
        productId: 'manual-pass',
        playerFields: { player_id: '123456789' },
        reference: '3322110099',
        amountBs: 300,
        dispatchMode: 'auto_dispatch',
      },
      deps
    ),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
});

const bankLedgerService = require('../lib/services/bankLedger.js');
const statsService = require('../lib/services/stats.js');

test('manualCreateOrder modo custom (TikTok 1400 Monedas) registra orden, Caja Bs, paymentRefs, events y stats/daily sin tocar stock ni despachar', async () => {
  seedBaseFixtures();
  const sideCalls = { emails: 0, notifies: 0, pushes: 0 };
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [{ id: 'freefire-id', name: 'Free Fire', active: true }],
    trackEventFn: statsService.trackEvent,
    sendOrderEmailFn: async () => { sideCalls.emails += 1; },
    notifyFn: async () => { sideCalls.notifies += 1; },
    sendOrderPushFn: async () => { sideCalls.pushes += 1; },
  });

  const result = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '1400 Monedas',
      targetPayload: '@creadortiktok',
      customerName: 'María López',
      customerPhone: '04141112233',
      saleAmountBs: 2000,
      priceUsd: 20,
      costUsd: 14,
      source: 'whatsapp',
      ledgerMode: 'create_new',
      reference: '009911223344',
      initialStatus: 'completed',
      note: 'Entregado directo por WhatsApp',
    },
    deps
  );

  assert.equal(result.itemMode, 'custom');
  assert.equal(result.source, 'whatsapp');
  assert.equal(result.order.gameId, 'manual-tiktok');
  assert.equal(result.order.productId, 'custom-1400-monedas');
  assert.equal(result.order.isManualOffCatalog, true);
  assert.equal(result.order.fulfillment, 'manual');
  assert.equal(result.order.provider, 'manual');
  assert.equal(result.order.canal, 'WHATSAPP');
  assert.equal(result.order.customerSource, 'whatsapp_guest');
  assert.equal(result.order.playerId, '@creadortiktok');
  assert.equal(result.order.status, 'completed');
  assert.equal(result.order.metricsAccounted, true);
  assert.equal(result.order.pricing.totalUsd, 20);
  assert.equal(result.order.pricing.costUsd, 14);
  assert.equal(result.order.pricing.profitUsd, 6);
  assert.equal(result.matchedCatalogGame, false);

  assert.equal(calls.inflows.length, 1);
  assert.equal(calls.inflows[0].amountBs, 2000);
  assert.equal(calls.inflows[0].source, 'whatsapp');
  assert.ok(store.get('paymentRefs/9911223344'));
  assert.ok(store.get('paymentRefs/bank_ref_9911223344'));
  assert.equal(calls.events.length, 1);
  assert.equal(calls.events[0].type, 'order_created');
  assert.equal(calls.events[0].data.itemMode, 'custom');
  assert.equal(calls.stock.length, 0, 'Modo custom no debe descontar stock de catálogo');
  assert.equal(calls.sales.length, 0, 'No debe incrementar ventas de un juego inexistente');
  assert.equal(calls.dispatched.length, 0);
  assert.equal(calls.preparedManual.length, 0);
  assert.equal(sideCalls.emails, 0);
  assert.equal(sideCalls.notifies, 0);
  assert.equal(sideCalls.pushes, 0);

  const todayDoc = store.get(`stats/daily/days/${statsService.dayKey()}`);
  assert.ok(todayDoc, 'Debe actualizar stats/daily');
  assert.equal(todayDoc.orders, 1);
  assert.equal(todayDoc.completedOrders, 1);
  assert.equal(todayDoc.revenueBs, 2000);
  assert.equal(todayDoc.revenueUsd, 20);
  assert.equal(todayDoc.costUsd, 14);
  assert.equal(todayDoc.profitUsd, 6);
  assert.equal(todayDoc.byGame['manual-tiktok'].revenueUsd, 20);
  assert.equal(todayDoc.byProduct['custom-1400-monedas'].profitUsd, 6);
});

test('manualCreateOrder modo custom reutiliza gameId de catálogo si coincide e initialStatus awaiting_manual no suma venta ni despacha', async () => {
  seedBaseFixtures();
  store.set('games/tiktok', { id: 'tiktok', name: 'TikTok', active: true });
  const sideCalls = { emails: 0, notifies: 0, pushes: 0 };
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [{ id: 'tiktok', name: 'TikTok', active: true }],
    sendOrderEmailFn: async () => { sideCalls.emails += 1; },
    notifyFn: async () => { sideCalls.notifies += 1; },
    sendOrderPushFn: async () => { sideCalls.pushes += 1; },
  });

  const res = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '700 Monedas',
      saleAmountBs: 1000,
      costUsd: 6.5,
      reference: '001122334455',
      initialStatus: 'awaiting_manual',
      source: 'whatsapp',
    },
    deps
  );

  assert.equal(res.order.gameId, 'tiktok');
  assert.equal(res.matchedCatalogGame, true);
  assert.equal(res.order.status, 'awaiting_manual');
  assert.equal(res.order.estado, 'REVISION_MANUAL');
  assert.equal(res.order.metricsAccounted, false);
  assert.equal(res.order.fulfillment, 'manual');
  assert.equal(res.priceUsd, 10, 'Sin priceUsd calcula con tasa de referencia (1000 / 100)');
  assert.equal(res.profitUsd, 3.5);
  assert.equal(res.dispatched, false);
  assert.equal(calls.dispatched.length, 0);
  assert.equal(calls.preparedManual.length, 0);
  assert.equal(sideCalls.emails + sideCalls.notifies + sideCalls.pushes, 0);
  assert.deepEqual(
    calls.stats.map((e) => e.type),
    ['order_created'],
    'En awaiting_manual solo se registra order_created para evitar doble conteo al completar'
  );
});

test('manualCreateOrder link_existing actualiza bankLedger cmp_* en sitio, preserva candados pabilo_id_* y rechaza 409 si ya pertenece a orden real', async () => {
  seedBaseFixtures();
  const oldTs = Timestamp.fromMillis(Date.now() - 3600_000);
  store.set('bankLedger/inflow_cmp_1', {
    type: 'inflow',
    accountKey: '0102-V32463319-04222003851',
    bankCode: '0102',
    bankName: 'Banco de Venezuela',
    cedula: 'V32463319',
    phone: '04222003851',
    amountBs: 1500,
    source: 'whatsapp',
    orderId: 'cmp_abc123',
    orderCode: null,
    reference: '55667788',
    note: 'Abono previo Pabilo',
    createdAt: oldTs,
    createdBy: 'bot',
  });
  store.set('bankLedger/inflow_real_1', {
    type: 'inflow',
    accountKey: '0102-V32463319-04222003851',
    bankCode: '0102',
    bankName: 'Banco de Venezuela',
    cedula: 'V32463319',
    phone: '04222003851',
    amountBs: 900,
    source: 'web',
    orderId: 'ord_real_1',
    orderCode: 'RF-REAL01',
    reference: '66778899',
    note: 'Orden real ya vinculada',
    createdAt: oldTs,
    createdBy: 'system',
  });
  store.set('bankLedger/withdrawal_1', {
    type: 'withdrawal',
    accountKey: '0102-V32463319-04222003851',
    bankCode: '0102',
    bankName: 'Banco de Venezuela',
    cedula: 'V32463319',
    phone: '04222003851',
    amountBs: 500,
    source: 'withdrawal',
    orderId: null,
    orderCode: null,
    reference: null,
    note: 'Retiro',
    createdAt: oldTs,
    createdBy: 'admin',
  });
  // Candados previos apuntando a cmp_abc123
  store.set('paymentRefs/pabilo_id_7788', {
    orderId: 'cmp_abc123',
    source: 'pabilo_bot',
    pabiloMovementId: 7788,
    createdAt: oldTs,
  });
  store.set('paymentRefs/bank_ref_55667788', {
    orderId: 'cmp_abc123',
    source: 'pabilo_canonical',
    reference: '55667788',
    createdAt: oldTs,
  });
  store.set('paymentRefs/55667788', {
    orderId: 'cmp_abc123',
    source: 'pabilo_bot',
    reference: '55667788',
    createdAt: oldTs,
  });

  // Lookup solo devuelve inflow_cmp_1
  const linkable = await bankLedgerService.listLinkableInflows({}, mockDb);
  assert.equal(linkable.items.length, 1);
  assert.equal(linkable.items[0].id, 'inflow_cmp_1');

  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
  });
  const res = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '1000 Monedas',
      saleAmountBs: 1500,
      costUsd: 10,
      source: 'whatsapp',
      ledgerMode: 'link_existing',
      existingLedgerId: 'inflow_cmp_1',
      reference: '0055667788',
      initialStatus: 'completed',
    },
    deps
  );

  assert.equal(calls.inflows.length, 0, 'link_existing NO debe crear segundo inflow');
  assert.equal(res.bankLedgerLinked, true);
  assert.equal(res.linkedLedgerId, 'inflow_cmp_1');
  const ledgerDocs = [...store.keys()].filter((k) => k.startsWith('bankLedger/inflow_cmp_'));
  assert.equal(ledgerDocs.length, 1);
  const updatedLedger = store.get('bankLedger/inflow_cmp_1');
  assert.equal(updatedLedger.orderId, res.order.id);
  assert.equal(updatedLedger.orderCode, res.order.code);
  assert.equal(updatedLedger.previousOrderId, 'cmp_abc123');
  assert.equal(updatedLedger.amountBs, 1500, 'No debe alterar el monto original');
  assert.ok(updatedLedger.updatedAt);

  // Candados previos preservados y actualizados hacia la nueva orden
  const pabiloLock = store.get('paymentRefs/pabilo_id_7788');
  assert.equal(pabiloLock.orderId, res.order.id);
  assert.equal(pabiloLock.orderCode, res.order.code);
  assert.equal(pabiloLock.previousOrderId, 'cmp_abc123');
  assert.equal(pabiloLock.pabiloMovementId, 7788, 'Debe preservar campos originales');
  assert.equal(store.get('paymentRefs/bank_ref_55667788').orderId, res.order.id);
  assert.equal(store.get('paymentRefs/55667788').orderId, res.order.id);

  // Rechaza 409 si se intenta vincular un movimiento ya asociado a orden real
  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '500 Monedas',
          saleAmountBs: 900,
          costUsd: 6,
          ledgerMode: 'link_existing',
          existingLedgerId: 'inflow_real_1',
          reference: '66778899',
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 409
  );
});

test('manualCreateOrder alternateReferences crea todos los candados atómicamente y rechaza 409 si alguna choca', async () => {
  seedBaseFixtures();
  store.set('paymentRefs/bank_ref_77778888', {
    orderId: 'ord_existing',
    orderCode: 'RF-EXIST1',
    reference: '77778888',
  });

  const { deps } = makeDeps({ listGamesFn: async () => [] });

  // Si una referencia alterna choca, aborta atómicamente sin crear orden ni locks
  const orderCountBefore = [...store.keys()].filter((k) => k.startsWith('orders/')).length;
  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '1400 Monedas',
          saleAmountBs: 1400,
          costUsd: 9,
          reference: '0123456789012',
          alternateReferences: ['123456789012', '77778888'],
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 409
  );
  assert.equal([...store.keys()].filter((k) => k.startsWith('orders/')).length, orderCountBefore);
  assert.equal(store.get('paymentRefs/123456789012'), undefined);
  assert.equal(store.get('paymentRefs/bank_ref_123456789012'), undefined);

  // Sin conflicto: crea locks principal + alternas (13, 12 y 8 dígitos)
  const created = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '1400 Monedas',
      saleAmountBs: 1400,
      costUsd: 9,
      reference: '0123456789012',
      alternateReferences: ['001234567890', '98765432'],
      initialStatus: 'completed',
    },
    deps
  );

  assert.deepEqual(created.alternateReferences, ['1234567890', '98765432']);
  for (const r of ['123456789012', '1234567890', '98765432']) {
    assert.equal(store.get(`paymentRefs/${r}`).orderId, created.order.id);
    assert.equal(store.get(`paymentRefs/bank_ref_${r}`).orderId, created.order.id);
  }
  assert.equal(store.get('paymentRefs/98765432').isAlternate, true);
  assert.deepEqual(created.order.payment.alternateReferences, ['1234567890', '98765432']);
});

test('manualCreateOrder sobrante (paidBs > saleAmountBs) persiste overpaymentBs/pendingRefundBs, registra paidBs en Caja Bs y NO infla stats/daily', async () => {
  seedBaseFixtures();
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    trackEventFn: statsService.trackEvent,
  });

  const created = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '1400 Monedas',
      saleAmountBs: 2000,
      paidBs: 2350.5,
      priceUsd: 20,
      costUsd: 14,
      markOverpaymentAsPendingRefund: true,
      source: 'whatsapp',
      ledgerMode: 'create_new',
      reference: '004433221100',
      initialStatus: 'completed',
    },
    deps
  );

  assert.equal(created.saleAmountBs, 2000);
  assert.equal(created.paidBs, 2350.5);
  assert.equal(created.overpaymentBs, 350.5);
  assert.equal(created.pendingRefundBs, 350.5);
  assert.equal(created.order.sobranteBs, 350.5);
  assert.equal(created.order.pricing.overpaymentBs, 350.5);
  assert.equal(created.order.payment.overpaymentBs, 350.5);
  assert.equal(created.order.payment.pendingRefundBs, 350.5);
  assert.equal(created.order.pricing.totalBs, 2000);
  assert.equal(created.order.payment.paidBs, 2350.5);

  // Caja Bs recibe lo que realmente entró al banco (paidBs)
  assert.equal(calls.inflows.length, 1);
  assert.equal(calls.inflows[0].amountBs, 2350.5);

  // stats/daily suma SOLO la venta (saleAmountBs / priceUsd / profitUsd) sin inflar con el sobrante
  const todayDoc = store.get(`stats/daily/days/${statsService.dayKey()}`);
  assert.equal(todayDoc.revenueBs, 2000);
  assert.equal(todayDoc.revenueUsd, 20);
  assert.equal(todayDoc.costUsd, 14);
  assert.equal(todayDoc.profitUsd, 6);
});

test('manualCreateOrder ledgerMode none omite Caja Bs y guarda trazabilidad en payment.method y adminNote', async () => {
  seedBaseFixtures();
  const { deps, calls } = makeDeps({ listGamesFn: async () => [] });

  const binanceRes = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '2000 Monedas',
      saleAmountBs: 2500,
      priceUsd: 25,
      costUsd: 18,
      ledgerMode: 'none',
      paymentMethod: 'binance_pay',
      paymentLabel: 'Binance Pay',
      reference: 'BN-ORD-998877',
      initialStatus: 'completed',
      note: 'Pagado por USDT',
    },
    deps
  );

  assert.equal(calls.inflows.length, 0);
  assert.equal(binanceRes.ledgerMode, 'none');
  assert.equal(binanceRes.bankLedgerRecorded, false);
  assert.equal(binanceRes.order.payment.method, 'binance_pay');
  assert.equal(binanceRes.order.payment.providerResponse.paymentLabel, 'Binance Pay');
  assert.match(binanceRes.order.adminNote, /Binance Pay/);
  assert.ok(store.get('paymentRefs/BNORD998877'));

  const walletRes = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '300 Monedas',
      saleAmountBs: 400,
      priceUsd: 4,
      costUsd: 2.5,
      ledgerMode: 'none',
      paymentMethod: 'wallet',
      paymentLabel: 'Saldo a favor',
      reference: null,
      initialStatus: 'completed',
    },
    deps
  );
  assert.equal(calls.inflows.length, 0);
  assert.equal(walletRes.order.payment.method, 'wallet');
  assert.equal(walletRes.order.payment.reference, null);
});

test('manualCreateOrder verifyWithPabilo true exitoso quema pabilo_id_*, bank_ref_<bankReferenceId> y guarda metadatos Pabilo', async () => {
  seedBaseFixtures();
  const verifyCalls = [];
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    verifyPaymentFn: async (input) => {
      verifyCalls.push(input);
      return {
        isNew: true,
        found: true,
        reportedAmount: 1500,
        amountVerifiedByProvider: true,
        reportedDate: '2026-12-31',
        message: 'Pago verificado correctamente.',
        httpStatus: 200,
        raw: {
          data: {
            is_new: true,
            user_bank_payment: {
              id: 998877,
              bank_reference_id: '0012345678901',
              amount: 1500,
            },
          },
        },
      };
    },
  });

  const res = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '1000 Monedas',
      saleAmountBs: 1500,
      paidBs: 1500,
      costUsd: 10,
      source: 'whatsapp',
      ledgerMode: 'create_new',
      reference: '5678901',
      verifyWithPabilo: true,
      initialStatus: 'completed',
    },
    deps
  );

  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0].bankReference, '5678901');
  assert.equal(verifyCalls[0].amount, 1500);
  assert.equal(verifyCalls[0].account, 'bdv');

  assert.equal(res.pabiloVerification.attempted, true);
  assert.equal(res.pabiloVerification.verified, true);
  assert.equal(res.pabiloVerification.pabiloPaymentId, '998877');
  assert.equal(res.pabiloVerification.bankReferenceId, '0012345678901');

  assert.equal(res.order.payment.verifiedBy, 'pabilo_admin_manual');
  assert.equal(res.order.payment.pabiloVerified, true);
  assert.equal(res.order.payment.pabiloPaymentId, '998877');
  assert.equal(res.order.payment.bankReferenceId, '0012345678901');
  assert.equal(calls.inflows.length, 1);
  assert.equal(calls.inflows[0].amountBs, 1500);

  for (const lockId of [
    '5678901',
    'bank_ref_5678901',
    'pabilo_id_998877',
    'bank_ref_12345678901',
    '12345678901',
  ]) {
    const lockDoc = store.get(`paymentRefs/${lockId}`);
    assert.ok(lockDoc, `Debe existir el candado ${lockId}`);
    assert.equal(lockDoc.orderId, res.order.id);
    assert.ok(res.lockedReferences.includes(lockId));
  }
});

test('manualCreateOrder verifyWithPabilo true con is_new false rechaza 409 y no crea orden ni bankLedger', async () => {
  seedBaseFixtures();
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    verifyPaymentFn: async () => ({
      isNew: false,
      found: true,
      reportedAmount: 1500,
      amountVerifiedByProvider: true,
      reportedDate: null,
      message: 'Ya usada',
      httpStatus: 200,
      raw: { data: { is_new: false, id: 443322, bank_reference_id: '0099887766' } },
    }),
  });

  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '1000 Monedas',
          saleAmountBs: 1500,
          costUsd: 10,
          ledgerMode: 'create_new',
          reference: '99887766',
          verifyWithPabilo: true,
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 409 && /consumida/i.test(err.message)
  );

  assert.equal([...store.keys()].filter((k) => k.startsWith('orders/')).length, 0);
  assert.equal(calls.inflows.length, 0);
  assert.equal([...store.keys()].filter((k) => k.startsWith('paymentRefs/')).length, 0);
});

test('manualCreateOrder verifyWithPabilo true con pago no encontrado rechaza 422 sin escribir en Firestore', async () => {
  seedBaseFixtures();
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    verifyPaymentFn: async () => ({
      isNew: false,
      found: false,
      reportedAmount: null,
      amountVerifiedByProvider: false,
      reportedDate: null,
      message: 'Pago no encontrado.',
      httpStatus: 404,
      raw: null,
    }),
  });

  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '1000 Monedas',
          saleAmountBs: 1500,
          costUsd: 10,
          ledgerMode: 'create_new',
          reference: '11223399',
          verifyWithPabilo: true,
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 422 && /no encontrado/i.test(err.message)
  );

  assert.equal([...store.keys()].filter((k) => k.startsWith('orders/')).length, 0);
  assert.equal(calls.inflows.length, 0);
  assert.equal([...store.keys()].filter((k) => k.startsWith('paymentRefs/')).length, 0);
});

test('manualCreateOrder verifyWithPabilo true aborta 409 por conflicto previo en paymentRefs SIN llamar a Pabilo', async () => {
  seedBaseFixtures();
  store.set('paymentRefs/88776655', {
    orderId: 'ord_existente',
    orderCode: 'RF-DUP999',
    reference: '88776655',
  });
  let pabiloCalled = 0;
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    verifyPaymentFn: async () => {
      pabiloCalled += 1;
      throw new Error('No debe llamarse a Pabilo');
    },
  });

  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '1000 Monedas',
          saleAmountBs: 1500,
          costUsd: 10,
          ledgerMode: 'create_new',
          reference: '0088776655',
          verifyWithPabilo: true,
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 409
  );

  assert.equal(pabiloCalled, 0, 'Debe abortar antes de llamar a Pabilo');
  assert.equal(calls.inflows.length, 0);
});

test('manualCreateOrder verifyWithPabilo false/omitido no llama a Pabilo y rechaza 400 si se combina con link_existing o none', async () => {
  seedBaseFixtures();
  let pabiloCalled = 0;
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    verifyPaymentFn: async () => {
      pabiloCalled += 1;
      throw new Error('No debe llamarse a Pabilo');
    },
  });

  const manualRes = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '500 Monedas',
      saleAmountBs: 700,
      costUsd: 4.5,
      ledgerMode: 'create_new',
      reference: '44551122',
      initialStatus: 'completed',
    },
    deps
  );

  assert.equal(pabiloCalled, 0);
  assert.equal(manualRes.pabiloVerification.attempted, false);
  assert.equal(manualRes.pabiloVerification.verified, false);
  assert.equal(manualRes.order.payment.verifiedBy, 'admin_manual');
  assert.equal(calls.inflows.length, 1);

  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '500 Monedas',
          saleAmountBs: 700,
          costUsd: 4.5,
          ledgerMode: 'none',
          verifyWithPabilo: true,
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 400
  );

  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '500 Monedas',
          saleAmountBs: 700,
          costUsd: 4.5,
          ledgerMode: 'link_existing',
          existingLedgerId: 'inflow_fake',
          verifyWithPabilo: true,
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 400
  );
  assert.equal(pabiloCalled, 0);
});

test('listLinkableInflows excluye cmp_* con orders/wa_<ref> activo y mantiene cmp_* huérfano; link_existing rechaza 409', async () => {
  seedBaseFixtures();
  const ts = Timestamp.fromMillis(Date.now());
  // Falso huérfano: cmp_* cuya orden real ya existe en orders/wa_<ref>
  store.set('bankLedger/inflow_cmp_with_wa', {
    type: 'inflow',
    accountKey: '0102-V32463319-04222003851',
    bankCode: '0102',
    bankName: 'Banco de Venezuela',
    cedula: 'V32463319',
    phone: '04222003851',
    amountBs: 1200,
    source: 'whatsapp',
    orderId: 'cmp_already_wa',
    orderCode: null,
    reference: '8578639099',
    note: 'Pago WA ya sincronizado',
    createdAt: ts,
    createdBy: 'bot',
  });
  store.set('orders/wa_008578639099', {
    code: 'WA-888111',
    referencia: '008578639099',
    status: 'completed',
    payment: { method: 'pagomovil_bdv', reference: '008578639099' },
  });

  // Huérfano real: cmp_* sin orden activa (solo una cancelada)
  store.set('bankLedger/inflow_cmp_orphan', {
    type: 'inflow',
    accountKey: '0102-V32463319-04222003851',
    bankCode: '0102',
    bankName: 'Banco de Venezuela',
    cedula: 'V32463319',
    phone: '04222003851',
    amountBs: 800,
    source: 'whatsapp',
    orderId: 'cmp_true_orphan',
    orderCode: null,
    reference: '77665544',
    note: 'Abono sin orden final',
    createdAt: ts,
    createdBy: 'bot',
  });
  store.set('orders/wa_77665544', {
    code: 'WA-CANC01',
    referencia: '77665544',
    status: 'cancelled',
    payment: { method: 'pagomovil_bdv', reference: '77665544' },
  });

  const linkable = await bankLedgerService.listLinkableInflows({}, mockDb);
  assert.deepEqual(
    linkable.items.map((item) => item.id),
    ['inflow_cmp_orphan'],
    'Debe excluir cmp_* con orders/wa_<ref> activo y conservar el huérfano real'
  );

  // Fail-closed: incluso intentando link_existing directo por ID debe devolver 409 con WA-888111
  const { deps } = makeDeps({ listGamesFn: async () => [] });
  await assert.rejects(
    () =>
      bankContingency.manualCreateOrder(
        ADMIN_ACTOR,
        {
          itemMode: 'custom',
          customGameName: 'TikTok',
          customProductName: '700 Monedas',
          saleAmountBs: 1200,
          costUsd: 8,
          ledgerMode: 'link_existing',
          existingLedgerId: 'inflow_cmp_with_wa',
          reference: '8578639099',
          initialStatus: 'completed',
        },
        deps
      ),
    (err) => err.status === 409 && /WA-888111/.test(err.message)
  );
});

test('manualCreateOrder preverifiedPabilo no vuelve a consultar Pabilo, guarda metadatos y bloquea pabilo_id_* + bank_ref_*', async () => {
  seedBaseFixtures();
  let pabiloCalled = 0;
  const { deps, calls } = makeDeps({
    listGamesFn: async () => [],
    verifyPaymentFn: async () => {
      pabiloCalled += 1;
      throw new Error('NO debe volver a llamar a Pabilo');
    },
  });

  const res = await bankContingency.manualCreateOrder(
    ADMIN_ACTOR,
    {
      itemMode: 'custom',
      customGameName: 'TikTok',
      customProductName: '1400 Monedas',
      saleAmountBs: 2000,
      paidBs: 2000,
      costUsd: 14,
      ledgerMode: 'create_new',
      reference: '85192234',
      alternateReferences: ['001234567890'],
      verifyWithPabilo: false,
      preverifiedPabilo: {
        pabiloPaymentId: '55443322',
        bankReferenceId: '0012345678901',
      },
      initialStatus: 'completed',
    },
    deps
  );

  assert.equal(pabiloCalled, 0);
  assert.equal(res.pabiloVerification.attempted, false);
  assert.equal(res.pabiloVerification.verified, true);
  assert.equal(res.pabiloVerification.pabiloPaymentId, '55443322');
  assert.equal(res.pabiloVerification.bankReferenceId, '0012345678901');
  assert.equal(res.order.payment.verifiedBy, 'pabilo_admin_manual');
  assert.equal(res.order.payment.pabiloVerified, true);
  assert.equal(res.order.payment.pabiloPaymentId, '55443322');
  assert.equal(res.order.payment.bankReferenceId, '0012345678901');
  assert.equal(calls.inflows.length, 1);

  for (const lockId of [
    '85192234',
    'bank_ref_85192234',
    '1234567890',
    'bank_ref_1234567890',
    'pabilo_id_55443322',
    'bank_ref_12345678901',
    '12345678901',
  ]) {
    assert.ok(store.get(`paymentRefs/${lockId}`), `Debe existir candado ${lockId}`);
  }
});

test('burnPaymentReference con alternateReferences quema principal y alternas atómicamente y rechaza 409 en conflicto', async () => {
  seedBaseFixtures();
  store.set('paymentRefs/bank_ref_99001122', {
    orderId: 'ord_taken',
    orderCode: 'RF-TAKEN',
    reference: '99001122',
  });
  const { deps } = makeDeps();

  await assert.rejects(
    () =>
      bankContingency.burnPaymentReference(
        ADMIN_ACTOR,
        {
          reference: '0123456789012',
          alternateReferences: ['99001122'],
          amountBs: 500,
        },
        deps
      ),
    (err) => err.status === 409
  );
  assert.equal(store.get('paymentRefs/123456789012'), undefined);

  const burned = await bankContingency.burnPaymentReference(
    ADMIN_ACTOR,
    {
      reference: '0123456789012',
      alternateReferences: ['001234567890'],
      amountBs: 500,
      note: 'BDV 13 + cliente 12',
    },
    deps
  );

  assert.deepEqual(burned.alternateReferences, ['1234567890']);
  for (const r of ['123456789012', '1234567890']) {
    assert.ok(store.get(`paymentRefs/${r}`));
    assert.ok(store.get(`paymentRefs/bank_ref_${r}`));
  }
  assert.equal(store.get('paymentRefs/1234567890').isAlternate, true);
});
