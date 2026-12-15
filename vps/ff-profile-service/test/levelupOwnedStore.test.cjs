'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeLevelUpTiers,
  verifyApiKey,
  createLevelUpOwnedStore,
  attachOwnedLevelUpTiers,
  registerLevelUpRoutes,
} = require('../levelupOwnedStore');

function createMockExpressApp() {
  const routes = {};
  return {
    post(routePath, handler) {
      routes[`POST ${routePath}`] = handler;
    },
    async invoke(method, routePath, { headers = {}, body = {} } = {}) {
      const handler = routes[`${method.toUpperCase()} ${routePath}`];
      assert.ok(handler, `Ruta no registrada: ${method} ${routePath}`);
      let statusCode = 200;
      let payload = null;
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          payload = data;
          return this;
        },
      };
      await handler({ headers, body }, res);
      return { statusCode, payload };
    },
  };
}

test('normalizeLevelUpTiers resuelve tiers individuales, SKUs, UUIDs de Central One y combo completo', () => {
  assert.deepEqual(normalizeLevelUpTiers(6), [6]);
  assert.deepEqual(normalizeLevelUpTiers(['ff-co-nivel-15', '10']), [10, 15]);
  assert.deepEqual(
    normalizeLevelUpTiers('549739d0-f988-4d5d-9b18-5357bd8de9fa'),
    [20]
  );
  assert.deepEqual(
    normalizeLevelUpTiers('ff-co-nivel-completo'),
    [6, 10, 15, 20, 25, 30]
  );
  assert.deepEqual(
    normalizeLevelUpTiers(['Paquete Subida de Nivel 25', 'invalid', 99]),
    [25]
  );
});

test('createLevelUpOwnedStore persiste atómicamente en disco, recarga y es idempotente', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-levelup-'));
  const dataFile = path.join(tmpDir, 'data', 'levelup-owned.json');

  try {
    const store = createLevelUpOwnedStore({ dataFilePath: dataFile });
    assert.deepEqual(store.getOwnedTiers('123456789'), []);

    const first = await store.markOwned('123456789', [10, 6], {
      reason: 'order_completed',
      orderCode: 'RF-1001',
    });
    assert.equal(first.changed, true);
    assert.deepEqual(first.ownedLevelUpTiers, [6, 10]);
    assert.equal(fs.existsSync(dataFile), true);

    // No deja archivos .tmp huérfanos
    const dirEntries = fs.readdirSync(path.dirname(dataFile));
    assert.deepEqual(dirEntries, ['levelup-owned.json']);

    // Idempotente si se repite el mismo tier
    const second = await store.markOwned('123456789', 6, {
      reason: 'provider_not_eligible',
    });
    assert.equal(second.changed, false);
    assert.deepEqual(second.ownedLevelUpTiers, [6, 10]);

    // Nueva instancia lee desde disco
    const reloaded = createLevelUpOwnedStore({ dataFilePath: dataFile });
    assert.deepEqual(reloaded.getOwnedTiers('123456789'), [6, 10]);

    // Adjuntar al perfil
    const enriched = attachOwnedLevelUpTiers(
      { uid: '123456789', level: 22 },
      '123456789',
      reloaded
    );
    assert.deepEqual(enriched.ownedLevelUpTiers, [6, 10]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registerLevelUpRoutes exige x-api-key válida con timingSafeEqual y valida payload', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-levelup-routes-'));
  const dataFile = path.join(tmpDir, 'levelup-owned.json');

  try {
    const store = createLevelUpOwnedStore({ dataFilePath: dataFile });
    const app = createMockExpressApp();
    registerLevelUpRoutes(app, { store, apiKey: 'super-secret-key-123' });

    assert.equal(verifyApiKey('super-secret-key-123', 'super-secret-key-123'), true);
    assert.equal(verifyApiKey('wrong', 'super-secret-key-123'), false);
    assert.equal(verifyApiKey('', ''), false);

    // Sin header -> 401
    const unauth = await app.invoke('POST', '/api/ff/levelup/mark-owned', {
      body: { uid: '123456789', tiers: [6] },
    });
    assert.equal(unauth.statusCode, 401);

    // Header incorrecto -> 401
    const badKey = await app.invoke('POST', '/api/ff/levelup/mark-owned', {
      headers: { 'x-api-key': 'super-secret-key-000' },
      body: { uid: '123456789', tiers: [6] },
    });
    assert.equal(badKey.statusCode, 401);

    // UID inválido -> 400
    const badUid = await app.invoke('POST', '/api/ff/levelup/mark-owned', {
      headers: { 'x-api-key': 'super-secret-key-123' },
      body: { uid: 'abc', tiers: [6] },
    });
    assert.equal(badUid.statusCode, 400);

    // Payload válido -> 200 y persiste
    const ok = await app.invoke('POST', '/api/ff/levelup/mark-owned', {
      headers: { 'x-api-key': 'super-secret-key-123' },
      body: {
        uid: '987654321',
        productId: 'ff-co-nivel-completo',
        reason: 'order_completed',
        orderCode: 'RF-9999',
      },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.payload.ok, true);
    assert.deepEqual(ok.payload.ownedLevelUpTiers, [6, 10, 15, 20, 25, 30]);
    assert.deepEqual(store.getOwnedTiers('987654321'), [6, 10, 15, 20, 25, 30]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
