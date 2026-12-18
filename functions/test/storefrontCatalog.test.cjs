const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// ---------------------------------------------------------------------------
// Firestore en memoria: sólo lo que usan las consultas del catálogo .com
// (prefijo por id de documento, `where` con `==`/`in`, `count()`).
// ---------------------------------------------------------------------------
const gamesStore = new Map();
const queriesSeen = [];

function matches(data, [field, op, value]) {
  if (op === '==') return data[field] === value;
  if (op === 'in') return value.includes(data[field]);
  throw new Error(`op no soportada en el mock: ${op}`);
}

function gamesQuery(state = {}) {
  const next = (patch) => gamesQuery({ ...state, ...patch });
  const run = () => {
    queriesSeen.push(state);
    return [...gamesStore.keys()]
      .sort()
      .filter((id) => (state.startAt === undefined ? true : id >= state.startAt))
      .filter((id) => (state.startAfter === undefined ? true : id > state.startAfter))
      .filter((id) => (state.endAt === undefined ? true : id <= state.endAt))
      .filter((id) => (state.where ?? []).every((clause) => matches(gamesStore.get(id), clause)));
  };
  return {
    orderBy: () => next({}),
    endAt: (value) => next({ endAt: value }),
    startAt: (value) => next({ startAt: value }),
    startAfter: (value) => next({ startAfter: value }),
    limit: (value) => next({ limit: value }),
    where: (field, op, value) => next({ where: [...(state.where ?? []), [field, op, value]] }),
    count: () => ({ get: async () => ({ data: () => ({ count: run().length }) }) }),
    get: async () => {
      const ids = run().slice(0, state.limit ?? Infinity);
      return {
        empty: ids.length === 0,
        size: ids.length,
        docs: ids.map((id) => ({ id, data: () => ({ ...gamesStore.get(id) }) })),
      };
    },
    doc: (id) => ({
      get: async () => ({ exists: gamesStore.has(id), id, data: () => ({ ...gamesStore.get(id) }) }),
    }),
  };
}

const stubModule = (relPath, exportsObj) => {
  const full = path.resolve(__dirname, relPath);
  require.cache[full] = { id: full, filename: full, loaded: true, exports: exportsObj };
};

const { Timestamp } = require('firebase-admin/firestore');
stubModule('../lib/config/firebase.js', {
  games: () => gamesQuery(),
  products: () => {
    throw new Error('products() no se usa en estas pruebas');
  },
  now: () => Timestamp.now(),
  Timestamp,
});

const { belongsToStorefront } = require('../lib/lib/storefront.js');
const catalog = require('../lib/services/catalog.js');

function game(overrides) {
  return {
    name: 'Juego',
    active: true,
    sortOrder: 100,
    currencyLabel: 'Recargas',
    validatesPlayerId: false,
    ...overrides,
  };
}

function product(overrides) {
  return {
    id: 'p',
    gameId: 'g',
    name: 'Producto',
    active: true,
    fulfillment: 'auto',
    calls: [],
    amount: 0,
    bonus: 0,
    sortOrder: 0,
    priceUsd: 1,
    costUsd: 0.5,
    stock: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Escaparate
// ---------------------------------------------------------------------------

test('belongsToStorefront: Central One entra en la tienda .com sin cambiar las reglas de Inefable', () => {
  assert.equal(belongsToStorefront({ id: 'co-topup-x', provider: 'centralone' }, 'fazercards'), true);
  assert.equal(belongsToStorefront({ id: 'co-topup-x', provider: 'centralone' }, 'inefable'), false);
  assert.equal(belongsToStorefront({ id: 'fz-topup-x', provider: 'fazercards' }, 'fazercards'), true);
  // Free Fire de Inefable: sigue igual; si alguien le pusiera `centralone`, se oculta (regla previa).
  assert.equal(belongsToStorefront({ id: 'free-fire', provider: 'inefable' }, 'fazercards'), true);
  assert.equal(belongsToStorefront({ id: 'freefire-id', provider: 'inefable' }, 'fazercards'), true);
  assert.equal(belongsToStorefront({ id: 'freefire-id' }, 'fazercards'), false);
  assert.equal(belongsToStorefront({ id: 'free-fire', provider: 'centralone' }, 'fazercards'), false);
  assert.equal(belongsToStorefront({ id: 'manual-1', manual: true, provider: 'inefable' }, 'fazercards'), true);
  assert.equal(belongsToStorefront({ id: 'blood-strike', provider: 'inefable' }, 'fazercards'), false);
});

// ---------------------------------------------------------------------------
// Listas y búsqueda del catálogo sincronizado
// ---------------------------------------------------------------------------

function seedGames() {
  gamesStore.clear();
  gamesStore.set('co-topup-free-fire-latam', game({ provider: 'centralone', providerFamily: 'topup' }));
  gamesStore.set('co-topup-free-fire-global', game({ provider: 'centralone', providerFamily: 'topup', active: false }));
  gamesStore.set('co-gift_card-free-fire-global', game({ provider: 'centralone', providerFamily: 'gift_card' }));
  gamesStore.set('fz-topup-free-fire-latam', game({ provider: 'fazercards', providerFamily: 'topup' }));
  gamesStore.set('fz-topup-free-fire-old', game({ provider: 'fazercards', providerFamily: 'topup', active: false }));
  gamesStore.set('free-fire', game({ provider: 'inefable' }));
}

test('búsqueda: recorre los prefijos co- y fz- con un cursor que no repite ni pierde categorías', async () => {
  seedGames();
  const first = await catalog.searchStorefrontGamesByFamily('topup', 'free fire', { limit: 1 });
  assert.deepEqual(first.items.map((g) => g.id), ['co-topup-free-fire-latam']);
  assert.equal(first.nextCursor, 'co-topup-free-fire-latam');

  const second = await catalog.searchStorefrontGamesByFamily('topup', 'free fire', { limit: 1, cursor: first.nextCursor });
  assert.deepEqual(second.items.map((g) => g.id), ['fz-topup-free-fire-latam']);
  assert.equal(second.nextCursor, null);

  // Un cursor del rango fz- no vuelve a recorrer el rango co-.
  const third = await catalog.searchStorefrontGamesByFamily('topup', 'free fire', { limit: 5, cursor: 'fz-topup-free-fire-latam' });
  assert.deepEqual(third.items, []);

  const all = await catalog.searchStorefrontGamesByFamily('topup', 'free', { limit: 10 });
  assert.deepEqual(all.items.map((g) => g.id), ['co-topup-free-fire-latam', 'fz-topup-free-fire-latam']);
  // El alias anterior sigue funcionando.
  assert.equal(catalog.searchFazerGamesByFamily, catalog.searchStorefrontGamesByFamily);
});

test('conteo: una sola consulta `in` sobre ambos proveedores, sin contar Inefable ni inactivos', async () => {
  seedGames();
  queriesSeen.length = 0;
  assert.equal(await catalog.countStorefrontGamesByFamily('topup'), 2);
  assert.equal(await catalog.countFazerGamesByFamily('gift_card'), 1);
  assert.deepEqual(queriesSeen[0].where[0], ['provider', 'in', ['fazercards', 'centralone']]);

  const list = await catalog.listStorefrontGamesByFamily('topup');
  assert.deepEqual(list.map((g) => g.id).sort(), ['co-topup-free-fire-latam', 'fz-topup-free-fire-latam']);
});

test('portada: fija los Free Fire de Inefable y suma los juegos de Central One', async () => {
  seedGames();
  gamesStore.set('freefire-id', game({ provider: 'inefable' }));
  const home = await catalog.listStorefrontHomeGamesByFamily('topup', 8);
  assert.deepEqual(home.map((g) => g.id), [
    'co-topup-free-fire-latam',
    'fz-topup-free-fire-latam',
    'freefire-id',
    'free-fire',
  ]);
});

// ---------------------------------------------------------------------------
// Presentación
// ---------------------------------------------------------------------------

test('toPublicGame: moneda de los juegos de Central One por nombre, sin pisar la del admin', () => {
  const blood = catalog.toPublicGame(game({ id: 'co-topup-blood-strike-global', name: 'Blood Strike', provider: 'centralone', providerFamily: 'topup' }));
  assert.equal(blood.currencyLabel, 'Oro');
  assert.equal(blood.currencyIconUrl, '/coins/gold-bloodstrike.svg');

  const ff = catalog.toPublicGame(game({ id: 'co-topup-free-fire-latam', name: 'Free Fire', provider: 'centralone', providerFamily: 'topup', currencyLabel: '' }));
  assert.equal(ff.currencyLabel, 'Diamantes');

  const mlbb = catalog.toPublicGame(game({ id: 'co-topup-mobile-legends-br', name: 'Mobile Legends (BR)', provider: 'centralone', providerFamily: 'topup' }));
  assert.equal(mlbb.currencyLabel, 'Diamantes');
  assert.equal(mlbb.currencyIconUrl, '/coins/diamante-mlbb.svg');

  const custom = catalog.toPublicGame(game({ id: 'co-topup-blood-strike-global', name: 'Blood Strike', provider: 'centralone', providerFamily: 'topup', currencyLabel: 'Monedas' }));
  assert.equal(custom.currencyLabel, 'Monedas');

  const gift = catalog.toPublicGame(game({ id: 'co-gift_card-free-fire-global', name: 'Free Fire', provider: 'centralone', providerFamily: 'gift_card' }));
  assert.equal(gift.currencyLabel, 'Recargas');

  // Los ids fijos de antes siguen igual.
  assert.equal(catalog.toPublicGame(game({ id: 'free-fire', name: 'Free Fire 20%' })).currencyLabel, 'Diamantes');
  assert.equal(catalog.toPublicGame(game({ id: 'fz-topup-otro', name: 'Blood Strike', provider: 'fazercards', providerFamily: 'topup' })).currencyLabel, 'Recargas');
});

test('resolvePlayerFields: los juegos de Central One conservan sus campos del proveedor', () => {
  const declared = [
    { key: 'player_id', label: 'ID de jugador', pattern: '^\\d{1,30}$', help: 'h', placeholder: '', type: 'text', providerField: 'player_id', required: true, sensitive: false },
    { key: 'server_id', label: 'Servidor / Zone ID', pattern: '^(1|2)$', help: 'h', placeholder: '', type: 'select', options: [{ value: '1', label: 'Uno' }, { value: '2', label: 'Dos' }], providerField: 'player_id2', required: true, sensitive: false },
  ];
  const co = catalog.resolvePlayerFields(game({ id: 'co-topup-mobile-legends-global', name: 'Mobile Legends', provider: 'centralone', providerFamily: 'topup', playerFields: declared }));
  assert.deepEqual(co, declared);

  const fz = catalog.resolvePlayerFields(game({ id: 'fz-topup-mobile-legends-global', name: 'Mobile Legends', provider: 'fazercards', providerFamily: 'topup', playerFields: declared }));
  assert.equal(fz[0].label, 'User ID');
});

test('resolvePlayerFields y resolvePlayerData: Roblox por usuario normaliza etiquetas y valida usuarios como layansadas + 2FA "si"', () => {
  const robloxRaw = game({
    id: 'co-topup-roblox-por-usuario-global',
    name: 'Roblox por usuario',
    provider: 'centralone',
    providerFamily: 'topup',
    playerFields: [
      { key: 'player_id', label: 'Username Roblox', pattern: '^\\d{1,30}$', help: 'h', placeholder: '', type: 'text', providerField: 'player_id', required: true, sensitive: false },
      { key: 'additional_information', label: 'Verifikasi 2 Langkah sudah aktif', pattern: '^(si)$', help: 'h', placeholder: '', type: 'select', options: [{ value: 'si', label: 'Sí / Yes' }], providerField: 'player_id2', required: true, sensitive: false },
    ],
  });

  const resolvedFields = catalog.resolvePlayerFields(robloxRaw);
  assert.equal(resolvedFields[0].label, 'Usuario de Roblox');
  assert.equal(resolvedFields[0].placeholder, 'Usuario de Roblox');
  assert.equal(resolvedFields[1].label, '¿Verificación en 2 pasos activa?');
  assert.equal(resolvedFields[1].placeholder, 'Selecciona una opción');
  assert.deepEqual(resolvedFields[1].options, [{ value: 'si', label: 'Sí, la tengo activa' }]);

  const resolvedOrder = catalog.resolvePlayerData(
    { player_id: '  layansadas  ', additional_information: 'si' },
    robloxRaw
  );
  assert.equal(resolvedOrder.playerId, 'layansadas');
  assert.equal(resolvedOrder.playerId2, 'si');
  assert.deepEqual(resolvedOrder.values, { player_id: 'layansadas', additional_information: 'si' });

  const resolvedUserUnder = catalog.resolvePlayerData(
    { player_id: 'User_123', additional_information: 'si' },
    robloxRaw
  );
  assert.equal(resolvedUserUnder.playerId, 'User_123');
});

// ---------------------------------------------------------------------------
// Compra y validación
// ---------------------------------------------------------------------------

test('maxOrderQuantity: sólo pases y subidas de nivel no repetibles se limitan a 1; paquetes regulares, monedas y tarjetas sin tope', () => {
  const coTopup = game({ id: 'co-topup-x', provider: 'centralone', providerFamily: 'topup' });
  const coGift = game({ id: 'co-gift_card-x', provider: 'centralone', providerFamily: 'gift_card' });
  const inefableFf = game({ id: 'free-fire', provider: 'inefable' });
  const bloodStrike = game({ id: 'blood-strike', provider: 'centralone', providerFamily: 'topup' });

  // Paquetes regulares y monedas admiten múltiples unidades (ej: 2 de 110 diamantes o 100 gold)
  assert.equal(catalog.maxOrderQuantity(product({ id: 'ff-d-110', name: '100 + 10 Diamantes', kind: 'package' }), inefableFf), null);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'bs-g-105', name: '100 + 5 Gold', kind: 'package' }), bloodStrike), null);
  assert.equal(catalog.maxOrderQuantity(product({ provider: 'centralone' }), coTopup), null);
  assert.equal(catalog.maxOrderQuantity(product({}), coTopup), null);
  assert.equal(catalog.maxOrderQuantity(product({ provider: 'centralone' }), coGift), null);
  assert.equal(catalog.maxOrderQuantity(product({ provider: 'centralone' }), inefableFf), null);
  assert.equal(catalog.maxOrderQuantity(product({ provider: 'centralone', centralOneExtra: true }), inefableFf), null);

  // Tarjetas semanales y mensuales son acumulables y NO se limitan a 1
  assert.equal(catalog.maxOrderQuantity(product({ id: 'ff-m-tarjeta-semanal', name: 'Tarjeta Semanal', kind: 'special' }), inefableFf), null);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'ff-m-tarjeta-mensual', name: 'Tarjeta Mensual', kind: 'special' }), inefableFf), null);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'co-topup-ff--tarjeta-s', name: 'Tarjeta S. Básica', kind: 'special' }), coTopup), null);

  // Pases de temporada únicos (ej. Pase Booyah Premium, Pase Premium de Blood Strike): exactamente 1 por orden
  assert.equal(catalog.maxOrderQuantity(product({ id: 'ff-m-pase-booyah', name: 'Pase Booyah Premium', kind: 'special' }), inefableFf), 1);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'co-ff--pase-booyah', name: 'Pase Booyah', kind: 'special' }), coTopup), 1);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'bs-m-pase-premium', name: 'Pase Premium', kind: 'special' }), bloodStrike), 1);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'bs-m-pase-elite', name: 'Pase Elite', kind: 'special' }), bloodStrike), 1);

  // Subidas de nivel no repetibles: exactamente 1 por orden
  assert.equal(catalog.maxOrderQuantity(product({ kind: 'level_up' }), inefableFf), 1);
  assert.equal(catalog.maxOrderQuantity(product({ kind: 'level_up' }), coTopup), 1);
  assert.equal(catalog.maxOrderQuantity(product({ id: 'ff-co-nivel-10', name: 'Paquete Subida de Nivel 10', kind: 'level_up' }), inefableFf), 1);
});

test('pickCentralOneValidationTarget: usa la oferta elegida si sirve; si no, la primera activa del juego', () => {
  const g = game({
    id: 'co-topup-mlbb',
    provider: 'centralone',
    providerFamily: 'topup',
    playerFields: [
      { key: 'player_id', label: 'ID', pattern: '.+', help: '', placeholder: '', type: 'text', providerField: 'player_id', required: true, sensitive: false },
      { key: 'zone_id', label: 'Zona', pattern: '.+', help: '', placeholder: '', type: 'text', providerField: 'player_id2', required: true, sensitive: false },
    ],
  });
  const cheap = product({ id: 'co-topup-mlbb--a', gameId: g.id, providerOfferId: 'A', targetFields: ['player_id', 'zone_id'], calls: [{ packageId: 'A', quantity: 1 }] });
  const chosen = product({ id: 'co-topup-mlbb--b', gameId: g.id, providerOfferId: 'B', calls: [{ packageId: 'B', quantity: 1, targetFields: ['player_id'] }] });
  const inactive = product({ id: 'co-topup-mlbb--c', gameId: g.id, providerOfferId: 'C', active: false });
  const noFields = product({ id: 'co-topup-mlbb--d', gameId: g.id, calls: [{ packageId: 'D', quantity: 1 }] });
  const manual = product({ id: 'co-topup-mlbb--m', gameId: g.id, fulfillment: 'manual', providerOfferId: 'M' });
  const list = [manual, cheap, chosen, inactive, noFields];

  const preferred = catalog.pickCentralOneValidationTarget(g, list, chosen.id);
  assert.equal(preferred.productId, 'B');
  assert.deepEqual(preferred.targetFields, ['player_id']);

  const fallback = catalog.pickCentralOneValidationTarget(g, list, inactive.id);
  assert.equal(fallback.productId, 'A');
  assert.deepEqual(fallback.targetFields, ['player_id', 'zone_id']);

  // Sin `targetFields` en producto ni call: las claves de los campos del juego.
  const derived = catalog.pickCentralOneValidationTarget(g, [noFields], null);
  assert.equal(derived.productId, 'D');
  assert.deepEqual(derived.targetFields, ['player_id', 'zone_id']);

  assert.equal(catalog.pickCentralOneValidationTarget(g, [manual, inactive], null), null);
  // Un producto de otro juego nunca se usa.
  assert.equal(catalog.pickCentralOneValidationTarget(g, [{ ...cheap, gameId: 'otro' }], cheap.id), null);
});

test('toPublicProduct: muestra "X en stock" para LIMITADO y productos sin badge con stock acotado', () => {
  assert.equal(
    catalog.toPublicProduct(product({ badge: 'LIMITADO', stock: 4, priceUsd: 1.5 }), 1000, 1).badge,
    '4 en stock'
  );
  assert.equal(
    catalog.toPublicProduct(product({ badge: null, stock: 5335, priceUsd: 0.26 }), 1000, 1).badge,
    '5335 en stock'
  );
  assert.equal(
    catalog.toPublicProduct(product({ badge: null, stock: null, priceUsd: 2.15 }), 1000, 1).badge,
    null
  );
  assert.equal(
    catalog.toPublicProduct(product({ badge: 'GIFT CARD', stock: 50, priceUsd: 10 }), 1000, 1).badge,
    'GIFT CARD'
  );
  assert.equal(
    catalog.toPublicProduct(product({ badge: 'COMBO', stock: 12, priceUsd: 5 }), 1000, 1).badge,
    'COMBO'
  );
});

test('catálogo storefront: oculta juegos con productCount === 0 y omite liveOfferIds en toPublicGame', async () => {
  gamesStore.clear();
  gamesStore.set(
    'co-topup-mobile-legends-global',
    game({ provider: 'centralone', providerFamily: 'topup', productCount: 104, liveOfferIds: ['o-1', 'o-2'] })
  );
  gamesStore.set(
    'co-topup-gemini-pro-latam',
    game({ provider: 'centralone', providerFamily: 'topup', productCount: 0, liveOfferIds: [] })
  );

  const list = await catalog.listStorefrontGamesByFamily('topup');
  assert.deepEqual(list.map((g) => g.id), ['co-topup-mobile-legends-global']);

  const searched = await catalog.searchStorefrontGamesByFamily('topup', 'gemini', { limit: 10 });
  assert.deepEqual(searched.items, []);

  const pub = catalog.toPublicGame(list[0]);
  assert.equal('liveOfferIds' in pub, false);
});

test('toPublicProduct y normalizeRobloxProductDisplayName: normalizan U18 -> -18 solo en Roblox por usuario sin alterar 18+ ni IDs', () => {
  const rbxU18 = catalog.toPublicProduct(
    product({
      id: 'co-topup-roblox-por-usuario-global--uuid-u18',
      gameId: 'co-topup-roblox-por-usuario-global',
      sku: 'CO-TOP-uuid-u18',
      providerOfferId: 'uuid-u18',
      name: '200 Robux (U18)',
      amount: 200,
      priceUsd: 2.5,
    }),
    1000,
    1
  );
  assert.equal(rbxU18.name, '200 Robux (-18)');
  assert.equal(rbxU18.id, 'co-topup-roblox-por-usuario-global--uuid-u18');
  assert.equal(rbxU18.sku, 'CO-TOP-uuid-u18');
  assert.equal(rbxU18.providerOfferId, 'uuid-u18');

  const rbxLower = catalog.toPublicProduct(
    product({
      id: 'co-topup-roblox-por-usuario-global--uuid-u18-plain',
      gameId: 'co-topup-roblox-por-usuario-global',
      name: '400 Robux u18',
      amount: 400,
    }),
    1000,
    1
  );
  assert.equal(rbxLower.name, '400 Robux -18');

  const rbx18Plus = catalog.toPublicProduct(
    product({
      id: 'co-topup-roblox-por-usuario-global--uuid-18plus',
      gameId: 'co-topup-roblox-por-usuario-global',
      name: '200 Robux (18+)',
      amount: 200,
    }),
    1000,
    1
  );
  assert.equal(rbx18Plus.name, '200 Robux (18+)');

  const otherGame = catalog.toPublicProduct(
    product({
      id: 'co-topup-otro-juego--uuid-1',
      gameId: 'co-topup-otro-juego',
      name: '100 Tokens (U18)',
      amount: 100,
    }),
    1000,
    1
  );
  assert.equal(otherGame.name, '100 Tokens (U18)');
});
