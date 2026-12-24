const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// Estado en memoria y contadores para comprobar caché base 45s vs overlay 15s
// ---------------------------------------------------------------------------
let liveStockEntry = { inStock: true, availableStock: 5, active: true };
let catalogBaseReads = 0;

const sampleGame = {
  id: 'co-topup-free-fire-latam',
  name: 'Free Fire LATAM',
  shortName: 'Free Fire',
  slug: 'co-topup-free-fire-latam',
  provider: 'centralone',
  providerFamily: 'topup',
  active: true,
  sortOrder: 1,
  productCount: 1,
  liveOfferIds: ['offer-evo-1'],
  playerFields: [{ key: 'player_id', label: 'ID', type: 'text', required: true }],
  region: 'LATAM',
  regionCode: 'LATAM',
};

const sampleProduct = {
  id: 'co-topup-free-fire-latam--offer-evo-1',
  gameId: 'co-topup-free-fire-latam',
  name: 'Caja Evolutiva',
  sku: 'CO-EVO-1',
  kind: 'special',
  fulfillment: 'auto',
  provider: 'centralone',
  providerOfferId: 'offer-evo-1',
  calls: [{ packageId: 'offer-evo-1', quantity: 1, provider: 'centralone', targetFields: ['player_id'] }],
  targetFields: ['player_id'],
  costUsd: 1.0,
  priceUsd: 1.5,
  active: true,
  adminDisabled: false,
  providerRemoved: false,
  stock: 5,
  inStock: true,
};

const store = new Map();
const makeDocRef = (docPath) => ({
  id: docPath.split('/').pop(),
  get: async () => ({
    exists: store.has(docPath),
    data: () => store.get(docPath),
  }),
});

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
      config: 'config',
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

const mockConfig = {
  storeName: 'Refill Store',
  tagline: 'Recargas',
  rate: { value: 760, source: 'manual', markupPercent: 0, autoRefresh: false, updatedAt: null, updatedBy: null },
  bank: { code: '0102', name: 'BDV', idNumber: 'V-1', phone: '0412-0000000', holder: 'Refill' },
  transfer: { enabled: false, code: '0102', name: 'BDV', idNumber: 'V-1', holder: 'Refill', accountNumber: '', accountType: 'corriente' },
  binancePay: { enabled: false, payId: '' },
  whatsapp: { adminNumber: '584122686326', supportNumber: '584122686326' },
  checkout: { referenceMinLength: 4, referenceMaxLength: 20, orderExpiryMinutes: 30, amountTolerancePercent: 0.5, maxVerifyAttempts: 5, maxOpenOrdersPerUser: 3, walletEnabled: true },
  features: {
    maintenanceMode: false,
    maintenanceSource: 'manual',
    autoSyncCentralOneMaintenance: true,
    maintenanceMessage: 'Mantenimiento',
    autoDispatchEnabled: true,
    manualProductsEnabled: true,
    couponsEnabled: true,
    referralsEnabled: true,
    creatorsEnabled: true,
  },
  pricing: { defaultMarginPercent: 30, roundToUsd: 0.01, roundToBs: 0.01 },
  tiers: [],
  contact: { email: 'soporte@test.com', instagram: '', telegram: '' },
};

stubModule('../lib/services/settings.js', {
  getConfig: async () => mockConfig,
  toPublicConfig: (c) => c,
  invalidateConfigCache: () => {},
});

stubModule('../lib/services/users.js', {
  assertNotBanned: () => {},
  assertEmailVerified: () => {},
});

const realCentralOne = require('../lib/services/centralOne.js');
stubModule('../lib/services/centralOne.js', {
  ...realCentralOne,
  isCentralOneConfigured: () => true,
  getLiveCatalogStockMap: async () => new Map([['offer-evo-1', { ...liveStockEntry }]]),
});

const realCatalog = require('../lib/services/catalog.js');
stubModule('../lib/services/catalog.js', {
  ...realCatalog,
  listStorefrontHomeGamesByFamily: async (family) => {
    catalogBaseReads += 1;
    return family === 'topup' ? [sampleGame] : [];
  },
  countStorefrontGamesByFamily: async (family) => (family === 'topup' ? 1 : 0),
  listManualInefableGames: async () => [],
  listManualGamesByFamily: async () => [],
  listOutOfStockCentralOneGames: async () => [],
  getGame: async (id) => {
    catalogBaseReads += 1;
    if (id === sampleGame.id) return { ...sampleGame };
    const err = new Error('not found');
    err.status = 404;
    err.code = 'not_found';
    throw err;
  },
  getProduct: async (id) => {
    catalogBaseReads += 1;
    if (id === sampleProduct.id) return { ...sampleProduct };
    const err = new Error('not found');
    err.status = 404;
    err.code = 'not_found';
    throw err;
  },
  listProducts: async ({ gameId }) => {
    catalogBaseReads += 1;
    return gameId === sampleGame.id ? [{ ...sampleProduct }] : [];
  },
});

const { publicRouter } = require('../lib/routes/public.routes.js');
const { errorHandler } = require('../lib/middleware/errorHandler.js');
const { invalidatePublicCatalogCache } = require('../lib/lib/publicCatalogCache.js');
const ordersService = require('../lib/services/orders.js');

async function getJson(server, reqPath) {
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
    headers: { 'x-storefront': 'fazercards' },
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('Caché base de 45s NO tapa la disponibilidad en vivo de 15s en vitrina ni en createOrder', async (t) => {
  invalidatePublicCatalogCache();
  catalogBaseReads = 0;
  liveStockEntry = { inStock: true, stock: 5 };

  const app = express();
  app.use('/', publicRouter);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  // 1. Calienta caché base (45s) con stock disponible
  liveStockEntry = { inStock: true, availableStock: 5, active: true };
  const catalog1 = await getJson(server, '/catalog');
  assert.equal(catalog1.status, 200);
  assert.equal(catalog1.json.data.games.length, 1);

  const game1 = await getJson(server, `/games/${sampleGame.id}`);
  assert.equal(game1.status, 200);
  assert.equal(game1.json.data.products.length, 1);
  assert.equal(game1.json.data.products[0].stock, 5);

  const prod1 = await getJson(server, `/products/${sampleProduct.id}`);
  assert.equal(prod1.status, 200);
  assert.equal(prod1.json.data.product.stock, 5);

  const readsAfterWarmup = catalogBaseReads;

  // 2. Dentro de los 45s (sin invalidar caché base), el mapa en vivo (15s) marca el ítem agotado
  liveStockEntry = { inStock: false, availableStock: 0, active: true };

  // Vitrina /catalog debe ocultar el juego al instante y SIN releer Firestore
  const catalog2 = await getJson(server, '/catalog');
  assert.equal(catalog2.status, 200);
  assert.equal(catalog2.json.data.games.length, 0);
  assert.equal(catalogBaseReads, readsAfterWarmup);

  // /games/:id debe responder 404 (sin paquetes disponibles) SIN releer Firestore
  const game2 = await getJson(server, `/games/${sampleGame.id}`);
  assert.equal(game2.status, 404);
  assert.equal(catalogBaseReads, readsAfterWarmup);

  // /products/:id debe rechazar con 409 (agotado) SIN releer Firestore
  const prod2 = await getJson(server, `/products/${sampleProduct.id}`);
  assert.equal(prod2.status, 409);
  assert.equal(catalogBaseReads, readsAfterWarmup);

  // 3. createOrder consulta el mapa en vivo de 15s y bloquea la compra al instante
  await assert.rejects(
    () =>
      ordersService.createOrder(
        { uid: 'u-1', email: 'c@test.com', isStaff: false, isAdmin: false },
        { uid: 'u-1', banned: false, walletBalanceUsd: 10, tier: 'hierro' },
        {
          gameId: sampleGame.id,
          productId: sampleProduct.id,
          playerFields: { player_id: '123456' },
          quantity: 1,
          clientPlatform: 'web',
          ip: null,
          userAgent: null,
        }
      ),
    (err) => err && err.status === 409 && err.code === 'failed_precondition'
  );
});
