const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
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
  if (!store.has(docPath)) {
    return { id, exists: false, data: () => undefined, get: () => undefined };
  }
  const raw = store.get(docPath);
  return { id, exists: true, data: () => clone(raw), get: (f) => getByPath(raw, f) };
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
    collection: (subCol) => makeCollectionRef(`${docPath}/${subCol}`),
  };
}

function makeQuery(colPath, filters = [], limitCount = null) {
  const exec = async () => {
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
        docs.push({ id: rest, exists: true, data: () => clone(v), get: (f) => getByPath(v, f) });
      }
    }
    const sliced = limitCount !== null ? docs.slice(0, limitCount) : docs;
    return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
  };
  return {
    _isQuery: true,
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], limitCount),
    limit: (n) => makeQuery(colPath, filters, n),
    orderBy: () => makeQuery(colPath, filters, limitCount),
    count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }),
    get: exec,
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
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
          if (hasWritten) throw new Error('Reads must precede writes in transaction.');
          if (ref && ref._isQuery) return ref.get();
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

// Track calls
let dispatchOrderCalls = 0;
let prepareManualCalls = [];
let bankLedgerEntries = [];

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

const whatsappService = require('../lib/services/whatsapp.js');

stubModule('../lib/services/dispatch.js', {
  buildCallPlan: () => [],
  dispatchOrder: async () => {
    dispatchOrderCalls += 1;
    throw new Error('NO debe llamarse dispatchOrder para órdenes manuales');
  },
  prepareManualOrder: async (orderId) => {
    prepareManualCalls.push(orderId);
    const snap = makeSnap(`orders/${orderId}`);
    const order = { id: orderId, ...snap.data() };
    const whatsappUrl = whatsappService.buildManualOrderUrl(order, '584122686326');
    await makeDocRef(`orders/${orderId}`).set(
      { status: 'awaiting_manual', whatsappUrl, updatedAt: Timestamp.now() },
      { merge: true }
    );
    return { status: 'awaiting_manual', calls: [], allSucceeded: true, message: 'ok' };
  },
});

stubModule('../lib/services/bankLedger.js', {
  recordInflow: async (input) => {
    const id = `inflow_${input.bankRef || input.reference || input.pabiloId || bankLedgerEntries.length + 1}`;
    bankLedgerEntries.push({ id, ...input });
    await mockDb.collection('bankLedger').doc(id).set({ ...input, type: 'inflow' });
  },
  buildInflowEntryId: ({ bankRef, pabiloId }) => `inflow_${bankRef || pabiloId}`,
  recordInflowInTx: async ({ tx, input }) => {
    const id = `inflow_${input.reference || input.pabiloTransactionId}`;
    bankLedgerEntries.push({ id, ...input });
    tx.set(mockDb.collection('bankLedger').doc(id), { ...input, type: 'inflow' });
  },
  recordInflowSafely: async (input) => {
    const id = `inflow_${input.reference || input.pabiloTransactionId}`;
    bankLedgerEntries.push({ id, ...input });
    await mockDb.collection('bankLedger').doc(id).set({ ...input, type: 'inflow' });
  },
  normalizeLedgerBankRef: (ref) => String(ref || '').replace(/^0+/, ''),
  buildBankLedgerEntryId: (p) => `inflow_${p}`,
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
    features: {
      manualProductsEnabled: true,
      couponsEnabled: false,
      creatorsEnabled: false,
      maintenanceMode: false,
    },
    checkout: {
      orderExpiryMinutes: 30,
      maxOpenOrdersPerUser: 5,
      maxVerifyAttempts: 5,
      amountToleranceBs: 1,
      referenceMinLength: 4,
      referenceMaxLength: 20,
      walletEnabled: false,
      cancelCooldownMinutes: 0,
    },
  }),
});

stubModule('../lib/services/users.js', {
  assertNotBanned: () => {},
  assertEmailVerified: async () => {},
  ensureProfile: async () => ({ tier: 'bronze', displayName: 'Test User', email: 'cliente@test.com' }),
  getProfile: async () => ({ tier: 'bronze', displayName: 'Test User', email: 'cliente@test.com' }),
  tierDiscountPercent: async () => 0,
  tierDiscountRates: async () => ({ directPercent: 0, otherPercent: 0 }),
  moveWallet: async () => {},
  readWalletInTx: async () => ({ userSnap: { exists: false, data: () => ({}) }, movementSnap: { exists: false } }),
  writeWalletInTx: () => {},
  registerCreatedOrder: async () => {},
  registerCompletedPurchase: async () => {},
  addPoints: async () => {},
  recordCompletedOrder: async () => {},
});

stubModule('../lib/services/centralOne.js', {
  productUsesCentralOne: () => false,
  getLiveCatalogStockMap: async () => null,
  resolveProductLiveAvailability: () => ({ checked: false, available: true, stock: null }),
  buildCacheKey: () => 'cache',
});

stubModule('../lib/services/coupons.js', { consume: async () => {} });
stubModule('../lib/services/audit.js', {
  record: async () => {},
  ACTIONS: { ORDER_CREATED: 'order.created', ORDER_PAYMENT_VERIFIED: 'order.payment_verified' },
});
stubModule('../lib/services/adminAlerts.js', { alert: async () => {} });
stubModule('../lib/services/orderEmails.js', { sendOrderEmail: async () => {} });
stubModule('../lib/services/orderEvents.js', { addEvent: async () => {} });
stubModule('../lib/services/notifications.js', { notify: async () => {} });
stubModule('../lib/services/creators.js', { resolveForPurchase: async () => null });
stubModule('../lib/services/stats.js', { trackEvent: async () => {}, recordOrderCreated: async () => {}, recordOrderPaid: async () => {} });

// Load orders service fresh
const ordersService = require('../lib/services/orders.js');

const TEST_USER = {
  uid: 'uid_test_1',
  email: 'cliente@test.com',
  displayName: 'Cliente Prueba',
  photoURL: null,
  isStaff: false,
  isAdmin: false,
};

const TEST_PROFILE = {
  tier: 'bronze',
  displayName: 'Cliente Prueba',
  email: 'cliente@test.com',
  photoURL: null,
};

const IA_GAME = {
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
  playerFields: [
    {
      key: 'deliveryEmail',
      label: 'Correo para transferir la cuenta',
      pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$',
      help: 'Ingresa un correo electrónico válido.',
      placeholder: 'tu@correo.com',
      type: 'email',
      providerField: 'player_id',
      required: true,
      sensitive: false,
    },
  ],
};

const IA_PRODUCT_OWN_EMAIL = {
  id: 'ia-cuenta-muse',
  gameId: 'ia-muse',
  sku: 'IA-MUSE-EMAIL',
  name: 'Cuenta Muse (A tu correo)',
  description: 'Cuenta privada de Muse transferida directamente a tu propio correo.',
  fulfillment: 'manual',
  manualFlow: 'whatsapp',
  provider: 'manual',
  kind: 'special',
  amount: 1,
  bonus: 0,
  costUsd: 0,
  priceUsd: 3.0,
  calls: [],
  active: true,
  stock: null,
  priceLocked: true,
  requiresDeliveryEmail: true,
};

const IA_PRODUCT_INCLUDED_EMAIL = {
  id: 'ia-cuenta-muse-incluido',
  gameId: 'ia-muse',
  sku: 'IA-MUSE-INCLUDED',
  name: 'Cuenta Muse (Con correo incluido)',
  description: 'Cuenta privada de Muse ya creada (se entrega con correo y contraseña).',
  fulfillment: 'manual',
  manualFlow: 'whatsapp',
  provider: 'manual',
  kind: 'special',
  amount: 1,
  bonus: 0,
  costUsd: 0,
  priceUsd: 2.5,
  calls: [],
  active: true,
  stock: null,
  priceLocked: true,
  requiresDeliveryEmail: false,
};

const STREAMING_GAME = {
  id: 'streaming-netflix',
  name: 'Netflix',
  shortName: 'Netflix',
  apiGameId: 'manual-streaming-netflix',
  apiGameType: 'manual',
  provider: 'manual',
  providerFamily: 'streaming',
  requiresPlayerData: false,
  manual: true,
  active: true,
  validatesPlayerId: false,
  playerIdLabel: '',
  playerIdPattern: '',
  playerIdHelp: '',
  playerFields: [],
};

const STREAMING_PRODUCT = {
  id: 'streaming-netflix-completa',
  gameId: 'streaming-netflix',
  sku: 'STR-NFLX-FULL',
  name: 'Netflix Cuenta Completa',
  description: 'Suscripción de streaming con entrega manual rápida.',
  fulfillment: 'manual',
  manualFlow: 'whatsapp',
  provider: 'manual',
  kind: 'special',
  amount: 1,
  bonus: 0,
  costUsd: 8.5,
  priceUsd: 10.63,
  calls: [],
  active: true,
  stock: null,
  priceLocked: true,
  requiresDeliveryEmail: false,
};

test.beforeEach(() => {
  store.clear();
  dispatchOrderCalls = 0;
  prepareManualCalls = [];
  bankLedgerEntries = [];
  store.set('games/ia-muse', clone(IA_GAME));
  store.set('products/ia-cuenta-muse', clone(IA_PRODUCT_OWN_EMAIL));
  store.set('products/ia-cuenta-muse-incluido', clone(IA_PRODUCT_INCLUDED_EMAIL));
  store.set('games/streaming-netflix', clone(STREAMING_GAME));
  store.set('products/streaming-netflix-completa', clone(STREAMING_PRODUCT));
});

test('1) Muse Con correo incluido ($2.50): pasa sin deliveryEmail ni playerId y queda awaiting_manual (sin tocar accountInventory)', async () => {
  await makeDocRef('accountInventory/personal_vault_1').set({
    productId: 'ia-cuenta-muse-incluido',
    serviceName: 'Muse IA',
    email: 'boveda@personal.com',
    password: 'SecretPassword',
    status: 'available',
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  const order = await ordersService.createOrder(
    TEST_USER,
    TEST_PROFILE,
    {
      gameId: 'ia-muse',
      productId: 'ia-cuenta-muse-incluido',
      playerFields: {},
      quantity: 1,
      ip: '127.0.0.1',
      userAgent: 'test',
    },
    { game: IA_GAME, product: IA_PRODUCT_INCLUDED_EMAIL }
  );

  assert.equal(order.fulfillment, 'manual');
  assert.equal(order.provider, 'manual');
  assert.equal(order.providerFamily, 'ia');
  assert.equal(order.pricing.totalUsd, 2.5);
  assert.equal(order.playerId, '');
  assert.equal(order.deliveryEmail, null);

  const result = await ordersService.verifyPayment(TEST_USER, order.id, '00777888999', '127.0.0.1');

  assert.equal(result.verified, true);
  assert.equal(result.order.status, 'awaiting_manual');
  assert.equal(dispatchOrderCalls, 0, 'NO debe llamar a proveedores externos');
  assert.deepEqual(prepareManualCalls, [order.id]);

  const lockDocs = [...store.keys()].filter((k) => k.startsWith('paymentRefs/'));
  const ledgerDocs = [...store.keys()].filter((k) => k.startsWith('bankLedger/'));
  assert.ok(lockDocs.length > 0, 'Debe bloquear paymentRefs');
  assert.ok(ledgerDocs.length > 0, 'Debe registrar asiento en bankLedger');

  assert.ok(result.handoff);
  assert.equal(result.handoff.referenceLast5, '88999');
  assert.equal(result.handoff.deliveryEmail, null);
  assert.equal(result.handoff.paymentVerified, true);
  assert.doesNotMatch(result.handoff.message, /Correo destino:/);
  assert.match(result.handoff.message, /Producto: Cuenta Muse \(Con correo incluido\)/);
  assert.match(result.handoff.message, /Validado automáticamente ✅/);

  // La cuenta en la bóveda personal sigue intacta y jamás se entregó al cliente.
  const vaultAfter = makeSnap('accountInventory/personal_vault_1').data();
  assert.equal(vaultAfter.status, 'available');
  assert.equal(result.order.deliveredAccount ?? null, null);
});

test('2) Muse A tu correo ($3.00): rechaza si falta deliveryEmail y pasa con correo válido', async () => {
  await assert.rejects(
    () =>
      ordersService.createOrder(
        TEST_USER,
        TEST_PROFILE,
        {
          gameId: 'ia-muse',
          productId: 'ia-cuenta-muse',
          playerFields: {},
          quantity: 1,
          ip: '127.0.0.1',
          userAgent: 'test',
        },
        { game: IA_GAME, product: IA_PRODUCT_OWN_EMAIL }
      ),
    /Correo para transferir|correo electrónico válido/i
  );

  await assert.rejects(
    () =>
      ordersService.createOrder(
        TEST_USER,
        TEST_PROFILE,
        {
          gameId: 'ia-muse',
          productId: 'ia-cuenta-muse',
          playerFields: { deliveryEmail: 'correo-invalido' },
          quantity: 1,
          ip: '127.0.0.1',
          userAgent: 'test',
        },
        { game: IA_GAME, product: IA_PRODUCT_OWN_EMAIL }
      ),
    /correo electrónico válido/i
  );

  const order = await ordersService.createOrder(
    TEST_USER,
    TEST_PROFILE,
    {
      gameId: 'ia-muse',
      productId: 'ia-cuenta-muse',
      playerFields: { deliveryEmail: 'destino@gmail.com' },
      deliveryEmail: 'destino@gmail.com',
      quantity: 1,
      ip: '127.0.0.1',
      userAgent: 'test',
    },
    { game: IA_GAME, product: IA_PRODUCT_OWN_EMAIL }
  );

  assert.equal(order.pricing.totalUsd, 3.0);
  assert.equal(order.deliveryEmail, 'destino@gmail.com');

  const result = await ordersService.verifyPayment(TEST_USER, order.id, '00987654321', '127.0.0.1');

  assert.equal(result.verified, true);
  assert.equal(result.order.status, 'awaiting_manual');
  assert.equal(dispatchOrderCalls, 0);
  assert.ok(result.handoff);
  assert.equal(result.handoff.referenceLast5, '54321');
  assert.equal(result.handoff.deliveryEmail, 'destino@gmail.com');
  assert.match(result.handoff.message, /Categoría: IA/);
  assert.match(result.handoff.message, /Correo destino: destino@gmail\.com/);
});

test('3) Streaming: crea orden sin correo ni playerId, valida pago, NO llama proveedores externos y genera handoff con últimos 5 dígitos', async () => {
  const order = await ordersService.createOrder(
    TEST_USER,
    TEST_PROFILE,
    {
      gameId: 'streaming-netflix',
      productId: 'streaming-netflix-completa',
      playerFields: {},
      quantity: 1,
      ip: '127.0.0.1',
      userAgent: 'test',
    },
    { game: STREAMING_GAME, product: STREAMING_PRODUCT }
  );

  assert.equal(order.fulfillment, 'manual');
  assert.equal(order.provider, 'manual');
  assert.equal(order.providerFamily, 'streaming');
  assert.equal(order.playerId, '');
  assert.equal(order.deliveryEmail, null);

  const result = await ordersService.verifyPayment(TEST_USER, order.id, '00112233445', '127.0.0.1');

  assert.equal(result.verified, true);
  assert.equal(result.order.status, 'awaiting_manual');
  assert.equal(dispatchOrderCalls, 0, 'NO debe llamar a proveedores externos');
  assert.deepEqual(prepareManualCalls, [order.id]);

  const lockDocs = [...store.keys()].filter((k) => k.startsWith('paymentRefs/'));
  const ledgerDocs = [...store.keys()].filter((k) => k.startsWith('bankLedger/'));
  assert.ok(lockDocs.length > 0, 'Debe bloquear paymentRefs');
  assert.ok(ledgerDocs.length > 0, 'Debe registrar asiento en bankLedger');

  assert.ok(result.handoff);
  assert.equal(result.handoff.referenceLast5, '33445');
  assert.equal(result.handoff.deliveryEmail, null);
  assert.equal(result.handoff.paymentVerified, true);
  assert.doesNotMatch(result.handoff.message, /Correo destino:/);
  assert.match(result.handoff.message, /Categoría: Streaming/);
  assert.match(result.handoff.message, /Producto: Netflix Cuenta Completa/);
  assert.match(result.handoff.message, /Referencia \(últimos 5\): 33445/);
  assert.match(result.handoff.whatsappUrl, /^https:\/\/wa\.me\/584122686326\?text=/);
});
