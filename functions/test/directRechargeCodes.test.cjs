const test = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('firebase-admin/firestore');

const {
  isDirectRechargeCall,
  isDirectRechargeOrder,
  orderDeliversCodes,
} = require('../lib/lib/orderDelivery.js');
const { deliversCodes, renderOrderEmail } = require('../lib/services/emailTemplates.js');

const baseConfig = {
  storeName: 'Refill Store',
  whatsapp: { supportNumber: '584121234567' },
  telegramSupportBotUsername: 'V2RefillBot',
  supportChannelMode: 'both',
};

const robloxOrder = {
  id: 'P8WtFLraocHGjCNM3h8O',
  code: 'RF-QGVGGL',
  gameId: 'co-topup-roblox-por-usuario-global',
  gameName: 'Roblox por usuario',
  productName: '1000 Robux (18+)',
  provider: 'centralone',
  providerFamily: 'topup',
  fulfillment: 'auto',
  playerId: 'usuario_ejemplo',
  playerFields: { player_id: 'usuario_ejemplo', additional_information: 'si' },
  deliveredCodes: ['MLO20261228ILAAUB8R'],
  pricing: {
    quantity: 1,
    subtotalUsd: 10.18,
    discountUsd: 0,
    totalUsd: 10.18,
    totalBs: 10361,
    rate: 1017.78,
  },
  payment: { reference: '123456' },
  createdAt: Timestamp.now(),
};

const steamGiftCardOrder = {
  id: 'ord_steam_gc',
  code: 'RF-STM001',
  gameId: 'co-gift_card-steam-wallet-us',
  gameName: 'Steam Wallet (US)',
  productName: '$10 USD',
  provider: 'centralone',
  providerFamily: 'gift_card',
  fulfillment: 'auto',
  playerId: '',
  playerFields: {},
  deliveredCodes: ['STEAM-GIFT-9999-ABCD'],
  pricing: {
    quantity: 1,
    subtotalUsd: 11.5,
    discountUsd: 0,
    totalUsd: 11.5,
    totalBs: 11500,
    rate: 1000,
  },
  createdAt: Timestamp.now(),
};

test('orderDelivery: Roblox por usuario (topup) se clasifica como recarga directa y no entrega códigos', () => {
  const call = {
    providerFamily: 'topup',
    targetFields: ['player_id', 'additional_information'],
  };

  assert.equal(isDirectRechargeCall(robloxOrder, call), true);
  assert.equal(isDirectRechargeOrder(robloxOrder), true);
  assert.equal(orderDeliversCodes(robloxOrder), false);
  assert.equal(deliversCodes(robloxOrder), false);

  const email = renderOrderEmail('delivered', robloxOrder, baseConfig);
  assert.match(email.subject, /Tu recarga está lista/);
  assert.doesNotMatch(email.subject, /Tu código está listo/);
  assert.match(email.html, /¡Tu recarga fue entregada!/);
});

test('orderDelivery: Gift Card, Game Key e instant_inventory mantienen entrega de códigos digitales', () => {
  assert.equal(
    isDirectRechargeCall(steamGiftCardOrder, { providerFamily: 'gift_card', targetFields: [] }),
    false
  );
  assert.equal(isDirectRechargeOrder(steamGiftCardOrder), false);
  assert.equal(orderDeliversCodes(steamGiftCardOrder), true);
  assert.equal(deliversCodes(steamGiftCardOrder), true);

  const gameKeyOrder = {
    ...steamGiftCardOrder,
    providerFamily: 'game_key',
    deliveredCodes: ['KEY-1234-5678'],
  };
  assert.equal(isDirectRechargeOrder(gameKeyOrder), false);
  assert.equal(orderDeliversCodes(gameKeyOrder), true);
  assert.equal(deliversCodes(gameKeyOrder), true);

  const instantInventoryOrder = {
    ...robloxOrder,
    providerFamily: 'topup',
    fulfillment: 'instant_inventory',
    deliveredCodes: ['INV-CODE-1111'],
  };
  assert.equal(isDirectRechargeCall(instantInventoryOrder, null), false);
  assert.equal(isDirectRechargeOrder(instantInventoryOrder), false);
  assert.equal(orderDeliversCodes(instantInventoryOrder), true);
  assert.equal(deliversCodes(instantInventoryOrder), true);
});

test('orderDelivery: carrito mixto (topup + gift_card) separa comprobante de código digital', () => {
  const mixedOrder = {
    providerFamily: 'topup',
    fulfillment: 'auto',
    playerId: 'usuario_ejemplo',
    isCartOrder: true,
    items: [
      { itemId: 'item-topup', providerFamily: 'topup', fulfillmentType: 'auto', playerId: 'usuario_ejemplo' },
      { itemId: 'item-gc', providerFamily: 'gift_card', fulfillmentType: 'auto', playerId: '' },
    ],
    deliveredCodes: ['STEAM-GIFT-9999-ABCD'],
  };

  assert.equal(
    isDirectRechargeCall(mixedOrder, { itemId: 'item-topup', providerFamily: 'topup', targetFields: ['player_id'] }),
    true
  );
  assert.equal(
    isDirectRechargeCall(mixedOrder, { itemId: 'item-gc', providerFamily: 'gift_card', targetFields: [] }),
    false
  );
  assert.equal(isDirectRechargeOrder(mixedOrder), false);
  assert.equal(orderDeliversCodes(mixedOrder), true);
  assert.equal(deliversCodes(mixedOrder), true);
});
