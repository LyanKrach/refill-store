const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PASSKEY_CHALLENGE_TTL_MS,
  createRegistrationOptions,
  verifyAndSaveRegistration,
  listUserPasskeys,
  deleteUserPasskey,
  createLoginOptions,
  verifyLoginAndMintToken,
  isCounterValid,
  isOriginAllowed,
  derivePasskeyLabel,
} = require('../lib/services/passkeys');
const {
  normalizeAndroidOrigin,
  passkeyExpectedOrigins,
} = require('../lib/config/env');

function createInMemoryDeps(overrides = {}) {
  const challenges = new Map();
  const credentials = new Map();
  const bannedUids = new Set();
  const authUsers = new Map();
  const audits = [];
  let clockMs = 1_700_000_000_000;

  const store = {
    async saveChallenge(id, record) {
      challenges.set(id, { ...record });
    },
    async consumeChallenge(id, expectedType, expectedUid) {
      const record = challenges.get(id);
      if (!record) {
        const err = new Error('El reto de verificación expiró o ya fue usado.');
        err.status = 409;
        throw err;
      }
      challenges.delete(id);
      if (record.used === true) {
        const err = new Error('Este reto de verificación ya fue utilizado.');
        err.status = 409;
        throw err;
      }
      if (record.type !== expectedType) {
        const err = new Error('Tipo de reto de verificación inválido.');
        err.status = 400;
        throw err;
      }
      if (expectedUid && record.uid !== expectedUid) {
        const err = new Error('El reto de verificación no pertenece a esta cuenta.');
        err.status = 403;
        throw err;
      }
      const exp = typeof record.expiresAt === 'number'
        ? record.expiresAt
        : record.expiresAt.toMillis();
      if (exp <= clockMs) {
        const err = new Error('El reto de verificación expiró.');
        err.status = 409;
        throw err;
      }
      return record;
    },
    async listByUid(uid) {
      return [...credentials.values()].filter((c) => c.uid === uid);
    },
    async getByCredentialId(credentialId) {
      const found = credentials.get(credentialId);
      return found ? { ...found } : null;
    },
    async saveCredential(record) {
      credentials.set(record.credentialId, { ...record });
    },
    async updateCounterAndLastUsed(credentialId, expectedUid, newCounter, deviceType, backedUp) {
      const current = credentials.get(credentialId);
      if (!current || current.uid !== expectedUid) {
        const err = new Error('Credencial inválida.');
        err.status = 401;
        throw err;
      }
      if (!isCounterValid(current.counter, newCounter)) {
        const err = new Error('Posible clonación detectada.');
        err.status = 401;
        throw err;
      }
      current.counter = newCounter;
      current.deviceType = deviceType;
      current.backedUp = backedUp;
      current.lastUsedAt = clockMs;
      credentials.set(credentialId, current);
    },
    async deleteCredential(credentialId, uid) {
      const current = credentials.get(credentialId);
      if (!current) {
        const err = new Error('No encontramos esa llave de acceso.');
        err.status = 404;
        throw err;
      }
      if (current.uid !== uid) {
        const err = new Error('No tienes permiso para eliminar esta llave.');
        err.status = 403;
        throw err;
      }
      credentials.delete(credentialId);
      return current;
    },
    async findUidByEmail(email) {
      for (const user of authUsers.values()) {
        if ((user.email || '').toLowerCase() === email && !user.disabled) {
          return user.uid;
        }
      }
      return null;
    },
    async isUserBanned(uid) {
      return bannedUids.has(uid);
    },
  };

  const verifier = {
    async generateRegistration(opts) {
      return {
        challenge: 'challenge-reg-abc123',
        rp: { name: opts.rpName, id: opts.rpID },
        user: { id: 'user-id-b64', name: opts.userName, displayName: opts.userDisplayName },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
        excludeCredentials: opts.excludeCredentials ?? [],
        authenticatorSelection: opts.authenticatorSelection,
      };
    },
    async verifyRegistration(opts) {
      if (opts.expectedChallenge !== 'challenge-reg-abc123') {
        throw new Error('Challenge mismatch');
      }
      if (!isOriginAllowed(opts.response.clientOrigin, opts.expectedOrigin)) {
        throw new Error('Unexpected origin');
      }
      return {
        verified: true,
        registrationInfo: {
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
          credential: {
            id: opts.response.id,
            publicKey: new Uint8Array(Buffer.from('fake-public-key-bytes-123456', 'utf8')),
            counter: opts.response.counter ?? 1,
            transports: opts.response.response?.transports ?? ['internal'],
          },
        },
      };
    },
    async generateAuthentication(opts) {
      return {
        challenge: 'challenge-auth-xyz789',
        rpId: opts.rpID,
        userVerification: opts.userVerification,
        ...(opts.allowCredentials ? { allowCredentials: opts.allowCredentials } : {}),
      };
    },
    async verifyAuthentication(opts) {
      if (opts.expectedChallenge !== 'challenge-auth-xyz789') {
        throw new Error('Challenge mismatch');
      }
      if (!isOriginAllowed(opts.response.clientOrigin, opts.expectedOrigin)) {
        throw new Error('Unexpected origin');
      }
      return {
        verified: true,
        authenticationInfo: {
          newCounter: opts.response.nextCounter,
          credentialID: opts.credential.id,
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
        },
      };
    },
  };

  const deps = {
    store,
    auth: {
      async getUser(uid) {
        const u = authUsers.get(uid);
        if (!u) throw new Error('auth/user-not-found');
        return u;
      },
      async createCustomToken(uid) {
        return `custom-token-for-${uid}`;
      },
    },
    verifier,
    getRpId: () => 'recargasrefillstore.com',
    getRpName: () => 'Refill Store',
    getExpectedOrigins: () => [
      'https://recargasrefillstore.com',
      'https://refill-e254f.web.app',
      'android:apk-key-hash:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ],
    nowMs: () => clockMs,
    auditRecord: async (entry) => {
      audits.push(entry);
    },
    ...overrides,
  };

  return {
    deps,
    challenges,
    credentials,
    bannedUids,
    authUsers,
    audits,
    advanceMs(ms) {
      clockMs += ms;
    },
  };
}

test('registro completo + prevención de replay de challenge (un solo uso)', async () => {
  const ctx = createInMemoryDeps();
  ctx.authUsers.set('uid-1', { uid: 'uid-1', email: 'cliente@gmail.com', disabled: false });

  const { challengeId, options } = await createRegistrationOptions(
    { uid: 'uid-1', email: 'cliente@gmail.com', displayName: 'Cliente' },
    ctx.deps
  );
  assert.equal(options.rp.id, 'recargasrefillstore.com');
  assert.equal(options.authenticatorSelection.residentKey, 'preferred');
  assert.equal(options.authenticatorSelection.userVerification, 'preferred');

  const created = await verifyAndSaveRegistration(
    {
      uid: 'uid-1',
      email: 'cliente@gmail.com',
      challengeId,
      label: 'POCO X7 Pro',
      response: {
        id: 'cred_valid_123456',
        clientOrigin: 'https://recargasrefillstore.com',
        counter: 1,
        response: { transports: ['internal', 'hybrid'] },
      },
    },
    ctx.deps
  );

  assert.equal(created.id, 'cred_valid_123456');
  assert.equal(created.label, 'POCO X7 Pro');
  assert.equal('publicKey' in created, false);
  assert.equal(ctx.challenges.size, 0, 'challenge debe borrarse tras verificarse');

  // Replay del mismo challengeId debe ser rechazado.
  await assert.rejects(
    () =>
      verifyAndSaveRegistration(
        {
          uid: 'uid-1',
          challengeId,
          response: {
            id: 'cred_valid_999999',
            clientOrigin: 'https://recargasrefillstore.com',
          },
        },
        ctx.deps
      ),
    (err) => err.status === 409
  );
});

test('challenge expirado (>5 min) es rechazado', async () => {
  const ctx = createInMemoryDeps();
  const { challengeId } = await createRegistrationOptions(
    { uid: 'uid-1', email: 'a@gmail.com' },
    ctx.deps
  );

  ctx.advanceMs(PASSKEY_CHALLENGE_TTL_MS + 1000);

  await assert.rejects(
    () =>
      verifyAndSaveRegistration(
        {
          uid: 'uid-1',
          challengeId,
          response: {
            id: 'cred_expired_12345',
            clientOrigin: 'https://recargasrefillstore.com',
          },
        },
        ctx.deps
      ),
    (err) => err.status === 409
  );
});

test('login exitoso (web + discoverable + Android origin) actualiza counter y lastUsedAt', async () => {
  const ctx = createInMemoryDeps();
  ctx.authUsers.set('uid-1', { uid: 'uid-1', email: 'user@gmail.com', disabled: false });
  ctx.credentials.set('cred_login_123456', {
    uid: 'uid-1',
    credentialId: 'cred_login_123456',
    publicKey: Buffer.from('pk-bytes').toString('base64url'),
    counter: 2,
    transports: ['internal'],
    deviceType: 'multiDevice',
    backedUp: true,
    label: 'Chrome en Android',
    createdAt: 1_700_000_000_000,
    lastUsedAt: null,
  });

  // Flujo con email filtra credenciales del usuario
  const withEmail = await createLoginOptions({ email: 'user@gmail.com' }, ctx.deps);
  assert.deepEqual(withEmail.options.allowCredentials, [
    { id: 'cred_login_123456', transports: ['internal'] },
  ]);

  // Flujo discoverable sin email omite allowCredentials
  const discoverable = await createLoginOptions({}, ctx.deps);
  assert.equal(discoverable.options.allowCredentials, undefined);

  ctx.advanceMs(15_000);
  const { customToken } = await verifyLoginAndMintToken(
    {
      challengeId: discoverable.challengeId,
      response: {
        id: 'cred_login_123456',
        clientOrigin: 'android:apk-key-hash:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        nextCounter: 5,
      },
    },
    ctx.deps
  );

  assert.equal(customToken, 'custom-token-for-uid-1');
  const updated = ctx.credentials.get('cred_login_123456');
  assert.equal(updated.counter, 5);
  assert.equal(updated.lastUsedAt, 1_700_000_015_000);
});

test('rechaza counter clonado pero permite passkeys sincronizados 0->0', async () => {
  assert.equal(isCounterValid(0, 0), true);
  assert.equal(isCounterValid(5, 6), true);
  assert.equal(isCounterValid(5, 5), false);
  assert.equal(isCounterValid(5, 3), false);
  assert.equal(isCounterValid(5, 0), false);

  const ctx = createInMemoryDeps();
  ctx.authUsers.set('uid-1', { uid: 'uid-1', email: 'user@gmail.com', disabled: false });
  ctx.credentials.set('cred_clone_123456', {
    uid: 'uid-1',
    credentialId: 'cred_clone_123456',
    publicKey: Buffer.from('pk-bytes').toString('base64url'),
    counter: 10,
    transports: ['internal'],
    deviceType: 'singleDevice',
    backedUp: false,
    label: 'Llave física',
    createdAt: 1_700_000_000_000,
    lastUsedAt: null,
  });

  const { challengeId } = await createLoginOptions({}, ctx.deps);
  await assert.rejects(
    () =>
      verifyLoginAndMintToken(
        {
          challengeId,
          response: {
            id: 'cred_clone_123456',
            clientOrigin: 'https://recargasrefillstore.com',
            nextCounter: 8,
          },
        },
        ctx.deps
      ),
    (err) => err.status === 401
  );
});

test('usuario deshabilitado o baneado es rechazado en login', async () => {
  const ctx = createInMemoryDeps();
  ctx.authUsers.set('uid-disabled', {
    uid: 'uid-disabled',
    email: 'off@gmail.com',
    disabled: true,
  });
  ctx.credentials.set('cred_disabled_1234', {
    uid: 'uid-disabled',
    credentialId: 'cred_disabled_1234',
    publicKey: Buffer.from('pk-bytes').toString('base64url'),
    counter: 0,
    transports: ['internal'],
    deviceType: 'multiDevice',
    backedUp: true,
    label: 'Android',
    createdAt: 1_700_000_000_000,
    lastUsedAt: null,
  });

  const { challengeId } = await createLoginOptions({}, ctx.deps);
  await assert.rejects(
    () =>
      verifyLoginAndMintToken(
        {
          challengeId,
          response: {
            id: 'cred_disabled_1234',
            clientOrigin: 'https://recargasrefillstore.com',
            nextCounter: 0,
          },
        },
        ctx.deps
      ),
    (err) => err.status === 401
  );
});

test('listado no expone publicKey y DELETE bloquea otro uid', async () => {
  const ctx = createInMemoryDeps();
  ctx.credentials.set('cred_owner_123456', {
    uid: 'uid-owner',
    credentialId: 'cred_owner_123456',
    publicKey: 'SECRET_PUBLIC_KEY_B64U',
    counter: 0,
    transports: ['internal'],
    deviceType: 'multiDevice',
    backedUp: true,
    label: 'Windows Hello',
    createdAt: 1_700_000_000_000,
    lastUsedAt: null,
  });

  const list = await listUserPasskeys('uid-owner', ctx.deps);
  assert.equal(list.length, 1);
  assert.equal('publicKey' in list[0], false);
  assert.equal(list[0].label, 'Windows Hello');

  await assert.rejects(
    () =>
      deleteUserPasskey(
        { uid: 'uid-other', credentialId: 'cred_owner_123456' },
        ctx.deps
      ),
    (err) => err.status === 403
  );
  assert.equal(ctx.credentials.has('cred_owner_123456'), true);

  const removed = await deleteUserPasskey(
    { uid: 'uid-owner', credentialId: 'cred_owner_123456' },
    ctx.deps
  );
  assert.deepEqual(removed, { deleted: true, id: 'cred_owner_123456' });
  assert.equal(ctx.credentials.has('cred_owner_123456'), false);
});

test('validación de orígenes permitidos (web + android:apk-key-hash) y etiquetas', () => {
  const prevHashes = process.env.PASSKEY_ANDROID_APK_KEY_HASHES;
  const prevRp = process.env.PASSKEY_RP_ID;
  try {
    process.env.PASSKEY_ANDROID_APK_KEY_HASHES =
      'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB,android:apk-key-hash:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    process.env.PASSKEY_RP_ID = 'recargasrefillstore.com';

    const origins = passkeyExpectedOrigins();
    assert.ok(origins.includes('https://recargasrefillstore.com'));
    assert.ok(origins.includes('https://refill-e254f.web.app'));
    // 3 certificados oficiales de com.refillstore.app (Play, upload, debug)
    assert.ok(
      origins.includes('android:apk-key-hash:TxMzd6mkssRfNKvHf5XR5n4a8QTSJdn2X-B2P8BufHw')
    );
    assert.ok(
      origins.includes('android:apk-key-hash:5gagA2X8qAw4b9tFr1uIxHnEkEgO8nOyR-qAJ9Gn7vI')
    );
    assert.ok(
      origins.includes('android:apk-key-hash:JVdSAUyVk5CmYmoZfwq_RNhmNf98TCEpW-XYQO12os4')
    );
    assert.ok(
      origins.includes('android:apk-key-hash:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')
    );
    assert.ok(
      origins.includes('android:apk-key-hash:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    );
    assert.equal(origins.includes('http://localhost:5173'), false);
    assert.equal(normalizeAndroidOrigin('invalid'), null);

    process.env.PASSKEY_RP_ID = 'localhost';
    assert.ok(passkeyExpectedOrigins().includes('http://localhost:5173'));

    assert.equal(
      derivePasskeyLabel('', 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0'),
      'Chrome en Android'
    );
    assert.equal(derivePasskeyLabel('  Mi Teléfono  ', ''), 'Mi Teléfono');
  } finally {
    if (prevHashes === undefined) delete process.env.PASSKEY_ANDROID_APK_KEY_HASHES;
    else process.env.PASSKEY_ANDROID_APK_KEY_HASHES = prevHashes;
    if (prevRp === undefined) delete process.env.PASSKEY_RP_ID;
    else process.env.PASSKEY_RP_ID = prevRp;
  }
});
