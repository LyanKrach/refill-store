'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const cv = require('../lib/lib/currencyVisual');
const catalog = require('../lib/services/catalog');
const sync = require('../lib/services/centralOneCatalogSync');

test('normalizeExtraCurrencies: normaliza 2-3 monedas, limpia keywords y rechaza duplicados/URLs inseguras', () => {
  const res = cv.normalizeExtraCurrencies(
    [
      {
        key: ' WOW ',
        label: ' Monedas WOW ',
        imageUrl: ' https://storage.googleapis.com/refill/wow.webp ',
        emoji: ' ✨ ',
        keywords: ['WOW', ' monedas wow ', 'wow', 'wow coins'],
      },
      {
        key: 'Tokens!',
        label: 'Tokens',
        imageUrl: '/coins/tokens.svg',
        emoji: '',
        keywords: 'tokens, token vip',
      },
      {
        key: 'crystals',
        label: 'Cristales',
        imageUrl: '',
        emoji: '💎',
      },
    ],
    { onDuplicate: 'throw' }
  );

  assert.equal(res.length, 3);
  assert.deepEqual(res[0], {
    key: 'wow',
    label: 'Monedas WOW',
    imageUrl: 'https://storage.googleapis.com/refill/wow.webp',
    emoji: '✨',
    keywords: ['wow', 'monedas wow', 'wow coins'],
  });
  assert.deepEqual(res[1], {
    key: 'tokens',
    label: 'Tokens',
    imageUrl: '/coins/tokens.svg',
    emoji: null,
    keywords: ['tokens', 'token vip'],
  });
  assert.deepEqual(res[2], {
    key: 'crystals',
    label: 'Cristales',
    imageUrl: null,
    emoji: '💎',
  });

  // Clave repetida -> lanza error en modo estricto
  assert.throws(() => {
    cv.normalizeExtraCurrencies(
      [
        { key: 'wow', label: 'WOW 1' },
        { key: 'WOW', label: 'WOW 2' },
      ],
      { onDuplicate: 'throw' }
    );
  });

  // URL insegura -> lanza error en modo estricto
  assert.throws(() => {
    cv.normalizeExtraCurrencies(
      [{ key: 'wow', label: 'WOW', imageUrl: 'javascript:alert(1)' }],
      { onDuplicate: 'throw' }
    );
  });

  // En modo lectura/dedupe conserva la primera
  const deduped = cv.normalizeExtraCurrencies(
    [
      { key: 'wow', label: 'WOW 1' },
      { key: 'WOW', label: 'WOW 2' },
    ],
    { onDuplicate: 'dedupe' }
  );
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].label, 'WOW 1');
});

test('resolveProductCurrencyVisual: resuelve UC, WOW (con/sin imagen) y 3ra moneda arbitraria', () => {
  const pubgSinIconoWow = {
    id: 'co-topup-pubg-mobile-global',
    currencyLabel: 'UC',
    currencyIcon: '🪙',
    currencyIconUrl: 'https://example.com/uc.webp',
    extraCurrencies: [],
  };

  const ucVisual = cv.resolveProductCurrencyVisual(pubgSinIconoWow, {
    id: 'co-topup-pubg-mobile-global--uc60',
    name: '60 UC',
    subcategory: 'uc',
  });
  assert.equal(ucVisual.source, 'main');
  assert.equal(ucVisual.imageUrl, 'https://example.com/uc.webp');
  assert.equal(ucVisual.badgeText, null);

  // Sin icono de WOW aún -> nunca usa UC, conserva badge WOW
  const wowFallback = cv.resolveProductCurrencyVisual(pubgSinIconoWow, {
    id: 'co-topup-pubg-mobile-global--wow60',
    name: '60 monedas WOW',
    subcategory: 'wow',
  });
  assert.equal(wowFallback.source, 'extra');
  assert.equal(wowFallback.imageUrl, null);
  assert.equal(wowFallback.badgeText, 'WOW');

  // Con 2+ monedas adicionales configuradas (WOW + 3ra moneda arbitraria tokens/crystals)
  const gameMulti = {
    ...pubgSinIconoWow,
    extraCurrencies: [
      {
        key: 'wow',
        label: 'Monedas WOW',
        imageUrl: 'https://example.com/wow.webp',
        emoji: '✨',
        keywords: ['wow', 'monedas wow', 'wow coins'],
      },
      {
        key: 'tokens',
        label: 'Tokens',
        imageUrl: 'https://example.com/tokens.webp',
        emoji: '🎟️',
        keywords: ['tokens', 'token'],
      },
      {
        key: 'crystals',
        label: 'Cristales',
        imageUrl: null,
        emoji: '🔮',
        keywords: ['crystals', 'cristales'],
      },
    ],
  };

  const wowImg = cv.resolveProductCurrencyVisual(gameMulti, {
    name: '60 monedas WOW',
    subcategory: 'wow',
  });
  assert.equal(wowImg.source, 'extra');
  assert.equal(wowImg.imageUrl, 'https://example.com/wow.webp');
  assert.equal(wowImg.badgeText, null);

  // Match por keyword (sin subcategory) + palabra completa (no falso positivo)
  const tokensVisual = cv.resolveProductCurrencyVisual(gameMulti, {
    name: '100 Tokens Especiales',
  });
  assert.equal(tokensVisual.source, 'extra');
  assert.equal(tokensVisual.key, 'tokens');
  assert.equal(tokensVisual.imageUrl, 'https://example.com/tokens.webp');

  const crystalVisual = cv.resolveProductCurrencyVisual(gameMulti, {
    name: '50 Cristales',
  });
  assert.equal(crystalVisual.source, 'extra');
  assert.equal(crystalVisual.key, 'crystals');
  assert.equal(crystalVisual.imageUrl, null);
  assert.equal(crystalVisual.emoji, '🔮');

  const mainVisual = cv.resolveProductCurrencyVisual(gameMulti, {
    name: '60 UC',
    subcategory: 'uc',
  });
  assert.equal(mainVisual.mode, 'base');
  assert.equal(mainVisual.source, 'main');
  assert.equal(mainVisual.imageUrl, 'https://example.com/uc.webp');
  assert.equal(mainVisual.isSpecial, false);
});

test('resolveProductCurrencyVisual: especiales NUNCA usan moneda base salvo imagen propia del producto', () => {
  const pubg = {
    id: 'co-topup-pubg-mobile-global',
    providerFamily: 'topup',
    currencyLabel: 'UC',
    currencyIcon: '🪙',
    currencyIconUrl: 'https://example.com/uc.webp',
    coverUrl: 'https://example.com/pubg-cover.webp',
    logoUrl: 'https://example.com/pubg-logo.webp',
    extraCurrencies: [
      {
        key: 'wow',
        label: 'Monedas WOW',
        imageUrl: 'https://example.com/wow.webp',
      },
    ],
  };

  const freeFire = {
    id: 'free-fire',
    providerFamily: 'topup',
    currencyLabel: 'Diamantes',
    currencyIcon: '💎',
    currencyIconUrl: '/coins/diamante-freefire.svg',
    coverUrl: 'https://example.com/ff-cover.webp',
    logoUrl: 'https://example.com/ff-logo.webp',
  };

  // Moneda base -> SÍ usa moneda base
  const ffBase = cv.resolveProductCurrencyVisual(freeFire, {
    name: '520+52 Diamantes',
    kind: 'combo',
  });
  assert.equal(ffBase.mode, 'base');
  assert.equal(ffBase.source, 'main');
  assert.equal(ffBase.imageUrl, '/coins/diamante-freefire.svg');
  assert.equal(ffBase.isSpecial, false);

  // Especiales sin imagen propia -> NUNCA moneda base (imageUrl: null, emoji: null, mode: 'special_placeholder')
  for (const [game, prod] of [
    [pubg, { name: 'Prime (1 Week)', kind: 'special', subcategory: 'special', imageUrl: '' }],
    [pubg, { name: 'Prime Plus (1 mes)', kind: 'package', imageUrl: 'https://example.com/pubg-cover.webp' }],
    [pubg, { name: 'Pase Élite NV1-100', kind: 'special', subcategory: 'special' }],
    [pubg, { name: 'Paquete de emblema mítico', kind: 'special', subcategory: 'special' }],
    [freeFire, { name: 'Tarjeta Semanal', kind: 'special' }],
    [freeFire, { name: 'Subida de nivel 10', kind: 'level_up' }],
  ]) {
    const res = cv.resolveProductCurrencyVisual(game, prod);
    assert.equal(res.mode, 'special_placeholder', `Especial sin imagen debe ser placeholder: ${prod.name}`);
    assert.equal(res.source, 'special');
    assert.equal(res.imageUrl, null, `Especial no debe devolver imageUrl base: ${prod.name}`);
    assert.equal(res.emoji, null, `Especial no debe devolver emoji base: ${prod.name}`);
    assert.equal(res.isSpecial, true);
  }

  // Especial CON imagen propia -> SÍ muestra su imagen propia
  const ownImg = cv.resolveProductCurrencyVisual(freeFire, {
    name: 'Tarjeta Semanal',
    kind: 'special',
    imageUrl: '/products/tarjeta-semanal.svg',
  });
  assert.equal(ownImg.mode, 'custom_image');
  assert.equal(ownImg.source, 'product');
  assert.equal(ownImg.imageUrl, '/products/tarjeta-semanal.svg');
  assert.equal(ownImg.isSpecial, true);
});

test('toPublicGame y centralOneCatalogSync preservan extraCurrencies y currencyIconUrl', () => {
  const existingGame = {
    id: 'co-topup-pubg-mobile-global',
    name: 'PUBG Mobile (GLOBAL)',
    shortName: 'PUBG Mobile (GLOBAL)',
    apiGameId: 'co-pubg-mobile-GLOBAL',
    apiGameType: 'topup',
    provider: 'centralone',
    providerFamily: 'topup',
    requiresPlayerData: true,
    currencyLabel: 'UC',
    currencyIcon: '🪙',
    currencyIconUrl: 'https://example.com/uc.webp',
    extraCurrencies: [
      {
        key: 'wow',
        label: 'Monedas WOW',
        imageUrl: 'https://example.com/wow.webp',
        emoji: '✨',
        keywords: ['wow', 'monedas wow'],
      },
    ],
    playerFields: [],
    validatesPlayerId: true,
    playerIdLabel: 'ID de jugador',
    playerIdPattern: '^\\d{1,30}$',
    playerIdHelp: '',
    howToFindId: [],
    logoUrl: '',
    coverUrl: '',
    accentColor: '#F03030',
    accentColorSecondary: '#B01B1B',
    active: true,
    sortOrder: 1,
    productCount: 27,
    minPriceUsd: 0.45,
  };

  // toPublicGame expone extraCurrencies
  const pub = catalog.toPublicGame(existingGame);
  assert.equal(pub.extraCurrencies.length, 1);
  assert.equal(pub.extraCurrencies[0].key, 'wow');
  assert.equal(pub.extraCurrencies[0].imageUrl, 'https://example.com/wow.webp');

  // El patch de sincronización de Central One (changedPatch) nunca pisa ni borra extraCurrencies ni currencyIconUrl
  const proposedFromSync = {
    provider: 'centralone',
    providerFamily: 'topup',
    apiGameId: 'co-pubg-mobile-GLOBAL',
    apiGameType: 'topup',
    requiresPlayerData: true,
    region: 'GLOBAL',
    validatesPlayerId: true,
    productCount: 28,
    minPriceUsd: 0.45,
    providerRemoved: false,
  };
  const patch = sync.changedPatch(existingGame, proposedFromSync);
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'extraCurrencies'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'currencyIconUrl'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'currencyLabel'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'currencyIcon'), false);
});
