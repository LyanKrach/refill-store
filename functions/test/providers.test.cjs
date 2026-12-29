const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const providersMod = require('../lib/services/providers.js');
const {
  createProvidersService,
  slugifyProviderId,
  normalizeProviderId,
  normalizeReadProvider,
  toStorageProviderId,
  isCentralOneProvider,
  formatProviderFallback,
  formatProviderLabel,
  resolveDispatchModeFromList,
} = providersMod;

function makeMemoryStore(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, { ...v }]));
  return {
    map,
    async list() {
      return [...map.entries()].map(([id, data]) => ({ id, ...data }));
    },
    async get(id) {
      const data = map.get(id);
      return data ? { id, ...data } : null;
    },
    async create(id, data) {
      if (map.has(id)) {
        const err = new Error('Already exists');
        err.code = 6;
        throw err;
      }
      map.set(id, { ...data });
    },
    async update(id, patch) {
      const current = map.get(id) ?? {};
      map.set(id, { ...current, ...patch });
    },
  };
}

test('providers helpers normalize centralone/central_one, legacy, and custom slugs', () => {
  assert.equal(slugifyProviderId('Central One (WA)'), 'central_one_wa');
  assert.equal(slugifyProviderId('Hype Games!'), 'hype_games');
  assert.equal(normalizeProviderId('centralone'), 'central_one');
  assert.equal(normalizeProviderId('central_one'), 'central_one');
  assert.equal(normalizeProviderId('inefable'), 'manual');
  assert.equal(normalizeProviderId('fazercards'), 'manual');
  assert.equal(normalizeProviderId('fazercard'), 'manual');
  assert.equal(normalizeProviderId('hype_games'), 'hype_games');

  // normalizeReadProvider preserves 'centralone' for Firestore index & 1.6.1+32 compatibility
  assert.equal(normalizeReadProvider('centralone'), 'centralone');
  assert.equal(normalizeReadProvider('inefable'), 'manual');
  assert.equal(normalizeReadProvider('fazercards'), 'manual');
  assert.equal(normalizeReadProvider('hype_games'), 'hype_games');
  assert.equal(toStorageProviderId('central_one'), 'centralone');
  assert.equal(toStorageProviderId('manual'), 'manual');
  assert.equal(toStorageProviderId('hype_games'), 'hype_games');
  assert.equal(isCentralOneProvider('central_one'), true);
  assert.equal(isCentralOneProvider('centralone'), true);
  assert.equal(isCentralOneProvider('hype_games'), false);

  assert.equal(formatProviderFallback('hype_games'), 'Hype Games');
  assert.equal(formatProviderFallback('inefable'), 'Manual');
  assert.equal(formatProviderFallback('fazercards'), 'Manual');
  assert.equal(formatProviderFallback('centralone'), 'Central One');
});

test('providers service lists builtIn + custom ordered (active first) and protects builtIn', async () => {
  const store = makeMemoryStore();
  const svc = createProvidersService(store, () => '2026-12-29T00:00:00.000Z');

  const initial = await svc.listProviders();
  assert.equal(initial.length, 2);
  assert.equal(initial[0].id, 'central_one');
  assert.equal(initial[0].builtIn, true);
  assert.equal(initial[0].dispatchMode, 'api_central_one');
  assert.equal(initial[1].id, 'manual');
  assert.equal(initial[1].builtIn, true);
  assert.equal(initial[1].dispatchMode, 'manual');

  // Reject reserved/legacy slugs
  await assert.rejects(() => svc.createProvider({ id: 'central_one', name: 'Clone' }));
  await assert.rejects(() => svc.createProvider({ id: 'centralone', name: 'Clone 2' }));
  await assert.rejects(() => svc.createProvider({ id: 'manual', name: 'Manual 2' }));
  await assert.rejects(() => svc.createProvider({ id: 'inefable', name: 'Legacy' }));
  await assert.rejects(() => svc.createProvider({ id: 'fazercards', name: 'Legacy 2' }));
  await assert.rejects(() => svc.createProvider({ id: 'x', name: 'Too Short' }));

  // Create custom provider (slug derived from name, default dispatchMode manual)
  const created = await svc.createProvider({ name: 'Central One (WA)', notes: 'Grupo WA VIP' });
  assert.equal(created.id, 'central_one_wa');
  assert.equal(created.dispatchMode, 'manual');
  assert.equal(created.active, true);
  assert.equal(created.builtIn, false);
  assert.equal(created.notes, 'Grupo WA VIP');

  // Duplicate slug rejected
  await assert.rejects(() => svc.createProvider({ id: 'central_one_wa', name: 'Duplicado' }));

  // Update custom provider: rename, deactivate, update notes
  const updated = await svc.updateProvider('central_one_wa', {
    name: 'Propio WA',
    active: false,
    notes: 'Temporalmente pausado',
  });
  assert.equal(updated.name, 'Propio WA');
  assert.equal(updated.active, false);
  assert.equal(updated.notes, 'Temporalmente pausado');

  // Ordered: active built-ins first, inactive custom last
  const listed = await svc.listProviders();
  assert.deepEqual(listed.map((p) => p.id), ['central_one', 'manual', 'central_one_wa']);
  assert.equal(resolveDispatchModeFromList('central_one_wa', listed), 'manual');
  assert.equal(formatProviderLabel('central_one_wa', listed), 'Propio WA');

  // assertActiveProvider rejects inactive custom provider
  await assert.rejects(() => svc.assertActiveProvider('central_one_wa'));
  // assertActiveProvider accepts central_one and bridges storageId to centralone
  const coCheck = await svc.assertActiveProvider('central_one');
  assert.equal(coCheck.canonicalId, 'central_one');
  assert.equal(coCheck.storageId, 'centralone');

  // Protect builtIn providers against dispatchMode change, disabling, renaming, and delete
  await assert.rejects(() => svc.updateProvider('central_one', { dispatchMode: 'manual' }));
  await assert.rejects(() => svc.updateProvider('manual', { dispatchMode: 'api_central_one' }));
  await assert.rejects(() => svc.updateProvider('central_one', { active: false }));
  await assert.rejects(() => svc.updateProvider('manual', { active: false }));
  await assert.rejects(() => svc.updateProvider('manual', { name: 'Otro' }));
  await assert.rejects(() => svc.deleteProvider('central_one'));
  await assert.rejects(() => svc.deleteProvider('manual'));
  await assert.rejects(() => svc.deleteProvider('central_one_wa'));
});

test('dispatchOrder routes custom provider with dispatchMode=manual to manual flow without calling Central One', async () => {
  const { db, orders } = require('../lib/config/firebase.js');
  const centralOne = require('../lib/services/centralOne.js');
  const settings = require('../lib/services/settings.js');
  const adminAlerts = require('../lib/services/adminAlerts.js');
  const orderEmails = require('../lib/services/orderEmails.js');
  const notifications = require('../lib/services/notifications.js');
  const orderEvents = require('../lib/services/orderEvents.js');
  const dispatchMod = require('../lib/services/dispatch.js');
  const fb = require('../lib/config/firebase.js');

  const origOrders = fb.orders;
  const origProviders = fb.providers;
  const origRunTx = db.runTransaction;
  const origCoCreate = centralOne.createOrder;
  const origGetConfig = settings.getConfig;
  const origAlert = adminAlerts.alert;
  const origSendEmail = orderEmails.sendOrderEmail;
  const origNotif = notifications.notifyUser;
  const origAddEvent = orderEvents.addEvent;

  let centralOneCalled = false;
  const orderDoc = {
    code: 'RF-CUSTOM1',
    uid: 'u1',
    user: { email: 'cliente@example.com', displayName: 'Cliente' },
    gameId: 'juego-propio',
    gameName: 'Juego Propio',
    productId: 'pkg-1',
    productName: 'Paquete 100',
    productSku: 'PKG-100',
    fulfillment: 'auto',
    provider: 'propio_wa',
    providerFamily: 'topup',
    playerId: '12345678',
    playerId2: null,
    playerNickname: 'TestNick',
    playerFields: { playerId: '12345678' },
    pricing: { totalUsd: 5, totalBs: 250, currency: 'USD' },
    payment: { method: 'pagomovil_bdv', reference: '123456' },
    status: 'paid',
    dispatch: {
      calls: [
        {
          index: 0,
          packageId: 'ext-1',
          provider: 'propio_wa',
          status: 'pending',
          attempts: 0,
        },
      ],
      startedAt: null,
      completedAt: null,
      lastError: null,
    },
  };

  const makeSnap = (id, data) => ({
    id,
    exists: Boolean(data),
    data: () => (data ? { ...data } : undefined),
    get: (k) => (data ? data[k] : undefined),
  });

  const makeOrderRef = () => ({
    id: 'ord-custom-1',
    firestore: {
      runTransaction: async (fn) =>
        fn({
          get: async () => makeSnap('ord-custom-1', orderDoc),
          set: (_ref, data, opts) => {
            if (opts?.merge) Object.assign(orderDoc, data);
            else {
              for (const k of Object.keys(orderDoc)) delete orderDoc[k];
              Object.assign(orderDoc, data);
            }
          },
          update: (_ref, data) => Object.assign(orderDoc, data),
        }),
    },
    get: async () => makeSnap('ord-custom-1', orderDoc),
    set: async (data, opts) => {
      if (opts?.merge) Object.assign(orderDoc, data);
      else Object.assign(orderDoc, data);
    },
    update: async (data) => Object.assign(orderDoc, data),
    collection: () => ({ doc: () => ({ get: async () => makeSnap('x', null), set: async () => undefined }) }),
  });

  try {
    providersMod.clearProvidersCache();
    fb.orders = () => ({ doc: () => makeOrderRef() });
    fb.providers = () => ({
      get: async () => ({
        docs: [
          makeSnap('propio_wa', {
            name: 'Propio WA',
            dispatchMode: 'manual',
            active: true,
            builtIn: false,
            notes: null,
          }),
        ],
      }),
      doc: (id) => ({
        get: async () =>
          id === 'propio_wa'
            ? makeSnap('propio_wa', { name: 'Propio WA', dispatchMode: 'manual', active: true, builtIn: false })
            : makeSnap(id, null),
      }),
    });
    db.runTransaction = async (fn) =>
      fn({
        get: async () => makeSnap('ord-custom-1', orderDoc),
        set: (_ref, data, opts) => {
          if (opts?.merge) Object.assign(orderDoc, data);
          else Object.assign(orderDoc, data);
        },
        update: (_ref, data) => Object.assign(orderDoc, data),
      });
    centralOne.createOrder = async () => {
      centralOneCalled = true;
      throw new Error('Central One MUST NOT be called for custom manual provider');
    };
    settings.getConfig = async () => ({
      whatsapp: { adminNumber: '584120000000', supportNumber: '584120000000' },
      features: { autoDispatchEnabled: true },
      alerts: { notifyOnManualOrder: false },
    });
    adminAlerts.alert = async () => undefined;
    orderEmails.sendOrderEmail = async () => undefined;
    notifications.notifyUser = async () => undefined;
    orderEvents.addEvent = async () => undefined;

    const outcome = await dispatchMod.dispatchOrder('ord-custom-1');
    assert.equal(centralOneCalled, false);
    assert.equal(orderDoc.provider, 'propio_wa');
    assert.equal(outcome.status, 'awaiting_manual');
    assert.equal(orderDoc.status, 'awaiting_manual');
  } finally {
    fb.orders = origOrders;
    fb.providers = origProviders;
    db.runTransaction = origRunTx;
    centralOne.createOrder = origCoCreate;
    settings.getConfig = origGetConfig;
    adminAlerts.alert = origAlert;
    orderEmails.sendOrderEmail = origSendEmail;
    notifications.notifyUser = origNotif;
    orderEvents.addEvent = origAddEvent;
    providersMod.clearProvidersCache();
  }
});

test('public catalog endpoint ignores legacy ?storefront=fazercards and header cleanly (HTTP 200)', async () => {
  const express = require('express');
  const catalog = require('../lib/services/catalog.js');
  const settings = require('../lib/services/settings.js');
  const centralOne = require('../lib/services/centralOne.js');
  const cacheMod = require('../lib/lib/publicCatalogCache.js');
  const { publicRouter } = require('../lib/routes/public.routes.js');

  const origListHome = catalog.listCatalogHomeGamesByFamily;
  const origCount = catalog.countCatalogGamesByFamily;
  const origManualTopup = catalog.listManualTopupGames;
  const origManualByFam = catalog.listManualGamesByFamily;
  const origOos = catalog.listOutOfStockCentralOneGames;
  const origGetConfig = settings.getConfig;
  const origIsCo = centralOne.isCentralOneConfigured;

  cacheMod.invalidatePublicCatalogCache();
  catalog.listCatalogHomeGamesByFamily = async (family) =>
    family === 'topup'
      ? [
          {
            id: 'free-fire',
            name: 'Free Fire',
            shortName: 'Free Fire',
            apiGameId: -1,
            apiGameType: 'freefire_id',
            provider: 'manual',
            providerFamily: 'topup',
            productCount: 5,
            active: true,
            currencyLabel: 'Diamantes',
            currencyIcon: '💎',
            currencyIconUrl: '',
            playerFields: [],
            validatesPlayerId: true,
            playerIdLabel: 'ID',
            playerIdPattern: '^\\d+$',
            playerIdHelp: '',
            howToFindId: [],
            logoUrl: '',
            coverUrl: '',
            accentColor: '#000000',
            accentColorSecondary: '#000000',
            sortOrder: 1,
          },
        ]
      : [];
  catalog.countCatalogGamesByFamily = async (family) => (family === 'topup' ? 1 : 0);
  catalog.listManualTopupGames = async () => [];
  catalog.listManualGamesByFamily = async () => [];
  catalog.listOutOfStockCentralOneGames = async () => [];
  settings.getConfig = async () => ({
    rate: { value: 50 },
    pricing: { roundToBs: 1 },
  });
  centralOne.isCentralOneConfigured = () => false;

  const app = express();
  app.use('/api', publicRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/catalog?storefront=fazercards`, {
      headers: { 'x-storefront': 'fazercards' },
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.data.games.length, 1);
    assert.equal(json.data.games[0].id, 'free-fire');
    assert.equal(json.data.games[0].provider, 'manual');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    catalog.listCatalogHomeGamesByFamily = origListHome;
    catalog.countCatalogGamesByFamily = origCount;
    catalog.listManualTopupGames = origManualTopup;
    catalog.listManualGamesByFamily = origManualByFam;
    catalog.listOutOfStockCentralOneGames = origOos;
    settings.getConfig = origGetConfig;
    centralOne.isCentralOneConfigured = origIsCo;
    cacheMod.invalidatePublicCatalogCache();
  }
});

test('admin routes GET/POST/PATCH/DELETE /api/admin/providers enforce builtIn protection and persist custom providers', async () => {
  const express = require('express');
  const fb = require('../lib/config/firebase.js');
  const audit = require('../lib/services/audit.js');
  const { errorHandler } = require('../lib/middleware/errorHandler.js');
  const { adminRouter } = require('../lib/routes/admin.routes.js');

  const origProviders = fb.providers;
  const origRecord = audit.record;
  const origVerify = fb.auth.verifyIdToken;

  const docs = new Map();
  const makeSnap = (id, data) => ({
    id,
    exists: Boolean(data),
    data: () => (data ? { ...data } : undefined),
  });

  fb.auth.verifyIdToken = async () => ({
    uid: 'admin-1',
    email: 'admin@example.com',
    admin: true,
    staff: true,
  });
  audit.record = async () => undefined;
  fb.providers = () => ({
    get: async () => ({
      docs: [...docs.entries()].map(([id, data]) => makeSnap(id, data)),
    }),
    doc: (id) => ({
      get: async () => makeSnap(id, docs.get(id)),
      create: async (data) => {
        if (docs.has(id)) {
          const e = new Error('exists');
          e.code = 6;
          throw e;
        }
        docs.set(id, { ...data });
      },
      set: async (patch, opts) => {
        docs.set(id, opts?.merge ? { ...(docs.get(id) ?? {}), ...patch } : { ...patch });
      },
    }),
  });
  providersMod.clearProvidersCache();

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const base = `http://127.0.0.1:${server.address().port}/api/admin/providers`;
    const authHeaders = {
      Authorization: 'Bearer fake-admin-token',
      'Content-Type': 'application/json',
    };

    const listRes = await fetch(base, { headers: authHeaders });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.deepEqual(listJson.data.providers.map((p) => p.id), ['central_one', 'manual']);

    const createRes = await fetch(base, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Hype Games', notes: 'Manual WhatsApp' }),
    });
    assert.equal(createRes.status, 201);
    const createJson = await createRes.json();
    assert.equal(createJson.data.provider.id, 'hype_games');
    assert.equal(createJson.data.provider.dispatchMode, 'manual');

    const patchRes = await fetch(`${base}/hype_games`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Hype VIP', active: false }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.data.provider.name, 'Hype VIP');
    assert.equal(patchJson.data.provider.active, false);

    const protectPatch = await fetch(`${base}/central_one`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ dispatchMode: 'manual' }),
    });
    assert.equal(protectPatch.status, 409);

    const protectDelete = await fetch(`${base}/manual`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(protectDelete.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fb.providers = origProviders;
    audit.record = origRecord;
    fb.auth.verifyIdToken = origVerify;
    providersMod.clearProvidersCache();
  }
});
