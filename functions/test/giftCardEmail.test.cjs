const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildGiftCardCodeDeliveryEmail,
} = require('../lib/services/orderEmails.js');

const baseConfig = {
  storeName: 'Refill Store',
  whatsapp: { supportNumber: '584121234567' },
  telegramSupportBotUsername: 'V2RefillBot',
  supportChannelMode: 'both',
};

const baseOrder = {
  id: 'ord_gc_123',
  code: 'RF-GC001',
  gameId: 'steam-gift',
  gameName: 'Steam Gift Card',
  productName: '$10 USD USA',
  providerFamily: 'gift_card',
  deliveryEmail: 'cliente@ejemplo.com',
  deliveredCodes: ['ABCD-EFGH-1234-WXYZ'],
  playerFields: { region: 'USA' },
  pricing: {
    quantity: 2,
    subtotalUsd: 21.0,
    discountUsd: 0.42,
    totalUsd: 20.58,
    totalBs: 2058.0,
    rate: 100.0,
  },
  payment: { reference: '123456' },
};

test('buildGiftCardCodeDeliveryEmail renders branded HTML/text, masks code, and links to /orden/:id', () => {
  const rendered = buildGiftCardCodeDeliveryEmail(baseOrder, baseConfig, {
    recipientEmail: 'cliente@ejemplo.com',
  });

  assert.match(rendered.subject, /Steam Gift Card/);
  assert.match(rendered.subject, /RF-GC001/);
  assert.doesNotMatch(rendered.subject, /\[PRUEBA\]/);

  // Encabezado, resumen, CTA y soporte
  assert.match(rendered.html, /Refill Store/);
  assert.match(rendered.html, /recargasrefillstore\.com\/orden\/ord_gc_123/);
  assert.match(rendered.html, /Steam Gift Card \(USA\)/);
  assert.match(rendered.html, /cliente@ejemplo\.com/);
  assert.match(rendered.html, /2/);
  assert.match(rendered.html, /WhatsApp/);
  assert.match(rendered.html, /Telegram/);
  assert.match(rendered.html, /CÓMO CANJEAR/);

  // Seguridad: el PIN/código nunca viaja completo en texto plano
  assert.doesNotMatch(rendered.html, /ABCD-EFGH-1234-WXYZ/);
  assert.doesNotMatch(rendered.text, /ABCD-EFGH-1234-WXYZ/);
  assert.match(rendered.html, /••••-••••-WXYZ/);
  assert.match(rendered.text, /••••-••••-WXYZ/);
});

test('buildGiftCardCodeDeliveryEmail marks test emails clearly', () => {
  const rendered = buildGiftCardCodeDeliveryEmail(baseOrder, baseConfig, {
    isTest: true,
    recipientEmail: 'admin@ejemplo.com',
  });

  assert.match(rendered.subject, /^\[PRUEBA\]/);
  assert.match(rendered.html, /PRUEBA · CÓDIGO LISTO/);
  assert.match(rendered.html, /No se modificó el estado de la orden/);
  assert.match(rendered.text, /correo de prueba admin/);
});
