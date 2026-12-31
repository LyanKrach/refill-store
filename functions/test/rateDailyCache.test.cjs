const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock with read/write counters
// ---------------------------------------------------------------------------
const store = new Map();
let readCounts = new Map();
let writeCounts = new Map();
let autoId = 0;

function bump(map, docPath) {
  const col = String(docPath).split('/')[0];
  map.set(col, (map.get(col) ?? 0) + 1);
}

function clone(v) {
  if (v === null || v === undefined) return v;
  if (v instanceof Timestamp) return new Timestamp(v.seconds, v.nanoseconds);
  if (Array.isArray(v)) return v.map(clone);
  if (typeof v === 'object' && v.constructor === Object) {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) out[k] = clone(val);
    }
    return out;
  }
  return v;
}

function deepMerge(target, source) {
  const out = clone(target || {});
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.constructor === Object &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key]) &&
      out[key].constructor === Object
    ) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function makeSnap(docPath) {
  const data = store.get(docPath);
  return {
    id: docPath.split('/').pop(),
    exists: data !== undefined,
    data: () => (data !== undefined ? clone(data) : undefined),
  };
}

function makeDocRef(docPath) {
  return {
    id: docPath.split('/').pop(),
    path: docPath,
    get: async () => {
      bump(readCounts, docPath);
      return makeSnap(docPath);
    },
    set: async (data, opts) => {
      bump(writeCounts, docPath);
      if (opts && opts.merge) {
        store.set(docPath, deepMerge(store.get(docPath), data));
      } else {
        store.set(docPath, deepMerge({}, data));
      }
    },
  };
}

function makeQuery(colPath, filters = [], maxLimit = null) {
  const run = () => {
    const prefix = `${colPath}/`;
    const docs = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix) || k.slice(prefix.length).includes('/')) continue;
      if (
        filters.every(({ field, op, value }) => {
          const cur = field.split('.').reduce((acc, p) => (acc ? acc[p] : undefined), v);
          if (op === '==') return cur === value;
          if (op === 'in') return Array.isArray(value) && value.includes(cur);
          return true;
        })
      ) {
        docs.push(makeSnap(k));
      }
    }
    const sliced = maxLimit !== null ? docs.slice(0, maxLimit) : docs;
    return { docs: sliced, empty: sliced.length === 0, size: sliced.length, forEach: (cb) => sliced.forEach(cb) };
  };
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], maxLimit),
    orderBy: () => makeQuery(colPath, filters, maxLimit),
    limit: (n) => makeQuery(colPath, filters, n),
    count: () => ({ get: async () => ({ data: () => ({ count: run().docs.length }) }) }),
    get: async () => {
      bump(readCounts, colPath);
      return run();
    },
  };
}

function makeCollection(colPath) {
  return {
    ...makeQuery(colPath),
    doc: (id) => makeDocRef(`${colPath}/${id ?? `auto_${++autoId}`}`),
    add: async (data) => {
      const ref = makeDocRef(`${colPath}/auto_${++autoId}`);
      await ref.set(data);
      return ref;
    },
  };
}

const fakeDb = {
  collection: (name) => makeCollection(name),
};

const lib = (rel) => path.join(__dirname, '..', 'lib', rel);
const firebaseMod = require(lib('config/firebase.js'));
firebaseMod.db = fakeDb;
firebaseMod.configDoc = () => fakeDb.collection('config').doc('app');
firebaseMod.privateAppConfigDoc = () => fakeDb.collection('privateConfig').doc('app');
firebaseMod.rateHistory = () => fakeDb.collection('rateHistory');
firebaseMod.games = () => fakeDb.collection('games');
firebaseMod.products = () => fakeDb.collection('products');
firebaseMod.providers = () => fakeDb.collection('providers');
firebaseMod.rateLimits = () => fakeDb.collection('rateLimits');

const settings = require(lib('services/settings.js'));
const rateService = require(lib('services/rate.js'));
const pabilo = require(lib('services/pabilo.js'));
const centralOne = require(lib('services/centralOne.js'));
const {
  msUntilNextDailyRateCutoff,
  invalidatePublicCatalogCache,
} = require(lib('lib/publicCatalogCache.js'));
const { createApp } = require(lib('app.js'));

centralOne.getLiveCatalogStockMap = async () => null;
centralOne.isCentralOneConfigured = () => false;

function resetFixtures(rateOverrides = {}) {
  store.clear();
  readCounts.clear();
  writeCounts.clear();
  autoId = 0;
  settings.invalidateConfigCache();
  rateService.invalidateRateCache();
  invalidatePublicCatalogCache();

  store.set('config/app', {
    storeName: 'Refill Store',
    rate: {
      value: 950.5,
      source: 'auto',
      markupPercent: 0,
      autoRefresh: true,
      updatedAt: Timestamp.fromMillis(Date.now() - 24 * 60 * 60 * 1000),
      updatedBy: 'system',
      ...rateOverrides,
    },
    whatsapp: { supportNumber: '584122686326' },
    features: {
      maintenanceMode: false,
      autoSyncCentralOneMaintenance: true,
      maintenanceMessage: '',
      couponsEnabled: true,
      referralsEnabled: true,
      creatorsEnabled: true,
    },
    tiers: [{ tier: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0, otherProductsDiscountPercent: 0, profile: '' }],
  });
  store.set('privateConfig/app', {
    pricing: { defaultMarginPercent: 30, roundToUsd: 0.01, roundToBs: 1 },
  });
  store.set('games/free-fire', {
    id: 'free-fire',
    name: 'Free Fire',
    active: true,
    sortOrder: 1,
    provider: 'manual',
    providerFamily: 'topup',
    totalSales: 10,
  });
}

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

test('msUntilNextDailyRateCutoff calcula correctamente el próximo corte 09:00 VET', () => {
  // 2026-12-31T12:00:00Z = 08:00 VET -> faltan 1 hora (3,600,000 ms)
  const before = Date.parse('2026-12-31T12:00:00.000Z');
  assert.equal(msUntilNextDailyRateCutoff(before, 9), 60 * 60 * 1000);

  // 2026-12-31T14:00:00Z = 10:00 VET -> faltan 23 horas
  const after = Date.parse('2026-12-31T14:00:00.000Z');
  assert.equal(msUntilNextDailyRateCutoff(after, 9), 23 * 60 * 60 * 1000);
});

test('getExchangeRate cachea por ciclo diario (1 sola lectura Firestore en llamadas múltiples y concurrentes)', async () => {
  resetFixtures();
  const [r1, r2, r3] = await Promise.all([
    rateService.getExchangeRate(),
    rateService.getExchangeRate(),
    rateService.getExchangeRate(),
  ]);
  const r4 = await rateService.getExchangeRate();

  assert.equal(r1.rate, 950.5);
  assert.equal(r2.rate, 950.5);
  assert.equal(r3.rate, 950.5);
  assert.equal(r4.rate, 950.5);
  assert.equal(readCounts.get('config') ?? 0, 1);
  assert.equal(readCounts.get('privateConfig') ?? 0, 1);
});

test('setManualRate invalida caché inmediatamente y omite escritura si el valor no cambió', async () => {
  resetFixtures({ source: 'manual', value: 950.5 });
  const initial = await rateService.getExchangeRate();
  assert.equal(initial.rate, 950.5);

  const writesBeforeNoop = writeCounts.get('config') ?? 0;
  const noop = await rateService.setManualRate(950.5, 'admin-1');
  assert.equal(noop.updated, false);
  assert.equal(writeCounts.get('config') ?? 0, writesBeforeNoop);

  const changed = await rateService.setManualRate(990.25, 'admin-1');
  assert.equal(changed.updated, true);
  assert.equal(changed.current, 990.25);

  const after = await rateService.getExchangeRate();
  assert.equal(after.rate, 990.25);
});

test('refreshAutoRate omite escritura si la tasa no cambió y omite fetch en reintento si ya actualizó hoy', async () => {
  resetFixtures({ value: 950.5, source: 'auto' });
  let pabiloCalls = 0;
  pabilo.getExchangeRate = async () => {
    pabiloCalls += 1;
    return { usd: 950.5 };
  };

  const writesBefore = writeCounts.get('config') ?? 0;
  const same = await rateService.refreshAutoRate(false);
  assert.equal(same.updated, false);
  assert.equal(pabiloCalls, 1);
  assert.equal(writeCounts.get('config') ?? 0, writesBefore);

  // If rate already updated today in America/Caracas, backup retry skips Pabilo completely
  resetFixtures({ value: 960, source: 'auto', updatedAt: Timestamp.now() });
  const skipped = await rateService.refreshAutoRate(false, { skipIfUpdatedToday: true });
  assert.equal(skipped.updated, false);
  assert.equal(pabiloCalls, 1);
});

test('GET /api/config y GET /api/catalog devuelven ETag, Cache-Control y 304 Not Modified sin releer Firestore', async () => {
  resetFixtures();
  await withServer(async (baseUrl) => {
    const cfg1 = await fetch(`${baseUrl}/api/config`);
    assert.equal(cfg1.status, 200);
    const cfgEtag = cfg1.headers.get('etag');
    assert.ok(cfgEtag && cfgEtag.startsWith('"'));
    assert.match(cfg1.headers.get('cache-control') || '', /public, max-age=60/);
    const readsAfterCfg1 = readCounts.get('config') ?? 0;
    assert.equal(readsAfterCfg1, 1);

    const cfg2 = await fetch(`${baseUrl}/api/config`, {
      headers: { 'If-None-Match': cfgEtag },
    });
    assert.equal(cfg2.status, 304);
    assert.equal(readCounts.get('config') ?? 0, readsAfterCfg1);

    const cat1 = await fetch(`${baseUrl}/api/catalog`);
    assert.equal(cat1.status, 200);
    const catEtag = cat1.headers.get('etag');
    assert.ok(catEtag && catEtag.startsWith('"'));
    const gameReadsAfterCat1 = readCounts.get('games') ?? 0;

    const cat2 = await fetch(`${baseUrl}/api/catalog`, {
      headers: { 'If-None-Match': catEtag },
    });
    assert.equal(cat2.status, 304);
    assert.equal(readCounts.get('games') ?? 0, gameReadsAfterCat1);
  });
});
