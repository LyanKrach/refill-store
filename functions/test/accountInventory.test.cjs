const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock supporting tx.get(query), batch, orderBy, limit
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
  if (!store.has(docPath)) {
    return { id, exists: false, ref: makeDocRef(docPath), data: () => undefined, get: () => undefined };
  }
  const raw = store.get(docPath);
  return { id, exists: true, ref: makeDocRef(docPath), data: () => clone(raw), get: (f) => getByPath(raw, f) };
}

function makeDocRef(docPath) {
  return {
    id: docPath.split('/').pop(),
    path: docPath,
    firestore: mockDb,
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      const existing = store.get(docPath);
      store.set(docPath, options && options.merge ? deepMerge(existing || {}, data) : clone(data));
    },
    update: async (data) => {
      const existing = store.get(docPath);
      if (!existing) throw new Error(`Document does not exist: ${docPath}`);
      store.set(docPath, deepMerge(existing, data));
    },
    delete: async () => store.delete(docPath),
  };
}

function makeQuery(colPath, filters = [], sorts = [], limitCount = null) {
  const exec = async () => {
    const prefix = `${colPath}/`;
    let docs = [];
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
          ref: makeDocRef(k),
          data: () => clone(v),
          get: (f) => getByPath(v, f),
        });
      }
    }
    for (const { field, dir } of sorts) {
      docs.sort((a, b) => {
        const av = toComparable(getByPath(a.data(), field)) ?? 0;
        const bv = toComparable(getByPath(b.data(), field)) ?? 0;
        return dir === 'desc' ? bv - av : av - bv;
      });
    }
    if (limitCount !== null) docs = docs.slice(0, limitCount);
    return { empty: docs.length === 0, size: docs.length, docs };
  };
  return {
    _isQuery: true,
    _exec: exec,
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], sorts, limitCount),
    orderBy: (field, dir = 'asc') => makeQuery(colPath, filters, [...sorts, { field, dir }], limitCount),
    limit: (n) => makeQuery(colPath, filters, sorts, n),
    count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }),
    get: exec,
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
    firestore: mockDb,
    doc: (id) => makeDocRef(`${colPath}/${id || `auto_${++autoIdCounter}`}`),
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  batch: () => {
    const ops = [];
    return {
      set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
      update: (ref, data) => ops.push(() => ref.update(data)),
      delete: (ref) => ops.push(() => ref.delete()),
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  },
  runTransaction: (fn) => {
    const run = txChain.then(async () => {
      let hasWritten = false;
      const stagedWrites = [];
      const tx = {
        get: async (refOrQuery) => {
          if (hasWritten) throw new Error('Reads must precede writes in transaction.');
          if (refOrQuery && refOrQuery._isQuery) return refOrQuery._exec();
          return makeSnap(refOrQuery.path);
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
      for (const apply of stagedWrites) await apply();
      return result;
    });
    txChain = run.catch(() => {});
    return run;
  },
};

const stubModule = (relPath, exportsObj) => {
  const full = path.resolve(__dirname, relPath);
  require.cache[full] = { id: full, filename: full, loaded: true, exports: exportsObj };
};

let adminAlertsSent = [];
let prepareManualCalls = [];

stubModule('../lib/config/firebase.js', {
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
    bankLedger: 'bankLedger',
    accountInventory: 'accountInventory',
  },
  CONFIG_DOC_ID: 'app',
  orders: () => mockDb.collection('orders'),
  users: () => mockDb.collection('users'),
  games: () => mockDb.collection('games'),
  products: () => mockDb.collection('products'),
  paymentRefs: () => mockDb.collection('paymentRefs'),
  playerIdCache: () => mockDb.collection('playerIdCache'),
  steamGifterConfigDoc: () => mockDb.collection('privateConfig').doc('steamGifter'),
  configDoc: () => mockDb.collection('config').doc('app'),
  auditLogs: () => mockDb.collection('auditLogs'),
  adminAlerts: () => mockDb.collection('adminAlerts'),
  bankLedger: () => mockDb.collection('bankLedger'),
  accountInventory: () => mockDb.collection('accountInventory'),
  now: () => Timestamp.now(),
  minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
  Timestamp,
});

stubModule('../lib/services/adminAlerts.js', {
  alert: async (payload) => {
    adminAlertsSent.push(payload);
  },
});
stubModule('../lib/services/notifications.js', { notify: async () => {} });
stubModule('../lib/services/orderEvents.js', { addEvent: async () => {} });
stubModule('../lib/services/orderEmails.js', { sendOrderEmail: async () => {} });
stubModule('../lib/services/dispatch.js', {
  buildCallPlan: () => [],
  dispatchOrder: async () => {
    throw new Error('NO debe llamar dispatchOrder');
  },
  prepareManualOrder: async (orderId) => {
    prepareManualCalls.push(orderId);
    await makeDocRef(`orders/${orderId}`).set({ status: 'awaiting_manual', whatsappUrl: 'https://wa.me/584122686326?text=fallback' }, { merge: true });
    return { status: 'awaiting_manual', calls: [], allSucceeded: true, message: 'ok' };
  },
});
stubModule('../lib/services/bankLedger.js', {
  recordInflow: async () => {},
  buildInflowEntryId: () => 'inflow_1',
  recordInflowInTx: async () => {},
  recordInflowSafely: async () => {},
  normalizeLedgerBankRef: (r) => r,
  buildBankLedgerEntryId: (r) => r,
});
stubModule('../lib/services/pabilo.js', {
  verifyPayment: async (input) => ({
    found: true,
    isNew: true,
    reportedAmount: input.amountBs,
    amountVerifiedByProvider: true,
    reportedDate: '2026-12-24',
    message: 'OK',
    raw: { is_new: true, amount: input.amountBs, id: `pab_${input.reference}`, bank_reference: input.reference },
    httpStatus: 200,
  }),
});
stubModule('../lib/services/settings.js', {
  getConfig: async () => ({
    rate: { value: 1000 },
    pricing: { roundToBs: 0 },
    bank: { code: '0102', name: 'BDV', documentId: 'V123', phone: '04122686326' },
    transfer: { enabled: false },
    binancePay: { enabled: true },
    whatsapp: { adminNumber: '584122686326', supportNumber: '584122686326' },
    features: { manualProductsEnabled: true, couponsEnabled: false, creatorsEnabled: false, maintenanceMode: false },
    checkout: { orderExpiryMinutes: 30, maxOpenOrdersPerUser: 5, maxVerifyAttempts: 5, amountToleranceBs: 1, referenceMinLength: 4, referenceMaxLength: 20, walletEnabled: false, cancelCooldownMinutes: 0 },
  }),
});
stubModule('../lib/services/users.js', {
  assertNotBanned: () => {},
  assertEmailVerified: async () => {},
  ensureProfile: async () => ({ tier: 'bronze', displayName: 'Test', email: 'cliente@test.com' }),
  getProfile: async () => ({ tier: 'bronze', displayName: 'Test', email: 'cliente@test.com' }),
  tierDiscountPercent: async () => 0,
  moveWallet: async () => {},
  readWalletInTx: async () => ({ userSnap: { exists: false, data: () => ({}) }, movementSnap: { exists: false } }),
  writeWalletInTx: () => {},
  registerCreatedOrder: async () => {},
  registerCompletedPurchase: async () => {},
});
stubModule('../lib/services/centralOne.js', {
  productUsesCentralOne: () => false,
  getLiveCatalogStockMap: async () => null,
  resolveProductLiveAvailability: () => ({ checked: false, available: true, stock: null }),
  buildCacheKey: () => 'cache',
});
stubModule('../lib/services/coupons.js', { consume: async () => {} });
stubModule('../lib/services/audit.js', { record: async () => {}, ACTIONS: { ORDER_CREATED: 'order.created', ORDER_PAYMENT_VERIFIED: 'order.payment_verified' } });
stubModule('../lib/services/creators.js', { resolveForPurchase: async () => null });
stubModule('../lib/services/stats.js', { trackEvent: async () => {} });

const inv = require('../lib/services/accountInventory.js');
const ordersService = require('../lib/services/orders.js');

const TEST_USER = { uid: 'u1', email: 'cliente@test.com', displayName: 'Cliente', photoURL: null, isStaff: false, isAdmin: false };
const TEST_PROFILE = { tier: 'bronze', displayName: 'Cliente', email: 'cliente@test.com', photoURL: null };
const MUSE_GAME = {
  id: 'ia-muse',
  name: 'Muse',
  shortName: 'Muse',
  apiGameId: 'manual-ia-muse',
  apiGameType: 'manual',
  provider: 'manual',
  providerFamily: 'ia',
  requiresPlayerData: true,
  manual: true,
  active: true,
  validatesPlayerId: false,
  playerIdLabel: 'Correo destino',
  playerIdPattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$',
  playerIdHelp: 'Ingresa un correo electrónico válido.',
  playerFields: [{ key: 'deliveryEmail', label: 'Correo', pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$', help: 'Inválido', placeholder: '', type: 'email', providerField: 'player_id', required: true, sensitive: false }],
};
const MUSE_INCLUDED = { id: 'ia-cuenta-muse-incluido', gameId: 'ia-muse', sku: 'IA-MUSE-INCLUDED', name: 'Cuenta Muse (Con correo incluido)', description: '', fulfillment: 'manual', manualFlow: 'whatsapp', provider: 'manual', kind: 'special', amount: 1, bonus: 0, costUsd: 0, priceUsd: 2.5, calls: [], active: true, stock: null, priceLocked: true, requiresDeliveryEmail: false };
const MUSE_OWN = { id: 'ia-cuenta-muse', gameId: 'ia-muse', sku: 'IA-MUSE-EMAIL', name: 'Cuenta Muse (A tu correo)', description: '', fulfillment: 'manual', manualFlow: 'whatsapp', provider: 'manual', kind: 'special', amount: 1, bonus: 0, costUsd: 0, priceUsd: 3.0, calls: [], active: true, stock: null, priceLocked: true, requiresDeliveryEmail: true };

test.beforeEach(() => {
  store.clear();
  adminAlertsSent = [];
  prepareManualCalls = [];
  store.set('games/ia-muse', clone(MUSE_GAME));
  store.set('products/ia-cuenta-muse-incluido', clone(MUSE_INCLUDED));
  store.set('products/ia-cuenta-muse', clone(MUSE_OWN));
});

test('1) Entrega instantánea FIFO con 2 cuentas disponibles: entrega 1, deja 1 disponible y marca completed', async () => {
  store.set('accountInventory/acc_old', {
    productId: 'ia-cuenta-muse-incluido',
    serviceName: 'Muse IA',
    email: 'primera@muse.com',
    password: 'pw1',
    emailPassword: 'epw1',
    notes: '1B tokens',
    status: 'available',
    orderId: null,
    orderCode: null,
    deliveredAt: null,
    createdAt: Timestamp.fromMillis(1000),
    updatedAt: Timestamp.fromMillis(1000),
    createdBy: 'admin',
  });
  store.set('accountInventory/acc_new', {
    productId: 'ia-cuenta-muse-incluido',
    serviceName: 'Muse IA',
    email: 'segunda@muse.com',
    password: 'pw2',
    emailPassword: null,
    notes: null,
    status: 'available',
    orderId: null,
    orderCode: null,
    deliveredAt: null,
    createdAt: Timestamp.fromMillis(2000),
    updatedAt: Timestamp.fromMillis(2000),
    createdBy: 'admin',
  });

  const order = await ordersService.createOrder(TEST_USER, TEST_PROFILE, {
    gameId: 'ia-muse',
    productId: 'ia-cuenta-muse-incluido',
    playerFields: {},
    quantity: 1,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  const res = await ordersService.verifyPayment(TEST_USER, order.id, '00123456789', '127.0.0.1');
  assert.equal(res.verified, true);
  assert.equal(res.order.status, 'completed');
  assert.equal(res.order.fulfillment, 'instant_inventory');
  assert.equal(res.order.deliveredAccount.email, 'primera@muse.com');
  assert.equal(res.order.deliveredAccount.password, 'pw1');
  assert.equal(res.order.deliveredAccount.emailPassword, 'epw1');
  assert.equal(res.handoff, null, 'NO debe disparar handoff WhatsApp en entrega instantánea');
  assert.equal(store.get('accountInventory/acc_old').status, 'delivered');
  assert.equal(store.get('accountInventory/acc_old').orderCode, order.code);
  assert.equal(store.get('accountInventory/acc_new').status, 'available');
});

test('2) Idempotencia y concurrencia: reintento devuelve misma cuenta y 2 órdenes nunca comparten doc', async () => {
  store.set('accountInventory/acc_1', {
    productId: 'ia-cuenta-muse-incluido', serviceName: 'Muse IA', email: 'uno@muse.com', password: 'p1', emailPassword: null, notes: null,
    status: 'available', orderId: null, orderCode: null, deliveredAt: null, createdAt: Timestamp.fromMillis(1000), updatedAt: Timestamp.fromMillis(1000), createdBy: 'admin',
  });
  store.set('accountInventory/acc_2', {
    productId: 'ia-cuenta-muse-incluido', serviceName: 'Muse IA', email: 'dos@muse.com', password: 'p2', emailPassword: null, notes: null,
    status: 'available', orderId: null, orderCode: null, deliveredAt: null, createdAt: Timestamp.fromMillis(2000), updatedAt: Timestamp.fromMillis(2000), createdBy: 'admin',
  });

  const o1 = await ordersService.createOrder(TEST_USER, TEST_PROFILE, { gameId: 'ia-muse', productId: 'ia-cuenta-muse-incluido', playerFields: {}, quantity: 1, ip: '127.0.0.1', userAgent: 'test' });
  const o2 = await ordersService.createOrder(TEST_USER, TEST_PROFILE, { gameId: 'ia-muse', productId: 'ia-cuenta-muse-incluido', playerFields: {}, quantity: 1, ip: '127.0.0.1', userAgent: 'test' });

  const [r1, r2] = await Promise.all([
    inv.claimAndDeliverAccount(o1.id),
    inv.claimAndDeliverAccount(o2.id),
  ]);
  assert.notEqual(r1.account.email, r2.account.email);

  const retry = await inv.claimAndDeliverAccount(o1.id);
  assert.equal(retry.alreadyDelivered, true);
  assert.equal(retry.account.email, r1.account.email);
});

test('3) Stock en 0: cae limpiamente a awaiting_manual con WhatsApp y alerta crítica', async () => {
  const order = await ordersService.createOrder(TEST_USER, TEST_PROFILE, {
    gameId: 'ia-muse',
    productId: 'ia-cuenta-muse-incluido',
    playerFields: {},
    quantity: 1,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  const res = await ordersService.verifyPayment(TEST_USER, order.id, '00999888777', '127.0.0.1');
  assert.equal(res.verified, true);
  assert.equal(res.order.status, 'awaiting_manual');
  assert.deepEqual(prepareManualCalls, [order.id]);
  assert.ok(adminAlertsSent.some((a) => a.severity === 'critical' && /Stock agotado/i.test(a.title)));
});

test('4) Muse A tu correo ($3.00): sigue en awaiting_manual sin tocar accountInventory', async () => {
  store.set('accountInventory/acc_keep', {
    productId: 'ia-cuenta-muse-incluido', serviceName: 'Muse IA', email: 'keep@muse.com', password: 'pk', emailPassword: null, notes: null,
    status: 'available', orderId: null, orderCode: null, deliveredAt: null, createdAt: Timestamp.fromMillis(1000), updatedAt: Timestamp.fromMillis(1000), createdBy: 'admin',
  });

  const order = await ordersService.createOrder(TEST_USER, TEST_PROFILE, {
    gameId: 'ia-muse',
    productId: 'ia-cuenta-muse',
    playerFields: { deliveryEmail: 'cliente@gmail.com' },
    deliveryEmail: 'cliente@gmail.com',
    quantity: 1,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  const res = await ordersService.verifyPayment(TEST_USER, order.id, '00444555666', '127.0.0.1');
  assert.equal(res.order.status, 'awaiting_manual');
  assert.equal(store.get('accountInventory/acc_keep').status, 'available');
  assert.deepEqual(prepareManualCalls, [order.id]);
});

test('5) Carga masiva admin rechaza duplicados y bloquea borrado de cuentas delivered', async () => {
  const first = await inv.createInventoryAccounts({
    rawText: [
      'A@muse.com:Clave1:Buzon1',
      'a@muse.com:OtraClave',
      'b@muse.com|Clave2',
      'correo-malo:Clave3',
    ].join('\n'),
    createdBy: 'admin@test.com',
  });
  assert.equal(first.createdCount, 2);
  assert.equal(first.skippedDuplicates.length, 1);
  assert.equal(first.invalid.length, 1);

  const second = await inv.createInventoryAccounts({
    rawText: 'a@muse.com:ClaveNueva\nc@muse.com,Clave4',
    createdBy: 'admin@test.com',
  });
  assert.equal(second.createdCount, 1);
  assert.equal(second.skippedDuplicates.length, 1);

  const deliveredId = first.created[0].id;
  await makeDocRef(`accountInventory/${deliveredId}`).update({ status: 'delivered' });

  await assert.rejects(
    () => inv.deleteInventoryAccount(deliveredId),
    /ya entregada/i
  );
  await assert.rejects(
    () => inv.updateInventoryAccount(deliveredId, { password: 'hack' }),
    /ya fue entregada/i
  );

  // Disponible sí se puede eliminar
  await inv.deleteInventoryAccount(first.created[1].id);
  assert.equal(store.has(`accountInventory/${first.created[1].id}`), false);
});
