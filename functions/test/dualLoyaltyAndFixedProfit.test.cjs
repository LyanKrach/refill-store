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

test('6) resolveNonDirectProfitUsd calcula los 3 tramos (<$5, $5-$49.99, >=$50) con exactitud', () => {
  const rule = moneyLib.DEFAULT_NON_DIRECT_PRICING;
  const expected = [
    [1, 0.25],
    [3, 0.25],
    [4.99, 0.25],
    [5, 1.0],
    [5.2522, 1.0],
    [10, 1.5],
    [10.302, 1.5],
    [15, 2.0],
    [20, 2.5],
    [20.5939, 2.5],
    [25, 3.0],
    [30, 3.5],
    [30.906, 3.5],
    [31.3504, 3.5],
    [40, 4.5],
    [44.99, 4.5],
    [49.99, 5.0],
    [50, 5.0],
    [51.5908, 5.0],
    [75, 7.5],
    [100, 10.0],
  ];
  for (const [cost, profit] of expected) {
    assert.equal(
      moneyLib.resolveNonDirectProfitUsd(cost, rule),
      profit,
      `costUsd=${cost} debería dar +${profit}`
    );
  }
});

test('7) centralOneCatalogSync aplica regla global a no-directos y deja intactos juegos directos y overrides bloqueados', () => {
  const rule = moneyLib.DEFAULT_NON_DIRECT_PRICING;

  // Gift Cards no-directos: PlayStation ($2.9761), Apple ($10.00), Razer Gold ($24.2274), Roblox GC ($20.00), Steam ($5.2522 / $51.5908)
  const nonDirectCases = [
    { label: 'PlayStation 3', cost: 2.9761, expected: 3.23 },
    { label: 'Apple 10', cost: 10.0, expected: 11.5 },
    { label: 'Razer Gold 25', cost: 24.2274, expected: 26.73 },
    { label: 'Roblox GC 20', cost: 20.0, expected: 22.5 },
    { label: 'Steam US 5', cost: 5.2522, expected: 6.25 },
    { label: 'Steam US 50', cost: 51.5908, expected: 56.59 },
  ];
  for (const c of nonDirectCases) {
    const res = centralOneSync.resolveCentralOnePrice({
      costUsd: c.cost,
      marginPercent: 30,
      roundToUsd: 0.01,
      profitFloorUsd: 0,
      priceLocked: false,
      isDirectGame: false,
      nonDirectPricing: rule,
    });
    assert.equal(res.priceUsd, c.expected, c.label);
    assert.equal(res.pricingModeUsed, 'non_direct_tiered_profit', c.label);
  }

  // Override manual bloqueado (fixed_profit_usd + priceLocked: true) gana prioridad
  const locked = centralOneSync.resolveCentralOnePrice({
    costUsd: 20,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: 0,
    pricingMode: 'fixed_profit_usd',
    fixedProfitUsd: 4.0,
    priceLocked: true,
    isDirectGame: false,
    nonDirectPricing: rule,
  });
  assert.equal(locked.priceUsd, 24.0);
  assert.equal(locked.pricingModeUsed, 'fixed_profit_usd');

  // Juego de recarga directa (Free Fire / Blood Strike): conserva markup 30% intacto
  const direct = centralOneSync.resolveCentralOnePrice({
    costUsd: 10.0,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: 0,
    priceLocked: false,
    isDirectGame: true,
    nonDirectPricing: rule,
  });
  assert.equal(direct.priceUsd, 13.0);
});

test('8) Endpoints admin non-direct-pricing validan, guardan y ejecutan reprice sin tocar juegos directos', async () => {
  seedBaseCatalog();
  // Quitar override fijo en steam-us-50 para que pase a la regla global
  store.set('products/steam-us-50', {
    ...store.get('products/steam-us-50'),
    pricingMode: 'fixed_profit_usd',
    fixedProfitUsd: 5.0,
    priceLocked: false,
    priceUsd: 67.07,
  });
  // Agregar Gift Card con override manual bloqueado para validar skippedLocked
  store.set('products/steam-us-100-locked', {
    id: 'steam-us-100-locked',
    gameId: 'steam-us',
    sku: 'STEAM-US-100',
    name: '100 USD Locked',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'package',
    amount: 100,
    bonus: 0,
    costUsd: 100.0,
    priceUsd: 110.0,
    pricingMode: 'fixed_profit_usd',
    fixedProfitUsd: 10.0,
    priceLocked: true,
    active: true,
    calls: [{ packageId: 'steam-offer-100', quantity: 1, provider: 'centralone', targetFields: [] }],
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  // Agregar producto con override manual bloqueado en Netflix
  store.set('products/netflix-vip-locked', {
    id: 'netflix-vip-locked',
    gameId: 'netflix',
    sku: 'NF-VIP',
    name: 'Netflix VIP Locked',
    fulfillment: 'manual',
    manualFlow: 'notify',
    kind: 'package',
    amount: 1,
    bonus: 0,
    costUsd: 8.0,
    priceUsd: 15.0,
    pricingMode: 'fixed_profit_usd',
    fixedProfitUsd: 7.0,
    priceLocked: true,
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  // Guardar config inicial en fakeDb para updateConfig
  store.set('config/app', defaultConfig);

  const origAuth = firebaseModule.auth;
  firebaseModule.auth = {
    ...(origAuth || {}),
    verifyIdToken: async () => ({
      uid: 'admin-1',
      email: 'admin@gmail.com',
      role: 'admin',
      admin: true,
    }),
  };
  firebaseModule.rateLimits = () => fakeDb.collection('rateLimits');
  const origUpdateConfig = settings.updateConfig;
  let savedRule = null;
  settings.updateConfig = async (patch) => {
    if (patch.nonDirectPricing) {
      savedRule = patch.nonDirectPricing;
      defaultConfig.nonDirectPricing = patch.nonDirectPricing;
    }
    return defaultConfig;
  };

  const { createApp } = require(lib('app.js'));
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;
  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer fake-admin-token',
    'user-agent': 'node-test-admin',
  };

  try {
    // PUT inválido (highThreshold < underThreshold) -> 400
    const badRes = await fetch(`${baseUrl}/admin/non-direct-pricing`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        enabled: true,
        underThresholdUsd: 20,
        underThresholdProfitUsd: 0.25,
        stepUsd: 5,
        midBaseProfitUsd: 0.5,
        midProfitPerStepUsd: 0.5,
        highThresholdUsd: 10,
        highProfitPerStepUsd: 0.5,
      }),
    });
    assert.equal(badRes.status, 400);

    // PUT válido -> 200
    const putRes = await fetch(`${baseUrl}/admin/non-direct-pricing`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(moneyLib.DEFAULT_NON_DIRECT_PRICING),
    });
    assert.equal(putRes.status, 200);
    assert.ok(savedRule && savedRule.enabled === true);

    // GET /admin/tiers incluye nonDirectPricing
    const tiersRes = await fetch(`${baseUrl}/admin/tiers`, { headers });
    assert.equal(tiersRes.status, 200);
    const tiersJson = await tiersRes.json();
    assert.equal(tiersJson.data.nonDirectPricing.underThresholdProfitUsd, 0.25);

    // POST /admin/non-direct-pricing/reprice (real)
    const repriceRes = await fetch(`${baseUrl}/admin/non-direct-pricing/reprice`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(repriceRes.status, 200);
    const repriceJson = await repriceRes.json();
    assert.equal(repriceJson.data.skippedLocked, 1);

    // Steam US 50 migró a non_direct_tiered_profit con exacto $56.59 y priceBs=56590
    const steam = store.get('products/steam-us-50');
    assert.equal(steam.pricingMode, 'non_direct_tiered_profit');
    assert.equal(steam.priceUsd, 56.59);
    assert.equal(steam.priceBs, 56590);
    assert.equal(store.get('games/steam-us').minPriceUsd, 56.59);

    // Gift Card con override bloqueado se mantiene intacta
    const steamLocked = store.get('products/steam-us-100-locked');
    assert.equal(steamLocked.priceUsd, 110.0);
    assert.equal(steamLocked.pricingMode, 'fixed_profit_usd');

    // Netflix (Streaming) queda excluido de non_direct_tiered_profit y no se pisa
    const nf = store.get('products/netflix-1m');
    assert.equal(nf.priceUsd, 10.0);
    assert.equal(nf.pricingMode, undefined);

    // Netflix VIP locked ($8 cost, fixed $7) se mantuvo en $15.00
    const nfLocked = store.get('products/netflix-vip-locked');
    assert.equal(nfLocked.priceUsd, 15.0);
    assert.equal(nfLocked.pricingMode, 'fixed_profit_usd');

    // Free Fire (juego directo) NO se tocó
    assert.equal(store.get('products/ff-1000').priceUsd, 10.0);
    assert.equal(store.get('products/ff-1000').pricingMode, undefined);
  } finally {
    server.close();
    firebaseModule.auth = origAuth;
    settings.updateConfig = origUpdateConfig;
  }
});

test('9) Streaming e IA se editan/crean sin sobrescritura, reprice los omite y Gift Cards pasan a fixed_profit_usd solo con priceUsd explícito', async () => {
  seedBaseCatalog();
  defaultConfig.nonDirectPricing = { ...moneyLib.DEFAULT_NON_DIRECT_PRICING };
  store.set('config/app', defaultConfig);

  store.set('games/streaming-netflix', {
    id: 'streaming-netflix',
    name: 'Netflix',
    shortName: 'Netflix',
    apiGameId: 'streaming-netflix',
    apiGameType: 'streaming',
    provider: 'manual',
    providerFamily: 'streaming',
    requiresPlayerData: false,
    playerFields: [],
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('games/ia-muse', {
    id: 'ia-muse',
    name: 'Muse',
    shortName: 'Muse',
    apiGameId: 'ia-muse',
    apiGameType: 'ia',
    provider: 'manual',
    providerFamily: 'ia',
    requiresPlayerData: true,
    playerFields: [],
    active: true,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('products/streaming-netflix-pantalla', {
    id: 'streaming-netflix-pantalla',
    gameId: 'streaming-netflix',
    sku: 'STR-NFLX-1P',
    name: 'Netflix Pantalla Individual',
    description: '',
    fulfillment: 'manual',
    manualFlow: 'notify',
    kind: 'special',
    amount: 1,
    bonus: 0,
    costUsd: 2.5,
    priceUsd: 2.75,
    pricingMode: 'non_direct_tiered_profit',
    fixedProfitUsd: null,
    priceLocked: true,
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
  store.set('products/streaming-disney-legacy', {
    id: 'streaming-disney-legacy',
    gameId: 'streaming-netflix',
    sku: 'STR-DSNY-1P',
    name: 'Disney+ Legado Tramo',
    description: '',
    fulfillment: 'manual',
    manualFlow: 'notify',
    kind: 'special',
    amount: 1,
    bonus: 0,
    costUsd: 1.8,
    priceUsd: 2.05,
    pricingMode: 'non_direct_tiered_profit',
    fixedProfitUsd: null,
    priceLocked: true,
    compareAtUsd: null,
    calls: [],
    imageUrl: '',
    badge: null,
    active: true,
    featured: false,
    sortOrder: 2,
    stock: null,
    deliveryEtaMinutes: 15,
    provider: 'manual',
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  store.set('products/ia-cuenta-muse', {
    id: 'ia-cuenta-muse',
    gameId: 'ia-muse',
    sku: 'IA-MUSE-EMAIL',
    name: 'Cuenta Muse (A tu correo)',
    description: '',
    fulfillment: 'manual',
    manualFlow: 'notify',
    kind: 'special',
    amount: 1,
    bonus: 0,
    costUsd: 0,
    priceUsd: 3.0,
    pricingMode: null,
    fixedProfitUsd: null,
    priceLocked: true,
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
  store.set('products/steam-us-10', {
    id: 'steam-us-10',
    gameId: 'steam-us',
    sku: 'STEAM-US-10',
    name: '10 USD',
    description: '',
    fulfillment: 'auto',
    manualFlow: 'notify',
    kind: 'special',
    amount: 10,
    bonus: 0,
    costUsd: 10.0,
    priceUsd: 11.5,
    pricingMode: 'non_direct_tiered_profit',
    fixedProfitUsd: null,
    priceLocked: false,
    compareAtUsd: null,
    calls: [{ packageId: 'steam-offer-10', quantity: 1, provider: 'centralone', targetFields: [] }],
    imageUrl: '',
    badge: null,
    active: true,
    featured: false,
    sortOrder: 2,
    stock: null,
    deliveryEtaMinutes: 2,
    provider: 'centralone',
    providerSyncedAt: Timestamp.now(),
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  // isDirectRechargeGame NO cambia (descuentos de fidelidad intactos), pero appliesNonDirectTieredPricing excluye Streaming e IA
  assert.equal(tiersLib.isDirectRechargeGame({ providerFamily: 'streaming', requiresPlayerData: false }), false);
  assert.equal(tiersLib.isDirectRechargeGame({ providerFamily: 'ia', requiresPlayerData: true }), false);
  assert.equal(tiersLib.appliesNonDirectTieredPricing({ id: 'streaming-netflix', providerFamily: 'streaming' }), false);
  assert.equal(tiersLib.appliesNonDirectTieredPricing({ id: 'ia-muse', providerFamily: 'ia' }), false);
  assert.equal(tiersLib.appliesNonDirectTieredPricing({ id: 'steam-us', providerFamily: 'gift_card' }), true);

  const origAuth = firebaseModule.auth;
  firebaseModule.auth = {
    ...(origAuth || {}),
    verifyIdToken: async () => ({
      uid: 'admin-1',
      email: 'admin@gmail.com',
      role: 'admin',
      admin: true,
    }),
  };
  firebaseModule.rateLimits = () => fakeDb.collection('rateLimits');

  const { createApp } = require(lib('app.js'));
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;
  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer fake-admin-token',
    'user-agent': 'node-test-admin',
  };

  try {
    // 1) PATCH Streaming STR-NFLX-1P: $2.50 costo, $3.50 venta -> guarda $3.50 (NO $2.75)
    const nfRes = await fetch(`${baseUrl}/admin/products/streaming-netflix-pantalla`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ costUsd: 2.5, priceUsd: 3.5, active: true }),
    });
    assert.equal(nfRes.status, 200);
    const nfSaved = store.get('products/streaming-netflix-pantalla');
    assert.equal(nfSaved.priceUsd, 3.5);
    assert.equal(nfSaved.pricingMode, 'fixed_profit_usd');
    assert.equal(nfSaved.fixedProfitUsd, 1.0);
    assert.equal(nfSaved.priceLocked, true);

    // 2) PATCH IA con costo > 0 -> respeta priceUsd elegido
    const iaRes = await fetch(`${baseUrl}/admin/products/ia-cuenta-muse`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ costUsd: 1.5, priceUsd: 3.0, active: true }),
    });
    assert.equal(iaRes.status, 200);
    const iaSaved = store.get('products/ia-cuenta-muse');
    assert.equal(iaSaved.priceUsd, 3.0);
    assert.equal(iaSaved.pricingMode, 'fixed_profit_usd');
    assert.equal(iaSaved.fixedProfitUsd, 1.5);
    assert.equal(iaSaved.priceLocked, true);

    // 3) POST Streaming -> guarda priceUsd exacto, fixed_profit_usd y priceLocked: true
    const postRes = await fetch(`${baseUrl}/admin/products`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        gameId: 'streaming-netflix',
        sku: 'STR-NFLX-TEST',
        name: 'Netflix Test Manual',
        fulfillment: 'manual',
        kind: 'special',
        amount: 1,
        bonus: 0,
        costUsd: 1.8,
        priceUsd: 2.8,
      }),
    });
    assert.equal(postRes.status, 201);
    const postSaved = store.get('products/str-nflx-test');
    assert.equal(postSaved.priceUsd, 2.8);
    assert.equal(postSaved.pricingMode, 'fixed_profit_usd');
    assert.equal(postSaved.fixedProfitUsd, 1.0);
    assert.equal(postSaved.priceLocked, true);

    // 4) POST /admin/products/reprice (dryRun y real) NO pisa Streaming ni IA
    const dryRes = await fetch(`${baseUrl}/admin/products/reprice`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        marginPercent: 50,
        productIds: ['streaming-netflix-pantalla', 'streaming-disney-legacy', 'ia-cuenta-muse'],
        dryRun: true,
      }),
    });
    assert.equal(dryRes.status, 200);
    const dryJson = await dryRes.json();
    for (const c of dryJson.data.changes) {
      assert.equal(c.to, c.from, `dryRun no debe alterar ${c.id}`);
    }

    const repRes = await fetch(`${baseUrl}/admin/products/reprice`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        marginPercent: 50,
        productIds: ['streaming-netflix-pantalla', 'streaming-disney-legacy', 'ia-cuenta-muse'],
        dryRun: false,
      }),
    });
    assert.equal(repRes.status, 200);
    assert.equal(store.get('products/streaming-netflix-pantalla').priceUsd, 3.5);
    assert.equal(store.get('products/streaming-disney-legacy').priceUsd, 2.05);
    assert.equal(store.get('products/ia-cuenta-muse').priceUsd, 3.0);

    // 5) POST /admin/non-direct-pricing/reprice NO pisa Streaming ni IA
    const ndRepRes = await fetch(`${baseUrl}/admin/non-direct-pricing/reprice`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(ndRepRes.status, 200);
    assert.equal(store.get('products/streaming-netflix-pantalla').priceUsd, 3.5);
    assert.equal(store.get('products/streaming-disney-legacy').priceUsd, 2.05);
    assert.equal(store.get('products/ia-cuenta-muse').priceUsd, 3.0);
    assert.equal(store.get('products/steam-us-10').priceUsd, 11.5);
    assert.equal(store.get('products/steam-us-10').pricingMode, 'non_direct_tiered_profit');

    // 6) Gift Card: cambiar solo costUsd mantiene non_direct_tiered_profit ($12 + $1.50 = $13.50)
    const gcCostRes = await fetch(`${baseUrl}/admin/products/steam-us-10`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ costUsd: 12.0 }),
    });
    assert.equal(gcCostRes.status, 200);
    assert.equal(store.get('products/steam-us-10').priceUsd, 13.5);
    assert.equal(store.get('products/steam-us-10').pricingMode, 'non_direct_tiered_profit');

    // 7) Gift Card: enviar priceUsd explícito distinto ($15.00) pasa a fixed_profit_usd + priceLocked: true
    const gcManualRes = await fetch(`${baseUrl}/admin/products/steam-us-10`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ costUsd: 12.0, priceUsd: 15.0 }),
    });
    assert.equal(gcManualRes.status, 200);
    const gcManual = store.get('products/steam-us-10');
    assert.equal(gcManual.priceUsd, 15.0);
    assert.equal(gcManual.pricingMode, 'fixed_profit_usd');
    assert.equal(gcManual.fixedProfitUsd, 3.0);
    assert.equal(gcManual.priceLocked, true);

    // 8) Gift Card: liberar priceLocked: false vuelve a non_direct_tiered_profit ($12 + $1.50 = $13.50)
    const gcUnlockRes = await fetch(`${baseUrl}/admin/products/steam-us-10`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ priceLocked: false }),
    });
    assert.equal(gcUnlockRes.status, 200);
    const gcUnlocked = store.get('products/steam-us-10');
    assert.equal(gcUnlocked.priceUsd, 13.5);
    assert.equal(gcUnlocked.pricingMode, 'non_direct_tiered_profit');
    assert.equal(gcUnlocked.fixedProfitUsd, null);
    assert.equal(gcUnlocked.priceLocked, false);
  } finally {
    server.close();
    firebaseModule.auth = origAuth;
  }
});
