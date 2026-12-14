const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// Mock nodemailer before requiring email.js
const transportLog = [];
let providerHandlers = {
  resend: async () => ({ messageId: '<resend-ok@recargasrefillstore.com>' }),
  mailtrap: async () => ({ messageId: '<mailtrap-ok@recargasrefillstore.com>' }),
};

const nodemailer = require('nodemailer');
nodemailer.createTransport = (opts) => {
  const provider = opts.host === 'smtp.resend.com' ? 'resend' : 'mailtrap';
  return {
    sendMail: async (mailOptions) => {
      transportLog.push({ provider, host: opts.host, port: opts.port, mailOptions });
      return providerHandlers[provider](mailOptions, opts);
    },
    verify: async () => true,
  };
};

// Mock settings.js so getConfig() requires no Firestore
const settingsPath = path.resolve(__dirname, '../lib/services/settings.js');
require.cache[settingsPath] = {
  id: settingsPath,
  filename: settingsPath,
  loaded: true,
  exports: {
    getConfig: async () => ({
      storeName: 'Refill Store',
      email: {
        enabled: true,
        onPaymentVerified: true,
        onDelivered: true,
        onDispatchFailed: true,
      },
    }),
  },
};

// Minimal firebase.js mock for welcomeEmail.js & orderEmails.js channel checks
const store = new Map();
function makeDocRef(docPath) {
  return {
    path: docPath,
    id: docPath.split('/').pop(),
    get: async () => {
      const data = store.get(docPath);
      return {
        id: docPath.split('/').pop(),
        exists: Boolean(data),
        data: () => (data ? structuredClone(data) : undefined),
        get: (fieldPath) =>
          data
            ? String(fieldPath)
                .split('.')
                .reduce((acc, part) => (acc ? acc[part] : undefined), data)
            : undefined,
      };
    },
    set: async (data, opts) => {
      const prev = opts && opts.merge ? store.get(docPath) || {} : {};
      store.set(docPath, { ...prev, ...structuredClone(data) });
    },
  };
}
const firebasePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebasePath] = {
  id: firebasePath,
  filename: firebasePath,
  loaded: true,
  exports: {
    db: {
      runTransaction: async (fn) =>
        fn({
          get: async (ref) => ref.get(),
          set: (ref, data, opts) => {
            const prev = opts && opts.merge ? store.get(ref.path) || {} : {};
            store.set(ref.path, { ...prev, ...structuredClone(data) });
          },
          update: (ref, data) => {
            const prev = store.get(ref.path) || {};
            store.set(ref.path, { ...prev, ...structuredClone(data) });
          },
        }),
    },
    auth: {
      getUser: async () => ({ email: 'cliente@gmail.com' }),
    },
    orders: () => ({ doc: (id) => makeDocRef(`orders/${id}`) }),
    games: () => ({ doc: (id) => makeDocRef(`games/${id}`) }),
    users: () => ({ doc: (id) => makeDocRef(`users/${id}`) }),
    now: () => Timestamp.now(),
  },
};

const emailService = require('../lib/services/email.js');
const { sendWelcomeEmail } = require('../lib/services/welcomeEmail.js');
const { sendOrderEmail } = require('../lib/services/orderEmails.js');

test('Hybrid Email (Resend + Mailtrap) routing & failover suite', async (t) => {
  const prevResend = process.env.RESEND_API_KEY;
  const prevMailtrap = process.env.MAILTRAP_SMTP_PASS;

  t.beforeEach(() => {
    transportLog.length = 0;
    store.clear();
    emailService.resetEmailTransportCache();
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.MAILTRAP_SMTP_PASS = 'mt_test_pass';
    providerHandlers = {
      resend: async () => ({ messageId: '<resend-ok@recargasrefillstore.com>' }),
      mailtrap: async () => ({ messageId: '<mailtrap-ok@recargasrefillstore.com>' }),
    };
  });

  t.after(() => {
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
    if (prevMailtrap === undefined) delete process.env.MAILTRAP_SMTP_PASS;
    else process.env.MAILTRAP_SMTP_PASS = prevMailtrap;
  });

  await t.test('1. Enrutamiento: critical usa Resend primero; bulk (payment_verified, welcome) usa Mailtrap primero', async () => {
    const crit = await emailService.send(
      {
        to: 'cliente@gmail.com',
        from: emailService.SUPPORT_FROM,
        subject: 'Verifica tu correo',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { essential: true, channel: 'critical' }
    );
    assert.equal(crit.sent, true);
    assert.equal(crit.provider, 'resend');
    assert.equal(crit.fallbackUsed, false);

    const bulk = await emailService.send(
      {
        to: 'cliente@gmail.com',
        from: emailService.SALES_FROM,
        subject: 'Recibo de pago',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(bulk.sent, true);
    assert.equal(bulk.provider, 'mailtrap');
    assert.equal(bulk.fallbackUsed, false);

    // Flujo real de welcomeEmail y orderEmails ('payment_verified' -> bulk; 'delivered' -> critical)
    await sendWelcomeEmail('nuevo@gmail.com', 'Nuevo');
    assert.equal(transportLog[transportLog.length - 1].provider, 'mailtrap');

    store.set('orders/ord-1', {
      id: 'ord-1',
      code: 'RF-HYBRID1',
      uid: 'u-1',
      gameId: 'g-1',
      gameName: 'Free Fire',
      productName: '100 Diamantes',
      quantity: 1,
      fulfillment: 'auto',
      status: 'completed',
      user: { email: 'comprador@gmail.com', displayName: 'Comprador' },
      pricing: { totalUsd: 1, totalBs: 100, rate: 100, discountUsd: 0 },
      payment: { method: 'pagomovil_bdv', reference: '123456', paidBs: 100 },
      playerData: { playerId: '123456789' },
      createdAt: Timestamp.now(),
    });
    store.set('games/g-1', { id: 'g-1', name: 'Free Fire', fields: [{ key: 'playerId', label: 'ID' }] });

    await sendOrderEmail('payment_verified', 'ord-1');
    assert.equal(transportLog[transportLog.length - 1].provider, 'mailtrap');

    await sendOrderEmail('delivered', 'ord-1');
    assert.equal(transportLog[transportLog.length - 1].provider, 'resend');
  });

  await t.test('2. Failover bidireccional: bulk cae a Resend si Mailtrap falla/falta; critical cae a Mailtrap si Resend da 429', async () => {
    // Caso A: bulk con Mailtrap fallando -> Resend toma el relevo
    providerHandlers.mailtrap = async () => {
      throw new Error('421 Mailtrap rate limit exceeded');
    };
    const resA = await emailService.send(
      {
        to: 'cliente@gmail.com',
        subject: 'Bienvenida',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(resA.sent, true);
    assert.equal(resA.provider, 'resend');
    assert.equal(resA.fallbackUsed, true);
    assert.deepEqual(
      transportLog.map((e) => e.provider),
      ['mailtrap', 'resend']
    );

    // Caso B: bulk sin MAILTRAP_SMTP_PASS configurada -> pasa directo a Resend
    transportLog.length = 0;
    delete process.env.MAILTRAP_SMTP_PASS;
    emailService.resetEmailTransportCache();
    const resB = await emailService.send(
      {
        to: 'cliente@gmail.com',
        subject: 'Recibo',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(resB.sent, true);
    assert.equal(resB.provider, 'resend');
    assert.equal(resB.fallbackUsed, true);

    // Caso C: critical con Resend fallando 429 -> Mailtrap toma el relevo
    transportLog.length = 0;
    process.env.MAILTRAP_SMTP_PASS = 'mt_test_pass';
    emailService.resetEmailTransportCache();
    providerHandlers.mailtrap = async () => ({ messageId: '<mailtrap-fallback@recargasrefillstore.com>' });
    providerHandlers.resend = async () => {
      throw new Error('429 Too Many Requests: daily quota reached');
    };
    const resC = await emailService.send(
      {
        to: 'cliente@gmail.com',
        subject: 'Verifica tu correo en Refill Store',
        text: 'Link',
        html: '<p>Link</p>',
      },
      { essential: true, channel: 'critical' }
    );
    assert.equal(resC.sent, true);
    assert.equal(resC.provider, 'mailtrap');
    assert.equal(resC.fallbackUsed, true);
    assert.deepEqual(
      transportLog.map((e) => e.provider),
      ['resend', 'mailtrap']
    );
  });

  await t.test('3. Error permanente de destinatario inválido (550 Invalid to) NO dispara failover', async () => {
    providerHandlers.resend = async () => {
      throw new Error("550 Invalid `to` field. Domain example.com rejected");
    };
    const res = await emailService.send(
      {
        to: 'fake@example.com',
        subject: 'Verifica tu correo',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { essential: true, channel: 'critical' }
    );
    assert.equal(res.sent, false);
    assert.equal(transportLog.length, 1);
    assert.equal(transportLog[0].provider, 'resend');
  });
});
