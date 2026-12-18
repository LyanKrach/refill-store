const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

const store = new Map();
let currentConfig = {
  rate: { value: 760, source: 'manual', markupPercent: 0, autoRefresh: false, updatedAt: null, updatedBy: null },
  bank: { code: '0102', name: 'BDV', idNumber: 'V-1', phone: '0412-0000000', holder: 'Refill' },
  transfer: { enabled: false, code: '0102', name: 'BDV', idNumber: 'V-1', holder: 'Refill', accountNumber: '', accountType: 'corriente' },
  binancePay: { enabled: false, payId: '' },
  whatsapp: { adminNumber: '584122686326', supportNumber: '584122686326' },
  checkout: { referenceMinLength: 4, referenceMaxLength: 20, orderExpiryMinutes: 30, amountTolerancePercent: 0.5, maxVerifyAttempts: 5, maxOpenOrdersPerUser: 3, walletEnabled: true },
  features: {
    maintenanceMode: true,
    maintenanceSource: 'central_one_auto',
    autoSyncCentralOneMaintenance: true,
    maintenanceMessage: 'Tienda en mantenimiento.',
    autoDispatchEnabled: true,
    manualProductsEnabled: true,
    couponsEnabled: true,
    referralsEnabled: true,
    creatorsEnabled: true,
  },
  centralOneMaintenance: {
    active: true,
    lastCheckedAt: null,
    changedAt: null,
    reason: 'http_503',
    httpStatus: 503,
    consecutiveDown: 1,
    consecutiveUp: 0,
  },
  pricing: { defaultMarginPercent: 30, roundToUsd: 0.01, roundToBs: 0.01 },
};

function makeDocRef(docPath) {
  return {
    id: docPath.split('/').pop(),
    get: async () => ({
      exists: store.has(docPath),
      data: () => store.get(docPath),
    }),
  };
}

const mockDb = {
  collection: (name) => ({
    doc: (id) => makeDocRef(`${name}/${id || 'doc'}`),
  }),
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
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
    games: () => mockDb.collection('games'),
    products: () => mockDb.collection('products'),
    orders: () => mockDb.collection('orders'),
    users: () => mockDb.collection('users'),
    configDoc: () => mockDb.collection('config').doc('app'),
    playerIdCache: () => mockDb.collection('playerIdCache'),
    now: () => Timestamp.now(),
    minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
    Timestamp,
  },
};

const stubModule = (relPath, exportsObj) => {
  const full = path.resolve(__dirname, relPath);
  require.cache[full] = { id: full, filename: full, loaded: true, exports: exportsObj };
};

stubModule('../lib/services/settings.js', {
  getConfig: async () => currentConfig,
  invalidateConfigCache: () => {},
});
stubModule('../lib/services/users.js', {
  assertNotBanned: () => {},
  assertEmailVerified: () => {},
});

const ordersService = require('../lib/services/orders.js');

const customerUser = { uid: 'u-1', email: 'c@test.com', isStaff: false, isAdmin: false };
const staffUser = { uid: 's-1', email: 's@test.com', isStaff: true, isAdmin: false };
const profile = { uid: 'u-1', banned: false, walletBalanceUsd: 10, tier: 'bronze' };

test('createOrder y createWalletTopupOrder rechazan con HTTP 503 cuando Central One está en mantenimiento automático', async () => {
  await assert.rejects(
    () =>
      ordersService.createOrder(customerUser, profile, {
        gameId: 'g-1',
        productId: 'p-1',
        playerFields: { playerId: '12345' },
        quantity: 1,
        clientPlatform: 'web',
        ip: null,
        userAgent: null,
      }),
    (err) => err && err.status === 503 && err.code === 'maintenance'
  );

  await assert.rejects(
    () =>
      ordersService.createWalletTopupOrder(customerUser, profile, {
        amountUsd: 5,
        paymentMethod: 'pagomovil_bdv',
        ip: null,
        userAgent: null,
      }),
    (err) => err && err.status === 503 && err.code === 'maintenance'
  );
});

test('verifyPayment, setPaymentMethod y payWithWallet rechazan con HTTP 503 para clientes durante mantenimiento efectivo', async () => {
  store.set('orders/ord-1', {
    id: 'ord-1',
    uid: 'u-1',
    gameId: 'g-1',
    status: 'awaiting_payment',
    payment: { method: 'pagomovil_bdv', attempts: 0, paidBs: 0 },
    pricing: { totalUsd: 5, amountDueUsd: 5 },
    expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60_000),
  });

  await assert.rejects(
    () => ordersService.verifyPayment(customerUser, 'ord-1', '123456', null),
    (err) => err && err.status === 503 && err.code === 'maintenance'
  );

  await assert.rejects(
    () => ordersService.setPaymentMethod(customerUser, 'ord-1', 'pagomovil_bdv'),
    (err) => err && err.status === 503 && err.code === 'maintenance'
  );

  await assert.rejects(
    () => ordersService.payWithWallet(customerUser, 'ord-1'),
    (err) => err && err.status === 503 && err.code === 'maintenance'
  );
});

test('Staff no es bloqueado por mantenimiento efectivo en createOrder', async () => {
  // Al no existir el juego en el mock, debe pasar el gate de mantenimiento y fallar con not_found (404), nunca 503.
  await assert.rejects(
    () =>
      ordersService.createOrder(staffUser, profile, {
        gameId: 'missing-game',
        productId: 'missing-prod',
        playerFields: { playerId: '12345' },
        quantity: 1,
        clientPlatform: 'web',
        ip: null,
        userAgent: null,
      }),
    (err) => err && err.status === 404 && err.code === 'not_found'
  );
});

test('Si el admin apaga features.maintenanceMode = false aunque centralOneMaintenance.active sea true, createOrder NO rechaza con 503', async () => {
  const prev = currentConfig.features.maintenanceMode;
  currentConfig.features.maintenanceMode = false;
  try {
    await assert.rejects(
      () =>
        ordersService.createOrder(customerUser, profile, {
          gameId: 'missing-game',
          productId: 'missing-prod',
          playerFields: { playerId: '12345' },
          quantity: 1,
          clientPlatform: 'web',
          ip: null,
          userAgent: null,
        }),
      (err) => err && err.status === 404 && err.code === 'not_found'
    );
  } finally {
    currentConfig.features.maintenanceMode = prev;
  }
});
