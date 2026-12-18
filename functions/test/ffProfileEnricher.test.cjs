'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fetchEnrichedFreeFireProfile,
  resetEnricherStateForTests,
} = require('../lib/services/ffProfileEnricher');

function makeProfile(uid, nickname = 'TestPlayer') {
  return {
    uid,
    nickname,
    level: 65,
    region: 'US',
    regionLabel: 'LATAM Norte',
    likes: 1200,
    rank: 301,
    rankPoints: 3200,
    csRank: null,
    csRankingPoints: null,
    primeLevel: null,
    avatarId: 902000001,
    avatarUrl: 'https://example.com/a.webp',
    avatarFallbackUrl: 'https://example.com/a.png',
    createdAt: null,
    accountAgeLabel: null,
    lastLoginAt: null,
    lastLoginLabel: null,
    clan: null,
    pet: null,
    signature: null,
    ownedLevelUpTiers: [],
  };
}

function mockJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('HTTP 503 no reintenta y activa cooldown fail-fast de 60s', async () => {
  const prevFetch = global.fetch;
  const prevUrl = process.env.FF_PROFILE_SERVICE_URL;
  process.env.FF_PROFILE_SERVICE_URL = 'http://127.0.0.1:3015';
  resetEnricherStateForTests();

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return mockJsonResponse(503, {
      ok: false,
      error: 'worker_unavailable',
      cached: false,
      profile: null,
    });
  };

  try {
    const first = await fetchEnrichedFreeFireProfile('111111111');
    assert.equal(first, null);
    assert.equal(fetchCalls, 1);

    // Segunda llamada inmediata a otro UID: debe responder null al instante sin golpear fetch
    const second = await fetchEnrichedFreeFireProfile('222222222');
    assert.equal(second, null);
    assert.equal(fetchCalls, 1);
  } finally {
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.FF_PROFILE_SERVICE_URL;
    else process.env.FF_PROFILE_SERVICE_URL = prevUrl;
    resetEnricherStateForTests();
  }
});

test('UID previamente cacheado sigue devolviendo perfil durante cooldown 503', async () => {
  const prevFetch = global.fetch;
  const prevUrl = process.env.FF_PROFILE_SERVICE_URL;
  process.env.FF_PROFILE_SERVICE_URL = 'http://127.0.0.1:3015';
  resetEnricherStateForTests();

  let fetchCalls = 0;
  global.fetch = async (url) => {
    fetchCalls += 1;
    if (String(url).includes('/1853098603')) {
      return mockJsonResponse(200, {
        ok: true,
        profile: makeProfile('1853098603', 'CachedNick'),
      });
    }
    return mockJsonResponse(503, {
      ok: false,
      error: 'worker_unavailable',
      cached: false,
      profile: null,
    });
  };

  try {
    const cached = await fetchEnrichedFreeFireProfile('1853098603');
    assert.ok(cached);
    assert.equal(cached.nickname, 'CachedNick');
    assert.equal(fetchCalls, 1);

    const missDuringDown = await fetchEnrichedFreeFireProfile('999999999');
    assert.equal(missDuringDown, null);
    assert.equal(fetchCalls, 2);

    const stillCached = await fetchEnrichedFreeFireProfile('1853098603');
    assert.ok(stillCached);
    assert.equal(stillCached.nickname, 'CachedNick');
    assert.equal(fetchCalls, 2);
  } finally {
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.FF_PROFILE_SERVICE_URL;
    else process.env.FF_PROFILE_SERVICE_URL = prevUrl;
    resetEnricherStateForTests();
  }
});

test('HTTP 500 conserva reintento y devuelve perfil si segundo intento responde 200', async () => {
  const prevFetch = global.fetch;
  const prevUrl = process.env.FF_PROFILE_SERVICE_URL;
  process.env.FF_PROFILE_SERVICE_URL = 'http://127.0.0.1:3015';
  resetEnricherStateForTests();

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return mockJsonResponse(500, { ok: false, error: 'internal_error' });
    }
    return mockJsonResponse(200, {
      ok: true,
      profile: makeProfile('333333333', 'Recovered500'),
    });
  };

  try {
    const result = await fetchEnrichedFreeFireProfile('333333333');
    assert.ok(result);
    assert.equal(result.nickname, 'Recovered500');
    assert.equal(fetchCalls, 2);
  } finally {
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.FF_PROFILE_SERVICE_URL;
    else process.env.FF_PROFILE_SERVICE_URL = prevUrl;
    resetEnricherStateForTests();
  }
});

test('Error transitorio de red conserva reintento y devuelve perfil si segundo intento responde 200', async () => {
  const prevFetch = global.fetch;
  const prevUrl = process.env.FF_PROFILE_SERVICE_URL;
  process.env.FF_PROFILE_SERVICE_URL = 'http://127.0.0.1:3015';
  resetEnricherStateForTests();

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      throw new TypeError('fetch failed');
    }
    return mockJsonResponse(200, {
      ok: true,
      profile: makeProfile('444444444', 'RecoveredNet'),
    });
  };

  try {
    const result = await fetchEnrichedFreeFireProfile('444444444');
    assert.ok(result);
    assert.equal(result.nickname, 'RecoveredNet');
    assert.equal(fetchCalls, 2);
  } finally {
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.FF_PROFILE_SERVICE_URL;
    else process.env.FF_PROFILE_SERVICE_URL = prevUrl;
    resetEnricherStateForTests();
  }
});
