const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// Sólo se prueban las funciones puras del módulo. Firestore se sustituye por
// un doble vacío para no inicializar el Admin SDK al importar.
// ---------------------------------------------------------------------------
const mockDb = {
  collection: () => ({ doc: () => ({ get: async () => ({ exists: false }), set: async () => {} }) }),
  batch: () => ({ set: () => {}, commit: async () => {} }),
  getAll: async () => [],
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    COLLECTIONS: { playerIdCache: 'playerIdCache' },
    now: () => Timestamp.now(),
    Timestamp,
    playerIdCache: () => mockDb.collection('playerIdCache'),
    games: () => mockDb.collection('games'),
    products: () => mockDb.collection('products'),
    providerSync: () => mockDb.collection('providerSync'),
    privateCentralOneConfigDoc: () => mockDb.collection('privateConfig').doc('centralOne'),
    configDoc: () => mockDb.collection('config').doc('app'),
    adminAlerts: () => mockDb.collection('adminAlerts'),
  },
};

const sync = require('../lib/services/centralOneCatalogSync.js');
const money = require('../lib/lib/money.js');

/** Ítem de catálogo con valores por defecto razonables. */
function item(overrides) {
  return {
    product_id: 'p-1',
    sku: 'SKU',
    name: 'Free Fire · 100 Diamantes',
    category: 'gaming_topup',
    product_type: 'topup',
    market: 'LATAM',
    region: 'LATAM',
    currency: 'USD',
    reseller_price: '1.0000',
    status: 'active',
    updated_at: '2026-11-01T00:00:00Z',
    product_family_id: 'fam-ff',
    product_family_name: 'Free Fire',
    requires_target: true,
    target_fields: ['player_id'],
    target_schema: [{ key: 'player_id', label: null, type: 'text', options: null }],
    in_stock: true,
    available_stock: null,
    price_updated_at: null,
    ...overrides,
  };
}

const ffLatamId = sync.coGameId('topup', 'fam-ff', 'LATAM');

// ---------------------------------------------------------------------------
// mapCentralOneCatalog
// ---------------------------------------------------------------------------

test('mapCentralOneCatalog: agrupa por familia + región, nombra y filtra', () => {
  const items = [
    item({ product_id: 'ff-100', name: 'Free Fire · 100 Diamantes', reseller_price: '0.9500' }),
    item({ product_id: 'ff-week', name: 'Free Fire · Weekly Membership', reseller_price: '1.8000' }),
    item({ product_id: 'ff-lvl6', name: 'Free Fire · Level Up 6', reseller_price: '0.2018' }),
    item({ product_id: 'ff-br-100', region: 'br', name: 'Free Fire (BR) · 100 Diamantes' }),
    item({
      product_id: 'pubg-60',
      name: 'PUBG Mobile 60 UC',
      region: '',
      product_family_id: 'fam-pubg',
      product_family_name: 'PUBG Mobile',
      target_fields: ['game_user_id'],
      target_schema: [{ key: 'game_user_id', label: null, type: 'text', options: null }],
    }),
    item({
      product_id: 'gp-10',
      name: 'Google Play 10 USD',
      category: 'gift_card',
      region: 'US',
      product_family_id: 'fam-gp',
      product_family_name: 'Google Play',
      target_fields: [],
      target_schema: [],
      available_stock: 3,
    }),
    // Fuera: región extranjera (recarga), gift card europea, contraseña,
    // inactivo, categoría desconocida, otra moneda, duplicado, sin campos,
    // precio inválido.
    item({ product_id: 'ff-id', region: 'ID' }),
    item({
      product_id: 'steam-eu',
      category: 'gift_card',
      region: 'EU',
      product_family_id: 'fam-steam',
      product_family_name: 'Steam Wallet',
      target_fields: [],
      target_schema: [],
    }),
    item({
      product_id: 'acc-1',
      product_family_id: 'fam-acc',
      product_family_name: 'Cuenta',
      target_fields: ['email', 'password'],
    }),
    item({ product_id: 'ff-old', status: 'inactive' }),
    item({ product_id: 'x-1', category: 'software' }),
    item({ product_id: 'ff-eur', currency: 'EUR' }),
    item({ product_id: 'ff-100' }),
    item({ product_id: 'ff-notarget', target_fields: [] }),
    item({ product_id: 'ff-free', reseller_price: '0' }),
    item({ product_id: '' }),
  ];

  const mapping = sync.mapCentralOneCatalog(items, ['ff-100']);
  const ids = mapping.games.map((game) => game.id).sort();
  assert.deepEqual(ids, [
    sync.coGameId('gift_card', 'fam-gp', 'US'),
    sync.coGameId('topup', 'fam-ff', 'BR'),
    ffLatamId,
    sync.coGameId('topup', 'fam-pubg', 'GLOBAL'),
  ].sort());
  assert.equal(ffLatamId, 'co-topup-fam-ff-latam');

  const byId = new Map(mapping.games.map((game) => [game.id, game]));
  const ff = byId.get(ffLatamId);
  assert.equal(ff.name, 'Free Fire', 'el Free Fire LATAM de Central One se llama sólo «Free Fire»');
  assert.equal(ff.isFreeFireLatam, true);
  assert.equal(ff.apiGameId, 'co-fam-ff-LATAM');
  assert.equal(ff.validatesPlayerId, true, 'un producto en la cobertura activa la validación');
  assert.equal(ff.sortOrder, 10);
  assert.equal(byId.get(sync.coGameId('topup', 'fam-ff', 'BR')).name, 'Free Fire (BR)', 'familia multi-región lleva sufijo');
  assert.equal(byId.get(sync.coGameId('topup', 'fam-pubg', 'GLOBAL')).name, 'PUBG Mobile', 'GLOBAL de una sola región, sin sufijo');
  assert.equal(byId.get(sync.coGameId('gift_card', 'fam-gp', 'US')).name, 'Google Play (US)');
  assert.equal(mapping.freeFireLatamGameId, ffLatamId);
  assert.deepEqual(mapping.gamesByFamily, { topup: 3, gift_card: 1 });

  // Ofertas del Free Fire LATAM: ordenadas por costo, con kind y nombre limpio.
  assert.deepEqual(
    ff.offers.map((offer) => [offer.productId, offer.kind, offer.label]),
    [
      ['ff-lvl6', 'level_up', 'Level Up 6'],
      ['ff-100', 'package', '100 Diamantes'],
      ['ff-week', 'special', 'Tarjeta Semanal'],
    ]
  );
  const lvl = ff.offers[0];
  assert.equal(lvl.amount, 6);
  assert.equal(lvl.sortOrder, 6);
  assert.equal(lvl.docId, 'co-topup-fam-ff-latam--ff-lvl6');
  assert.equal(lvl.sku, 'CO-TOP-ff-lvl6');
  assert.deepEqual(lvl.targetFields, ['player_id']);
  assert.equal(ff.offers[2].isFreeFireCard, true);
  assert.equal(ff.offers[1].isFreeFireCard, false);

  const gift = byId.get(sync.coGameId('gift_card', 'fam-gp', 'US')).offers[0];
  assert.equal(gift.kind, 'special');
  assert.deepEqual(gift.targetFields, []);
  assert.equal(gift.badge, 'GIFT CARD');
  assert.equal(gift.stock, 3);
  assert.equal(gift.deliveryEtaMinutes, 5);
  assert.deepEqual(byId.get(sync.coGameId('gift_card', 'fam-gp', 'US')).playerFields, []);

  assert.deepEqual(mapping.inactiveProductIds, ['co-topup-fam-ff-latam--ff-old']);
  assert.equal(mapping.skipped.region, 2);
  assert.equal(mapping.skipped.password_field, 1);
  assert.equal(mapping.skipped.inactive, 1);
  assert.equal(mapping.skipped.unknown_category, 1);
  assert.equal(mapping.skipped.currency, 1);
  assert.equal(mapping.skipped.duplicate, 1);
  assert.equal(mapping.skipped.no_target, 1);
  assert.equal(mapping.skipped.invalid_price, 1);
  assert.equal(mapping.skipped.no_product_id, 1);
  assert.equal(mapping.itemsMapped, 6);
});

test('mapCentralOneCatalog: stock y disponibilidad', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({ product_id: 'a', name: 'Free Fire 100+10 Diamantes', in_stock: false, available_stock: 50 }),
    item({ product_id: 'b', name: 'Free Fire 310+31 Diamantes', available_stock: 2.7 }),
    item({ product_id: 'c', name: 'Free Fire 520+52 Diamantes', available_stock: null }),
  ]);
  const offers = new Map(mapping.games[0].offers.map((offer) => [offer.productId, offer]));
  assert.equal(offers.get('a').stock, 0);
  assert.equal(offers.get('a').providerAvailable, false);
  assert.equal(offers.get('b').stock, 2);
  assert.equal(offers.get('c').stock, null);
  assert.equal(offers.get('c').providerAvailable, true);
});

// ---------------------------------------------------------------------------
// Campos del comprador
// ---------------------------------------------------------------------------

test('playerFields: unión de claves, select con opciones y providerField por posición', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({
      product_id: 'ml-1',
      name: 'Mobile Legends 86 Diamonds',
      product_family_id: 'fam-ml',
      product_family_name: 'Mobile Legends',
      region: 'GLOBAL',
      target_fields: ['player_id', 'server_id'],
      target_schema: [
        { key: 'player_id', label: null, type: 'text', options: null },
        {
          key: 'server_id',
          label: null,
          type: 'select',
          options: [
            { value: 'os_asia', label: 'Asia' },
            { value: 'os.usa', label: 'América' },
          ],
        },
      ],
    }),
    item({
      product_id: 'ml-2',
      name: 'Mobile Legends 172 Diamonds',
      product_family_id: 'fam-ml',
      product_family_name: 'Mobile Legends',
      region: 'GLOBAL',
      target_fields: ['player_id', 'nickname'],
      target_schema: [{ key: 'nickname', label: 'Apodo', type: 'text', options: null }],
    }),
  ]);
  const game = mapping.games[0];
  assert.deepEqual(game.playerFields.map((field) => field.key), ['player_id', 'server_id', 'nickname']);
  assert.deepEqual(game.targetFields, ['player_id', 'server_id', 'nickname']);
  assert.equal(game.fieldSignatures, 2);

  const [playerId, server, nickname] = game.playerFields;
  assert.equal(playerId.label, 'ID de jugador');
  assert.equal(playerId.pattern, '^\\d{1,30}$');
  assert.equal(playerId.type, 'text');
  assert.equal(playerId.providerField, 'player_id');
  assert.equal(playerId.required, true);
  assert.equal(playerId.sensitive, false);
  assert.match(playerId.help, /no se puede recuperar/);

  assert.equal(server.type, 'select');
  assert.equal(server.label, 'Servidor / Zone ID');
  assert.deepEqual(server.options, [
    { value: 'os_asia', label: 'Asia' },
    { value: 'os.usa', label: 'América' },
  ]);
  assert.equal(server.pattern, '^(os_asia|os\\.usa)$');
  assert.ok(new RegExp(server.pattern).test('os.usa'));
  assert.ok(!new RegExp(server.pattern).test('osXusa'));
  assert.equal(server.providerField, 'player_id2');

  assert.equal(nickname.label, 'Apodo');
  assert.equal(nickname.pattern, '^.{1,120}$');
  assert.equal(nickname.providerField, null);

  // Cada producto manda sólo sus propias claves.
  const offers = new Map(game.offers.map((offer) => [offer.productId, offer]));
  assert.deepEqual(offers.get('ml-1').targetFields, ['player_id', 'server_id']);
  assert.deepEqual(offers.get('ml-2').targetFields, ['player_id', 'nickname']);
});

test('Roblox por usuario: traduce etiquetas y opciones al español manteniendo value="si" y acepta usuarios válidos como layansadas', () => {
  const existingDirty = [
    {
      key: 'player_id',
      label: 'Username Roblox',
      pattern: '^\\d{1,30}$',
      help: 'Revisa este dato antes de pagar: una entrega al identificador equivocado no se puede recuperar.',
      placeholder: '',
      type: 'text',
      providerField: 'player_id',
      required: true,
      sensitive: false,
    },
    {
      key: 'additional_information',
      label: 'Verifikasi 2 Langkah sudah aktif',
      pattern: '^(si)$',
      help: 'Revisa este dato antes de pagar: una entrega al identificador equivocado no se puede recuperar.',
      placeholder: '',
      type: 'select',
      providerField: 'player_id2',
      required: true,
      sensitive: false,
      options: [{ value: 'si', label: 'Sí / Yes' }],
    },
  ];

  const mapping = sync.mapCentralOneCatalog(
    [
      item({
        product_id: 'roblox-100',
        name: 'Roblox por usuario · 100 Robux',
        product_family_id: 'roblox-por-usuario',
        product_family_name: 'Roblox por usuario',
        region: 'GLOBAL',
        target_fields: ['player_id', 'additional_information'],
        target_schema: [
          { key: 'player_id', label: 'Username Roblox', type: 'text', options: null },
          {
            key: 'additional_information',
            label: 'Verifikasi 2 Langkah sudah aktif',
            type: 'select',
            options: [{ value: 'si', label: 'Sí / Yes' }],
          },
        ],
      }),
    ],
    [],
    { games: new Map([['co-topup-roblox-por-usuario-global', { playerFields: existingDirty }]]) }
  );

  const game = mapping.games[0];
  assert.equal(game.id, 'co-topup-roblox-por-usuario-global');
  assert.equal(game.playerFields.length, 2);

  const [userField, twoFaField] = game.playerFields;
  assert.equal(userField.key, 'player_id');
  assert.equal(userField.label, 'Usuario de Roblox');
  assert.equal(userField.placeholder, 'Usuario de Roblox');
  assert.equal(userField.type, 'text');
  assert.ok(!/username\s+roblox/i.test(userField.label));

  const userRe = new RegExp(userField.pattern);
  assert.equal(userRe.test('layansadas'), true);
  assert.equal(userRe.test('User_123'), true);
  assert.equal(userRe.test('user.name_99'), true);
  assert.equal(userRe.test('ab'), false);

  assert.equal(twoFaField.key, 'additional_information');
  assert.equal(twoFaField.label, '¿Verificación en 2 pasos activa?');
  assert.equal(twoFaField.placeholder, 'Selecciona una opción');
  assert.equal(twoFaField.type, 'select');
  assert.ok(!/verifikasi/i.test(twoFaField.label));
  assert.deepEqual(twoFaField.options, [{ value: 'si', label: 'Sí, la tengo activa' }]);
  assert.equal(twoFaField.pattern, '^(si)$');
});

test('playerFields: conserva lo editado por el admin y quita lo que el proveedor ya no pide', () => {
  const existing = [
    {
      key: 'player_id',
      label: 'Tu UID',
      pattern: '^\\d{6,12}$',
      help: 'Ayuda del admin',
      placeholder: 'Ej: 123',
      type: 'text',
      providerField: 'player_id',
      required: true,
      sensitive: false,
    },
    {
      key: 'zone_id',
      label: 'Zona',
      pattern: '^\\d+$',
      help: '',
      placeholder: '',
      type: 'text',
      providerField: 'player_id2',
      required: true,
      sensitive: false,
    },
    {
      key: 'nota',
      label: 'Nota para el equipo',
      pattern: '^.{0,200}$',
      help: '',
      placeholder: '',
      type: 'text',
      providerField: 'player_id',
      required: false,
      sensitive: false,
    },
  ];
  const fields = sync.buildCentralOnePlayerFields(
    [{ key: 'player_id', label: null, type: 'text', options: null }],
    existing,
    ['player_id', 'zone_id']
  );
  assert.deepEqual(fields.map((field) => field.key), ['player_id', 'nota']);
  assert.equal(fields[0].label, 'Tu UID');
  assert.equal(fields[0].pattern, '^\\d{6,12}$');
  assert.equal(fields[0].help, 'Ayuda del admin');
  assert.equal(fields[0].placeholder, 'Ej: 123');
  assert.equal(fields[1].providerField, null, 'el campo del admin no le roba player_id al del proveedor');
  assert.equal(fields[1].required, false);
});

// ---------------------------------------------------------------------------
// Clasificación
// ---------------------------------------------------------------------------

test('classifyCentralOneKind: level_up, special y package', () => {
  const cases = [
    ['100 Diamantes', 'package'],
    ['520 + 52 Diamonds', 'package'],
    ['Gold 645', 'package'],
    ['Level Up 6', 'level_up'],
    ['Subida de nivel 10', 'level_up'],
    ['Paquete Nivel 15', 'level_up'],
    ['Lvl 30', 'level_up'],
    ['Level Up Pass', 'special'],
    ['Weekly Membership', 'special'],
    ['Monthly Membership', 'special'],
    ['Booyah Pass', 'special'],
    ['Elite Bundle 5', 'special'],
    ['Cofre misterioso', 'special'],
    ['Diamantes', 'special'],
  ];
  for (const [label, kind] of cases) {
    assert.equal(sync.classifyCentralOneKind(label, 'topup'), kind, label);
  }
  assert.equal(sync.classifyCentralOneKind('10 USD', 'gift_card'), 'special');
});

test('isFreeFireCard: sólo tarjetas semanales/mensuales de Free Fire', () => {
  assert.equal(sync.isFreeFireCard('Free Fire', 'Weekly Membership'), true);
  assert.equal(sync.isFreeFireCard('Free Fire', 'Monthly Membership'), true);
  assert.equal(sync.isFreeFireCard('FreeFire', 'Tarjeta básica semanal'), true);
  assert.equal(sync.isFreeFireCard('Free Fire', 'Tarjeta Mensual'), true);
  assert.equal(sync.isFreeFireCard('Free Fire', '100 Diamantes'), false);
  assert.equal(sync.isFreeFireCard('Free Fire', 'Booyah Pass'), false);
  assert.equal(sync.isFreeFireCard('Blood Strike', 'Weekly Pass'), false);
});

test('centralOneOfferLabel quita el nombre del juego', () => {
  assert.equal(sync.centralOneOfferLabel('Free Fire (BR) · 110 Diamantes', 'Free Fire'), '110 Diamantes');
  assert.equal(sync.centralOneOfferLabel('Free Fire 110 Diamantes', 'Free Fire'), '110 Diamantes');
  assert.equal(
    sync.centralOneOfferLabel('Free Fire 110 Diamantes (100 + 10% de bono) · PIN', 'Free Fire'),
    '110 Diamantes (100 + 10% de bono) · PIN'
  );
  assert.equal(sync.centralOneOfferLabel('1 USD · USDT', 'Binance'), '1 USD · USDT');
});

test('visibleInLatam: LATAM/GLOBAL/países visibles, US sólo en gift cards y SG bloqueado', () => {
  assert.equal(sync.visibleInLatam('topup', 'Free Fire', null, 'LATAM'), true);
  assert.equal(sync.visibleInLatam('topup', 'Free Fire', null, 'BR'), true);
  assert.equal(sync.visibleInLatam('topup', 'PUBG Mobile', null, 'GLOBAL'), true);
  assert.equal(sync.visibleInLatam('topup', 'Mobile Legends (GLOBAL)', null, 'GLOBAL'), true);
  assert.equal(sync.visibleInLatam('topup', 'Mobile Legends (SG)', null, 'SG'), false);
  assert.equal(sync.visibleInLatam('topup', 'PUBG Mobile', null, 'US'), false);
  assert.equal(sync.visibleInLatam('gift_card', 'Google Play', null, 'US'), true);
  assert.equal(sync.visibleInLatam('gift_card', 'Steam Wallet', null, 'EU'), false);
  assert.equal(sync.visibleInLatam('topup', 'Free Fire', null, 'ID'), false);
});

// ---------------------------------------------------------------------------
// Juego nuevo
// ---------------------------------------------------------------------------

test('newCentralOneGameDoc: el Free Fire LATAM nace apagado; los demás activos', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({ product_id: 'ff-100' }),
    item({
      product_id: 'bs-1',
      name: 'Blood Strike 100 Gold',
      region: 'GLOBAL',
      product_family_id: 'fam-bs',
      product_family_name: 'Blood Strike',
      target_fields: ['game_user_id'],
    }),
  ]);
  const ts = Timestamp.fromMillis(1_800_000_000_000);
  const ff = mapping.games.find((game) => game.isFreeFireLatam);
  const bs = mapping.games.find((game) => !game.isFreeFireLatam);

  const ffDoc = sync.newCentralOneGameDoc(ff, { provider: 'centralone' }, sync.pickKnownGamePresentation(ff), ts);
  assert.equal(ffDoc.active, false);
  assert.equal(ffDoc.name, 'Free Fire');
  assert.equal(ffDoc.shortName, 'Free Fire');
  assert.equal(ffDoc.currencyLabel, 'Diamantes');
  assert.equal(ffDoc.provider, 'centralone');
  assert.equal(ffDoc.playerIdLabel, 'ID de jugador');

  const bsDoc = sync.newCentralOneGameDoc(bs, {}, sync.pickKnownGamePresentation(bs), ts);
  assert.equal(bsDoc.active, true);
  assert.equal(bsDoc.sortOrder, 100000200);
  assert.equal(bsDoc.currencyLabel, 'Oro');
  assert.equal(sync.pickKnownGamePresentation({ ...bs, familyName: 'Juego Nuevo' }), null);
});

// ---------------------------------------------------------------------------
// Freno de seguridad
// ---------------------------------------------------------------------------

test('centralOneSanityCheck: catálogo vacío, sospechoso y familia sin categorías', () => {
  assert.equal(
    sync.centralOneSanityCheck({
      itemsReceived: 0,
      mappedByFamily: { topup: 0, gift_card: 0 },
      activeByFamily: { topup: 0, gift_card: 0 },
    }).abort,
    'empty_catalog'
  );
  assert.equal(
    sync.centralOneSanityCheck({
      itemsReceived: 500,
      mappedByFamily: { topup: 10, gift_card: 40 },
      activeByFamily: { topup: 30, gift_card: 40 },
    }).abort,
    'catalog_suspicious'
  );
  const noGift = sync.centralOneSanityCheck({
    itemsReceived: 500,
    mappedByFamily: { topup: 40, gift_card: 0 },
    activeByFamily: { topup: 40, gift_card: 10 },
  });
  assert.equal(noGift.abort, null);
  assert.deepEqual(noGift.skipRemoval, ['gift_card']);
  // Primera sync: nada activo todavía, nada que comparar.
  const first = sync.centralOneSanityCheck({
    itemsReceived: 500,
    mappedByFamily: { topup: 1, gift_card: 1 },
    activeByFamily: { topup: 0, gift_card: 0 },
  });
  assert.deepEqual(first, { abort: null, message: null, skipRemoval: [] });
  // Por debajo del umbral de 20 juegos activos no se frena.
  assert.equal(
    sync.centralOneSanityCheck({
      itemsReceived: 10,
      mappedByFamily: { topup: 1, gift_card: 1 },
      activeByFamily: { topup: 19, gift_card: 0 },
    }).abort,
    null
  );
});

// ---------------------------------------------------------------------------
// Extras de Free Fire
// ---------------------------------------------------------------------------

const PKG_LVL6 = '00147efa-cc79-4767-8306-9b5dc45e2757';
const PKG_LVL10 = '0d351e69-6360-42bc-9b83-94de2c26b4be';
const PKG_BOOYAH = '7eed3f72-b3fb-45e6-b8e5-9503e4aafcfa';

function seededFreeFire() {
  return [
    { id: 'ff-d-100', gameId: 'free-fire', calls: [{ packageId: 1, quantity: 1 }], kind: 'package' },
    {
      id: 'ff-co-nivel-6',
      gameId: 'free-fire',
      sku: 'FF-CO-NIVEL-6',
      name: 'Paquete Subida de Nivel 6',
      kind: 'level_up',
      provider: 'centralone',
      priceUsd: 0.4,
      costUsd: 0.2018,
      sortOrder: 201,
      calls: [{ packageId: PKG_LVL6, quantity: 1, provider: 'centralone' }],
      providerSyncedAt: 'no-debe-copiarse',
      createdAt: 'viejo',
    },
    {
      id: 'ff-co-nivel-10',
      gameId: 'free-fire',
      sku: 'FF-CO-NIVEL-10',
      name: 'Paquete Subida de Nivel 10',
      kind: 'level_up',
      provider: 'centralone',
      priceUsd: 0.6,
      sortOrder: 202,
      calls: [{ packageId: PKG_LVL10, quantity: 1, provider: 'centralone' }],
    },
    {
      id: 'ff-m-pase-booyah',
      gameId: 'free-fire',
      sku: 'FF-M-BOOYAH',
      name: 'Pase Booyah Premium',
      kind: 'special',
      provider: 'centralone',
      priceUsd: 3.3,
      sortOrder: 110,
      // El doc vivo perdió `provider` en su call.
      calls: [{ packageId: PKG_BOOYAH, quantity: 1 }],
    },
    {
      id: 'ff-co-nivel-completo',
      gameId: 'free-fire',
      sku: 'FF-CO-NIVEL-ALL',
      name: 'Subida de Nivel Completo (6 al 30)',
      kind: 'level_up',
      provider: 'centralone',
      priceUsd: 3.4,
      sortOrder: 200,
      calls: [
        { packageId: PKG_LVL6, quantity: 1, provider: 'centralone' },
        { packageId: PKG_LVL10, quantity: 1, provider: 'centralone' },
      ],
    },
  ];
}

function freeFirePlan(offers) {
  return { id: ffLatamId, targetFields: ['player_id'], offers };
}

function offer(productId, label, kind, extra = {}) {
  return {
    docId: `${ffLatamId}--${productId}`,
    productId,
    sku: `CO-TOP-${productId}`,
    label,
    description: '',
    costUsd: 1,
    stock: 7,
    providerAvailable: true,
    kind,
    amount: 0,
    bonus: 0,
    targetFields: ['player_id'],
    isFreeFireCard: false,
    sortOrder: 99,
    badge: null,
    deliveryEtaMinutes: 2,
    ...extra,
  };
}

const PRICING = { marginPercent: 20, roundToUsd: 0.05 };

test('planFreeFireExtras: sin Free Fire LATAM no hace nada', () => {
  const plan = sync.planFreeFireExtras({
    freeFire: null,
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker: new Set(),
    pricing: PRICING,
    timestamp: 'ts',
  });
  assert.deepEqual(plan.creates, []);
  assert.equal(plan.notes.length, 1);
});

test('planFreeFireExtras: añade pases y niveles sin duplicar packageIds; tarjetas apagadas', () => {
  const plan = sync.planFreeFireExtras({
    freeFire: freeFirePlan([
      offer(PKG_LVL6, 'Level Up 6', 'level_up', { amount: 6 }),
      offer('lvl-40', 'Level Up 40', 'level_up', { amount: 40, costUsd: 0.5 }),
      offer('week', 'Tarjeta Semanal', 'special', { isFreeFireCard: true, costUsd: 1.8 }),
      offer(PKG_BOOYAH, 'Booyah Pass', 'special'),
      offer('dm-100', '100 Diamantes', 'package', { amount: 100 }),
    ]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker: new Set(),
    pricing: PRICING,
    timestamp: 'ts',
  });
  const ids = plan.creates.map((extra) => extra.id).sort();
  assert.deepEqual(ids, [
    `${ffLatamId}--nivel-completo`,
    'free-fire--co-lvl-40',
    'free-fire--co-week',
    `freefire-id--co-${PKG_BOOYAH}`,
    `freefire-id--co-${PKG_LVL6}`,
    'freefire-id--co-lvl-40',
    'freefire-id--co-nivel-completo',
    'freefire-id--co-week',
    'freefire-id--ff-co-nivel-10',
  ].sort());

  const byId = new Map(plan.creates.map((extra) => [extra.id, extra]));
  const lvl40 = byId.get('free-fire--co-lvl-40').data;
  assert.equal(lvl40.gameId, 'free-fire');
  assert.equal(lvl40.provider, 'centralone');
  assert.equal(lvl40.kind, 'level_up');
  assert.equal(lvl40.sortOrder, 40);
  assert.equal(lvl40.centralOneExtra, true);
  assert.equal(lvl40.centralOneLinkedAt, 'ts');
  assert.equal(lvl40.providerOfferId, 'lvl-40');
  assert.equal(lvl40.priceUsd, 0.6);
  assert.equal(lvl40.active, true);
  assert.equal(lvl40.adminDisabled, false);
  assert.equal('providerSyncedAt' in lvl40, false, 'sin providerSyncedAt para que markRemoved no lo toque');
  assert.equal('targetFields' in lvl40, false, 'los extras de Inefable usan la heurística por slug');
  assert.deepEqual(lvl40.calls, [{ packageId: 'lvl-40', quantity: 1, provider: 'centralone' }]);

  const week = byId.get('freefire-id--co-week').data;
  assert.equal(week.active, false);
  assert.equal(week.adminDisabled, true);
  assert.ok(week.sortOrder >= 900);

  // Combo clonado: en freefire-id sin targetFields, en el juego CO con ellos.
  const comboId = byId.get('freefire-id--co-nivel-completo').data;
  assert.equal(comboId.gameId, 'freefire-id');
  assert.equal(comboId.priceUsd, 3.4);
  assert.equal(comboId.kind, 'level_up');
  assert.equal(comboId.sortOrder, 200);
  assert.equal(comboId.calls.length, 2);
  assert.equal(comboId.centralOneExtra, true);
  const comboCo = byId.get(`${ffLatamId}--nivel-completo`).data;
  assert.equal(comboCo.gameId, ffLatamId);
  assert.deepEqual(comboCo.targetFields, ['player_id']);
  assert.ok(comboCo.calls.every((call) => call.provider === 'centralone' && call.targetFields[0] === 'player_id'));
  assert.equal('providerSyncedAt' in comboCo, false);

  // d) no duplica lo que b) ya cubrió (nivel 6 y Booyah) pero sí copia el
  // nivel 10, que Central One no trae en este catálogo.
  assert.equal(byId.has('freefire-id--ff-co-nivel-6'), false);
  assert.equal(byId.has('freefire-id--ff-m-pase-booyah'), false);
  assert.equal(byId.get('freefire-id--ff-co-nivel-10').source, 'clone');
  // A `free-fire` nunca se le copia nada suyo ni se le tocan sus productos.
  const seededIds = new Set(seededFreeFire().map((product) => product.id));
  assert.ok(plan.creates.every((extra) => !seededIds.has(extra.id)));
});

test('planFreeFireExtras: d) clona ff-co-nivel-* y el pase Booyah a freefire-id', () => {
  const plan = sync.planFreeFireExtras({
    freeFire: freeFirePlan([offer('dm-100', '100 Diamantes', 'package', { amount: 100 })]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker: new Set(),
    pricing: PRICING,
    timestamp: 'ts',
  });
  const byId = new Map(plan.creates.map((extra) => [extra.id, extra]));
  assert.deepEqual(
    plan.creates.filter((extra) => extra.source === 'clone').map((extra) => extra.id).sort(),
    ['freefire-id--ff-co-nivel-10', 'freefire-id--ff-co-nivel-6', 'freefire-id--ff-m-pase-booyah']
  );
  assert.equal(byId.has('freefire-id--ff-co-nivel-completo'), false, 'el combo va por c), no por d)');
  const booyah = byId.get('freefire-id--ff-m-pase-booyah').data;
  assert.equal(booyah.gameId, 'freefire-id');
  assert.equal(booyah.priceUsd, 3.3);
  assert.deepEqual(booyah.calls, [{ packageId: PKG_BOOYAH, quantity: 1, provider: 'centralone' }]);
  const lvl6 = byId.get('freefire-id--ff-co-nivel-6').data;
  assert.equal(lvl6.createdAt, 'ts');
  assert.equal('providerSyncedAt' in lvl6, false);
  assert.equal('id' in lvl6, false);
});

test('planFreeFireExtras: respeta el marcador, lo existente y un juego inexistente', () => {
  const existing = [
    { id: `freefire-id--co-${PKG_LVL6}`, gameId: 'freefire-id', calls: [{ packageId: 'otra-cosa', quantity: 1 }] },
  ];
  const plan = sync.planFreeFireExtras({
    freeFire: freeFirePlan([offer(PKG_LVL6, 'Level Up 6', 'level_up', { amount: 6 }), offer('lvl-40', 'Level Up 40', 'level_up', { amount: 40 })]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': existing },
    existingIds: new Set([`${ffLatamId}--nivel-completo`]),
    marker: new Set(['free-fire--co-lvl-40', 'freefire-id--co-nivel-completo']),
    pricing: PRICING,
    timestamp: 'ts',
  });
  const ids = plan.creates.map((extra) => extra.id);
  assert.ok(!ids.includes('free-fire--co-lvl-40'), 'lo que está en el marcador no se recrea');
  assert.ok(!ids.includes('freefire-id--co-nivel-completo'));
  assert.ok(!ids.includes(`${ffLatamId}--nivel-completo`), 'no pisa un doc existente');
  assert.ok(!ids.includes(`freefire-id--co-${PKG_LVL6}`), 'no pisa un doc existente del juego');
  assert.ok(ids.includes('freefire-id--co-lvl-40'));

  const missing = sync.planFreeFireExtras({
    freeFire: freeFirePlan([offer('lvl-40', 'Level Up 40', 'level_up', { amount: 40 })]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': null },
    existingIds: new Set(),
    marker: new Set(),
    pricing: PRICING,
    timestamp: 'ts',
  });
  assert.ok(missing.creates.every((extra) => extra.gameId !== 'freefire-id'));
  assert.ok(missing.notes.some((note) => note.includes('freefire-id')));
});

test('planFreeFireExtras: un extra borrado por el admin no vuelve con otro id (b ↔ d)', () => {
  // b) creó `freefire-id--co-<lvl6>` y el admin lo borró: d) no debe clonar
  // `ff-co-nivel-6` (mismo packageId) a `freefire-id--ff-co-nivel-6`.
  const marker = new Set([`freefire-id--co-${PKG_LVL6}`]);
  const withOffer = sync.planFreeFireExtras({
    freeFire: freeFirePlan([offer(PKG_LVL6, 'Level Up 6', 'level_up', { amount: 6 })]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker,
    pricing: PRICING,
    timestamp: 'ts',
  });
  const ids = withOffer.creates.map((extra) => extra.id);
  assert.ok(!ids.includes(`freefire-id--co-${PKG_LVL6}`));
  assert.ok(!ids.includes('freefire-id--ff-co-nivel-6'), 'd) respeta lo que b) creó y el admin borró');

  // Aunque la oferta ya no venga en el catálogo, el marcador sigue cubriendo.
  const withoutOffer = sync.planFreeFireExtras({
    freeFire: freeFirePlan([]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker,
    pricing: PRICING,
    timestamp: 'ts',
  });
  assert.ok(!withoutOffer.creates.some((extra) => extra.id === 'freefire-id--ff-co-nivel-6'));

  // Al revés: d) clonó `ff-co-nivel-6`, el admin lo borró y ahora Central One
  // trae esa oferta: b) no la crea como `freefire-id--co-<lvl6>`.
  const reverse = sync.planFreeFireExtras({
    freeFire: freeFirePlan([offer(PKG_LVL6, 'Level Up 6', 'level_up', { amount: 6 })]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker: new Set(['freefire-id--ff-co-nivel-6']),
    pricing: PRICING,
    timestamp: 'ts',
  });
  assert.ok(!reverse.creates.some((extra) => extra.id === `freefire-id--co-${PKG_LVL6}`));
  assert.ok(!reverse.creates.some((extra) => extra.id === 'freefire-id--ff-co-nivel-6'));
});

test('planFreeFireExtras: una oferta sin stock en Central One no se crea (ni se clona) hasta que vuelva', () => {
  const plan = sync.planFreeFireExtras({
    freeFire: freeFirePlan([
      offer(PKG_LVL6, 'Level Up 6', 'level_up', { amount: 6, stock: 0, providerAvailable: false }),
      offer('lvl-40', 'Level Up 40', 'level_up', { amount: 40, stock: 0, providerAvailable: false }),
    ]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker: new Set(),
    pricing: PRICING,
    timestamp: 'ts',
  });
  const ids = plan.creates.map((extra) => extra.id);
  assert.ok(!ids.includes('free-fire--co-lvl-40'));
  assert.ok(!ids.includes('freefire-id--co-lvl-40'));
  assert.ok(!ids.includes(`freefire-id--co-${PKG_LVL6}`));
  assert.ok(!ids.includes('freefire-id--ff-co-nivel-6'), 'tampoco se clona algo que Central One no entrega');
  assert.ok(plan.notes.some((note) => note.includes('lvl-40')));

  // Con stock de nuevo (no quedó en el marcador) se crea.
  const later = sync.planFreeFireExtras({
    freeFire: freeFirePlan([offer('lvl-40', 'Level Up 40', 'level_up', { amount: 40 })]),
    baseFreeFireProducts: { 'free-fire': seededFreeFire(), 'freefire-id': [] },
    existingIds: new Set(),
    marker: new Set(),
    pricing: PRICING,
    timestamp: 'ts',
  });
  assert.ok(later.creates.some((extra) => extra.id === 'free-fire--co-lvl-40'));
});

test('findExtrasAtLoss: extras activos cuyo costo alcanza el precio', () => {
  const baseFreeFireProducts = {
    'free-fire': [
      { id: 'free-fire--co-a', centralOneExtra: true, active: true, priceUsd: 1, calls: [{ packageId: 'a', quantity: 1 }] },
      { id: 'free-fire--co-b', centralOneExtra: true, active: true, priceUsd: 5, calls: [{ packageId: 'b', quantity: 1 }] },
      { id: 'free-fire--co-off', centralOneExtra: true, active: false, priceUsd: 0.5, calls: [{ packageId: 'a', quantity: 1 }] },
      { id: 'ff-co-nivel-6', active: true, priceUsd: 0.1, calls: [{ packageId: 'a', quantity: 1 }] },
    ],
    'freefire-id': [
      { id: 'freefire-id--co-nivel-completo', centralOneExtra: true, active: true, priceUsd: 2.5, calls: [{ packageId: 'a' }, { packageId: 'b' }] },
      { id: 'freefire-id--co-x', centralOneExtra: true, active: true, priceUsd: 0.1, calls: [{ packageId: 'desconocido' }] },
    ],
  };
  const offers = [
    { productId: 'a', costUsd: 1.2 },
    { productId: 'b', costUsd: 1.5 },
  ];
  assert.deepEqual(sync.findExtrasAtLoss(baseFreeFireProducts, offers), ['free-fire--co-a', 'freefire-id--co-nivel-completo']);
});

// ---------------------------------------------------------------------------
// Tests de Combos de Central One (Free Fire LATAM y Blood Strike)
// ---------------------------------------------------------------------------

test('planCentralOneCombos: Blood Strike genera únicamente el combo 425 Gold (860/1640/3360/8060 son nativos) con llamadas quantity: 1 y target_payload game_user_id', () => {
  const bloodStrikePlan = {
    id: 'co-topup-blood-strike-latam',
    familyName: 'Blood Strike',
    targetFields: ['game_user_id'],
    offers: [
      { productId: 'ebc6b685-9d50-4d42-9aae-48e8c089a793', label: '100 + 5 Gold', kind: 'package', amount: 100, costUsd: 0.7041, stock: null, providerAvailable: true },
      { productId: '35213545-bd4b-4e0b-8e76-b6ef476df25a', label: '300 + 20 Gold', kind: 'package', amount: 300, costUsd: 2.1172, stock: null, providerAvailable: true },
      { productId: 'a4600212-f5a1-40ab-805a-5a549c3b5fba', label: '500 + 40 Gold', kind: 'package', amount: 500, costUsd: 3.5278, stock: null, providerAvailable: true },
      { productId: '13f92eb4-f186-41d7-b4b0-432aa9b9f0d9', label: '1000 + 100 Gold', kind: 'package', amount: 1000, costUsd: 7.0555, stock: null, providerAvailable: true },
      { productId: '17b5a2e5-8820-440a-a8a5-b30913a6fad8', label: '2000 + 260 Gold', kind: 'package', amount: 2000, costUsd: 14.1112, stock: null, providerAvailable: true },
      { productId: '8f29be10-34de-456c-86e9-698353ede6bb', label: '5000 + 800 Gold', kind: 'package', amount: 5000, costUsd: 35.2753, stock: null, providerAvailable: true },
    ],
  };

  const result = sync.planCentralOneCombos({
    plan: bloodStrikePlan,
    specs: sync.BLOOD_STRIKE_COMBO_SPECS,
    targetGameId: bloodStrikePlan.id,
    existingProducts: new Map(),
    pricing: { marginPercent: 30, roundToUsd: 0.05 },
    timestamp: 'ts',
  });

  // 1. Debe generar únicamente el combo 425 Gold (860/1640/3360/8060 ya son nativos de 1 llamada)
  assert.equal(result.combos.length, 1);
  const ids = result.combos.map((c) => c.id);
  assert.deepEqual(ids, ['co-topup-blood-strike-latam--c-425']);

  // 2. Todas las llamadas deben tener estrictamente quantity: 1 y targetFields: ['game_user_id']
  for (const combo of result.combos) {
    assert.equal(combo.kind, 'combo');
    assert.equal(combo.provider, 'centralone');
    assert.deepEqual(combo.targetFields, ['game_user_id']);
    for (const call of combo.calls) {
      assert.equal(call.quantity, 1, `Combo ${combo.id} tiene llamada con quantity !== 1`);
      assert.equal(call.provider, 'centralone');
      assert.deepEqual(call.targetFields, ['game_user_id']);
    }
  }

  // 3. Verificación específica del combo 425 Gold (105 + 320)
  const c425 = result.combos.find((c) => c.id === 'co-topup-blood-strike-latam--c-425');
  assert.equal(c425.calls.length, 2);
  assert.equal(c425.calls[0].packageId, 'ebc6b685-9d50-4d42-9aae-48e8c089a793');
  assert.equal(c425.calls[0].quantity, 1);
  assert.equal(c425.calls[1].packageId, '35213545-bd4b-4e0b-8e76-b6ef476df25a');
  assert.equal(c425.calls[1].quantity, 1);
  assert.equal(c425.costUsd, 2.8213);
  assert.equal(c425.active, true);
});

test('planCentralOneCombos: Free Fire LATAM genera combos con regla estricta quantity: 1 (200+20 son 2 llamadas separadas)', () => {
  const freeFirePlan = {
    id: 'co-topup-free-fire-latam',
    familyName: 'Free Fire',
    targetFields: ['player_id'],
    offers: [
      { productId: 'ff-100', label: '110 Diamantes', kind: 'package', amount: 100, costUsd: 0.85, stock: null, providerAvailable: true },
      { productId: 'ff-310', label: '341 Diamantes', kind: 'package', amount: 310, costUsd: 2.50, stock: null, providerAvailable: true },
      { productId: 'ff-520', label: '572 Diamantes', kind: 'package', amount: 520, costUsd: 4.15, stock: null, providerAvailable: true },
      { productId: 'ff-1060', label: '1166 Diamantes', kind: 'package', amount: 1060, costUsd: 7.75, stock: null, providerAvailable: true },
      { productId: 'ff-2180', label: '2398 Diamantes', kind: 'package', amount: 2180, costUsd: 15.30, stock: null, providerAvailable: true },
      { productId: 'ff-5600', label: '6160 Diamantes', kind: 'package', amount: 5600, costUsd: 38.95, stock: null, providerAvailable: true },
    ],
  };

  const result = sync.planCentralOneCombos({
    plan: freeFirePlan,
    specs: sync.FREE_FIRE_LATAM_COMBO_SPECS,
    targetGameId: freeFirePlan.id,
    existingProducts: new Map(),
    pricing: { marginPercent: 20, roundToUsd: 0.05 },
    timestamp: 'ts',
  });

  // Genera los 7 combos de diamantes (220, 451, 682, 913, 1738, 3542, 8536)
  assert.equal(result.combos.length, 6);

  // Verificación estricta del primer combo (410 + 41 Diamantes):
  // Central One rechaza quantity > 1. Debe generar llamadas SEPARADAS con quantity: 1 cada una
  const c451 = result.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-451');
  assert.ok(c451);
  assert.equal(c451.calls.length, 2);
  assert.equal(c451.calls[0].packageId, 'ff-310');
  assert.equal(c451.calls[0].quantity, 1);
  assert.equal(c451.calls[1].packageId, 'ff-100');
  assert.equal(c451.calls[1].quantity, 1);
  assert.equal(c451.costUsd, 3.35); // 2.50 + 0.85

  // Verificación de combos superiores
  const c1738 = result.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-1738');
  assert.ok(c1738);
  assert.equal(c1738.calls.length, 2);
  assert.equal(c1738.calls[0].packageId, 'ff-1060');
  assert.equal(c1738.calls[0].quantity, 1);
  assert.equal(c1738.calls[1].packageId, 'ff-520');
  assert.equal(c1738.calls[1].quantity, 1);
  assert.equal(c1738.costUsd, 11.90); // 7.75 + 4.15

  const c8536 = result.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-8536');
  assert.ok(c8536);
  assert.equal(c8536.calls.length, 2);
  assert.equal(c8536.calls[0].packageId, 'ff-5600');
  assert.equal(c8536.calls[0].quantity, 1);
  assert.equal(c8536.calls[1].packageId, 'ff-2180');
  assert.equal(c8536.calls[1].quantity, 1);
  assert.equal(c8536.costUsd, 54.25); // 38.95 + 15.30
});

test('planCentralOneCombos: propagación de stock y protección de precios personalizados', () => {
  const freeFirePlan = {
    id: 'co-topup-free-fire-latam',
    familyName: 'Free Fire',
    targetFields: ['player_id'],
    offers: [
      { productId: 'ff-100', label: '110 Diamantes', kind: 'package', amount: 100, costUsd: 1.00, stock: null, providerAvailable: true },
      // 310 diamantes sin stock en Central One:
      { productId: 'ff-310', label: '341 Diamantes', kind: 'package', amount: 310, costUsd: 3.00, stock: 0, providerAvailable: false },
      { productId: 'ff-520', label: '572 Diamantes', kind: 'package', amount: 520, costUsd: 4.00, stock: null, providerAvailable: true },
    ],
  };

  const existingMap = new Map([
    // Combo 682 ya existe con precio fijado por el admin
    [
      'co-topup-free-fire-latam--c-682',
      { id: 'co-topup-free-fire-latam--c-682', priceUsd: 7.50, priceLocked: true, costUsd: 4.80 },
    ],
  ]);

  const result = sync.planCentralOneCombos({
    plan: freeFirePlan,
    specs: sync.FREE_FIRE_LATAM_COMBO_SPECS.slice(0, 2), // 451 y 682
    targetGameId: freeFirePlan.id,
    existingProducts: existingMap,
    pricing: { marginPercent: 20, roundToUsd: 0.05 },
    timestamp: 'ts',
  });

  // 1. Combo 682: respeta el precio fijado por el admin (7.50) porque costUsd (4.00 + 1.00 = 5.00) <= 7.50
  const c682 = result.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-682');
  assert.ok(c682);
  assert.equal(c682.costUsd, 5.00);
  assert.equal(c682.priceUsd, 7.50);
  assert.equal(c682.active, true);

  // 2. Combo 451: incluye ff-310 que no tiene stock -> combo marcado sin stock y active: false
  const c451 = result.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-451');
  assert.ok(c451);
  assert.equal(c451.stock, 0);
  assert.equal(c451.active, false);

  // 3. Si el costo supera al precio fijado, se recalcula para no vender a pérdida
  const lossMap = new Map([
    [
      'co-topup-free-fire-latam--c-682',
      { id: 'co-topup-free-fire-latam--c-682', priceUsd: 4.00, priceLocked: true, costUsd: 3.50 },
    ],
  ]);
  const resultLoss = sync.planCentralOneCombos({
    plan: freeFirePlan,
    specs: [sync.FREE_FIRE_LATAM_COMBO_SPECS[1]], // c-682
    targetGameId: freeFirePlan.id,
    existingProducts: lossMap,
    pricing: { marginPercent: 20, roundToUsd: 0.05 },
    timestamp: 'ts',
  });
  const c682Loss = resultLoss.combos[0];
  assert.equal(c682Loss.costUsd, 5.00);
  // Nuevo precio calculado con margen (costo 5.00 * 1.20 = 6.00) porque 5.00 > 4.00
  assert.ok(c682Loss.priceUsd > 5.00);

  // 4. Con priceLocked: false, recalcula al margen automático incluso si el precio previo era mayor
  const unlockedMap = new Map([
    [
      'co-topup-free-fire-latam--c-682',
      { id: 'co-topup-free-fire-latam--c-682', priceUsd: 7.50, priceLocked: false, costUsd: 4.80 },
    ],
  ]);
  const resultUnlocked = sync.planCentralOneCombos({
    plan: freeFirePlan,
    specs: [sync.FREE_FIRE_LATAM_COMBO_SPECS[1]], // c-682
    targetGameId: freeFirePlan.id,
    existingProducts: unlockedMap,
    pricing: { marginPercent: 20, roundToUsd: 0.05 },
    timestamp: 'ts',
  });
  const c682Unlocked = resultUnlocked.combos[0];
  assert.equal(c682Unlocked.priceLocked, false);
  assert.equal(c682Unlocked.priceUsd, 6.20);
});

test('Free Fire LATAM Pase Booyah: mapea el estándar como Pase Booyah, Norte limitado y descarta Sur', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({
      product_id: '93b813f6-829f-474c-b496-f1172a1e92b7',
      product_family_id: 'free-fire',
      sku: 'FF-RP-BOOYAH-NORTE',
      name: 'Pase Booyah LATAM (Norte)',
      reseller_price: '0.8269',
      available_stock: 203,
    }),
    item({
      product_id: 'e645430f-b142-46b4-885f-37a11cd2f236',
      product_family_id: 'free-fire',
      sku: 'FF-RP-BOOYAH-SUR',
      name: 'Free Fire LATAM Sur · Pase Booyah',
      reseller_price: '0.8269',
      available_stock: 176,
    }),
    item({
      product_id: '7eed3f72-b3fb-45e6-b8e5-9503e4aafcfa',
      product_family_id: 'free-fire',
      sku: '4-FF-BOOYAH',
      name: 'Pase Booyah Premium de Free fire',
      reseller_price: '1.6645',
      available_stock: null,
    }),
    item({
      product_id: '7de9a2ec-3c07-4a45-abc2-4c5ced4065e7',
      product_family_id: 'free-fire',
      sku: 'TOPUP-FREEFIRE-BR-FREEFIRE-BR-BOOY-ZM0UL',
      name: 'Free Fire (BR) · Pase Booyah Premium Plus',
      region: 'BR',
      market: 'global',
      reseller_price: '4.4828',
      target_fields: ['game_user_id'],
      available_stock: null,
    }),
  ]);

  const ff = mapping.games.find((game) => game.id === 'co-topup-free-fire-latam');
  assert.ok(ff, 'debe existir el plan co-topup-free-fire-latam');
  assert.equal(ff.offers.length, 2, 'debe conservar Norte y estándar y descartar Sur');
  assert.equal(mapping.skipped.free_fire_sur, 1, 'debe registrar la variante Sur como descartada');

  const byProductId = new Map(ff.offers.map((offer) => [offer.productId, offer]));
  const norte = byProductId.get('93b813f6-829f-474c-b496-f1172a1e92b7');
  const sur = byProductId.get('e645430f-b142-46b4-885f-37a11cd2f236');
  const premium = byProductId.get('7eed3f72-b3fb-45e6-b8e5-9503e4aafcfa');

  assert.equal(norte.label, 'Pase Booyah Premium');
  assert.equal(norte.badge, 'LIMITADO');
  assert.equal(norte.stock, 203);
  assert.equal(norte.providerAvailable, true);

  assert.equal(sur, undefined);

  assert.equal(premium.label, 'Pase Booyah');
  assert.equal(premium.badge, null);
  assert.equal(premium.stock, null);
  assert.equal(premium.providerAvailable, true);

  const br = mapping.games.find((game) => game.id === 'co-topup-free-fire-br');
  assert.equal(br.offers[0].label, 'Pase Booyah Premium Plus');

  const outOfStockMapping = sync.mapCentralOneCatalog([
    item({
      product_id: '93b813f6-829f-474c-b496-f1172a1e92b7',
      product_family_id: 'free-fire',
      sku: 'FF-RP-BOOYAH-NORTE',
      name: 'Pase Booyah LATAM (Norte)',
      reseller_price: '0.8269',
      available_stock: 0,
      in_stock: false,
    }),
    item({
      product_id: 'e645430f-b142-46b4-885f-37a11cd2f236',
      product_family_id: 'free-fire',
      sku: 'FF-RP-BOOYAH-SUR',
      name: 'Pase Booyah LATAM (Sur)',
      reseller_price: '0.8269',
      available_stock: 15,
    }),
    item({
      product_id: '7eed3f72-b3fb-45e6-b8e5-9503e4aafcfa',
      product_family_id: 'free-fire',
      sku: '4-FF-BOOYAH',
      name: 'Pase Booyah Premium de Free fire',
      reseller_price: '1.6645',
      available_stock: null,
    }),
  ]);
  const ffOut = outOfStockMapping.games.find((game) => game.id === 'co-topup-free-fire-latam');
  const outById = new Map(ffOut.offers.map((offer) => [offer.productId, offer]));
  assert.equal(outById.get('93b813f6-829f-474c-b496-f1172a1e92b7').providerAvailable, false);
  assert.equal(outById.get('93b813f6-829f-474c-b496-f1172a1e92b7').stock, 0);
  assert.equal(outById.get('93b813f6-829f-474c-b496-f1172a1e92b7').badge, 'LIMITADO');
  assert.equal(outOfStockMapping.skipped.free_fire_sur, 1);
  assert.equal(outById.get('e645430f-b142-46b4-885f-37a11cd2f236'), undefined);
  assert.equal(outById.get('7eed3f72-b3fb-45e6-b8e5-9503e4aafcfa').providerAvailable, true);
});

test('newCentralOneGameDoc: si todas las ofertas llegan sin stock nace oculto por out_of_stock', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({
      product_id: 'ml-out-1',
      name: 'Mobile Legends · 112 Diamantes',
      product_family_id: 'mobile-legends',
      product_family_name: 'Mobile Legends',
      region: 'GLOBAL',
      in_stock: false,
      available_stock: 0,
    }),
    item({
      product_id: 'ml-sg-1',
      name: 'Mobile Legends (SG) · 55 Diamantes',
      product_family_id: 'mobile-legends',
      product_family_name: 'Mobile Legends',
      region: 'SG',
      in_stock: true,
    }),
  ]);
  assert.equal(mapping.games.length, 1, 'Singapur queda fuera del mapeo');
  const ml = mapping.games[0];
  assert.equal(ml.id, 'co-topup-mobile-legends-global');
  const doc = sync.newCentralOneGameDoc(ml, { productCount: 0 }, null, Timestamp.now());
  assert.equal(doc.active, false);
  assert.equal(doc.hiddenReason, 'out_of_stock');
});

test('shouldSkipEmptyNewCentralOneGame: omite juegos nuevos sin ofertas disponibles salvo si ya existen o son Free Fire LATAM', () => {
  const unavailableOffer = { providerAvailable: false };
  const availableOffer = { providerAvailable: true };

  assert.equal(
    sync.shouldSkipEmptyNewCentralOneGame(
      { isFreeFireLatam: false, offers: [unavailableOffer] },
      undefined
    ),
    true
  );
  assert.equal(
    sync.shouldSkipEmptyNewCentralOneGame(
      { isFreeFireLatam: false, offers: [unavailableOffer] },
      { id: 'co-topup-existing' }
    ),
    false
  );
  assert.equal(
    sync.shouldSkipEmptyNewCentralOneGame(
      { isFreeFireLatam: true, offers: [unavailableOffer] },
      undefined
    ),
    false
  );
  assert.equal(
    sync.shouldSkipEmptyNewCentralOneGame(
      { isFreeFireLatam: false, offers: [unavailableOffer, availableOffer] },
      undefined
    ),
    false
  );
});

test('mapCentralOneCatalog: PINs sin requires_target entran como gift_card PIN y no se descartan', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({
      product_id: 'ff-pin-110',
      name: 'Free Fire 110 Diamantes (100 + 10% de bono) · PIN',
      category: 'gaming_topup',
      requires_target: false,
      target_fields: [],
      target_schema: [],
      reseller_price: '0.6962',
    }),
    item({
      product_id: 'ff-pin-341',
      name: 'Free Fire 341 Diamantes (310 + 10% de bono) · PIN',
      category: 'gaming_topup',
      requires_target: false,
      target_fields: [],
      target_schema: [],
      reseller_price: '2.0785',
    }),
    item({
      product_id: 'ff-bad-notarget',
      name: 'Free Fire sin campos',
      category: 'gaming_topup',
      requires_target: true,
      target_fields: [],
      target_schema: [],
      reseller_price: '0.5000',
    }),
  ]);
  const pinGame = mapping.games.find((g) => g.family === 'gift_card');
  assert.ok(pinGame, 'crea la categoría gift_card para los PINs');
  assert.equal(pinGame.offers.length, 2, 'conserva cada denominación PIN LATAM sin colapsar');
  assert.equal(pinGame.offers[0].productId, 'ff-pin-110');
  assert.equal(pinGame.offers[0].label, '110 Diamantes (100 + 10% de bono) · PIN');
  assert.equal(pinGame.offers[0].badge, 'PIN');
  assert.deepEqual(pinGame.offers[0].targetFields, []);
  assert.equal(mapping.skipped.no_target, 1, 'topup con requires_target:true y sin campos sigue descartado');
});

test('deduplicationKeyForOffer: no colapsa packs/plataformas/monedas distintas y sí colapsa duplicados puros', () => {
  const k = (label, overrides = {}) =>
    sync.deduplicationKeyForOffer(
      {
        productId: 'p',
        kind: sync.classifyCentralOneKind(label, 'topup'),
        label,
        amount: sync.parseOfferAmount(label).amount ?? 0,
        bonus: sync.parseOfferAmount(label).bonus ?? 0,
        preserveDistinct: false,
        ...overrides,
      },
      'Tokens'
    );

  assert.notEqual(k('Anima Pack 1'), k('Breakthrough Pack 1'));
  assert.notEqual(k('(Android) 119 Rainbow Cards'), k('(iOS) 119 Rainbow Cards'));
  assert.notEqual(k('325 WOW Coins'), k('325 UC'));
  assert.notEqual(k('Account Evaluation Pack(S)'), k('Account Evaluation Pack(S+)'));
  assert.notEqual(k('Level 6'), k('6 Diamantes'));
  assert.equal(k('16 Tokens'), k('16 Tokens', { label: '16 Tokens' }));
  assert.equal(
    sync.deduplicationKeyForOffer(
      { productId: '1', kind: 'package', label: '16', amount: 16, bonus: 0, preserveDistinct: false },
      'Tokens'
    ),
    sync.deduplicationKeyForOffer(
      { productId: '2', kind: 'package', label: '16 Tokens', amount: 16, bonus: 0, preserveDistinct: false },
      'Tokens'
    )
  );
});

test('planFreeFireLevelUpCombo: suma exacta a 4 decimales y respeta priceLocked y adminDisabled', () => {
  const levels = [
    [6, 'lvl-6', 0.2524],
    [10, 'lvl-10', 0.4038],
    [15, 'lvl-15', 0.4038],
    [20, 'lvl-20', 0.4038],
    [25, 'lvl-25', 0.4038],
    [30, 'lvl-30', 0.6763],
  ];
  const makeOffers = (oosLevel = null) =>
    levels.map(([lvl, id, costUsd]) => ({
      docId: `co-topup-free-fire-latam--${id}`,
      productId: id,
      providerSku: id,
      sku: id,
      label: `Nivel ${lvl}`,
      description: '',
      costUsd,
      stock: lvl === oosLevel ? 0 : null,
      providerAvailable: lvl !== oosLevel,
      kind: 'level_up',
      amount: lvl,
      bonus: 0,
      targetFields: ['player_id'],
      isFreeFireCard: false,
      sortOrder: lvl,
      badge: null,
      deliveryEtaMinutes: 2,
    }));

  const combo = sync.planFreeFireLevelUpCombo({
    plan: { id: 'co-topup-free-fire-latam', targetFields: ['player_id'], offers: makeOffers() },
    existingProduct: { priceLocked: true, priceUsd: 3.5, adminDisabled: false },
    pricing: { marginPercent: 20, roundToUsd: 0.05 },
    timestamp: Timestamp.now(),
  });
  assert.equal(combo.costUsd, 2.5439);
  assert.equal(combo.priceUsd, 3.5, 'respeta priceLocked mientras cost <= priceUsd');
  assert.equal(combo.active, true);
  assert.equal(combo.inStock, true);
  assert.equal(combo.availability, 'in_stock');
  assert.equal(combo.calls.length, 6);

  const oosCombo = sync.planFreeFireLevelUpCombo({
    plan: { id: 'co-topup-free-fire-latam', targetFields: ['player_id'], offers: makeOffers(15) },
    existingProduct: { priceLocked: true, priceUsd: 2.0, adminDisabled: false },
    pricing: { marginPercent: 20, roundToUsd: 0.05 },
    timestamp: Timestamp.now(),
  });
  assert.equal(oosCombo.active, false);
  assert.equal(oosCombo.stock, 0);
  assert.equal(oosCombo.inStock, false);
  assert.equal(oosCombo.availability, 'out_of_stock');
  assert.ok(oosCombo.priceUsd > 2.5439, 'recalcula precio si cost supera al priceLocked');
});

test('applyMarginWithProfitFloor: garantiza piso de ganancia mínimo redondeando hacia arriba sin alterar applyMargin', () => {
  // Caso reportado: 100 diamantes con costo $0.6318 y margen 30%
  assert.equal(money.applyMargin(0.6318, 30, 0.01), 0.82);
  const price100 = money.applyMarginWithProfitFloor(0.6318, 30, 0.20, 0.01);
  assert.equal(price100, 0.84);
  assert.ok(money.round(price100 - 0.6318, 4) >= 0.20);

  // Caso donde el margen % ya supera el piso ($1.00 * 1.30 = $1.30 -> ganancia $0.30 >= $0.20)
  assert.equal(money.applyMarginWithProfitFloor(1.00, 30, 0.20, 0.01), 1.30);
  assert.equal(money.applyMargin(1.00, 30, 0.01), 1.30);

  // Redondeo hacia arriba al paso de 0.05
  assert.equal(money.applyMarginWithProfitFloor(0.6318, 30, 0.20, 0.05), 0.85);

  // Piso 0 o negativo mantiene el comportamiento exacto de applyMargin
  assert.equal(money.applyMarginWithProfitFloor(0.6318, 30, 0, 0.01), 0.82);
});

test('Free Fire diamantes: pisos base, priceLocked y exclusión de tarjetas/pases/nivel/otros juegos', () => {
  const ffPlan = { isFreeFireLatam: true, family: 'topup' };
  const basePairs = [
    [100, 0.20],
    [310, 0.60],
    [520, 1.00],
    [1060, 2.00],
    [2180, 4.00],
    [5600, 10.00],
  ];
  const bonusPairs = [
    [110, 0.20],
    [341, 0.60],
    [572, 1.00],
    [1166, 2.00],
    [2398, 4.00],
    [6160, 10.00],
  ];

  for (const [amount, expectedFloor] of [...basePairs, ...bonusPairs]) {
    assert.equal(
      sync.freeFireOfferProfitFloor(ffPlan, { kind: 'package', amount, isFreeFireCard: false, isPin: false }),
      expectedFloor,
      `piso esperado para amount ${amount}`
    );
  }

  // Paquete 100 con costo $0.6318 y margen 30% -> $0.84 (ganancia >= $0.20)
  const floor100 = sync.freeFireOfferProfitFloor(ffPlan, { kind: 'package', amount: 100, isFreeFireCard: false, isPin: false });
  const res100 = sync.resolveCentralOnePrice({
    costUsd: 0.6318,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: floor100,
  });
  assert.equal(res100.priceUsd, 0.84);
  assert.ok(money.round(res100.priceUsd - 0.6318, 4) >= 0.20);

  // priceLocked por debajo de costo + piso ($0.83 < $0.8318) -> se recalcula a $0.84
  const lockedBelowFloor = sync.resolveCentralOnePrice({
    costUsd: 0.6318,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: floor100,
    currentPriceUsd: 0.83,
    priceLocked: true,
  });
  assert.equal(lockedBelowFloor.floorOverride, true);
  assert.equal(lockedBelowFloor.priceUsd, 0.84);

  // priceLocked >= costo + piso ($0.85 >= $0.8318) -> se respeta
  const lockedAboveFloor = sync.resolveCentralOnePrice({
    costUsd: 0.6318,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: floor100,
    currentPriceUsd: 0.85,
    priceLocked: true,
  });
  assert.equal(lockedAboveFloor.floorOverride, false);
  assert.equal(lockedAboveFloor.priceUsd, 0.85);

  // Exclusiones: tarjetas, pases, level_up, gift cards/PINs y otros juegos tienen piso 0
  assert.equal(sync.freeFireOfferProfitFloor(ffPlan, { kind: 'package', amount: 100, isFreeFireCard: true, isPin: false }), 0);
  assert.equal(sync.freeFireOfferProfitFloor(ffPlan, { kind: 'special', amount: 100, isFreeFireCard: false, isPin: false }), 0);
  assert.equal(sync.freeFireOfferProfitFloor(ffPlan, { kind: 'level_up', amount: 100, isFreeFireCard: false, isPin: false }), 0);
  assert.equal(sync.freeFireOfferProfitFloor(ffPlan, { kind: 'package', amount: 100, isFreeFireCard: false, isPin: true }), 0);
  assert.equal(sync.freeFireOfferProfitFloor({ isFreeFireLatam: false, family: 'topup' }, { kind: 'package', amount: 100, isFreeFireCard: false, isPin: false }), 0);
  assert.equal(sync.freeFireOfferProfitFloor({ isFreeFireLatam: true, family: 'gift_card' }, { kind: 'package', amount: 100, isFreeFireCard: false, isPin: false }), 0);

  // Producto no-Free Fire sin piso mantiene applyMargin ($0.6318 con 30% -> $0.82)
  const nonFfRes = sync.resolveCentralOnePrice({
    costUsd: 0.6318,
    marginPercent: 30,
    roundToUsd: 0.01,
    profitFloorUsd: sync.freeFireProductProfitFloor({
      gameId: 'co-topup-blood-strike-global',
      kind: 'package',
      amount: 100,
      name: '100 + 5 Gold',
    }),
  });
  assert.equal(nonFfRes.priceUsd, 0.82);
});

test('planCentralOneCombos: cada combo Free Fire usa su piso sumado (LATAM y freefire-id), respeta/corrige priceLocked y no toca Blood Strike', () => {
  // Costos elegidos para que costo * 1.30 < costo + piso en todos los combos
  const lowCostOffers = [
    { productId: 'ff-100', label: '110 Diamantes', kind: 'package', amount: 100, costUsd: 0.6318, stock: null, providerAvailable: true },
    { productId: 'ff-310', label: '341 Diamantes', kind: 'package', amount: 310, costUsd: 1.85, stock: null, providerAvailable: true },
    { productId: 'ff-520', label: '572 Diamantes', kind: 'package', amount: 520, costUsd: 3.10, stock: null, providerAvailable: true },
    { productId: 'ff-1060', label: '1166 Diamantes', kind: 'package', amount: 1060, costUsd: 6.20, stock: null, providerAvailable: true },
    { productId: 'ff-2180', label: '2398 Diamantes', kind: 'package', amount: 2180, costUsd: 12.50, stock: null, providerAvailable: true },
    { productId: 'ff-5600', label: '6160 Diamantes', kind: 'package', amount: 5600, costUsd: 31.00, stock: null, providerAvailable: true },
  ];

  const expectedFloors = {
    'c-451': 0.80,  // 310 (0.60) + 100 (0.20)
    'c-682': 1.20,  // 520 (1.00) + 100 (0.20)
    'c-913': 1.60,  // 520 (1.00) + 310 (0.60)
    'c-1738': 3.00, // 1060 (2.00) + 520 (1.00)
    'c-3542': 6.00, // 2180 (4.00) + 1060 (2.00)
    'c-8536': 14.00, // 5600 (10.00) + 2180 (4.00)
  };

  for (const targetGameId of ['co-topup-free-fire-latam', 'freefire-id']) {
    const result = sync.planCentralOneCombos({
      plan: { id: 'co-topup-free-fire-latam', familyName: 'Free Fire', targetFields: ['player_id'], offers: lowCostOffers },
      specs: sync.FREE_FIRE_LATAM_COMBO_SPECS,
      targetGameId,
      existingProducts: new Map(),
      pricing: { marginPercent: 30, roundToUsd: 0.01 },
      timestamp: 'ts',
    });
    assert.equal(result.combos.length, 6);

    for (const [suffix, floor] of Object.entries(expectedFloors)) {
      const id = targetGameId === 'freefire-id' ? `freefire-id--${suffix}` : `${targetGameId}--${suffix}`;
      const combo = result.combos.find((c) => c.id === id);
      assert.ok(combo, `falta combo ${id}`);
      const expectedPrice = money.roundUpTo(combo.costUsd + floor, 0.01);
      assert.equal(combo.priceUsd, expectedPrice, `${id}: precio con piso ${floor}`);
      assert.ok(money.round(combo.priceUsd - combo.costUsd, 4) >= floor, `${id}: ganancia >= ${floor}`);
    }
  }

  // priceLocked en combo: por debajo de costUsd + floor (pero > costUsd) se recalcula; >= costUsd + floor se respeta
  const existingCombos = new Map([
    ['co-topup-free-fire-latam--c-451', { id: 'co-topup-free-fire-latam--c-451', priceUsd: 3.10, priceLocked: true }], // cost=2.4818, min=3.2818
    ['co-topup-free-fire-latam--c-682', { id: 'co-topup-free-fire-latam--c-682', priceUsd: 5.50, priceLocked: true }], // cost=3.7318, min=4.9318
  ]);
  const lockedResult = sync.planCentralOneCombos({
    plan: { id: 'co-topup-free-fire-latam', familyName: 'Free Fire', targetFields: ['player_id'], offers: lowCostOffers },
    specs: sync.FREE_FIRE_LATAM_COMBO_SPECS.slice(0, 2),
    targetGameId: 'co-topup-free-fire-latam',
    existingProducts: existingCombos,
    pricing: { marginPercent: 30, roundToUsd: 0.01 },
    timestamp: 'ts',
  });
  assert.equal(lockedResult.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-451').priceUsd, 3.29);
  assert.equal(lockedResult.combos.find((c) => c.id === 'co-topup-free-fire-latam--c-682').priceUsd, 5.50);

  // Blood Strike también recibe piso de ganancia ($0.80 para c-425 = $0.20 + $0.60);
  // un juego sin tabla de pisos (ej. PUBG) mantiene applyMargin estándar.
  const bsPlan = {
    id: 'co-topup-blood-strike-global',
    familyName: 'Blood Strike',
    targetFields: ['game_user_id'],
    offers: [
      { productId: 'ebc6b685-9d50-4d42-9aae-48e8c089a793', label: '105 Gold', kind: 'package', amount: 105, costUsd: 0.6318, stock: null, providerAvailable: true },
      { productId: '35213545-bd4b-4e0b-8e76-b6ef476df25a', label: '320 Gold', kind: 'package', amount: 320, costUsd: 1.85, stock: null, providerAvailable: true },
    ],
  };
  const bsCombos = sync.planCentralOneCombos({
    plan: bsPlan,
    specs: [sync.BLOOD_STRIKE_COMBO_SPECS[0]],
    targetGameId: 'co-topup-blood-strike-global',
    existingProducts: new Map(),
    pricing: { marginPercent: 30, roundToUsd: 0.01 },
    timestamp: 'ts',
  });
  assert.equal(bsCombos.combos[0].costUsd, 2.4818);
  assert.equal(bsCombos.combos[0].priceUsd, money.roundUpTo(2.4818 + 0.80, 0.01));
});

test('Blood Strike: pisos de ganancia ($0.20/100 base), 30% cuando lo supera, rompe priceLocked bajo y preserva especiales bloqueados', () => {
  const bsPlan = { id: 'co-topup-blood-strike-global', familyName: 'Blood Strike', isFreeFireLatam: false, family: 'topup' };

  // (a) costUsd * 1.30 supera costo + piso -> usa 30% (105 BC a $0.7174: 30% = $0.93 > $0.92)
  const policy105 = sync.centralOneOfferProfitPolicy(bsPlan, { kind: 'package', amount: 105, isFreeFireCard: false, isPin: false });
  assert.deepEqual(policy105, { profitFloorUsd: 0.20, enforceFloorOnLocked: true });
  const res105Live = sync.resolveCentralOnePrice({
    costUsd: 0.7174,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...policy105,
  });
  assert.equal(res105Live.priceUsd, 0.93);

  // (b) costUsd * 1.30 cae por debajo de costo + piso -> respeta costo + piso (105 BC a $0.6318: 30% = $0.82 < $0.84)
  const res105Low = sync.resolveCentralOnePrice({
    costUsd: 0.6318,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...policy105,
  });
  assert.equal(res105Low.priceUsd, 0.84);
  assert.ok(money.round(res105Low.priceUsd - 0.6318, 4) >= 0.20);

  // Denominaciones proporcionales nuevas (ej. 645 BC -> $1.20, 860 BC -> $1.60, 1640 BC -> $3.00, 3360 BC -> $6.00, 8060 BC -> $14.00)
  assert.equal(sync.bloodStrikeBaseProfitFloor(645), 1.20);
  assert.equal(sync.bloodStrikeBaseProfitFloor(860), 1.60);
  assert.equal(sync.bloodStrikeBaseProfitFloor(1640), 3.00);
  assert.equal(sync.bloodStrikeBaseProfitFloor(3360), 6.00);
  assert.equal(sync.bloodStrikeBaseProfitFloor(8060), 14.00);
  assert.equal(sync.bloodStrikeBaseProfitFloor(58000), 100.00);

  // (c) priceLocked: true por debajo de costo + piso -> rompe el lock y sube al 30% (320 Oro: $2.75 < $2.1548 + $0.60)
  const policy320 = sync.centralOneOfferProfitPolicy(bsPlan, { kind: 'package', amount: 300, isFreeFireCard: false, isPin: false });
  assert.deepEqual(policy320, { profitFloorUsd: 0.60, enforceFloorOnLocked: true });
  const locked320 = sync.resolveCentralOnePrice({
    costUsd: 2.1548,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...policy320,
    currentPriceUsd: 2.75,
    priceLocked: true,
  });
  assert.equal(locked320.floorOverride, true);
  assert.equal(locked320.priceUsd, 2.80);

  // (d) Especiales (Cofre, Pase de Temporada, Pase de Mejora) conservan priceLocked salvo pérdida (< costUsd)
  const specialPolicy = sync.centralOneOfferProfitPolicy(bsPlan, { kind: 'special', amount: 0, isFreeFireCard: false, isPin: false });
  assert.deepEqual(specialPolicy, { profitFloorUsd: 0, enforceFloorOnLocked: false });
  const cofreLocked = sync.resolveCentralOnePrice({
    costUsd: 0.4128,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...specialPolicy,
    currentPriceUsd: 0.60,
    priceLocked: true,
  });
  assert.equal(cofreLocked.floorOverride, false);
  assert.equal(cofreLocked.priceUsd, 0.60);

  const cofreLoss = sync.resolveCentralOnePrice({
    costUsd: 0.70,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...specialPolicy,
    currentPriceUsd: 0.60,
    priceLocked: true,
  });
  assert.equal(cofreLoss.floorOverride, true);
  assert.equal(cofreLoss.priceUsd, 0.91);

  // Juego sin tabla de pisos (ej. PUBG) mantiene piso 0 y 30% estándar
  assert.deepEqual(
    sync.centralOneProductProfitPolicy({ gameId: 'co-topup-pubg-mobile-global', kind: 'package', amount: 60 }),
    { profitFloorUsd: 0, enforceFloorOnLocked: true }
  );
  // silver-and-blood no debe confundirse con Blood Strike
  assert.deepEqual(
    sync.centralOneProductProfitPolicy({ gameId: 'co-topup-silver-and-blood-global', kind: 'package', amount: 100 }),
    { profitFloorUsd: 0, enforceFloorOnLocked: true }
  );
});

test('Free Fire tarjetas y Pase Booyah: pisos $0.50 / $2.00 / $0.60 y preservación de priceLocked en Booyah', () => {
  const ffPlan = { isFreeFireLatam: true, family: 'topup' };

  // 1. Tarjeta Semanal: piso $0.50 y enforceFloorOnLocked: true
  const weeklyPolicy = sync.freeFireOfferProfitPolicy(ffPlan, {
    kind: 'special',
    amount: 0,
    isFreeFireCard: true,
    isPin: false,
    label: 'Tarjeta Semanal',
  });
  assert.deepEqual(weeklyPolicy, { profitFloorUsd: 0.50, enforceFloorOnLocked: true });
  assert.deepEqual(
    sync.freeFireOfferProfitPolicy(ffPlan, {
      kind: 'special',
      amount: 0,
      isFreeFireCard: true,
      isPin: false,
      label: 'Weekly Membership',
    }),
    { profitFloorUsd: 0.50, enforceFloorOnLocked: true }
  );
  // Costo 1.50 @ 30% = 1.95 < 2.00 -> 2.00; locked 1.90 -> 2.00; locked 2.20 -> 2.20
  assert.equal(
    sync.resolveCentralOnePrice({ costUsd: 1.50, marginPercent: 30, roundToUsd: 0.01, ...weeklyPolicy }).priceUsd,
    2.00
  );
  const weeklyLockedLow = sync.resolveCentralOnePrice({
    costUsd: 1.50,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...weeklyPolicy,
    currentPriceUsd: 1.90,
    priceLocked: true,
  });
  assert.equal(weeklyLockedLow.floorOverride, true);
  assert.equal(weeklyLockedLow.priceUsd, 2.00);
  const weeklyLockedOk = sync.resolveCentralOnePrice({
    costUsd: 1.50,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...weeklyPolicy,
    currentPriceUsd: 2.20,
    priceLocked: true,
  });
  assert.equal(weeklyLockedOk.floorOverride, false);
  assert.equal(weeklyLockedOk.priceUsd, 2.20);

  // 2. Tarjeta Mensual: piso $2.00 y enforceFloorOnLocked: true
  const monthlyPolicy = sync.freeFireOfferProfitPolicy(ffPlan, {
    kind: 'special',
    amount: 0,
    isFreeFireCard: true,
    isPin: false,
    label: 'Tarjeta Mensual',
  });
  assert.deepEqual(monthlyPolicy, { profitFloorUsd: 2.00, enforceFloorOnLocked: true });
  assert.deepEqual(
    sync.freeFireOfferProfitPolicy(ffPlan, {
      kind: 'special',
      amount: 0,
      isFreeFireCard: true,
      isPin: false,
      label: 'Monthly Membership',
    }),
    { profitFloorUsd: 2.00, enforceFloorOnLocked: true }
  );
  // Costo 6.00 @ 30% = 7.80 < 8.00 -> 8.00; locked 7.50 -> 8.00; locked 8.50 -> 8.50
  assert.equal(
    sync.resolveCentralOnePrice({ costUsd: 6.00, marginPercent: 30, roundToUsd: 0.01, ...monthlyPolicy }).priceUsd,
    8.00
  );
  const monthlyLockedLow = sync.resolveCentralOnePrice({
    costUsd: 6.00,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...monthlyPolicy,
    currentPriceUsd: 7.50,
    priceLocked: true,
  });
  assert.equal(monthlyLockedLow.floorOverride, true);
  assert.equal(monthlyLockedLow.priceUsd, 8.00);
  const monthlyLockedOk = sync.resolveCentralOnePrice({
    costUsd: 6.00,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...monthlyPolicy,
    currentPriceUsd: 8.50,
    priceLocked: true,
  });
  assert.equal(monthlyLockedOk.floorOverride, false);
  assert.equal(monthlyLockedOk.priceUsd, 8.50);

  // 3. Pases Booyah: piso $0.60 y enforceFloorOnLocked: false (respeta precios congelados manualmente salvo pérdida)
  for (const booyahLabel of ['Pase Booyah', 'Pase Booyah Premium', 'Booyah Pass', 'Tarjeta Pase Booyah']) {
    const booyahPolicy = sync.freeFireOfferProfitPolicy(ffPlan, {
      kind: 'special',
      amount: 0,
      isFreeFireCard: false,
      isPin: false,
      label: booyahLabel,
    });
    assert.deepEqual(booyahPolicy, { profitFloorUsd: 0.60, enforceFloorOnLocked: false }, booyahLabel);
  }
  const booyahPolicy = { profitFloorUsd: 0.60, enforceFloorOnLocked: false };
  // Sin priceLocked: costo 0.8269 @ 30% = 1.08 < 1.4269 -> 1.43; costo 1.6645 @ 30% = 2.16 < 2.2645 -> 2.27
  assert.equal(
    sync.resolveCentralOnePrice({ costUsd: 0.8269, marginPercent: 30, roundToUsd: 0.01, ...booyahPolicy }).priceUsd,
    1.43
  );
  assert.equal(
    sync.resolveCentralOnePrice({ costUsd: 1.6645, marginPercent: 30, roundToUsd: 0.01, ...booyahPolicy }).priceUsd,
    2.27
  );
  // Con priceLocked: true a $1.20 (>= costUsd 0.8269 pero < 1.4269) -> SE RESPETA en $1.20
  const booyahLockedManual = sync.resolveCentralOnePrice({
    costUsd: 0.8269,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...booyahPolicy,
    currentPriceUsd: 1.20,
    priceLocked: true,
  });
  assert.equal(booyahLockedManual.floorOverride, false);
  assert.equal(booyahLockedManual.priceUsd, 1.20);
  // Con priceLocked: true a pérdida ($0.80 < costUsd 0.8269) -> recalcula a $1.43
  const booyahLockedLoss = sync.resolveCentralOnePrice({
    costUsd: 0.8269,
    marginPercent: 30,
    roundToUsd: 0.01,
    ...booyahPolicy,
    currentPriceUsd: 0.80,
    priceLocked: true,
  });
  assert.equal(booyahLockedLoss.floorOverride, true);
  assert.equal(booyahLockedLoss.priceUsd, 1.43);

  // 4. Exclusiones: Tarjeta Semanal Lite, Básica Semanal, Level Up, Evo Access, PINs y otros juegos -> piso 0
  for (const excludedLabel of ['Tarjeta Semanal Lite', 'Básica Semanal', 'Evo Access 3 Días']) {
    assert.equal(
      sync.freeFireOfferProfitPolicy(ffPlan, {
        kind: 'special',
        amount: 0,
        isFreeFireCard: true,
        isPin: false,
        label: excludedLabel,
      }).profitFloorUsd,
      0,
      excludedLabel
    );
  }
  assert.equal(
    sync.freeFireOfferProfitPolicy(ffPlan, { kind: 'level_up', amount: 6, isFreeFireCard: false, isPin: false, label: 'Level Up 6' }).profitFloorUsd,
    0
  );
  assert.equal(
    sync.freeFireOfferProfitPolicy(ffPlan, { kind: 'special', amount: 0, isFreeFireCard: false, isPin: true, label: 'Tarjeta Semanal PIN' }).profitFloorUsd,
    0
  );
  assert.equal(
    sync.freeFireProductProfitPolicy({ gameId: 'co-topup-blood-strike-global', kind: 'special', name: 'Weekly Pass' }).profitFloorUsd,
    0
  );
  assert.equal(
    sync.freeFireProductProfitPolicy({ gameId: 'co-topup-blood-strike-global', kind: 'special', name: 'Booyah' }).profitFloorUsd,
    0
  );
});

test('changedPatch: regionNotice null en Firestore frente a undefined o null propuesto no genera escritura falsa', () => {
  const stored = {
    provider: 'centralone',
    priceUsd: 6.65,
    costUsd: 5.0491,
    active: true,
    stock: null,
    regionNotice: null,
    badge: null,
    providerSku: null,
  };

  assert.deepEqual(
    sync.changedPatch(stored, {
      provider: 'centralone',
      priceUsd: 6.65,
      costUsd: 5.0491,
      active: true,
      stock: null,
      regionNotice: undefined,
      badge: undefined,
      providerSku: null,
    }),
    {}
  );

  assert.deepEqual(
    sync.changedPatch(stored, {
      provider: 'centralone',
      priceUsd: 6.65,
      costUsd: 5.0491,
      active: true,
      stock: null,
      regionNotice: null,
    }),
    {}
  );

  assert.deepEqual(
    sync.changedPatch(stored, {
      regionNotice: 'Solo cuenta LATAM',
    }),
    { regionNotice: 'Solo cuenta LATAM' }
  );
});

test('Roblox por usuario: normaliza U18 -> -18 en mapCentralOneCatalog sin alterar 18+ ni IDs del proveedor', () => {
  const mapping = sync.mapCentralOneCatalog([
    item({
      product_id: 'rbx-200-u18',
      sku: 'RBX-200-U18',
      name: 'Roblox por usuario · 200 Robux (U18)',
      product_family_id: 'roblox-por-usuario',
      product_family_name: 'Roblox por usuario',
      region: 'GLOBAL',
      reseller_price: '2.10',
      target_fields: ['player_id', 'additional_information'],
    }),
    item({
      product_id: 'rbx-200-18plus',
      sku: 'RBX-200-18P',
      name: 'Roblox por usuario · 200 Robux (18+)',
      product_family_id: 'roblox-por-usuario',
      product_family_name: 'Roblox por usuario',
      region: 'GLOBAL',
      reseller_price: '2.15',
      target_fields: ['player_id', 'additional_information'],
    }),
    item({
      product_id: 'rbx-400-u18-lower',
      sku: 'RBX-400-U18',
      name: 'Roblox por usuario · 400 Robux u18',
      product_family_id: 'roblox-por-usuario',
      product_family_name: 'Roblox por usuario',
      region: 'GLOBAL',
      reseller_price: '4.10',
      target_fields: ['player_id', 'additional_information'],
    }),
    item({
      product_id: 'other-game-u18',
      sku: 'OTH-U18',
      name: 'Otro Juego · 100 Coins (U18)',
      product_family_id: 'otro-juego',
      product_family_name: 'Otro Juego',
      region: 'GLOBAL',
      reseller_price: '1.00',
    }),
  ]);

  const robloxGame = mapping.games.find((g) => g.id === 'co-topup-roblox-por-usuario-global');
  assert.ok(robloxGame);
  assert.equal(robloxGame.offers.length, 3);

  const u18 = robloxGame.offers.find((o) => o.productId === 'rbx-200-u18');
  const plus18 = robloxGame.offers.find((o) => o.productId === 'rbx-200-18plus');
  const u18Lower = robloxGame.offers.find((o) => o.productId === 'rbx-400-u18-lower');

  assert.equal(u18.label, '200 Robux (-18)');
  assert.equal(u18.docId, 'co-topup-roblox-por-usuario-global--rbx-200-u18');
  assert.equal(u18.providerSku, 'RBX-200-U18');
  assert.equal(u18.sku, 'CO-TOP-rbx-200-u18');
  assert.deepEqual(u18.targetFields, ['player_id', 'additional_information']);

  assert.equal(plus18.label, '200 Robux (18+)');
  assert.equal(plus18.docId, 'co-topup-roblox-por-usuario-global--rbx-200-18plus');

  assert.equal(u18Lower.label, '400 Robux -18');

  const otherGame = mapping.games.find((g) => g.id === 'co-topup-otro-juego-global');
  assert.equal(otherGame.offers[0].label, '100 Coins (U18)');
});

test('isFreeFireNoBonusVariant excluye únicamente paquetes sin bono de Free Fire LATAM', () => {
  const noBonusNames = [
    '100 diamantes sin bono',
    '210 diamantes sin bono',
    '310 diamantes sin bono',
    '520 diamantes sin bono',
    '530 diamantes sin bono',
    '1060 diamantes sin bono',
    '2180 diamantes sin bono',
    '2200 diamantes sin bono',
    '5600 diamantes sin bono',
  ];
  for (const name of noBonusNames) {
    assert.equal(
      sync.isFreeFireNoBonusVariant({
        familyName: 'Free Fire',
        name,
        sku: 'C1-TEST',
        region: 'LATAM',
      }),
      true,
      `Debe excluir "${name}"`
    );
  }

  assert.equal(
    sync.isFreeFireNoBonusVariant({
      familyName: 'Free Fire',
      name: '100 Diamonds',
      description: 'Package without bonus',
      region: 'LATAM',
    }),
    true
  );
  assert.equal(
    sync.isFreeFireNoBonusVariant({
      familyName: 'Free Fire',
      name: '100 Diamonds no bonus',
      region: 'LATAM',
    }),
    true
  );

  // Paquetes con +10%, Pases, Tarjetas, Subida de nivel, Evo y otros juegos/regiones no se excluyen.
  const allowed = [
    { familyName: 'Free Fire', name: '110 Diamantes', region: 'LATAM' },
    { familyName: 'Free Fire', name: '341 Diamantes', region: 'LATAM' },
    { familyName: 'Free Fire', name: '572 Diamantes', region: 'LATAM' },
    { familyName: 'Free Fire', name: '1.166 Diamantes', region: 'LATAM' },
    { familyName: 'Free Fire', name: '2.398 Diamantes', region: 'LATAM' },
    { familyName: 'Free Fire', name: '6.160 Diamantes', region: 'LATAM' },
    { familyName: 'Free Fire', name: 'Pase Booyah', region: 'LATAM' },
    { familyName: 'Free Fire', name: 'Tarjeta Semanal', region: 'LATAM' },
    { familyName: 'Free Fire', name: 'Tarjeta Mensual', region: 'LATAM' },
    { familyName: 'Free Fire', name: 'Aumento de nivel - 6', region: 'LATAM' },
    { familyName: 'Free Fire', name: '10 Fragmentos de arma Evo', region: 'LATAM' },
    { familyName: 'Free Fire', name: '50 Cajas de fragmentos Evo', region: 'LATAM' },
    { familyName: 'Free Fire', name: '100 diamantes sin bono', region: 'BR' },
    { familyName: 'Mobile Legends', name: '100 diamantes sin bono', region: 'LATAM' },
  ];
  for (const input of allowed) {
    assert.equal(sync.isFreeFireNoBonusVariant(input), false, `No debe excluir "${input.name}" (${input.familyName}/${input.region})`);
  }
});

test('mapCentralOneCatalog + planCentralOneCombos excluyen los 9 sin bono y mantienen los 6 con bono, extras y combos', () => {
  const noBonusSpecs = [
    ['nb-100', 'C1-3BV5ZXHG', '100 diamantes sin bono', '0.7332'],
    ['nb-210', 'C1-DNS8YV6M', '210 diamantes sin bono', '1.9831'],
    ['nb-310', 'C1-503HKYBW', '310 diamantes sin bono', '2.1964'],
    ['nb-520', 'C1-0KZEVQ11', '520 diamantes sin bono', '3.6595'],
    ['nb-530', 'C1-49MY7QTR', '530 diamantes sin bono', '4.9577'],
    ['nb-1060', 'C1-MXT1D5YK', '1060 diamantes sin bono', '6.9025'],
    ['nb-2180', 'C1-Q4DM1NRS', '2180 diamantes sin bono', '13.8374'],
    ['nb-2200', 'C1-N54HQ779', '2200 diamantes sin bono', '19.8204'],
    ['nb-5600', 'C1-5R3VMFKB', '5600 diamantes sin bono', '35.2274'],
  ];
  const bonusSpecs = [
    ['b-110', 'C1-1VV8KDEM', '110 Diamantes', '0.7052'],
    ['b-341', 'C1-XRYZEHKP', '341 Diamantes', '2.1237'],
    ['b-572', 'C1-VV2BJ3S8', '572 Diamantes', '3.4881'],
    ['b-1166', 'C1-6K7C1XZG', '1.166 Diamantes', '6.6755'],
    ['b-2398', 'C1-1Y48D5A7', '2.398 Diamantes', '13.1938'],
    ['b-6160', 'C1-NRND5B5N', '6.160 Diamantes', '33.6048'],
  ];
  const extraSpecs = [
    ['lvl-6', 'C1-FWA2MCGD', 'Level Up 6', '0.2523'],
    ['sp-booyah', 'FF-RP-BOOYAH-NORTE', 'Pase Booyah', '1.8000'],
    ['sp-semanal', 'C1-SEMANAL', 'Tarjeta Semanal', '1.4000'],
    ['sp-evo', 'C1-EVO', '10 Fragmentos de arma Evo', '0.2409'],
  ];

  const catalog = [...noBonusSpecs, ...bonusSpecs, ...extraSpecs].map(([product_id, sku, name, reseller_price]) =>
    item({
      product_id,
      sku,
      name,
      reseller_price,
      product_family_id: 'free-fire',
      product_family_name: 'Free Fire',
      region: 'LATAM',
    })
  );

  const mapping = sync.mapCentralOneCatalog(catalog);
  assert.equal(mapping.skipped.free_fire_no_bonus, 9);

  const ffGame = mapping.games.find((g) => g.id === 'co-topup-free-fire-latam');
  assert.ok(ffGame);
  const pkgOffers = ffGame.offers.filter((o) => o.kind === 'package');
  assert.deepEqual(
    pkgOffers.map((o) => o.productId),
    ['b-110', 'b-341', 'b-572', 'b-1166', 'b-2398', 'b-6160']
  );
  assert.equal(
    ffGame.offers.some((o) => /sin\s+bono/i.test(o.label)),
    false
  );
  assert.ok(ffGame.offers.some((o) => o.productId === 'lvl-6' && o.kind === 'level_up'));
  assert.ok(ffGame.offers.some((o) => o.productId === 'sp-booyah' && o.kind === 'special'));
  assert.ok(ffGame.offers.some((o) => o.productId === 'sp-semanal' && o.kind === 'special'));
  assert.ok(ffGame.offers.some((o) => o.productId === 'sp-evo' && o.kind === 'special'));

  const comboPlan = sync.planCentralOneCombos({
    plan: ffGame,
    specs: sync.FREE_FIRE_LATAM_COMBO_SPECS,
    targetGameId: ffGame.id,
    existingProducts: new Map(),
    pricing: { marginPercent: 30, roundToUsd: 0.01 },
    timestamp: 'ts',
  });
  assert.equal(comboPlan.combos.length, 6);
  const bonusIds = new Set(bonusSpecs.map(([id]) => id));
  for (const combo of comboPlan.combos) {
    for (const call of combo.calls) {
      assert.ok(bonusIds.has(call.packageId), `Combo ${combo.id} debe usar sólo SKUs +10%, encontró ${call.packageId}`);
    }
  }
});

test('PUBG Mobile (GLOBAL): UC y monedas WOW coexisten sin colisionar y Prime/packs se clasifican como special', () => {
  const denoms = [
    [60, 0.9085, 0.8888],
    [325, 4.6164, 4.6157],
    [660, 9.2398, 9.2314],
    [1800, 22.6808, 23.0684],
    [3850, 45.7941, 46.1469],
    [8100, 90.4117, 92.3039],
  ];

  for (const [amount] of denoms) {
    const ucKey = sync.deduplicationKeyForOffer(
      {
        productId: `uc-${amount}`,
        kind: 'package',
        label: `${amount} UC`,
        amount,
        bonus: 0,
        preserveDistinct: false,
      },
      'UC'
    );
    const wowEsKey = sync.deduplicationKeyForOffer(
      {
        productId: `wow-es-${amount}`,
        kind: 'package',
        label: `${amount} monedas WOW`,
        amount,
        bonus: 0,
        preserveDistinct: false,
      },
      'UC'
    );
    const wowEnKey = sync.deduplicationKeyForOffer(
      {
        productId: `wow-en-${amount}`,
        kind: 'package',
        label: `${amount} WOW Coins`,
        amount,
        bonus: 0,
        preserveDistinct: false,
      },
      'UC'
    );
    assert.notEqual(ucKey, wowEsKey, `No debe colisionar ${amount} UC con ${amount} monedas WOW`);
    assert.notEqual(ucKey, wowEnKey, `No debe colisionar ${amount} UC con ${amount} WOW Coins`);
    assert.equal(wowEsKey, wowEnKey, `Equivalentes puros WOW de ${amount} deben compartir clave`);
  }

  const base = {
    category: 'gaming_topup',
    status: 'active',
    currency: 'USD',
    product_family_id: 'pubg-mobile',
    product_family_name: 'PUBG Mobile',
    region: 'GLOBAL',
    target_fields: ['player_id'],
  };

  const catalog = [
    ...denoms.map(([amount, ucCost]) => ({
      ...base,
      product_id: `uc-${amount}`,
      name: `${amount} UC`,
      reseller_price: String(ucCost),
    })),
    ...denoms.map(([amount, , wowCost]) => ({
      ...base,
      product_id: `wow-${amount}`,
      name: `${amount} monedas WOW`,
      reseller_price: String(wowCost),
    })),
    { ...base, product_id: 'prime-1w', name: 'Prime (1 Week)', reseller_price: '0.3434' },
    { ...base, product_id: 'prime-1m', name: 'Prime (1 mes)', reseller_price: '0.8484' },
    { ...base, product_id: 'prime-plus-1m', name: 'Prime Plus (1 mes)', reseller_price: '8.5749' },
    { ...base, product_id: 'prime-6m', name: 'Prime (6 meses)', reseller_price: '5.1409' },
    { ...base, product_id: 'prime-plus-6m', name: 'Prime Plus (6 Months)', reseller_price: '51.4191' },
    { ...base, product_id: 'prime-12m', name: 'Prime (12 meses)', reseller_price: '10.2919' },
    { ...base, product_id: 'prime-plus-12m', name: 'Prime Plus (12 Months)', reseller_price: '102.8382' },
    { ...base, product_id: 'first-purchase', name: 'First Purchase Pack', reseller_price: '0.8484' },
    { ...base, product_id: 'mythic-emblem', name: 'Mythic Emblem Pack', reseller_price: '4.2925' },
    { ...base, product_id: 'paq-emblema', name: 'Paquete semanal de emblema mítico', reseller_price: '2.525' },
    { ...base, product_id: 'elite-pass', name: 'Pase Élite NV1-100', reseller_price: '10.1202' },
    {
      category: 'gaming_topup',
      status: 'active',
      currency: 'USD',
      product_family_id: 'rainbow-six-mobile',
      product_family_name: 'Rainbow Six Mobile',
      region: 'GLOBAL',
      target_fields: ['player_id'],
      product_id: 'r6-first',
      name: '250 Platinum (FIRST PURCHASE ONLY)',
      reseller_price: '2.00',
    },
  ];

  const mapping = sync.mapCentralOneCatalog(catalog);
  const pubg = mapping.games.find((g) => g.id === sync.PUBG_MOBILE_GLOBAL_GAME_ID);
  assert.ok(pubg);

  const ucOffers = pubg.offers.filter((o) => o.subcategory === 'uc');
  const wowOffers = pubg.offers.filter((o) => o.subcategory === 'wow');
  const specialOffers = pubg.offers.filter((o) => o.subcategory === 'special');

  assert.deepEqual(
    ucOffers.map((o) => o.amount).sort((a, b) => a - b),
    [60, 325, 660, 1800, 3850, 8100]
  );
  assert.deepEqual(
    wowOffers.map((o) => o.amount).sort((a, b) => a - b),
    [60, 325, 660, 1800, 3850, 8100]
  );
  assert.ok(ucOffers.every((o) => o.kind === 'package'));
  assert.ok(wowOffers.every((o) => o.kind === 'package'));
  assert.equal(specialOffers.length, 11);
  assert.ok(specialOffers.every((o) => o.kind === 'special'));

  const r6 = mapping.games.find((g) => g.id === 'co-topup-rainbow-six-mobile-global');
  assert.ok(r6);
  assert.equal(r6.offers[0].kind, 'package');
});

