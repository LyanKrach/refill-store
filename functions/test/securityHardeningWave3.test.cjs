const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// Mock mínimo de Firebase para levantar `createApp()` y los serializers reales
// ---------------------------------------------------------------------------
const store = new Map();
const makeDocRef = (docPath) => ({
  id: docPath.split('/').pop(),
  path: docPath,
  get: async () => ({
    exists: store.has(docPath),
    data: () => store.get(docPath),
  }),
  set: async (data) => {
    store.set(docPath, data);
  },
  update: async (patch) => {
    store.set(docPath, { ...(store.get(docPath) || {}), ...patch });
  },
});

const mockDb = {
  collection: (name) => ({
    doc: (id) => makeDocRef(`${name}/${id || 'doc'}`),
    where: () => ({
      get: async () => ({ empty: true, size: 0, docs: [] }),
      limit: () => ({ get: async () => ({ empty: true, size: 0, docs: [] }) }),
    }),
  }),
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    auth: {
      verifyIdToken: async () => {
        throw new Error('invalid_token');
      },
    },
    COLLECTIONS: {
      games: 'games',
      products: 'products',
      orders: 'orders',
      users: 'users',
      config: 'config',
      playerIdCache: 'playerIdCache',
      auditLogs: 'auditLogs',
      tickets: 'tickets',
      coupons: 'coupons',
      modals: 'modals',
      rateHistory: 'rateHistory',
      counters: 'counters',
      bankLedger: 'bankLedger',
      blockedIps: 'blockedIps',
      ipBlocks: 'ipBlocks',
    },
    games: () => mockDb.collection('games'),
    products: () => mockDb.collection('products'),
    orders: () => mockDb.collection('orders'),
    users: () => mockDb.collection('users'),
    configDoc: () => mockDb.collection('config').doc('app'),
    privateSecurityConfigDoc: () => mockDb.collection('privateConfig').doc('security'),
    playerIdCache: () => mockDb.collection('playerIdCache'),
    auditLogs: () => mockDb.collection('auditLogs'),
    tickets: () => mockDb.collection('tickets'),
    coupons: () => mockDb.collection('coupons'),
    modals: () => mockDb.collection('modals'),
    rateHistory: () => mockDb.collection('rateHistory'),
    counters: () => mockDb.collection('counters'),
    bankLedger: () => mockDb.collection('bankLedger'),
    now: () => Timestamp.now(),
    minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
    Timestamp,
  },
};

const { createApp } = require('../lib/app.js');
const catalog = require('../lib/services/catalog.js');
const { toPublicConfig } = require('../lib/services/settings.js');
const { DEFAULT_CONFIG } = require('../lib/services/settings.js');

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function assertSecurityHeaders(res, contextLabel) {
  assert.equal(
    res.headers.get('strict-transport-security'),
    'max-age=31536000; includeSubDomains',
    `${contextLabel}: falta HSTS`
  );
  assert.equal(res.headers.get('x-frame-options'), 'DENY', `${contextLabel}: falta X-Frame-Options`);
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${contextLabel}: falta X-Content-Type-Options`
  );
  assert.equal(
    res.headers.get('referrer-policy'),
    'strict-origin-when-cross-origin',
    `${contextLabel}: falta Referrer-Policy`
  );
  assert.equal(
    res.headers.get('permissions-policy'),
    'geolocation=(), microphone=(), camera=()',
    `${contextLabel}: falta Permissions-Policy`
  );
  assert.equal(
    res.headers.get('cross-origin-opener-policy'),
    'same-origin-allow-popups',
    `${contextLabel}: falta COOP`
  );
  assert.equal(
    res.headers.get('cross-origin-resource-policy'),
    'same-origin',
    `${contextLabel}: falta CORP`
  );
  const cc = res.headers.get('cache-control') || '';
  assert.match(cc, /no-store/i, `${contextLabel}: Cache-Control debe incluir no-store (${cc})`);
  assert.match(cc, /no-cache/i, `${contextLabel}: Cache-Control debe incluir no-cache (${cc})`);
  assert.equal(res.headers.get('pragma'), 'no-cache', `${contextLabel}: falta Pragma`);
  assert.equal(res.headers.get('x-powered-by'), null, `${contextLabel}: no debe exponer x-powered-by`);
}

test('Wave 3: respuestas 401 en /api/me y /api/admin/orders incluyen todos los headers de seguridad y no-store', async () => {
  const app = createApp();
  await withServer(app, async (baseUrl) => {
    for (const route of ['/api/me', '/api/admin/orders']) {
      const res = await fetch(`${baseUrl}${route}`, {
        headers: { 'user-agent': 'RefillAuditTest/1.0' },
      });
      assert.equal(res.status, 401, `${route} debe responder 401 sin token`);
      assertSecurityHeaders(res, route);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'unauthenticated');
      assert.equal('stack' in body.error, false);
    }
  });
});

test('Wave 3: toPublicGame elimina diagnóstico y conserva campos usados por refill-app 1.6.0+31', () => {
  const game = {
    id: 'co-topup-free-fire-latam',
    name: 'Free Fire LATAM',
    shortName: 'Free Fire',
    apiGameId: -1,
    apiGameType: 'freefire_id',
    provider: 'centralone',
    providerFamily: 'topup',
    currencyLabel: 'Diamantes',
    currencyIcon: '💎',
    currencyIconUrl: '',
    playerFields: [{ key: 'playerId', label: 'ID', pattern: '^\\d+$', help: '', placeholder: '', type: 'number', options: [], providerField: 'player_id', required: true, sensitive: false }],
    playerIdLabel: 'ID',
    playerIdPattern: '^\\d+$',
    playerIdHelp: '',
    howToFindId: [],
    logoUrl: '',
    coverUrl: '',
    accentColor: '#F03030',
    accentColorSecondary: '#3018F0',
    active: true,
    sortOrder: 1,
    liveOfferIds: ['offer-1'],
    consecutiveDispatchFailures: 3,
    providerPauseReason: 'timeout_upstream',
    providerPausedUntil: Timestamp.now(),
    centralOneProductId: 'co-prod-99',
    centralOneExtra: true,
    centralOneLinkedAt: Timestamp.now(),
    providerOfferId: 'offer-1',
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  };

  const pub = catalog.toPublicGame(game);

  // Eliminados
  for (const field of [
    'liveOfferIds',
    'consecutiveDispatchFailures',
    'providerPauseReason',
    'providerPausedUntil',
    'centralOneProductId',
    'centralOneExtra',
    'centralOneLinkedAt',
    'providerOfferId',
  ]) {
    assert.equal(field in pub, false, `toPublicGame no debe exponer ${field}`);
  }

  // Conservados por compatibilidad con refill-app 1.6.0+31 y web/
  assert.equal(pub.id, 'co-topup-free-fire-latam');
  assert.equal(pub.provider, 'centralone');
  assert.equal(pub.providerFamily, 'topup');
  assert.equal(pub.apiGameId, -1);
  assert.equal(pub.apiGameType, 'freefire_id');
  assert.equal(pub.currencyLabel, 'Diamantes');
});

test('Wave 3: toPublicProduct elimina metadatos internos/diagnósticos y conserva campos públicos', () => {
  const product = {
    id: 'co-topup-free-fire-latam--offer-1',
    gameId: 'co-topup-free-fire-latam',
    sku: 'CO-FF-100',
    name: '100 Diamantes',
    description: '',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 100,
    bonus: 0,
    costUsd: 0.72,
    priceUsd: 1.0,
    compareAtUsd: null,
    calls: [{ packageId: 'offer-1', quantity: 1, provider: 'centralone' }],
    imageUrl: '',
    badge: null,
    active: true,
    featured: false,
    sortOrder: 1,
    stock: 10,
    inStock: true,
    availability: 'in_stock',
    deliveryEtaMinutes: 2,
    provider: 'centralone',
    providerOfferId: 'offer-1',
    providerSku: 'SKU-INTERNO-1',
    centralOneProductId: 'co-prod-1',
    centralOneExtra: true,
    centralOneLinkedAt: Timestamp.now(),
    consecutiveDispatchFailures: 2,
    providerPauseReason: 'http_503',
    providerPausedUntil: Timestamp.now(),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  };

  const pub = catalog.toPublicProduct(product, 1000, 1);

  for (const field of [
    'costUsd',
    'calls',
    'createdAt',
    'updatedAt',
    'providerOfferId',
    'providerSku',
    'centralOneProductId',
    'centralOneExtra',
    'centralOneLinkedAt',
    'consecutiveDispatchFailures',
    'providerPauseReason',
    'providerPausedUntil',
  ]) {
    assert.equal(field in pub, false, `toPublicProduct no debe exponer ${field}`);
  }

  assert.equal(pub.id, product.id);
  assert.equal(pub.gameId, product.gameId);
  assert.equal(pub.sku, product.sku);
  assert.equal(pub.provider, 'centralone');
  assert.equal(pub.priceUsd, 1.0);
  assert.equal(pub.priceBs, 1000);
  assert.equal(pub.stock, 10);
  assert.equal(pub.inStock, true);
  assert.equal(pub.availability, 'in_stock');
});

test('Wave 3: toPublicConfig elimina maintenanceSource y diagnóstico de centralOneMaintenance', () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    features: {
      ...DEFAULT_CONFIG.features,
      maintenanceMode: true,
      maintenanceSource: 'central_one_auto',
      autoSyncCentralOneMaintenance: true,
      maintenanceMessage: 'Mantenimiento',
    },
    centralOneMaintenance: {
      active: true,
      lastCheckedAt: Timestamp.now(),
      changedAt: Timestamp.now(),
      reason: 'http_503',
      httpStatus: 503,
      consecutiveDown: 3,
      consecutiveUp: 0,
    },
  };

  const pub = toPublicConfig(cfg);

  assert.equal('maintenanceSource' in pub.features, false);
  assert.deepEqual(Object.keys(pub.centralOneMaintenance), ['active']);
  assert.equal(pub.centralOneMaintenance.active, true);
  assert.equal('reason' in pub.centralOneMaintenance, false);
  assert.equal('httpStatus' in pub.centralOneMaintenance, false);
  assert.equal('lastCheckedAt' in pub.centralOneMaintenance, false);
  assert.equal('changedAt' in pub.centralOneMaintenance, false);

  // Conservados
  assert.equal(pub.features.maintenanceMode, true);
  assert.equal(pub.features.autoSyncCentralOneMaintenance, true);
  assert.equal(pub.features.effectiveMaintenanceMode, true);
  assert.equal(pub.features.maintenanceMessage, 'Mantenimiento');
  assert.equal(pub.storeName, cfg.storeName);
});
