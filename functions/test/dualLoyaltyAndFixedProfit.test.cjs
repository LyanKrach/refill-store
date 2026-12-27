const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

const store = new Map();
let autoId = 0;

function deepClone(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof Timestamp) return val;
  if (Array.isArray(val)) return val.map(deepClone);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) out[k] = deepClone(v);
  }
  return out;
}

function deepMerge(target, patch) {
  const base = target ? deepClone(target) : {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      !(v instanceof Timestamp) &&
      base[k] &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k]) &&
      !(base[k] instanceof Timestamp)
    ) {
      base[k] = deepMerge(base[k], v);
    } else {
      base[k] = deepClone(v);
    }
  }
  return base;
}

function makeSnap(docPath) {
  const data = store.get(docPath);
  const parts = docPath.split('/');
  return {
    id: parts[parts.length - 1],
    exists: data !== undefined,
    data: () => (data !== undefined ? deepClone(data) : undefined),
    ref: makeDocRef(docPath),
  };
}

function makeDocRef(docPath) {
  return {
    path: docPath,
    id: docPath.split('/').pop(),
    get: async () => makeSnap(docPath),
    set: async (data, opts) => {
      store.set(docPath, opts && opts.merge ? deepMerge(store.get(docPath), data) : deepMerge({}, data));
    },
    update: async (data) => {
      if (!store.has(docPath)) throw new Error(`Document not found: ${docPath}`);
      store.set(docPath, deepMerge(store.get(docPath), data));
    },
    delete: async () => {
      store.delete(docPath);
    },
    collection: (sub) => makeCollectionRef(`${docPath}/${sub}`),
  };
}

function makeCollectionRef(colPath, filters = []) {
  const query = {
    path: colPath,
    firestore: fakeDb,
    where: (field, op, value) => makeCollectionRef(colPath, [...filters, { field, op, value }]),
    orderBy: () => query,
    limit: () => query,
    count: () => ({
      get: async () => {
        const snap = await query.get();
        return { data: () => ({ count: snap.size }) };
      },
    }),
    doc: (id) => {
      const nextId = id || `auto_${++autoId}`;
      return makeDocRef(`${colPath}/${nextId}`);
    },
    add: async (data) => {
      const ref = query.doc();
      await ref.set(data);
      return ref;
    },
    get: async () => {
      const prefix = `${colPath}/`;
      const docs = [];
      for (const [key, val] of store.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.includes('/')) continue;
        let ok = true;
        for (const f of filters) {
          const actual = val[f.field];
          if (f.op === '==' && actual !== f.value) ok = false;
          if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(actual))) ok = false;
        }
        if (ok) docs.push(makeSnap(key));
      }
      return { docs, size: docs.length, empty: docs.length === 0 };
    },
  };
  return query;
}

const fakeDb = {
  collection: (name) => makeCollectionRef(name),
  batch: () => {
    const ops = [];
    const batch = {
      set: (ref, data, opts) => {
        ops.push(() => ref.set(data, opts));
        return batch;
      },
      update: (ref, data) => {
        ops.push(() => ref.update(data));
        return batch;
      },
      delete: (ref) => {
        ops.push(() => ref.delete());
        return batch;
      },
      commit: async () => {
        for (const op of ops) await op();
      },
    };
    return batch;
  },
  runTransaction: async (fn) => {
    const tx = {
      get: async (ref) => ref.get(),
      set: (ref, data, opts) => {
        store.set(ref.path, opts && opts.merge ? deepMerge(store.get(ref.path), data) : deepMerge({}, data));
        return tx;
      },
      update: (ref, data) => {
        store.set(ref.path, deepMerge(store.get(ref.path), data));
        return tx;
      },
      delete: (ref) => {
        store.delete(ref.path);
        return tx;
      },
    };
    return fn(tx);
  },
};

const lib = (rel) => path.join(__dirname, '..', 'lib', rel);
const firebaseModule = require(lib('config/firebase.js'));

firebaseModule.db = fakeDb;
firebaseModule.orders = () => fakeDb.collection('orders');
firebaseModule.games = () => fakeDb.collection('games');
firebaseModule.products = () => fakeDb.collection('products');
firebaseModule.users = () => fakeDb.collection('users');
firebaseModule.coupons = () => fakeDb.collection('coupons');
firebaseModule.couponRedemptions = () => fakeDb.collection('couponRedemptions');
firebaseModule.paymentRefs = () => fakeDb.collection('paymentRefs');
firebaseModule.playerIdCache = () => fakeDb.collection('playerIdCache');
firebaseModule.providerOrders = () => fakeDb.collection('providerOrders');
firebaseModule.auditLogs = () => fakeDb.collection('auditLogs');
firebaseModule.alerts = () => fakeDb.collection('alerts');
firebaseModule.dailyStats = () => fakeDb.collection('stats/daily/days');
firebaseModule.configDoc = () => fakeDb.collection('config').doc('app');
firebaseModule.userCarts = () => fakeDb.collection('userCarts');
firebaseModule.now = () => Timestamp.now();
firebaseModule.minutesFromNow = (m) => Timestamp.fromMillis(Date.now() + m * 60_000);

const tiersLib = require(lib('lib/tiers.js'));
const moneyLib = require(lib('lib/money.js'));
const settings = require(lib('services/settings.js'));
const catalog = require(lib('services/catalog.js'));
const centralOne = require(lib('services/centralOne.js'));
const centralOneSync = require(lib('services/centralOneCatalogSync.js'));
const stats = require(lib('services/stats.js'));
const usersService = require(lib('services/users.js'));
const ordersService = require(lib('services/orders.js'));

const defaultConfig = {
  rate: { value: 1000, updatedAt: Timestamp.now() },
  pricing: { defaultMarginPercent: 30, roundToUsd: 0.01, roundToBs: 0.01 },
  checkout: {
    orderExpiryMinutes: 30,
    maxOpenOrdersPerUser: 10,
    walletEnabled: true,
    referenceMinLength: 4,
    referenceMaxLength: 20,
  },
  features: {
    couponsEnabled: true,
    creatorsEnabled: false,
    manualProductsEnabled: true,
    autoDispatchEnabled: true,
    maintenanceMode: false,
  },
  bank: { code: '0102', name: 'BDV', idNumber: 'V-12345678', holder: 'Refill', phone: '04141234567' },
  transfer: { enabled: false, code: '', name: '', idNumber: '', accountNumber: '', accountType: 'corriente' },
  binancePay: { enabled: false, payId: '' },
  whatsapp: { supportNumber: '584141234567', adminNumber: '584141234567' },
  // Legacy stored tiers sin `otherProductsDiscountPercent` para probar fallback automático
  tiers: [
    { tier: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0, profile: 'Cliente inicial' },
    { tier: 'bronce', label: 'Bronce', minSpentUsd: 51, discountPercent: 0.5, profile: 'Primer descuento desbloqueado' },
    { tier: 'plata', label: 'Plata', minSpentUsd: 101, discountPercent: 1, profile: 'Cliente recurrente' },
    { tier: 'oro', label: 'Oro', minSpentUsd: 201, discountPercent: 1.5, profile: 'Comprador frecuente' },
    { tier: 'platino', label: 'Platino', minSpentUsd: 331, discountPercent: 2, profile: 'Usuario VIP' },
    { tier: 'esmeralda', label: 'Esmeralda', minSpentUsd: 500, discountPercent: 3, profile: 'Usuario élite' },
    { tier: 'rubi', label: 'Rubí', minSpentUsd: 701, discountPercent: 4, profile: 'Pequeño revendedor / Pro' },
    { tier: 'diamante', label: 'Diamante', minSpentUsd: 1000, discountPercent: 5, profile: 'Revendedor mayorista / Partner' },
  ],
};

settings.getConfig = async () => defaultConfig;
centralOne.productUsesCentralOne = () => false;
centralOne.getLiveCatalogStockMap = async () => null;
stats.trackEvent = async () => undefined;
usersService.registerCreatedOrder = async () => undefined;

function seedBaseCatalog() {
  store.clear();
  store.set('games/free-fire', {
    id: 'free-fire',
    name: 'Free Fire',
    shortName: 'FF',
    apiGameId: -1,
    apiGameType: 'freefire_id',
    provider: 'centralone',
    providerFamily: 'topup',
    requiresPlayerData: true,
    playerFields: [{ key: 'player_id', label: 'ID', type: 'text', pattern: '^\\d{5,15}$', required: true }],
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('games/steam-us', {
    id: 'steam-us',
    name: 'Steam Wallet (US)',
    shortName: 'Steam US',
    apiGameId: 'steam-us',
    apiGameType: 'gift_card',
    provider: 'centralone',
    providerFamily: 'gift_card',
    requiresPlayerData: false,
    playerFields: [],
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('games/netflix', {
    id: 'netflix',
    name: 'Netflix',
    shortName: 'Netflix',
    apiGameId: 'netflix',
    apiGameType: 'streaming',
    provider: 'manual',
    providerFamily: 'streaming',
    requiresPlayerData: false,
    playerFields: [],
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('games/honor-of-kings', {
    id: 'honor-of-kings',
    name: 'Honor of Kings',
    shortName: 'HoK',
    apiGameId: 'hok',
    apiGameType: 'dynamic',
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  store.set('products/ff-1000', {
    id: 'ff-1000',
    gameId: 'free-fire',
    sku: 'FF-1000',
    name: '1000 Diamantes',
    description: '',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 1000,
    bonus: 0,
    costUsd: 8.0,
    priceUsd: 10.0,
    compareAtUsd: null,
    calls: [{ packageId: 'ff-offer-1000', quantity: 1, provider: 'centralone' }],
    imageUrl: '',
    badge: null,
    active: true,
    featured: false,
    sortOrder: 1,
    stock: null,
    deliveryEtaMinutes: 2,
    provider: 'centralone',
    providerSyncedAt: Timestamp.now(),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  store.set('products/steam-us-50', {
    id: 'steam-us-50',
    gameId: 'steam-us',
    sku: 'STEAM-US-50',
    name: '50 USD',
    description: '',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 50,
    bonus: 0,
    costUsd: 51.5908,
    priceUsd: 56.59,
    pricingMode: 'fixed_profit_usd',
    fixedProfitUsd: 5.0,
    compareAtUsd: null,
    calls: [{ packageId: 'steam-offer-50', quantity: 1, provider: 'centralone', targetFields: [] }],
    imageUrl: '',
    badge: null,
    active: true,
    featured: false,
    sortOrder: 5,
    stock: null,
    deliveryEtaMinutes: 2,
    provider: 'centralone',
    providerSyncedAt: Timestamp.now(),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  store.set('products/netflix-1m', {
    id: 'netflix-1m',
    gameId: 'netflix',
    sku: 'NF-1M',
    name: 'Netflix 1 Mes',
    description: '',
    fulfillment: 'manual',
    manualFlow: 'notify',
    kind: 'package',
    amount: 1,
    bonus: 0,
    costUsd: 3.0,
    priceUsd: 10.0,
    compareAtUsd: null,
    calls: [],
    imageUrl: '',
    badge: null,
    active: true,
    featured: false,
    sortOrder: 1,
    stock: null,
    deliveryEtaMinutes: 15,
    provider: 'manual',
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  catalog.invalidateCatalogCache();
}

test('1) Todos los niveles Hierro..Diamante aplican 0..5% en juegos y 0..2.1% en otros (con fallback)', () => {
  const expected = [
    ['hierro', 0, 0],
    ['bronce', 0.5, 0.3],
    ['plata', 1, 0.6],
    ['oro', 1.5, 0.9],
    ['platino', 2, 1.2],
    ['esmeralda', 3, 1.5],
    ['rubi', 4, 1.8],
    ['diamante', 5, 2.1],
  ];

  const normalized = tiersLib.normalizeLadder(defaultConfig.tiers);
  for (const [tier, directPct, otherPct] of expected) {
    assert.equal(tiersLib.tierDiscountPercent(tier, normalized, 'direct_game'), directPct, `${tier} direct`);
    assert.equal(tiersLib.tierDiscountPercent(tier, normalized, 'other'), otherPct, `${tier} other`);
    assert.equal(tiersLib.tierDiscountPercent(tier, tiersLib.DEFAULT_TIERS, 'direct_game'), directPct, `${tier} default direct`);
    assert.equal(tiersLib.tierDiscountPercent(tier, tiersLib.DEFAULT_TIERS, 'other'), otherPct, `${tier} default other`);
  }
});

test('2) isDirectRechargeGame clasifica correctamente y respeta overrides explícitos', () => {
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'topup', requiresPlayerData: true }, { fulfillment: 'auto' }),
    true
  );
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'gift_card', requiresPlayerData: false }, { fulfillment: 'auto' }),
    false
  );
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'streaming', requiresPlayerData: false }, { fulfillment: 'manual' }),
    false
  );
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'ia', requiresPlayerData: true }, { fulfillment: 'manual' }),
    false
  );
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'topup', requiresPlayerData: true }, { fulfillment: 'instant_inventory' }),
    false
  );
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'topup', requiresPlayerData: true }, { fulfillment: 'manual', requiresDeliveryEmail: true }),
    false
  );
  // Juego legacy sin providerFamily (ej. honor-of-kings)
  assert.equal(tiersLib.isDirectRechargeGame({ requiresPlayerData: undefined }, { fulfillment: 'auto' }), true);
  // Override en juego y override prioritario en producto
  assert.equal(
    tiersLib.isDirectRechargeGame({ providerFamily: 'gift_card', loyaltyDiscountGroup: 'direct_game' }, { fulfillment: 'auto' }),
    true
  );
  assert.equal(
    tiersLib.isDirectRechargeGame(
      { providerFamily: 'topup', loyaltyDiscountGroup: 'direct_game' },
      { fulfillment: 'auto', loyaltyDiscountGroup: 'other' }
    ),
    false
  );
});

test('3) Carrito mixto Diamante (Free Fire + Steam Wallet 50 USD): -5% y -2.1% exacto al centavo', async () => {
  seedBaseCatalog();
  const user = { uid: 'u-diamante', email: 'vip@gmail.com', displayName: 'VIP', photoURL: null, role: 'user', isAdmin: false, isStaff: false };
  const profile = {
    uid: 'u-diamante',
    email: 'vip@gmail.com',
    displayName: 'VIP',
    photoURL: null,
    tier: 'diamante',
    walletBalanceUsd: 0,
    stats: { totalSpentUsd: 1500, ordersCount: 20, completedOrders: 20 },
  };

  const order = await ordersService.createCartOrder(user, profile, {
    items: [
      { gameId: 'free-fire', productId: 'ff-1000', quantity: 1, playerId: '123456789' },
      { gameId: 'steam-us', productId: 'steam-us-50', quantity: 1 },
    ],
    paymentMethod: 'pagomovil_bdv',
    clientPlatform: 'web',
    ip: '127.0.0.1',
    userAgent: 'node-test',
  });

  const ff = order.items.find((i) => i.productId === 'ff-1000');
  const steam = order.items.find((i) => i.productId === 'steam-us-50');
  assert.equal(ff.loyaltyDiscountGroup, 'direct_game');
  assert.equal(ff.loyaltyDiscountPercent, 5);
  assert.equal(ff.discountUsd, 0.5);
  assert.equal(ff.totalUsd, 9.5);

  assert.equal(steam.loyaltyDiscountGroup, 'other');
  assert.equal(steam.loyaltyDiscountPercent, 2.1);
  assert.equal(steam.discountUsd, 1.19);
  assert.equal(steam.totalUsd, 55.4);

  assert.equal(order.pricing.subtotalUsd, 66.59);
  assert.equal(order.pricing.discountUsd, 1.69);
  assert.equal(order.pricing.totalUsd, 64.9);
  assert.equal(order.pricing.tierDiscountUsd, 1.69);
  assert.equal(order.pricing.tierDirectPercent, 5);
  assert.equal(order.pricing.tierOtherPercent, 2.1);

  const sumItemDiscounts = Number(order.items.reduce((s, i) => s + i.discountUsd, 0).toFixed(2));
  const sumItemProfits = Number(order.items.reduce((s, i) => s + i.profitUsd, 0).toFixed(2));
  assert.equal(sumItemDiscounts, order.pricing.discountUsd);
  assert.equal(sumItemProfits, order.pricing.profitUsd);
});

test('4) Orden single-item Diamante: Gift Card/Streaming reciben -2.1% y Free Fire -5%', async () => {
  seedBaseCatalog();
  const user = { uid: 'u-diamante-2', email: 'vip2@gmail.com', displayName: 'VIP2', photoURL: null, role: 'user', isAdmin: false, isStaff: false };
  const profile = {
    uid: 'u-diamante-2',
    email: 'vip2@gmail.com',
    displayName: 'VIP2',
    photoURL: null,
    tier: 'diamante',
    walletBalanceUsd: 0,
    stats: { totalSpentUsd: 1500, ordersCount: 20, completedOrders: 20 },
  };

  const nfOrder = await ordersService.createOrder(user, profile, {
    gameId: 'netflix',
    productId: 'netflix-1m',
    quantity: 1,
    clientPlatform: 'web',
    ip: '127.0.0.1',
    userAgent: 'node-test',
  });
  assert.equal(nfOrder.pricing.discountUsd, 0.21);
  assert.equal(nfOrder.pricing.totalUsd, 9.79);
  assert.equal(nfOrder.pricing.tierDiscountUsd, 0.21);

  const ffOrder = await ordersService.createOrder(user, profile, {
    gameId: 'free-fire',
    productId: 'ff-1000',
    quantity: 1,
    playerId: '123456789',
    playerFields: { player_id: '123456789' },
    clientPlatform: 'web',
    ip: '127.0.0.1',
    userAgent: 'node-test',
  });
  assert.equal(ffOrder.pricing.discountUsd, 0.5);
  assert.equal(ffOrder.pricing.totalUsd, 9.5);
  assert.equal(ffOrder.pricing.tierDiscountUsd, 0.5);
});

test('5) pricingMode fixed_profit_usd: sync y reprice respetan costUsd + fixedProfitUsd y no vuelven al 30%', async () => {
  seedBaseCatalog();
  // Simular sync con markup 30% sobre Steam Wallet US 5 USD, 30 USD y Global 30 USD
  const cases = [
    { cost: 5.2522, fixed: 1.0, expected: 6.25 },
    { cost: 10.302, fixed: 1.5, expected: 11.8 },
    { cost: 20.5939, fixed: 2.5, expected: 23.09 },
    { cost: 30.906, fixed: 3.5, expected: 34.41 },
    { cost: 31.3504, fixed: 3.5, expected: 34.85 },
    { cost: 51.5908, fixed: 5.0, expected: 56.59 },
  ];

  for (const c of cases) {
    const syncRes = centralOneSync.resolveCentralOnePrice({
      costUsd: c.cost,
      marginPercent: 30,
      roundToUsd: 0.01,
      profitFloorUsd: 0,
      priceLocked: false,
      pricingMode: 'fixed_profit_usd',
      fixedProfitUsd: c.fixed,
    });
    assert.equal(syncRes.priceUsd, c.expected);
    assert.equal(syncRes.floorOverride, false);
    assert.equal(
      moneyLib.resolveProductPriceUsd({
        costUsd: c.cost,
        marginPercent: 30,
        roundToUsd: 0.01,
        pricingMode: 'fixed_profit_usd',
        fixedProfitUsd: c.fixed,
      }),
      c.expected
    );
  }

  // Si el proveedor sube el costo de Steam 50 USD a $53.00, el precio sube exactamente a $58.00 (no $68.90)
  const costIncrease = centralOneSync.resolveCentralOnePrice({
    costUsd: 53.0,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: 0,
    priceLocked: false,
    pricingMode: 'fixed_profit_usd',
    fixedProfitUsd: 5.0,
  });
  assert.equal(costIncrease.priceUsd, 58.0);

  // repriceProducts masivo con 30% respeta fixed_profit_usd en steam-us-50 y sí cambia ff-1000
  store.set('products/steam-us-50', {
    ...store.get('products/steam-us-50'),
    priceUsd: 67.07,
  });
  const repriced = await catalog.repriceProducts({
    marginPercent: 30,
    roundToUsd: 0.01,
    onlyIds: ['steam-us-50', 'ff-1000'],
  });
  assert.equal(repriced.updated, 2);
  assert.equal(store.get('products/steam-us-50').priceUsd, 56.59);
  assert.equal(store.get('products/ff-1000').priceUsd, 10.4);
});
