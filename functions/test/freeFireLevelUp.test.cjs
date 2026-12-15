'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  FREE_FIRE_LEVEL_UP_TIERS,
  isFreeFireGameId,
  normalizeLevelUpTierList,
  resolveLevelUpTierFromPackageId,
  resolveLevelUpTiersFromProduct,
  isCentralOneNotEligibleFailure,
  resolveOrderLevelUpTiers,
} = require('../lib/lib/freeFireLevelUp');

const {
  fetchEnrichedFreeFireProfile,
  markFreeFireLevelUpOwned,
} = require('../lib/services/ffProfileEnricher');

test('freeFireLevelUp resuelve tiers individuales, combo completo y UUIDs de Central One', () => {
  assert.deepEqual(FREE_FIRE_LEVEL_UP_TIERS, [6, 10, 15, 20, 25, 30]);
  assert.equal(isFreeFireGameId('free-fire'), true);
  assert.equal(isFreeFireGameId('co-free-fire'), true);
  assert.equal(isFreeFireGameId('blood-strike'), false);

  assert.equal(
    resolveLevelUpTierFromPackageId('00147efa-cc79-4767-8306-9b5dc45e2757'),
    6
  );
  assert.equal(
    resolveLevelUpTierFromPackageId('5d18dc6d-98be-45c4-a472-68266f6a3c9d'),
    30
  );

  assert.deepEqual(
    resolveLevelUpTiersFromProduct({
      id: 'ff-co-nivel-15',
      sku: 'FF-CO-NIVEL-15',
      name: 'Paquete Subida de Nivel 15',
      kind: 'level_up',
      amount: 15,
    }),
    [15]
  );

  assert.deepEqual(
    resolveLevelUpTiersFromProduct({
      id: 'ff-co-nivel-completo',
      sku: 'FF-CO-NIVEL-ALL',
      name: 'Subida de Nivel Completo (6 al 30)',
      kind: 'level_up',
      amount: 1000,
    }),
    [6, 10, 15, 20, 25, 30]
  );

  assert.deepEqual(normalizeLevelUpTierList([30, '6', 99, 6, 15]), [6, 15, 30]);
});

test('isCentralOneNotEligibleFailure y resolveOrderLevelUpTiers detectan rechazos de compra única', () => {
  assert.equal(
    isCentralOneNotEligibleFailure({ code: 'not_eligible' }),
    true
  );
  assert.equal(
    isCentralOneNotEligibleFailure({ action: 'do_not_retry' }),
    true
  );
  assert.equal(
    isCentralOneNotEligibleFailure({ message: 'Player already claimed this level up pass' }),
    true
  );
  assert.equal(
    isCentralOneNotEligibleFailure({ message: 'Límite de compra alcanzado para este ID' }),
    true
  );
  assert.equal(
    isCentralOneNotEligibleFailure({ code: 'provider_unavailable', message: 'Timeout' }),
    false
  );

  const resolution = resolveOrderLevelUpTiers(
    {
      gameId: 'free-fire',
      productId: 'ff-co-nivel-completo',
      productSku: 'FF-CO-NIVEL-ALL',
      productName: 'Subida de Nivel Completo (6 al 30)',
      productAmount: 1000,
    },
    [
      {
        packageId: '00147efa-cc79-4767-8306-9b5dc45e2757',
        status: 'success',
      },
      {
        packageId: '0d351e69-6360-42bc-9b83-94de2c26b4be',
        status: 'error',
        failureCode: 'not_eligible',
        failureAction: 'do_not_retry',
        error: 'La cuenta del jugador no es elegible para este nivel.',
      },
    ]
  );

  assert.equal(resolution.isLevelUp, true);
  assert.deepEqual(resolution.succeededTiers, [6]);
  assert.deepEqual(resolution.notEligibleTiers, [10]);
  assert.equal(resolution.hasNotEligibleFailure, true);
});

test('ffProfileEnricher normaliza ownedLevelUpTiers y markFreeFireLevelUpOwned degrada sin lanzar', async () => {
  const originalFetch = global.fetch;
  const prevUrl = process.env.FF_PROFILE_SERVICE_URL;
  const prevKey = process.env.FF_PROFILE_API_KEY;

  process.env.FF_PROFILE_SERVICE_URL = 'http://127.0.0.1:4999';
  process.env.FF_PROFILE_API_KEY = 'test-ff-key';

  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).includes('/api/ff/profile/')) {
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            profile: {
              uid: '123456789',
              nickname: 'ProPlayer',
              level: 18,
              region: 'US',
              regionLabel: 'EE. UU.',
              likes: 100,
              rank: null,
              rankPoints: null,
              csRank: null,
              primeLevel: null,
              avatarId: null,
              avatarUrl: null,
              avatarFallbackUrl: null,
              createdAt: null,
              accountAgeLabel: null,
              lastLoginAt: null,
              lastLoginLabel: null,
              clan: null,
              pet: null,
              signature: null,
              ownedLevelUpTiers: [15, 6, 999, 6],
            },
          };
        },
      };
    }

    if (String(url).endsWith('/api/ff/levelup/mark-owned')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true };
        },
      };
    }

    return { ok: false, status: 500 };
  };

  try {
    const profile = await fetchEnrichedFreeFireProfile('123456789');
    assert.ok(profile);
    assert.deepEqual(profile.ownedLevelUpTiers, [6, 15]);

    const marked = await markFreeFireLevelUpOwned({
      uid: '123456789',
      tiers: [20, 6],
      reason: 'order_completed',
      orderCode: 'RF-7777',
    });
    assert.equal(marked, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.headers['x-api-key'], 'test-ff-key');
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      uid: '123456789',
      tiers: [6, 20],
      reason: 'order_completed',
      orderCode: 'RF-7777',
    });

    // Ante error de red no lanza excepción
    global.fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const failedSoft = await markFreeFireLevelUpOwned({
      uid: '123456789',
      tiers: [10],
      reason: 'provider_not_eligible',
    });
    assert.equal(failedSoft, false);
  } finally {
    global.fetch = originalFetch;
    if (prevUrl === undefined) delete process.env.FF_PROFILE_SERVICE_URL;
    else process.env.FF_PROFILE_SERVICE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.FF_PROFILE_API_KEY;
    else process.env.FF_PROFILE_API_KEY = prevKey;
  }
});

test('dispatch.ts implementa Capa 4 (mark-owned al completar y reembolso idempotente + mark-owned en not_eligible)', () => {
  const dispatchSource = fs.readFileSync(
    path.join(__dirname, '../src/services/dispatch.ts'),
    'utf8'
  );
  assert.match(dispatchSource, /markFreeFireLevelUpOwned/);
  assert.match(dispatchSource, /resolveOrderLevelUpTiers/);
  assert.match(dispatchSource, /ordersMod\.refundOrder/);
  assert.match(dispatchSource, /provider_not_eligible/);
  assert.match(dispatchSource, /order_completed/);
});
