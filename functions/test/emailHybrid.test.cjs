const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// Mock nodemailer before requiring email.js
const transportLog = [];
let providerHandlers = {
  resend: async () => ({ messageId: '<resend-ok@recargasrefillstore.com>' }),
  mailgun: async () => ({ messageId: '<mailgun-ok@mg.recargasrefillstore.com>' }),
  gmail: async () => ({ messageId: '<gmail-ok@gmail.com>' }),
  mailtrap: async () => ({ messageId: '<mailtrap-ok@recargasrefillstore.com>' }),
};

const nodemailer = require('nodemailer');
nodemailer.createTransport = (opts) => {
  const provider =
    opts.host === 'smtp.resend.com'
      ? 'resend'
      : opts.host === 'smtp.gmail.com'
        ? 'gmail'
        : 'mailtrap';
  return {
    sendMail: async (mailOptions) => {
      transportLog.push({
        provider,
        host: opts.host,
        port: opts.port,
        authUser: opts.auth && opts.auth.user,
        mailOptions,
      });
      return providerHandlers[provider](mailOptions, opts);
    },
    verify: async () => true,
  };
};

// Mock global.fetch for Mailgun HTTP API
const originalFetch = global.fetch;
const fetchLog = [];
global.fetch = async (url, init = {}) => {
  const urlStr = String(url);
  if (urlStr.includes('mailgun.net')) {
    const method = init.method || 'GET';
    fetchLog.push({ url: urlStr, method, headers: init.headers, body: init.body });
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ domain: { state: 'active' } }) };
    }
    const result = await providerHandlers.mailgun({ url: urlStr, init });
    if (result && result.__httpStatus) {
      return {
        ok: result.__httpStatus >= 200 && result.__httpStatus < 300,
        status: result.__httpStatus,
        text: async () => result.text || '',
        json: async () => result.json || {},
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: result.messageId }),
      json: async () => ({ id: result.messageId, message: 'Queued. Thank you.' }),
    };
  }
  return originalFetch(url, init);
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
        fromAddress: 'soporterefillstore@gmail.com',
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

const ENV_KEYS = [
  'RESEND_API_KEY',
  'MAILGUN_API_KEY',
  'MAILGUN_DOMAIN',
  'MAILGUN_BASE_URL',
  'GMAIL_APP_PASSWORD',
  'GMAIL_USER',
  'MAILTRAP_SMTP_PASS',
  'MAILTRAP_SMTP_HOST',
  'MAILTRAP_ENABLED',
  'MAIL_PROVIDERS_ORDER',
  'NODE_ENV',
  'K_SERVICE',
  'FUNCTION_TARGET',
  'FUNCTIONS_EMULATOR',
];

test('Unified Email dispatcher (Resend + Mailtrap Live + Mailgun + Gmail)', async (t) => {
  const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

  const restoreEnv = () => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  };

  t.beforeEach(() => {
    transportLog.length = 0;
    fetchLog.length = 0;
    store.clear();
    for (const k of ENV_KEYS) delete process.env[k];
    emailService.resetEmailTransportCache();
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.MAILGUN_API_KEY = 'mg_secret_test_key_1234';
    process.env.MAILGUN_DOMAIN = 'mg.recargasrefillstore.com';
    process.env.GMAIL_APP_PASSWORD = 'gmail_app_password_test';
    process.env.MAILTRAP_SMTP_PASS = 'mt_secret_test_pass_5678';
    providerHandlers = {
      resend: async () => ({ messageId: '<resend-ok@recargasrefillstore.com>' }),
      mailgun: async () => ({ messageId: '<mailgun-ok@mg.recargasrefillstore.com>' }),
      gmail: async () => ({ messageId: '<gmail-ok@gmail.com>' }),
      mailtrap: async () => ({ messageId: '<mailtrap-ok@recargasrefillstore.com>' }),
    };
  });

  t.after(() => {
    global.fetch = originalFetch;
    restoreEnv();
  });

  await t.test('1. Envío principal OK por canal (Mailtrap inactivo en dev sin flag; activo en dev con MAILTRAP_ENABLED=true)', async () => {
    assert.deepEqual(emailService.resolveProviderOrder('critical'), [
      'resend',
      'mailtrap',
      'mailgun',
      'gmail',
    ]);
    assert.deepEqual(emailService.resolveProviderOrder('bulk'), [
      'mailtrap',
      'resend',
      'mailgun',
      'gmail',
    ]);

    const bulkNoFlag = await emailService.send(
      {
        to: 'cliente@gmail.com',
        from: emailService.SALES_FROM,
        subject: 'Recibo de pago',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(bulkNoFlag.sent, true);
    assert.equal(bulkNoFlag.provider, 'resend');
    assert.equal(bulkNoFlag.fallbackUsed, false);

    process.env.MAILTRAP_ENABLED = 'true';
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

  await t.test('2. Cadena completa Resend -> Mailtrap Live -> Mailgun -> Gmail sin exponer secretos', async () => {
    process.env.NODE_ENV = 'production';
    process.env.MAILGUN_BASE_URL = 'https://api.eu.mailgun.net/';

    providerHandlers.resend = async () => {
      const err = new Error('429 Too Many Requests: re_test_key quota reached');
      err.responseCode = 429;
      throw err;
    };
    providerHandlers.mailtrap = async () => {
      const err = new Error('421 Mailtrap rate limit exceeded for mt_secret_test_pass_5678');
      err.responseCode = 421;
      throw err;
    };
    providerHandlers.mailgun = async () => ({
      __httpStatus: 429,
      text: 'Rate limit exceeded using mg_secret_test_key_1234',
    });

    const res = await emailService.send(
      {
        to: 'cliente@gmail.com',
        from: emailService.SUPPORT_FROM,
        subject: 'Recupera tu contraseña',
        text: 'Enlace',
        html: '<p>Enlace</p>',
      },
      { essential: true, channel: 'critical' }
    );

    assert.equal(res.sent, true);
    assert.equal(res.provider, 'gmail');
    assert.equal(res.fallbackUsed, true);
    assert.deepEqual(
      res.failedProviders.map((f) => f.provider),
      ['resend', 'mailtrap', 'mailgun']
    );
    assert.deepEqual(
      transportLog.map((c) => c.provider),
      ['resend', 'mailtrap', 'gmail']
    );
    assert.equal(fetchLog.length, 1);
    assert.equal(fetchLog[0].url, 'https://api.eu.mailgun.net/v3/mg.recargasrefillstore.com/messages');
    assert.match(fetchLog[0].headers.Authorization, /^Basic /);
    assert.match(fetchLog[0].body, /h%3AReply-To=soporte%40recargasrefillstore\.com/);

    // Verificar que ningún secreto se filtró en failedProviders
    const serializedFailures = JSON.stringify(res.failedProviders);
    assert.ok(!serializedFailures.includes('re_test_key'));
    assert.ok(!serializedFailures.includes('mt_secret_test_pass_5678'));
    assert.ok(!serializedFailures.includes('mg_secret_test_key_1234'));
    assert.match(res.failedProviders[0].reason, /\[REDACTED\]/);
    assert.match(res.failedProviders[1].reason, /\[REDACTED\]/);
    assert.match(res.failedProviders[2].reason, /\[REDACTED\]/);

    const gmailCall = transportLog.find((c) => c.provider === 'gmail');
    assert.ok(gmailCall);
    assert.equal(gmailCall.authUser, 'soporterefillstore@gmail.com');
    assert.equal(gmailCall.mailOptions.from, 'Refill Store <soporterefillstore@gmail.com>');
    assert.equal(gmailCall.mailOptions.replyTo, 'soporte@recargasrefillstore.com');
  });

  await t.test('3. Mailtrap Live SÍ envía en producción (NODE_ENV=production y K_SERVICE)', async () => {
    // NODE_ENV=production + host por defecto (live.smtp.mailtrap.io)
    process.env.NODE_ENV = 'production';
    assert.equal(emailService.isMailtrapAllowed(), true);

    const resBulk = await emailService.send(
      {
        to: 'realcustomer@gmail.com',
        from: emailService.SALES_FROM,
        subject: 'Recibo real',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(resBulk.sent, true);
    assert.equal(resBulk.provider, 'mailtrap');
    assert.equal(resBulk.fallbackUsed, false);
    assert.equal(transportLog[0].host, 'live.smtp.mailtrap.io');

    // K_SERVICE sin NODE_ENV + Resend falla 429 -> Mailtrap Live toma relevo en critical
    delete process.env.NODE_ENV;
    process.env.K_SERVICE = 'api';
    process.env.MAILTRAP_SMTP_HOST = 'LIVE.SMTP.MAILTRAP.IO';
    transportLog.length = 0;
    emailService.resetEmailTransportCache();
    assert.equal(emailService.isMailtrapAllowed(), true);
    providerHandlers.resend = async () => {
      const err = new Error('429 Too Many Requests');
      err.responseCode = 429;
      throw err;
    };

    const resCrit = await emailService.send(
      {
        to: 'realcustomer@gmail.com',
        from: emailService.SUPPORT_FROM,
        subject: 'Tu recarga está lista',
        text: 'Listo',
        html: '<p>Listo</p>',
      },
      { channel: 'critical' }
    );
    assert.equal(resCrit.sent, true);
    assert.equal(resCrit.provider, 'mailtrap');
    assert.equal(resCrit.fallbackUsed, true);
    assert.deepEqual(
      transportLog.map((e) => e.provider),
      ['resend', 'mailtrap']
    );
    assert.equal(transportLog[1].host, 'live.smtp.mailtrap.io');
  });

  await t.test('4. sandbox.smtp.mailtrap.io (y hosts no-live) quedan SIEMPRE bloqueados en producción', async () => {
    process.env.NODE_ENV = 'production';
    process.env.MAILTRAP_ENABLED = 'true';
    process.env.MAILTRAP_SMTP_HOST = 'sandbox.smtp.mailtrap.io';
    process.env.MAIL_PROVIDERS_ORDER = 'mailtrap,resend';
    assert.equal(emailService.isMailtrapAllowed(), false);

    // Caso A: salta Mailtrap sandbox y envía por Resend
    const resA = await emailService.send(
      {
        to: 'realcustomer@gmail.com',
        subject: 'Recibo real',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(resA.sent, true);
    assert.equal(resA.provider, 'resend');
    assert.equal(
      transportLog.some((e) => e.provider === 'mailtrap'),
      false
    );

    // Caso B: si SOLO se configuró mailtrap sandbox en prod -> bloqueado sin enviar nada
    process.env.MAIL_PROVIDERS_ORDER = 'mailtrap';
    transportLog.length = 0;
    const resB = await emailService.send(
      {
        to: 'realcustomer@gmail.com',
        subject: 'Recibo real',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'bulk' }
    );
    assert.equal(resB.sent, false);
    assert.match(resB.reason, /mailtrap bloqueado en producción/i);
    assert.match(resB.reason, /sandbox\.smtp\.mailtrap\.io/i);
    assert.equal(transportLog.length, 0);

    // Caso C: cualquier host distinto de live.smtp.mailtrap.io con K_SERVICE también bloqueado
    delete process.env.NODE_ENV;
    process.env.K_SERVICE = 'api';
    process.env.MAILTRAP_SMTP_HOST = 'custom.smtp.mailtrap.io';
    assert.equal(emailService.isMailtrapAllowed(), false);
  });

  await t.test('5. Prioridad configurable con MAIL_PROVIDERS_ORDER, default soporte.recargasrefillstore.com y alineación From/Reply-To', async () => {
    delete process.env.MAILGUN_DOMAIN;
    delete process.env.MAILGUN_BASE_URL;
    process.env.MAIL_PROVIDERS_ORDER = 'mailgun, resend, gmail';
    const res = await emailService.send(
      {
        to: 'cliente@gmail.com',
        from: emailService.SALES_FROM,
        subject: 'Prueba orden',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'critical' }
    );
    assert.equal(res.sent, true);
    assert.equal(res.provider, 'mailgun');
    assert.equal(res.fallbackUsed, false);
    assert.equal(fetchLog.length, 1);
    assert.equal(
      fetchLog[0].url,
      'https://api.mailgun.net/v3/soporte.recargasrefillstore.com/messages'
    );
    const bodyParams = new URLSearchParams(fetchLog[0].body);
    assert.equal(
      bodyParams.get('from'),
      'Refill Store <notificaciones@soporte.recargasrefillstore.com>'
    );
    assert.equal(bodyParams.get('h:Reply-To'), 'soporte@recargasrefillstore.com');
    assert.equal(transportLog.length, 0);

    // Si el From ya pertenece al subdominio de Mailgun, se preserva tal cual
    assert.equal(
      emailService.resolveMailgunFrom(
        'Refill Store <alertas@soporte.recargasrefillstore.com>',
        'soporte.recargasrefillstore.com'
      ),
      'Refill Store <alertas@soporte.recargasrefillstore.com>'
    );

    // Si MAILGUN_API_KEY es PENDIENTE, salta limpiamente a Resend
    process.env.MAILGUN_API_KEY = 'PENDIENTE';
    fetchLog.length = 0;
    const resSkip = await emailService.send(
      {
        to: 'cliente@gmail.com',
        subject: 'Prueba placeholder',
        text: 'Hola',
        html: '<p>Hola</p>',
      },
      { channel: 'critical' }
    );
    assert.equal(resSkip.sent, true);
    assert.equal(resSkip.provider, 'resend');
    assert.equal(resSkip.fallbackUsed, true);
    assert.equal(fetchLog.length, 0);

    // verifyConnection() en producción reporta los 4 proveedores activos
    process.env.NODE_ENV = 'production';
    delete process.env.MAIL_PROVIDERS_ORDER;
    process.env.MAILGUN_API_KEY = 'mg_secret_test_key_1234';
    const status = await emailService.verifyConnection();
    assert.equal(status.ok, true);
    assert.equal(status.message, null);
    assert.deepEqual(status.activeProviders, ['resend', 'mailtrap', 'mailgun', 'gmail']);
    assert.equal(
      fetchLog[0].url,
      'https://api.mailgun.net/v3/domains/soporte.recargasrefillstore.com'
    );
  });

  await t.test('6. Error permanente de destinatario inválido (550 Invalid to) NO dispara failover', async () => {
    providerHandlers.resend = async () => {
      const err = new Error("550 Invalid `to` field. Domain example.com rejected");
      err.responseCode = 550;
      throw err;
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
    assert.equal(fetchLog.length, 0);
  });
});
